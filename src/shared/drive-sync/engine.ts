/**
 * Google Drive EPUB Sync Engine (docs/google-drive-sync.md §3–§4, aligned with sync-foundation@aa7c0ff).
 *
 * Pure shared TypeScript: zero DOM/window platform sniffing; all I/O injected via
 * `StoragePort`, `SyncFoundationAdapter`, and `DriveTransport`.
 */
import type { StoragePort } from "../sync/backup";
import { resolveBookComponents } from "../sync/identity";
import { joinLogical } from "../sync/layout";
import type {
  BookComponent,
  BookId,
  DeviceBookShard,
  DeviceId,
  HashHex,
  ManualWorkLink,
  ReadingStatsMerge,
  RemoteFileRef,
  WorkMergeOutput,
} from "../sync/schema";
import {
  normalizeLinksShard,
  normalizeShard,
  SCHEMA_VERSION,
  validateBookId,
  validateDeviceId,
  validateHashHex,
} from "../sync/schema";
import { canonicalJson, sha256HexSync } from "../sync/text";
import {
  analyzeDeletedComponents,
  buildLocalObservedDeletions,
  computeKnownDevices,
  evaluateComponentGcEligibility,
} from "./gc";
import {
  debounceDelayMsForKind,
  DriveOutboxStore,
  outboxKeyForEpub,
  outboxKeyForShard,
} from "./outbox";
import type {
  AuthoredShardRef,
  BookSyncStatus,
  BuiltinClientInfo,
  CustomOAuthClientInput,
  DeviceSyncStateInfo,
  DriveFileMeta,
  DriveLayout,
  DriveSyncConfig,
  DriveSyncStateFile,
  DriveTransport,
  EditionDownloadCandidate,
  EditionTransferState,
  GloballyDeletedComponentInfo,
  RemoteFileIndexEntry,
  SyncAuthStatus,
  SyncFoundationAdapter,
  SyncGlobalState,
  SyncNotice,
  SyncStatusSnapshot,
  SyncTransferProgress,
} from "./types";
import {
  DEFAULT_DRIVE_SYNC_CONFIG,
  DriveSyncError,
  emptyDriveSyncState,
  parseDriveIpcError,
  parseIsoMillis,
} from "./types";

export const DRIVE_SYNC_CONFIG_REL = "state/drive-sync/config.json";
export const DRIVE_SYNC_STATE_REL = "state/drive-sync/sync-state.json";
export const DRIVE_SYNC_TMP_REL = "state/drive-sync/tmp";

const DEVICE_HEARTBEAT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_FOCUS_MIN_INTERVAL_MS = 60 * 1000;
const MAX_OFFLINE_BACKOFF_MS = 15 * 60 * 1000;

export interface DriveSyncEngineOptions {
  port: StoragePort;
  adapter: SyncFoundationAdapter;
  transport: DriveTransport;
  appVersion?: string;
  nowFn?: () => number;
  pollIntervalMs?: number;
  focusMinIntervalMs?: number;
  /** Disable background timers (useful for deterministic unit/E2E tests). */
  disableTimers?: boolean;
  onRemoteDataMaterialized?: () => void | Promise<void>;
}

interface ParsedRemoteDescriptor {
  kind: "epub" | "book_shard" | "progress_shard" | "links_shard" | "stats_shard" | "device_state";
  bookId?: BookId;
  deviceId?: DeviceId;
  fileHash?: HashHex;
}

function sanitizeFilenamePart(title: string): string {
  const cleaned = (title || "book")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48);
  return cleaned || "book";
}

export function formatRemoteEpubFileName(title: string, fileHash: HashHex): string {
  return `${sanitizeFilenamePart(title)}__${fileHash.slice(0, 12)}.epub`;
}

export function formatRemoteShardFileName(ref: AuthoredShardRef): string {
  switch (ref.kind) {
    case "book_shard":
      return `${ref.bookId}.${ref.deviceId}.json`;
    case "progress_shard":
      return `${ref.bookId}.progress.${ref.deviceId}.json`;
    case "links_shard":
      return `${ref.deviceId}.json`;
    case "stats_shard":
      return `${ref.deviceId}.json`;
  }
}

export function appPropertiesForShard(ref: AuthoredShardRef): Record<string, string> {
  const base: Record<string, string> = {
    tv_type: ref.kind,
    tv_device: ref.deviceId,
    tv_schema: String(SCHEMA_VERSION),
  };
  if ("bookId" in ref) base.tv_book = ref.bookId;
  return base;
}

function toIndexEntry(file: DriveFileMeta, existing?: RemoteFileIndexEntry): RemoteFileIndexEntry {
  return {
    fileId: file.id,
    name: file.name,
    parentId: file.parents?.[0] ?? existing?.parentId,
    version: file.version ?? existing?.version,
    modifiedTime: file.modifiedTime ?? existing?.modifiedTime,
    createdTime: file.createdTime ?? existing?.createdTime,
    size: file.size !== undefined ? Number(file.size) || 0 : existing?.size,
    trashed: Boolean(file.trashed),
    sha256Checksum: file.sha256Checksum ?? existing?.sha256Checksum,
    appProperties: file.appProperties ? { ...file.appProperties } : existing?.appProperties,
    lastProcessedVersion: existing?.lastProcessedVersion,
    lastProcessedModifiedTime: existing?.lastProcessedModifiedTime,
  };
}

function compareByCreatedThenId(a: RemoteFileIndexEntry, b: RemoteFileIndexEntry): number {
  const ca = a.createdTime ?? "";
  const cb = b.createdTime ?? "";
  if (ca !== cb) return ca < cb ? -1 : 1;
  return a.fileId < b.fileId ? -1 : a.fileId > b.fileId ? 1 : 0;
}

function classifyRemoteEntry(
  entry: RemoteFileIndexEntry,
  layout: DriveLayout,
): ParsedRemoteDescriptor | null {
  const p = entry.appProperties ?? {};
  const parentId = entry.parentId;
  const tvType = p.tv_type;

  if (tvType === "epub" || parentId === layout.booksFolderId) {
    const hash = p.tv_hash ?? /__([0-9a-f]{64})\.epub$/i.exec(entry.name)?.[1];
    if (hash && validateHashHex(hash)) {
      return { kind: "epub", fileHash: hash };
    }
    return null;
  }

  if (tvType === "book_shard") {
    if (p.tv_book && validateBookId(p.tv_book) && p.tv_device && validateDeviceId(p.tv_device)) {
      return { kind: "book_shard", bookId: p.tv_book, deviceId: p.tv_device };
    }
  }
  if (tvType === "progress_shard") {
    if (p.tv_book && validateBookId(p.tv_book) && p.tv_device && validateDeviceId(p.tv_device)) {
      return { kind: "progress_shard", bookId: p.tv_book, deviceId: p.tv_device };
    }
  }
  if (tvType === "links_shard" && p.tv_device && validateDeviceId(p.tv_device)) {
    return { kind: "links_shard", deviceId: p.tv_device };
  }
  if (tvType === "stats_shard" && p.tv_device && validateDeviceId(p.tv_device)) {
    return { kind: "stats_shard", deviceId: p.tv_device };
  }
  if (tvType === "device_state" && p.tv_device && validateDeviceId(p.tv_device)) {
    return { kind: "device_state", deviceId: p.tv_device };
  }

  // Filename fallback if appProperties omitted in external copy
  if (parentId === layout.bookShardsFolderId) {
    const pm = /^(bk_[0-9a-f]{32})\.progress\.(dev_[0-9a-f-]{36})\.json$/.exec(entry.name);
    if (pm) return { kind: "progress_shard", bookId: pm[1], deviceId: pm[2] };
    const bm = /^(bk_[0-9a-f]{32})\.(dev_[0-9a-f-]{36})\.json$/.exec(entry.name);
    if (bm) return { kind: "book_shard", bookId: bm[1], deviceId: bm[2] };
  }
  if (parentId === layout.linksFolderId) {
    const lm = /^(dev_[0-9a-f-]{36})\.json$/.exec(entry.name);
    if (lm) return { kind: "links_shard", deviceId: lm[1] };
  }
  if (parentId === layout.statsFolderId) {
    const sm = /^(dev_[0-9a-f-]{36})\.json$/.exec(entry.name);
    if (sm) return { kind: "stats_shard", deviceId: sm[1] };
  }
  if (parentId === layout.devicesFolderId) {
    const dm = /^(dev_[0-9a-f-]{36})\.json$/.exec(entry.name);
    if (dm) return { kind: "device_state", deviceId: dm[1] };
  }
  return null;
}

function descriptorKey(desc: ParsedRemoteDescriptor): string {
  switch (desc.kind) {
    case "epub":
      return `epub:${desc.fileHash}`;
    case "book_shard":
      return `book:${desc.bookId}:${desc.deviceId}`;
    case "progress_shard":
      return `progress:${desc.bookId}:${desc.deviceId}`;
    case "links_shard":
      return `links:${desc.deviceId}`;
    case "stats_shard":
      return `stats:${desc.deviceId}`;
    case "device_state":
      return `device:${desc.deviceId}`;
  }
}

function shardRefFromDescriptor(desc: ParsedRemoteDescriptor): AuthoredShardRef | null {
  switch (desc.kind) {
    case "book_shard":
      return desc.bookId && desc.deviceId
        ? { kind: "book_shard", bookId: desc.bookId, deviceId: desc.deviceId }
        : null;
    case "progress_shard":
      return desc.bookId && desc.deviceId
        ? { kind: "progress_shard", bookId: desc.bookId, deviceId: desc.deviceId }
        : null;
    case "links_shard":
      return desc.deviceId ? { kind: "links_shard", deviceId: desc.deviceId } : null;
    case "stats_shard":
      return desc.deviceId ? { kind: "stats_shard", deviceId: desc.deviceId } : null;
    default:
      return null;
  }
}

function isSameProcessedVersion(entry: RemoteFileIndexEntry): boolean {
  if (entry.version && entry.lastProcessedVersion) {
    return entry.version === entry.lastProcessedVersion;
  }
  if (entry.modifiedTime && entry.lastProcessedModifiedTime) {
    return entry.modifiedTime === entry.lastProcessedModifiedTime;
  }
  return false;
}

function isInsideLayout(file: DriveFileMeta, layout: DriveLayout): boolean {
  const layoutIds = new Set([
    layout.rootFolderId,
    layout.booksFolderId,
    layout.dataFolderId,
    layout.devicesFolderId,
    layout.linksFolderId,
    layout.statsFolderId,
    layout.bookShardsFolderId,
  ]);
  return Boolean(file.parents?.some((p) => layoutIds.has(p)));
}

export class DriveSyncEngine {
  private readonly port: StoragePort;
  private readonly adapter: SyncFoundationAdapter;
  private readonly transport: DriveTransport;
  private readonly outbox: DriveOutboxStore;
  private readonly nowFn: () => number;
  private readonly appVersion: string;
  private readonly pollIntervalMs: number;
  private readonly focusMinIntervalMs: number;
  private readonly disableTimers: boolean;
  private readonly onRemoteDataMaterialized?: () => void | Promise<void>;

  private config: DriveSyncConfig = { ...DEFAULT_DRIVE_SYNC_CONFIG };
  private syncState: DriveSyncStateFile = emptyDriveSyncState();
  private auth: SyncAuthStatus = { connected: false };
  private globalState: SyncGlobalState = "disabled";
  private deviceId: DeviceId = "";
  private defaultDeviceName = "";
  private builtinInfo: BuiltinClientInfo = { configured: false, defaultDeviceName: "" };

  private activeTransfer?: SyncTransferProgress;
  private lastError?: { code: string; message: string; at: number };
  private bookStatuses: Record<BookId, BookSyncStatus> = {};
  private editionStatuses: Record<HashHex, EditionTransferState> = {};
  private materializedNotices: SyncNotice[] = [];
  private runtimeNotices: SyncNotice[] = [];

  private lastMaterialized?: {
    components: BookComponent[];
    mergedWorks: WorkMergeOutput[];
    mergedStats: ReadingStatsMerge;
    missingEditions: EditionDownloadCandidate[];
    globallyDeletedComponents: GloballyDeletedComponentInfo[];
    notices: SyncNotice[];
  };

  private priorityDownloads = new Set<HashHex>();
  private unsubMutations?: () => void;
  private statusListeners = new Set<(snapshot: SyncStatusSnapshot) => void>();

  private initialized = false;
  private started = false;
  private syncInFlight: Promise<void> | null = null;
  private resyncRequested = false;
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private pollTimer?: ReturnType<typeof setInterval>;
  private offlineRetryTimer?: ReturnType<typeof setTimeout>;
  private offlineBackoffAttempt = 0;
  private lastFocusSyncAt = 0;
  private lastDeviceHeartbeatAt = 0;

  constructor(options: DriveSyncEngineOptions) {
    this.port = options.port;
    this.adapter = options.adapter;
    this.transport = options.transport;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.appVersion = options.appVersion ?? "0.1.0";
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.focusMinIntervalMs = options.focusMinIntervalMs ?? DEFAULT_FOCUS_MIN_INTERVAL_MS;
    this.disableTimers = Boolean(options.disableTimers);
    this.onRemoteDataMaterialized = options.onRemoteDataMaterialized;
    this.outbox = new DriveOutboxStore(this.port, this.nowFn);
  }

  /* ================= Initialization & Config ================= */

  async init(): Promise<void> {
    if (this.initialized) return;
    const ready = await this.adapter.ensureV2Ready();
    this.deviceId = ready.deviceId;
    await this.loadConfig();
    await this.loadSyncState();
    await this.outbox.load();
    try {
      this.builtinInfo = await this.transport.builtinClientInfo();
      this.defaultDeviceName = this.builtinInfo.defaultDeviceName || "";
    } catch {
      this.builtinInfo = { configured: false, defaultDeviceName: "" };
    }
    this.refreshAuthFromTransportSafe();
    this.initialized = true;
    this.recomputeGlobalStateFromLocal();
    this.emitStatus();
  }

  private refreshAuthFromTransportSafe(): void {
    // Non-blocking best-effort check; callers needing fresh auth await checkAuthStatus().
    if (!this.config.enabled) {
      this.globalState = "disabled";
    }
  }

  async start(): Promise<void> {
    await this.init();
    if (this.started) return;
    this.started = true;

    this.unsubMutations = this.adapter.subscribeOwnMutations((event) => {
      void this.handleOwnMutation(event);
    });

    await this.checkAuthStatus();
    if (this.config.enabled && !this.config.pausedManual && this.auth.connected) {
      void this.syncNow({ reason: "startup" });
    }
    if (!this.disableTimers) {
      this.pollTimer = setInterval(() => {
        if (this.config.enabled && !this.config.pausedManual && this.auth.connected) {
          void this.syncNow({ reason: "poll" });
        }
      }, this.pollIntervalMs);
      const unref = (this.pollTimer as unknown as { unref?: () => void }).unref;
      if (typeof unref === "function") unref.call(this.pollTimer);
    }
  }

  stop(): void {
    this.started = false;
    this.unsubMutations?.();
    this.unsubMutations = undefined;
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.offlineRetryTimer !== undefined) {
      clearTimeout(this.offlineRetryTimer);
      this.offlineRetryTimer = undefined;
    }
  }

  /**
   * Graceful shutdown hook (bounded to <= 2.5s): pushes pending small JSON shards if online,
   * cancels active large EPUB transfers cleanly (resumable session URIs stay persisted).
   */
  async flushBeforeClose(timeoutMs = 2500): Promise<void> {
    if (!this.initialized || !this.config.enabled || this.config.pausedManual || !this.auth.connected) {
      return;
    }
    await this.transport.cancelTransfers().catch(() => {});
    const pendingShards = (await this.outbox.listReady(this.nowFn(), true)).filter(
      (i) => i.kind !== "epub_upload",
    );
    if (!pendingShards.length || !this.syncState.layout) return;

    const pushPromise = this.pushPendingShardsOnly(this.syncState.layout);
    await Promise.race([
      pushPromise.catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  async onWindowFocus(): Promise<void> {
    if (!this.initialized || !this.config.enabled || this.config.pausedManual || !this.auth.connected) {
      return;
    }
    const now = this.nowFn();
    if (now - this.lastFocusSyncAt < this.focusMinIntervalMs) return;
    this.lastFocusSyncAt = now;
    await this.syncNow({ reason: "focus" });
  }

  /* ================= Public Status & Settings API ================= */

  getConfig(): DriveSyncConfig {
    return { ...this.config, retiredDevices: [...this.config.retiredDevices] };
  }

  getBuiltinClientInfo(): BuiltinClientInfo {
    return { ...this.builtinInfo };
  }

  getKnownDevicesSnapshot(): {
    localDeviceId: DeviceId;
    knownDevices: Array<{
      deviceId: DeviceId;
      deviceName?: string;
      lastSyncedAt?: number;
      retired: boolean;
      isLocal: boolean;
    }>;
  } {
    const { knownDevices, retiredSet } = computeKnownDevices({
      localDeviceId: this.deviceId,
      remoteFiles: Object.values(this.syncState.remoteFiles),
      deviceStates: this.syncState.deviceStates,
      retiredDevices: this.config.retiredDevices,
    });
    return {
      localDeviceId: this.deviceId,
      knownDevices: knownDevices.map((devId) => {
        const st = this.syncState.deviceStates[devId];
        return {
          deviceId: devId,
          deviceName: st?.deviceName ?? (devId === this.deviceId ? (this.config.deviceName || this.defaultDeviceName || undefined) : undefined),
          lastSyncedAt: st?.lastSyncedAt,
          retired: retiredSet.has(devId),
          isLocal: devId === this.deviceId,
        };
      }),
    };
  }

  getSnapshot(): SyncStatusSnapshot {
    const dismissed = new Set(this.syncState.dismissedNoticeIds);
    const notices = [...this.runtimeNotices, ...this.materializedNotices].map((n) => ({
      ...n,
      dismissed: dismissed.has(n.id) || n.dismissed,
    }));
    return {
      state: this.globalState,
      auth: { ...this.auth },
      lastSyncedAt: this.syncState.lastSyncedAt,
      pendingOutboxCount: this.outbox.getPendingCount(),
      activeTransfer: this.activeTransfer ? { ...this.activeTransfer } : undefined,
      bookStatuses: { ...this.bookStatuses },
      editionStatuses: { ...this.editionStatuses },
      notices,
      lastError: this.lastError ? { ...this.lastError } : undefined,
    };
  }

  subscribeStatus(listener: (snapshot: SyncStatusSnapshot) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  async updateConfig(patch: Partial<DriveSyncConfig>): Promise<DriveSyncConfig> {
    await this.init();
    const prevEnabled = this.config.enabled;
    const prevPaused = this.config.pausedManual;
    this.config = {
      ...this.config,
      ...patch,
      schemaVersion: 1,
      autoDownloadMaxMb:
        patch.autoDownloadMaxMb !== undefined
          ? Math.max(0, Math.min(2048, Number(patch.autoDownloadMaxMb) || 0))
          : this.config.autoDownloadMaxMb,
      remoteEpubGraceDays:
        patch.remoteEpubGraceDays !== undefined
          ? Math.max(0, Math.min(365, Math.floor(Number(patch.remoteEpubGraceDays) || 0)))
          : this.config.remoteEpubGraceDays,
      retiredDevices:
        patch.retiredDevices !== undefined
          ? [...new Set(patch.retiredDevices.filter((d) => validateDeviceId(d) && d !== this.deviceId))].sort()
          : this.config.retiredDevices,
    };
    await this.saveConfig();
    this.recomputeGlobalStateFromLocal();
    this.emitStatus();
    if (
      this.config.enabled &&
      !this.config.pausedManual &&
      this.auth.connected &&
      (!prevEnabled || prevPaused)
    ) {
      void this.syncNow({ reason: "config_enabled" });
    }
    return this.getConfig();
  }

  async setDeviceRetired(deviceId: DeviceId, retired: boolean): Promise<void> {
    await this.init();
    if (!validateDeviceId(deviceId) || deviceId === this.deviceId) {
      throw new DriveSyncError("invalid_device", "无法停用当前正在使用的本机设备标识");
    }
    const next = new Set(this.config.retiredDevices);
    if (retired) next.add(deviceId);
    else next.delete(deviceId);
    await this.updateConfig({ retiredDevices: [...next] });
  }

  async dismissNotice(noticeId: string): Promise<void> {
    await this.init();
    if (!this.syncState.dismissedNoticeIds.includes(noticeId)) {
      this.syncState.dismissedNoticeIds.push(noticeId);
      await this.saveSyncState();
    }
    this.emitStatus();
  }

  async listPreSyncBackups(): Promise<Array<{ backupId: string; createdAt: number }>> {
    await this.init();
    if (this.adapter.listPreSyncBackups) {
      return this.adapter.listPreSyncBackups();
    }
    return [];
  }

  /**
   * Roll back local sync state to a `pre-sync` backup and pause automatic sync (`paused_manual`)
   * so user can verify local state before resuming sync (docs/google-drive-sync.md §4.8).
   */
  async rollbackToBackup(backupId: string): Promise<void> {
    await this.init();
    await this.transport.cancelTransfers().catch(() => {});
    await this.adapter.restoreBackup(backupId);
    await this.outbox.clearAll();
    this.config.pausedManual = true;
    await this.saveConfig();
    this.globalState = "paused_manual";
    this.lastError = undefined;
    this.lastMaterialized = await this.adapter.rematerializeLocalLibrary();
    this.recomputeBookAndEditionStatuses();
    this.emitStatus();
    if (this.onRemoteDataMaterialized) await this.onRemoteDataMaterialized();
  }

  /* ================= Authentication ================= */

  async checkAuthStatus(): Promise<SyncAuthStatus> {
    await this.init();
    try {
      this.auth = await this.transport.authStatus();
      if (this.auth.connected) {
        this.clearRuntimeNotice("auth_expired");
        if (this.globalState === "auth_expired") {
          this.recomputeGlobalStateFromLocal();
        }
      }
    } catch (err) {
      const parsed = parseDriveIpcError(err);
      if (parsed.code === "auth_expired") {
        this.auth = { connected: false };
        this.handleFatalSyncError(parsed);
      } else {
        // Offline check failure does not wipe connected status if we already have an accountId.
        if (this.syncState.accountId) {
          this.auth = { ...this.auth, connected: true, accountId: this.syncState.accountId };
        }
      }
    }
    this.recomputeGlobalStateFromLocal();
    this.emitStatus();
    return { ...this.auth };
  }

  async connectGoogleDrive(customClient?: CustomOAuthClientInput | null): Promise<SyncAuthStatus> {
    await this.init();
    const status = await this.transport.authStart(customClient ?? null);
    this.auth = status;
    this.clearRuntimeNotice("auth_expired");
    this.lastError = undefined;

    // Switching Google accounts resets remote index/token cache (local books/shards stay intact).
    if (status.accountId && this.syncState.accountId && this.syncState.accountId !== status.accountId) {
      this.syncState = emptyDriveSyncState();
      await this.outbox.clearAll();
    }
    this.syncState.accountId = status.accountId;
    await this.saveSyncState();

    this.config.enabled = true;
    this.config.pausedManual = false;
    if (customClient?.clientId) {
      this.config.customClientId = customClient.clientId.trim();
    }
    await this.saveConfig();
    this.recomputeGlobalStateFromLocal();
    this.emitStatus();

    // Immediately trigger bootstrap / first sync.
    await this.syncNow({ reason: "connected" });
    return { ...this.auth };
  }

  async cancelAuth(): Promise<void> {
    await this.transport.authCancel().catch(() => {});
  }

  async signOut(): Promise<void> {
    await this.init();
    await this.transport.cancelTransfers().catch(() => {});
    await this.transport.authSignOut();
    this.auth = { connected: false };
    this.config.enabled = false;
    this.config.pausedManual = false;
    await this.saveConfig();
    // Preserve all local books/annotations/stats; only reset remote index cache.
    this.syncState = emptyDriveSyncState();
    await this.saveSyncState();
    await this.outbox.clearAll();
    this.activeTransfer = undefined;
    this.lastError = undefined;
    this.runtimeNotices = [];
    this.globalState = "signed_out";
    this.recomputeBookAndEditionStatuses();
    this.emitStatus();
  }

  /* ================= Priority Downloads & Manual Recovery ================= */

  async requestPriorityDownload(bookIdOrFileHash: string): Promise<void> {
    await this.init();
    if (!this.auth.connected || !this.config.enabled) {
      throw new DriveSyncError("not_connected", "未连接 Google Drive，无法下载云端电子书");
    }
    let targetHash: HashHex | undefined;
    if (validateHashHex(bookIdOrFileHash)) {
      targetHash = bookIdOrFileHash;
    } else {
      const mat = this.lastMaterialized ?? (await this.adapter.rematerializeLocalLibrary());
      this.lastMaterialized = mat;
      const cand =
        mat.missingEditions.find((e) => e.canonicalBookId === bookIdOrFileHash && e.referencedByLatestProgress) ??
        mat.missingEditions.find((e) => e.canonicalBookId === bookIdOrFileHash || e.homeBookId === bookIdOrFileHash);
      targetHash = cand?.fileHash;
    }
    if (!targetHash) return;
    this.priorityDownloads.add(targetHash);
    this.editionStatuses[targetHash] = "downloading";
    this.emitStatus();
    await this.syncNow({ reason: "priority_download", forceIgnorePause: false });
  }

  async reuploadMissingCloudEpub(fileHash: HashHex): Promise<void> {
    await this.init();
    if (!validateHashHex(fileHash)) return;
    this.syncState.cloudMissingFileHashes = this.syncState.cloudMissingFileHashes.filter(
      (h) => h !== fileHash,
    );
    this.clearRuntimeNotice(`cloud_missing:${fileHash}`);
    await this.saveSyncState();
    await this.outbox.enqueueEpubUpload(fileHash);
    await this.syncNow({ reason: "reupload_missing" });
  }

  /* ================= Own Mutation -> Outbox ================= */

  private async handleOwnMutation(
    event:
      | { type: "authored_shard_written"; ref: AuthoredShardRef }
      | { type: "epub_installed"; fileHash: HashHex; bookId: BookId },
  ): Promise<void> {
    // Re-sync local deviceId in case user called resetDeviceId().
    const ready = await this.adapter.ensureV2Ready();
    if (ready.deviceId !== this.deviceId) {
      this.deviceId = ready.deviceId;
    }

    let delayMs = 3_000;
    if (event.type === "authored_shard_written") {
      await this.outbox.enqueueShard(event.ref);
      delayMs = debounceDelayMsForKind(event.ref.kind);
    } else {
      await this.outbox.enqueueEpubUpload(event.fileHash, event.bookId);
      delayMs = debounceDelayMsForKind("epub_upload");
    }

    this.recomputeBookAndEditionStatuses();
    this.emitStatus();

    if (
      !this.disableTimers &&
      this.config.enabled &&
      !this.config.pausedManual &&
      this.auth.connected &&
      this.globalState !== "auth_expired"
    ) {
      this.scheduleDebouncedSync(delayMs);
    }
  }

  private scheduleDebouncedSync(delayMs: number): void {
    if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.syncNow({ reason: "debounced_mutation" });
    }, delayMs);
    const unref = (this.debounceTimer as unknown as { unref?: () => void }).unref;
    if (typeof unref === "function") unref.call(this.debounceTimer);
  }

  /* ================= Core Sync Orchestration ================= */

  async syncNow(options: { reason?: string; forceIgnorePause?: boolean } = {}): Promise<void> {
    await this.init();
    if (!this.config.enabled) {
      this.globalState = this.auth.connected ? "disabled" : "signed_out";
      this.emitStatus();
      return;
    }
    if (this.config.pausedManual && !options.forceIgnorePause) {
      this.globalState = "paused_manual";
      this.emitStatus();
      return;
    }
    if (!this.auth.connected) {
      this.globalState = "signed_out";
      this.emitStatus();
      return;
    }

    if (this.syncInFlight) {
      this.resyncRequested = true;
      await this.syncInFlight;
      return;
    }

    const run = this.executeSyncPass(options.reason ?? "manual");
    this.syncInFlight = run;
    try {
      await run;
    } finally {
      this.syncInFlight = null;
      if (this.resyncRequested) {
        this.resyncRequested = false;
        if (this.config.enabled && !this.config.pausedManual && this.auth.connected) {
          void this.syncNow({ reason: "coalesced" });
        }
      }
    }
  }

  private async executeSyncPass(reason: string): Promise<void> {
    // Refresh deviceId in case resetDeviceId() happened before sync.
    const ready = await this.adapter.ensureV2Ready();
    if (ready.deviceId !== this.deviceId) {
      this.deviceId = ready.deviceId;
      // Enqueue newly authored shards for the new deviceId on next pass.
      this.syncState.lastUploadedDeviceStateDigest = undefined;
    }

    this.globalState = "syncing";
    this.lastError = undefined;
    this.emitStatus();

    try {
      const layout = this.syncState.layout ?? (await this.transport.ensureLayout());
      if (!this.syncState.layout) {
        this.syncState.layout = layout;
        await this.saveSyncState();
      }

      const isBootstrap = !this.syncState.fullIndexValid || !this.syncState.startPageToken;
      let pulledAnyRemote = false;

      if (isBootstrap) {
        pulledAnyRemote = await this.runBootstrapPull(layout);
      } else {
        pulledAnyRemote = await this.runIncrementalPull(layout);
      }

      // Materialize local library strictly from books/sync/ (never writes back to authored shards).
      this.lastMaterialized = await this.adapter.rematerializeLocalLibrary();
      this.materializedNotices = this.lastMaterialized.notices;
      if (pulledAnyRemote && this.onRemoteDataMaterialized) {
        await this.onRemoteDataMaterialized();
      }

      // Detect Drive-side manual deletion of active books (never write local delete tombstone!).
      this.reconcileCloudMissingNotices(layout);

      // Push own authored JSON shards.
      await this.pushPendingShardsOnly(layout);

      // Upload local EPUBs & download missing/priority cloud EPUBs.
      const downloadedAny = await this.processEpubTransfers(layout);
      if (downloadedAny) {
        this.lastMaterialized = await this.adapter.rematerializeLocalLibrary();
        this.materializedNotices = this.lastMaterialized.notices;
        if (this.onRemoteDataMaterialized) await this.onRemoteDataMaterialized();
      }

      // Upload/update our own device state file (`data/devices/<deviceId>.json`) with exact `observedDeletions`.
      await this.maybeUploadOwnDeviceState(layout, isBootstrap);

      // Conservative 30-day remote EPUB GC with mandatory Pre-Trash Fresh Remote Verification Gate.
      await this.runConservativeGc(layout);

      // Finalize success state.
      this.syncState.lastSyncedAt = this.nowFn();
      await this.saveSyncState();
      this.offlineBackoffAttempt = 0;
      this.clearRuntimeNotice("quota_exceeded");
      this.clearRuntimeNotice("disk_full");
      this.globalState = this.config.pausedManual ? "paused_manual" : "idle";
      this.recomputeBookAndEditionStatuses();
      this.emitStatus();
      void reason;
    } catch (err) {
      const parsed = parseDriveIpcError(err);
      this.handleFatalSyncError(parsed);
    } finally {
      this.activeTransfer = undefined;
      this.emitStatus();
    }
  }

  /* ================= Step 1: Bootstrap & Incremental Pull ================= */

  private async runBootstrapPull(layout: DriveLayout): Promise<boolean> {
    // Mandatory pre-sync v2 backup before first merge (docs/google-drive-sync.md §4.8).
    await this.adapter.createPreSyncBackup();

    // Capture startPageToken BEFORE listing so no concurrent change during bootstrap is missed (§4.1).
    const startPageToken = await this.transport.getStartPageToken();

    const folderIds = [
      layout.booksFolderId,
      layout.bookShardsFolderId,
      layout.linksFolderId,
      layout.statsFolderId,
      layout.devicesFolderId,
    ];

    const listedFiles: DriveFileMeta[] = [];
    for (const folderId of folderIds) {
      const q = `'${folderId}' in parents and trashed = false`;
      const files = await this.transport.listFiles(q);
      listedFiles.push(...files);
    }

    const nextIndex: Record<string, RemoteFileIndexEntry> = {};
    for (const f of listedFiles) {
      const existing = this.syncState.remoteFiles[f.id];
      nextIndex[f.id] = toIndexEntry(f, existing);
    }
    this.syncState.remoteFiles = nextIndex;

    const pulled = await this.pullAllUnprocessedRemoteFiles(layout, Object.values(nextIndex));

    // Enqueue all local own authored shards & local EPUBs for initial upload.
    const ownShards = await this.adapter.listOwnAuthoredShards();
    for (const ref of ownShards) {
      await this.outbox.enqueueShard(ref);
    }
    const localEditions = await this.adapter.listLocalUploadableEditions();
    const remoteHashes = this.getActiveRemoteEpubHashes(layout);
    for (const ed of localEditions) {
      if (!remoteHashes.has(ed.fileHash)) {
        await this.outbox.enqueueEpubUpload(ed.fileHash, ed.homeBookId);
      }
    }

    this.syncState.startPageToken = startPageToken;
    this.syncState.fullIndexValid = true;
    await this.saveSyncState();
    return pulled;
  }

  private async runIncrementalPull(layout: DriveLayout): Promise<boolean> {
    const token = this.syncState.startPageToken!;
    const res = await this.transport.listChanges(token);
    const changedEntries: RemoteFileIndexEntry[] = [];

    for (const change of res.changes) {
      const fileId = change.fileId ?? change.file?.id;
      if (!fileId) continue;

      if (change.removed || change.file?.trashed) {
        const existing = this.syncState.remoteFiles[fileId];
        if (existing) {
          existing.trashed = true;
          const desc = classifyRemoteEntry(existing, layout);
          if (desc?.kind === "epub" && desc.fileHash) {
            if (!this.syncState.cloudMissingFileHashes.includes(desc.fileHash)) {
              this.syncState.cloudMissingFileHashes.push(desc.fileHash);
            }
          }
          if (change.removed) {
            delete this.syncState.remoteFiles[fileId];
          }
        }
        continue;
      }

      if (change.file && (isInsideLayout(change.file, layout) || this.syncState.remoteFiles[fileId])) {
        const existing = this.syncState.remoteFiles[fileId];
        const updated = toIndexEntry(change.file, existing);
        this.syncState.remoteFiles[fileId] = updated;
        changedEntries.push(updated);
      }
    }

    const pulled = await this.pullAllUnprocessedRemoteFiles(layout, changedEntries);

    // Advance startPageToken ONLY AFTER pulled files are safely persisted locally.
    if (res.newStartPageToken) {
      this.syncState.startPageToken = res.newStartPageToken;
    }
    await this.saveSyncState();
    return pulled;
  }

  private async pullAllUnprocessedRemoteFiles(
    layout: DriveLayout,
    entries: RemoteFileIndexEntry[],
  ): Promise<boolean> {
    // Group active entries by logical descriptor key so duplicate files with the same logical name
    // are ordered deterministically by (createdTime, fileId): primary first, extras as __drv_<fileId8>.
    const groups = new Map<string, RemoteFileIndexEntry[]>();
    for (const entry of Object.values(this.syncState.remoteFiles)) {
      if (entry.trashed) continue;
      const desc = classifyRemoteEntry(entry, layout);
      if (!desc || desc.kind === "epub") continue;
      const key = descriptorKey(desc);
      const list = groups.get(key) ?? [];
      list.push(entry);
      groups.set(key, list);
    }
    for (const list of groups.values()) {
      list.sort(compareByCreatedThenId);
    }

    const targetIds = new Set(entries.map((e) => e.fileId));
    let pulledAny = false;

    for (const list of groups.values()) {
      for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        if (!targetIds.has(entry.fileId)) continue;
        if (isSameProcessedVersion(entry)) continue;

        const desc = classifyRemoteEntry(entry, layout);
        if (!desc) continue;

        if (desc.kind === "device_state" && desc.deviceId) {
          const text = await this.transport.readJson(entry.fileId);
          this.ingestDeviceStateJson(desc.deviceId, text);
          entry.lastProcessedVersion = entry.version;
          entry.lastProcessedModifiedTime = entry.modifiedTime;
          continue;
        }

        const ref = shardRefFromDescriptor(desc);
        if (!ref) continue;

        // Anti-loop & own-shard protection:
        // If remote shard belongs to our own deviceId:
        //  - If it's our own previously pushed version, skip (handled above by isSameProcessedVersion).
        //  - If it's an unknown version (e.g. cloned appDataDir or duplicate file), save as conflict copy
        //    `__drv_<fileId8>.json` so foundation merges it without ever overwriting our local authored file!
        const isDuplicate = i > 0;
        const isOwnDevice = ref.deviceId === this.deviceId;
        const rawJson = await this.transport.readJson(entry.fileId);

        if (isOwnDevice) {
          const localOwn = await this.adapter.readOwnAuthoredShard(ref);
          if (localOwn !== null && localOwn === rawJson) {
            entry.lastProcessedVersion = entry.version;
            entry.lastProcessedModifiedTime = entry.modifiedTime;
            continue;
          }
          // Write remote version as `__drv_<fileId8>.json` conflict copy (never overwrite local authored shard!).
          await this.adapter.writeRemoteShardToSyncRoot(ref, rawJson, entry.fileId.slice(0, 8));
        } else {
          await this.adapter.writeRemoteShardToSyncRoot(
            ref,
            rawJson,
            isDuplicate ? entry.fileId.slice(0, 8) : undefined,
          );
        }

        entry.lastProcessedVersion = entry.version;
        entry.lastProcessedModifiedTime = entry.modifiedTime;
        pulledAny = true;
      }
    }

    return pulledAny;
  }

  private ingestDeviceStateJson(deviceId: DeviceId, text: string): void {
    try {
      const parsed = JSON.parse(text) as Partial<DeviceSyncStateInfo>;
      if (!parsed || typeof parsed !== "object") return;
      const observed: Record<BookId, { memberBookIds: BookId[]; deleteStampDigest: HashHex; deletedHlc: { wall: number; counter: number } }> = {};
      if (parsed.observedDeletions && typeof parsed.observedDeletions === "object") {
        for (const [bookId, ack] of Object.entries(parsed.observedDeletions)) {
          if (
            ack &&
            Array.isArray(ack.memberBookIds) &&
            typeof ack.deleteStampDigest === "string" &&
            ack.deletedHlc
          ) {
            observed[bookId] = {
              memberBookIds: [...ack.memberBookIds].sort(),
              deleteStampDigest: ack.deleteStampDigest,
              deletedHlc: {
                wall: Number(ack.deletedHlc.wall) || 0,
                counter: Number(ack.deletedHlc.counter) || 0,
              },
            };
          }
        }
      }
      this.syncState.deviceStates[deviceId] = {
        schemaVersion: 2,
        kind: "drive-device-state",
        deviceId,
        deviceName: typeof parsed.deviceName === "string" ? parsed.deviceName : undefined,
        appVersion: typeof parsed.appVersion === "string" ? parsed.appVersion : undefined,
        lastSyncedAt: Number(parsed.lastSyncedAt) || 0,
        observedDeletions: observed,
      };
    } catch {
      // Ignore corrupt optional device state JSON; conservatively treated as unconfirmed in GC.
    }
  }

  /* ================= Step 3: Push Own Authored Shards ================= */

  private findPrimaryRemoteFileForShard(
    layout: DriveLayout,
    ref: AuthoredShardRef,
  ): RemoteFileIndexEntry | undefined {
    const targetKey = outboxKeyForShard(ref);
    const matches: RemoteFileIndexEntry[] = [];
    for (const entry of Object.values(this.syncState.remoteFiles)) {
      if (entry.trashed) continue;
      const desc = classifyRemoteEntry(entry, layout);
      if (!desc) continue;
      if (descriptorKey(desc) === targetKey) matches.push(entry);
    }
    matches.sort(compareByCreatedThenId);
    return matches[0];
  }

  private parentFolderForShard(layout: DriveLayout, ref: AuthoredShardRef): string {
    switch (ref.kind) {
      case "book_shard":
      case "progress_shard":
        return layout.bookShardsFolderId;
      case "links_shard":
        return layout.linksFolderId;
      case "stats_shard":
        return layout.statsFolderId;
    }
  }

  private async pushPendingShardsOnly(layout: DriveLayout): Promise<void> {
    const items = (await this.outbox.listReady(this.nowFn())).filter((i) => i.kind !== "epub_upload");
    for (const item of items) {
      const ref: AuthoredShardRef | null =
        item.kind === "book_shard" && item.bookId && item.deviceId
          ? { kind: "book_shard", bookId: item.bookId, deviceId: item.deviceId }
          : item.kind === "progress_shard" && item.bookId && item.deviceId
            ? { kind: "progress_shard", bookId: item.bookId, deviceId: item.deviceId }
            : item.kind === "links_shard" && item.deviceId
              ? { kind: "links_shard", deviceId: item.deviceId }
              : item.kind === "stats_shard" && item.deviceId
                ? { kind: "stats_shard", deviceId: item.deviceId }
                : null;
      if (!ref) {
        await this.outbox.ack(item.key, item.seq);
        continue;
      }

      // Only ever push shards authored by THIS deviceId (never foreign shards).
      if (ref.deviceId !== this.deviceId) {
        await this.outbox.ack(item.key, item.seq);
        continue;
      }

      const rawJson = await this.adapter.readOwnAuthoredShard(ref);
      if (rawJson === null) {
        await this.outbox.ack(item.key, item.seq);
        continue;
      }

      const existing = this.findPrimaryRemoteFileForShard(layout, ref);
      const uploaded = await this.transport.upsertJson({
        fileId: existing?.fileId ?? null,
        name: formatRemoteShardFileName(ref),
        parentId: this.parentFolderForShard(layout, ref),
        appProperties: appPropertiesForShard(ref),
        jsonText: rawJson,
      });

      const indexed = toIndexEntry(uploaded, existing);
      indexed.lastProcessedVersion = indexed.version;
      indexed.lastProcessedModifiedTime = indexed.modifiedTime;
      this.syncState.remoteFiles[indexed.fileId] = indexed;
      await this.outbox.ack(item.key, item.seq);
    }
    await this.saveSyncState();
  }

  /* ================= Step 4: EPUB Uploads & Downloads ================= */

  private findRemoteEpubByHash(
    layout: DriveLayout,
    fileHash: HashHex,
    includeTrashed = false,
  ): RemoteFileIndexEntry | undefined {
    const matches: RemoteFileIndexEntry[] = [];
    for (const entry of Object.values(this.syncState.remoteFiles)) {
      if (!includeTrashed && entry.trashed) continue;
      const desc = classifyRemoteEntry(entry, layout);
      if (desc?.kind === "epub" && desc.fileHash === fileHash) {
        matches.push(entry);
      }
    }
    matches.sort(compareByCreatedThenId);
    return matches[0];
  }

  private getActiveRemoteEpubHashes(layout: DriveLayout): Set<HashHex> {
    const set = new Set<HashHex>();
    for (const entry of Object.values(this.syncState.remoteFiles)) {
      if (entry.trashed) continue;
      const desc = classifyRemoteEntry(entry, layout);
      if (desc?.kind === "epub" && desc.fileHash) set.add(desc.fileHash);
    }
    return set;
  }

  private async processEpubTransfers(layout: DriveLayout): Promise<boolean> {
    // 4a. Check restored components whose remote EPUB is still in Drive Trash -> untrash to recover.
    const activeComponents = (this.lastMaterialized?.components ?? []).filter((c) => !c.deleted);
    for (const comp of activeComponents) {
      for (const fh of comp.fileHashes) {
        const activeRemote = this.findRemoteEpubByHash(layout, fh, false);
        if (activeRemote) continue;
        const trashedRemote = this.findRemoteEpubByHash(layout, fh, true);
        if (trashedRemote && trashedRemote.trashed) {
          try {
            const restored = await this.transport.untrashFile(trashedRemote.fileId);
            this.syncState.remoteFiles[restored.id] = toIndexEntry(restored, trashedRemote);
            this.syncState.cloudMissingFileHashes = this.syncState.cloudMissingFileHashes.filter(
              (h) => h !== fh,
            );
            this.clearRuntimeNotice(`cloud_missing:${fh}`);
          } catch {
            // If Drive already permanently purged Trash after 30 days, local copy upload will handle it if present.
          }
        }
      }
    }

    // 4b. Upload local EPUBs in Outbox (plus any local uploadable edition not yet on Drive, unless marked cloud-missing).
    const localEditions = await this.adapter.listLocalUploadableEditions();
    const localByHash = new Map(localEditions.map((e) => [e.fileHash, e]));
    const activeRemoteHashes = this.getActiveRemoteEpubHashes(layout);
    const cloudMissingSet = new Set(this.syncState.cloudMissingFileHashes);

    for (const ed of localEditions) {
      if (!activeRemoteHashes.has(ed.fileHash) && !cloudMissingSet.has(ed.fileHash)) {
        if (!this.outbox.hasPending(outboxKeyForEpub(ed.fileHash))) {
          await this.outbox.enqueueEpubUpload(ed.fileHash, ed.homeBookId);
        }
      }
    }

    const epubUploadItems = (await this.outbox.listReady(this.nowFn())).filter(
      (i) => i.kind === "epub_upload",
    );
    for (const item of epubUploadItems) {
      const fileHash = item.fileHash;
      if (!fileHash || !validateHashHex(fileHash)) {
        await this.outbox.ack(item.key, item.seq);
        continue;
      }

      // Dedupe: already exists on Drive?
      const existingRemote = this.findRemoteEpubByHash(layout, fileHash, false);
      if (existingRemote) {
        const ref: RemoteFileRef = {
          provider: "google-drive",
          fileId: existingRemote.fileId,
          revision: existingRemote.version,
          modifiedTime: parseIsoMillis(existingRemote.modifiedTime),
          lastSyncedAt: this.nowFn(),
        };
        await this.adapter.updateLocalEditionRemoteState(fileHash, "local", ref);
        delete this.syncState.uploadSessions[fileHash];
        await this.outbox.ack(item.key, item.seq);
        continue;
      }

      const localEd = localByHash.get(fileHash);
      if (!localEd) {
        // Local file removed or component deleted before upload.
        await this.outbox.ack(item.key, item.seq);
        continue;
      }

      const savedSession = this.syncState.uploadSessions[fileHash]?.uri ?? null;
      this.editionStatuses[fileHash] = "uploading";
      this.activeTransfer = {
        direction: "upload",
        bookId: localEd.canonicalBookId,
        fileHash,
        title: localEd.title,
        loadedBytes: 0,
        totalBytes: localEd.size,
      };
      this.emitStatus();

      const result = await this.transport.uploadEpub({
        fileHash,
        localPath: localEd.localPath,
        fileName: formatRemoteEpubFileName(localEd.title, fileHash),
        booksFolderId: layout.booksFolderId,
        resumeSessionUri: savedSession,
        onProgress: (ev) => {
          if (ev.sessionUri && this.syncState.uploadSessions[fileHash]?.uri !== ev.sessionUri) {
            this.syncState.uploadSessions[fileHash] = {
              uri: ev.sessionUri,
              createdAt: this.nowFn(),
            };
          }
          this.activeTransfer = {
            direction: "upload",
            bookId: localEd.canonicalBookId,
            fileHash,
            title: localEd.title,
            loadedBytes: ev.loadedBytes,
            totalBytes: ev.totalBytes,
          };
          this.emitStatus();
        },
      });

      const indexed = toIndexEntry(result.file);
      indexed.lastProcessedVersion = indexed.version;
      indexed.lastProcessedModifiedTime = indexed.modifiedTime;
      this.syncState.remoteFiles[indexed.fileId] = indexed;
      delete this.syncState.uploadSessions[fileHash];
      this.syncState.cloudMissingFileHashes = this.syncState.cloudMissingFileHashes.filter(
        (h) => h !== fileHash,
      );
      this.clearRuntimeNotice(`cloud_missing:${fileHash}`);

      const remoteRef: RemoteFileRef = {
        provider: "google-drive",
        fileId: result.file.id,
        revision: result.file.version,
        modifiedTime: parseIsoMillis(result.file.modifiedTime),
        lastSyncedAt: this.nowFn(),
      };
      await this.adapter.updateLocalEditionRemoteState(fileHash, "local", remoteRef);
      this.editionStatuses[fileHash] = "synced";
      this.activeTransfer = undefined;
      await this.outbox.ack(item.key, item.seq);
      await this.saveSyncState();
    }

    // 4c. Download missing cloud EPUBs (priority requests first, then auto-download <= autoDownloadMaxMb).
    const missing = (this.lastMaterialized?.missingEditions ?? []).slice();
    missing.sort((a, b) => {
      const pa = this.priorityDownloads.has(a.fileHash) ? 0 : 1;
      const pb = this.priorityDownloads.has(b.fileHash) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      if (a.referencedByLatestProgress !== b.referencedByLatestProgress) {
        return a.referencedByLatestProgress ? -1 : 1;
      }
      return a.size - b.size;
    });

    const maxAutoBytes = Math.max(0, this.config.autoDownloadMaxMb) * 1024 * 1024;
    let downloadedAny = false;

    for (const cand of missing) {
      const remoteEntry = this.findRemoteEpubByHash(layout, cand.fileHash, false);
      if (!remoteEntry) {
        // Remote EPUB not yet uploaded (or deleted on Drive).
        continue;
      }

      const isPriority = this.priorityDownloads.has(cand.fileHash);
      const size = remoteEntry.size || cand.size;
      const autoEligible =
        !cand.componentHasLocalEdition &&
        maxAutoBytes > 0 &&
        size <= maxAutoBytes;

      if (!isPriority && !autoEligible) {
        // Leave as cloud_only for on-demand click download.
        await this.adapter.updateLocalEditionRemoteState(cand.fileHash, "pending-download", {
          provider: "google-drive",
          fileId: remoteEntry.fileId,
          revision: remoteEntry.version,
          modifiedTime: parseIsoMillis(remoteEntry.modifiedTime),
        });
        this.editionStatuses[cand.fileHash] = "cloud_only";
        continue;
      }

      const tempPartPath = joinLogical(this.port.root, `${DRIVE_SYNC_TMP_REL}/${cand.fileHash}.epub.part`);
      this.editionStatuses[cand.fileHash] = "downloading";
      this.activeTransfer = {
        direction: "download",
        bookId: cand.canonicalBookId,
        fileHash: cand.fileHash,
        title: cand.title,
        loadedBytes: 0,
        totalBytes: size,
      };
      this.emitStatus();

      const dl = await this.transport.downloadEpub({
        fileHash: cand.fileHash,
        driveFileId: remoteEntry.fileId,
        tempPartPath,
        expectedSize: size,
        onProgress: (ev) => {
          this.activeTransfer = {
            direction: "download",
            bookId: cand.canonicalBookId,
            fileHash: cand.fileHash,
            title: cand.title,
            loadedBytes: ev.loadedBytes,
            totalBytes: ev.totalBytes,
          };
          this.emitStatus();
        },
      });

      const remoteRef: RemoteFileRef = {
        provider: "google-drive",
        fileId: remoteEntry.fileId,
        revision: remoteEntry.version,
        modifiedTime: parseIsoMillis(remoteEntry.modifiedTime),
        lastSyncedAt: this.nowFn(),
      };
      await this.adapter.installVerifiedDownloadedEdition(cand.fileHash, dl.tempPath, remoteRef, dl.size);
      this.priorityDownloads.delete(cand.fileHash);
      this.editionStatuses[cand.fileHash] = "synced";
      this.activeTransfer = undefined;
      downloadedAny = true;
    }

    return downloadedAny;
  }

  /* ================= Step 5: Device State Upload ================= */

  private async maybeUploadOwnDeviceState(layout: DriveLayout, force: boolean): Promise<void> {
    const deleted = this.lastMaterialized?.globallyDeletedComponents ?? [];
    const observedDeletions = buildLocalObservedDeletions(deleted);
    const digest = sha256HexSync(canonicalJson({
      deviceId: this.deviceId,
      deviceName: this.config.deviceName || this.defaultDeviceName || "",
      observedDeletions,
    }));
    const now = this.nowFn();
    const shouldUpload =
      force ||
      this.syncState.lastUploadedDeviceStateDigest !== digest ||
      now - this.lastDeviceHeartbeatAt >= DEVICE_HEARTBEAT_INTERVAL_MS;

    const info: DeviceSyncStateInfo = {
      schemaVersion: 2,
      kind: "drive-device-state",
      deviceId: this.deviceId,
      deviceName: this.config.deviceName || this.defaultDeviceName || undefined,
      appVersion: this.appVersion,
      lastSyncedAt: now,
      observedDeletions,
    };

    if (!shouldUpload) {
      this.syncState.deviceStates[this.deviceId] = info;
      return;
    }

    const existing = this.findPrimaryRemoteDeviceStateFile(layout, this.deviceId);
    const uploaded = await this.transport.upsertJson({
      fileId: existing?.fileId ?? null,
      name: `${this.deviceId}.json`,
      parentId: layout.devicesFolderId,
      appProperties: {
        tv_type: "device_state",
        tv_device: this.deviceId,
        tv_schema: String(SCHEMA_VERSION),
      },
      jsonText: JSON.stringify(info, null, 2),
    });

    const indexed = toIndexEntry(uploaded, existing);
    indexed.lastProcessedVersion = indexed.version;
    indexed.lastProcessedModifiedTime = indexed.modifiedTime;
    this.syncState.remoteFiles[indexed.fileId] = indexed;
    this.syncState.deviceStates[this.deviceId] = info;
    this.syncState.lastUploadedDeviceStateDigest = digest;
    this.lastDeviceHeartbeatAt = now;
  }

  private findPrimaryRemoteDeviceStateFile(
    layout: DriveLayout,
    deviceId: DeviceId,
  ): RemoteFileIndexEntry | undefined {
    const matches: RemoteFileIndexEntry[] = [];
    for (const entry of Object.values(this.syncState.remoteFiles)) {
      if (entry.trashed) continue;
      const desc = classifyRemoteEntry(entry, layout);
      if (desc?.kind === "device_state" && desc.deviceId === deviceId) {
        matches.push(entry);
      }
    }
    matches.sort(compareByCreatedThenId);
    return matches[0];
  }

  /* ================= Step 6: Conservative 30-Day GC + Live Fresh Gate (§4.6.4) ================= */

  private async runConservativeGc(layout: DriveLayout): Promise<void> {
    if (!this.syncState.fullIndexValid) return;
    const candidates = this.lastMaterialized?.globallyDeletedComponents ?? [];
    if (!candidates.length) return;

    const now = this.nowFn();
    const { activeKnownDevices } = computeKnownDevices({
      localDeviceId: this.deviceId,
      remoteFiles: Object.values(this.syncState.remoteFiles),
      deviceStates: this.syncState.deviceStates,
      retiredDevices: this.config.retiredDevices,
    });

    // Pre-filter locally before issuing live fresh verification queries.
    const preEligible = candidates.filter((comp) => {
      const check = evaluateComponentGcEligibility({
        component: comp,
        fullIndexValid: this.syncState.fullIndexValid,
        activeKnownDevices,
        deviceStates: this.syncState.deviceStates,
        now,
        gracePeriodDays: this.config.remoteEpubGraceDays,
      });
      if (!check.eligible) return false;
      return check.fileHashesToTrash.some((fh) => Boolean(this.findRemoteEpubByHash(layout, fh, false)));
    });
    if (!preEligible.length) return;

    // Mandatory Pre-Trash Fresh Remote Verification Gate (§4.6.4 step 5):
    // Re-read LIVE remote shards, links, and device states right before calling trashFile.
    const liveBookShardFiles = await this.transport.listFiles(
      `'${layout.bookShardsFolderId}' in parents and trashed = false`,
    );
    const liveLinkFiles = await this.transport.listFiles(
      `'${layout.linksFolderId}' in parents and trashed = false`,
    );
    const liveStatsFiles = await this.transport.listFiles(
      `'${layout.statsFolderId}' in parents and trashed = false`,
    );
    const liveDeviceFiles = await this.transport.listFiles(
      `'${layout.devicesFolderId}' in parents and trashed = false`,
    );

    const liveIndexEntries: RemoteFileIndexEntry[] = [
      ...liveBookShardFiles,
      ...liveLinkFiles,
      ...liveStatsFiles,
      ...liveDeviceFiles,
    ].map((f) => toIndexEntry(f));

    // Read fresh device states
    const liveDeviceStates: Record<DeviceId, DeviceSyncStateInfo> = {};
    for (const f of liveDeviceFiles) {
      const entry = toIndexEntry(f);
      const desc = classifyRemoteEntry(entry, layout);
      if (desc?.kind !== "device_state" || !desc.deviceId) continue;
      try {
        const text = await this.transport.readJson(f.id);
        const parsed = JSON.parse(text) as Partial<DeviceSyncStateInfo>;
        if (parsed && typeof parsed === "object" && parsed.observedDeletions) {
          liveDeviceStates[desc.deviceId] = {
            schemaVersion: 2,
            kind: "drive-device-state",
            deviceId: desc.deviceId,
            deviceName: parsed.deviceName,
            appVersion: parsed.appVersion,
            lastSyncedAt: Number(parsed.lastSyncedAt) || 0,
            observedDeletions: parsed.observedDeletions,
          };
        }
      } catch {
        // Unreadable device state stays unconfirmed -> blocks GC conservatively.
      }
    }

    // Read all live links & live book shards so component expansion or restore stamps in-flight are ALWAYS caught!
    const liveLinks: ManualWorkLink[] = [];
    for (const f of liveLinkFiles) {
      try {
        const parsed = JSON.parse(await this.transport.readJson(f.id));
        const n = normalizeLinksShard(parsed);
        if (n) {
          for (const l of n.links) {
            if (l && l.kind === "confirmed-same-work" && !l.deleted) liveLinks.push(l);
          }
        }
      } catch {
        // Conservative: fail closed if links cannot be verified
        return;
      }
    }

    const liveBookShards: DeviceBookShard[] = [];
    for (const f of liveBookShardFiles) {
      const entry = toIndexEntry(f);
      const desc = classifyRemoteEntry(entry, layout);
      if (desc?.kind !== "book_shard") continue;
      try {
        const parsed = JSON.parse(await this.transport.readJson(f.id));
        const n = normalizeShard(parsed);
        if (n) liveBookShards.push(n);
      } catch {
        // Conservative: if any live book shard cannot be parsed, abort GC for this cycle.
        return;
      }
    }

    const liveComponents = resolveBookComponents(liveBookShards, liveLinks);
    const liveDeletedInfos = analyzeDeletedComponents({
      components: liveComponents,
      bookShards: liveBookShards,
    });
    const liveDeletedByCanonical = new Map(liveDeletedInfos.map((d) => [d.canonicalBookId, d]));

    const { activeKnownDevices: liveActiveDevices } = computeKnownDevices({
      localDeviceId: this.deviceId,
      remoteFiles: liveIndexEntries,
      deviceStates: liveDeviceStates,
      retiredDevices: this.config.retiredDevices,
    });

    for (const comp of preEligible) {
      const freshComp = liveDeletedByCanonical.get(comp.canonicalBookId);
      if (!freshComp) continue; // Component was restored or merged into an active component!

      const liveCheck = evaluateComponentGcEligibility({
        component: freshComp,
        fullIndexValid: this.syncState.fullIndexValid,
        activeKnownDevices: liveActiveDevices,
        deviceStates: liveDeviceStates,
        now: this.nowFn(),
        gracePeriodDays: this.config.remoteEpubGraceDays,
      });
      if (!liveCheck.eligible) continue;

      for (const fh of liveCheck.fileHashesToTrash) {
        const remoteEpub = this.findRemoteEpubByHash(layout, fh, false);
        if (!remoteEpub) continue;
        // Soft trash ONLY (never permanent delete; never trash shard JSONs!).
        const trashed = await this.transport.trashFile(remoteEpub.fileId);
        this.syncState.remoteFiles[trashed.id] = toIndexEntry(trashed, remoteEpub);
      }
    }
  }

  /* ================= Notices, Status & Error Recovery ================= */

  private reconcileCloudMissingNotices(layout: DriveLayout): void {
    const activeHashes = new Set<HashHex>();
    for (const comp of this.lastMaterialized?.components ?? []) {
      if (comp.deleted) continue;
      for (const fh of comp.fileHashes) activeHashes.add(fh);
    }

    const validMissing: HashHex[] = [];
    for (const fh of this.syncState.cloudMissingFileHashes) {
      if (!activeHashes.has(fh)) {
        this.clearRuntimeNotice(`cloud_missing:${fh}`);
        continue;
      }
      if (this.findRemoteEpubByHash(layout, fh, false)) {
        this.clearRuntimeNotice(`cloud_missing:${fh}`);
        continue;
      }
      validMissing.push(fh);
      this.upsertRuntimeNotice({
        id: `cloud_missing:${fh}`,
        level: "warning",
        kind: "cloud_file_missing",
        fileHash: fh,
        message: `检测到云端 EPUB 文件（${fh.slice(0, 8)}）在 Google Drive 中被手动删除，本地书籍与批注已保留，可在同步设置中重新上传`,
        createdAt: this.nowFn(),
      });
    }
    this.syncState.cloudMissingFileHashes = validMissing;
  }

  private handleFatalSyncError(err: DriveSyncError): void {
    const now = this.nowFn();
    this.lastError = { code: err.code, message: err.message, at: now };

    if (err.code === "auth_expired") {
      this.auth = { connected: false };
      this.globalState = "auth_expired";
      this.upsertRuntimeNotice({
        id: "auth_expired",
        level: "error",
        kind: "auth_expired",
        message: err.message || "Google 授权已过期或被撤销，请重新登录 Google 账号（本地书籍与笔记不受影响）",
        createdAt: now,
      });
    } else if (err.code === "quota_exceeded") {
      this.globalState = "quota_exceeded";
      this.upsertRuntimeNotice({
        id: "quota_exceeded",
        level: "error",
        kind: "quota_exceeded",
        message: err.message || "Google Drive 存储空间已满，已暂停同步",
        createdAt: now,
      });
    } else if (err.code === "disk_full") {
      this.globalState = "disk_full";
      this.upsertRuntimeNotice({
        id: "disk_full",
        level: "error",
        kind: "disk_full",
        message: err.message || "本机磁盘可用空间不足，已暂停云端电子书下载",
        createdAt: now,
      });
    } else if (err.code === "schema_too_new") {
      this.globalState = "error";
      this.upsertRuntimeNotice({
        id: "schema_too_new",
        level: "error",
        kind: "schema_too_new",
        message: err.message,
        createdAt: now,
      });
    } else if (err.code === "network_error" || err.code === "rate_limited") {
      this.globalState = "paused_offline";
      if (!this.disableTimers) {
        this.offlineBackoffAttempt += 1;
        const delay = Math.min(
          MAX_OFFLINE_BACKOFF_MS,
          30_000 * Math.pow(2, Math.min(this.offlineBackoffAttempt - 1, 5)),
        );
        if (this.offlineRetryTimer !== undefined) clearTimeout(this.offlineRetryTimer);
        this.offlineRetryTimer = setTimeout(() => {
          this.offlineRetryTimer = undefined;
          if (this.config.enabled && !this.config.pausedManual && this.auth.connected) {
            void this.syncNow({ reason: "offline_retry" });
          }
        }, delay);
        const unref = (this.offlineRetryTimer as unknown as { unref?: () => void }).unref;
        if (typeof unref === "function") unref.call(this.offlineRetryTimer);
      }
    } else if (err.code === "cancelled") {
      this.recomputeGlobalStateFromLocal();
    } else {
      this.globalState = "error";
    }
    this.emitStatus();
  }

  private upsertRuntimeNotice(notice: SyncNotice): void {
    const idx = this.runtimeNotices.findIndex((n) => n.id === notice.id);
    if (idx === -1) this.runtimeNotices.push(notice);
    else this.runtimeNotices[idx] = notice;
  }

  private clearRuntimeNotice(id: string): void {
    this.runtimeNotices = this.runtimeNotices.filter((n) => n.id !== id);
  }

  private recomputeGlobalStateFromLocal(): void {
    if (!this.auth.connected) {
      this.globalState = this.globalState === "auth_expired" ? "auth_expired" : "signed_out";
      return;
    }
    if (!this.config.enabled) {
      this.globalState = "disabled";
      return;
    }
    if (this.config.pausedManual) {
      this.globalState = "paused_manual";
      return;
    }
    if (this.globalState === "disabled" || this.globalState === "signed_out" || this.globalState === "paused_manual") {
      this.globalState = "idle";
    }
  }

  private recomputeBookAndEditionStatuses(): void {
    const layout = this.syncState.layout;
    const remoteEpubHashes = layout ? this.getActiveRemoteEpubHashes(layout) : new Set<HashHex>();
    const missingByHash = new Map(
      (this.lastMaterialized?.missingEditions ?? []).map((e) => [e.fileHash, e]),
    );
    const nextEditions: Record<HashHex, EditionTransferState> = {};
    const nextBooks: Record<BookId, BookSyncStatus> = {};

    for (const comp of this.lastMaterialized?.components ?? []) {
      if (comp.deleted) continue;
      let hasLocal = false;
      let hasSynced = false;
      let hasUploading = false;
      let hasDownloading = false;
      let hasPendingUpload = false;
      let hasCloudOnly = false;

      for (const fh of comp.fileHashes) {
        const isMissingLocally = missingByHash.has(fh);
        const onRemote = remoteEpubHashes.has(fh);
        const isActiveUpload = this.activeTransfer?.direction === "upload" && this.activeTransfer.fileHash === fh;
        const isActiveDownload = this.activeTransfer?.direction === "download" && this.activeTransfer.fileHash === fh;
        const pendingUpload = this.outbox.hasPending(outboxKeyForEpub(fh));

        let edState: EditionTransferState;
        if (isActiveUpload) {
          edState = "uploading";
          hasUploading = true;
          hasLocal = true;
        } else if (isActiveDownload) {
          edState = "downloading";
          hasDownloading = true;
        } else if (!isMissingLocally && onRemote) {
          edState = "synced";
          hasLocal = true;
          hasSynced = true;
        } else if (!isMissingLocally && !onRemote) {
          edState = "local_only";
          hasLocal = true;
          if (pendingUpload) hasPendingUpload = true;
        } else if (isMissingLocally && onRemote) {
          edState = "cloud_only";
          hasCloudOnly = true;
        } else {
          edState = "error";
        }
        nextEditions[fh] = edState;
      }

      const pendingShard = comp.memberBookIds.some(
        (m) =>
          this.outbox.hasPending(`book:${m}:${this.deviceId}`) ||
          this.outbox.hasPending(`progress:${m}:${this.deviceId}`),
      );

      if (hasUploading) nextBooks[comp.canonicalBookId] = "uploading";
      else if (hasDownloading) nextBooks[comp.canonicalBookId] = "downloading";
      else if (hasPendingUpload || pendingShard) nextBooks[comp.canonicalBookId] = "pending_upload";
      else if (!hasLocal && hasCloudOnly) nextBooks[comp.canonicalBookId] = "cloud_only";
      else if (hasSynced) nextBooks[comp.canonicalBookId] = "synced";
      else nextBooks[comp.canonicalBookId] = "local_only";
    }

    this.editionStatuses = nextEditions;
    this.bookStatuses = nextBooks;
  }

  private emitStatus(): void {
    const snap = this.getSnapshot();
    for (const listener of [...this.statusListeners]) {
      try {
        listener(snap);
      } catch { /* ignore listener errors */ }
    }
  }

  /* ================= Local Persistence ================= */

  private async loadConfig(): Promise<void> {
    try {
      const text = await this.port.readText(joinLogical(this.port.root, DRIVE_SYNC_CONFIG_REL));
      if (!text) return;
      const parsed = JSON.parse(text) as Partial<DriveSyncConfig>;
      if (parsed && typeof parsed === "object") {
        this.config = {
          ...DEFAULT_DRIVE_SYNC_CONFIG,
          ...parsed,
          schemaVersion: 1,
          retiredDevices: Array.isArray(parsed.retiredDevices)
            ? parsed.retiredDevices.filter((d): d is string => typeof d === "string" && validateDeviceId(d))
            : [],
        };
      }
    } catch {
      this.config = { ...DEFAULT_DRIVE_SYNC_CONFIG };
    }
  }

  private async saveConfig(): Promise<void> {
    const p = joinLogical(this.port.root, DRIVE_SYNC_CONFIG_REL);
    await this.port.mkdir(p.slice(0, p.lastIndexOf("/")));
    await this.port.writeTextAtomic(p, JSON.stringify(this.config, null, 2));
  }

  private async loadSyncState(): Promise<void> {
    try {
      const text = await this.port.readText(joinLogical(this.port.root, DRIVE_SYNC_STATE_REL));
      if (!text) return;
      const parsed = JSON.parse(text) as Partial<DriveSyncStateFile>;
      if (parsed && typeof parsed === "object" && parsed.schemaVersion === 1) {
        this.syncState = {
          ...emptyDriveSyncState(),
          ...parsed,
          remoteFiles: parsed.remoteFiles ?? {},
          deviceStates: parsed.deviceStates ?? {},
          uploadSessions: parsed.uploadSessions ?? {},
          cloudMissingFileHashes: Array.isArray(parsed.cloudMissingFileHashes)
            ? parsed.cloudMissingFileHashes
            : [],
          dismissedNoticeIds: Array.isArray(parsed.dismissedNoticeIds)
            ? parsed.dismissedNoticeIds
            : [],
        };
      }
    } catch {
      this.syncState = emptyDriveSyncState();
    }
  }

  private async saveSyncState(): Promise<void> {
    const p = joinLogical(this.port.root, DRIVE_SYNC_STATE_REL);
    await this.port.mkdir(p.slice(0, p.lastIndexOf("/")));
    await this.port.writeTextAtomic(p, JSON.stringify(this.syncState, null, 2));
  }
}
