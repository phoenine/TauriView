/**
 * Shared types for Google Drive EPUB sync (aligned with docs/google-drive-sync.md & sync-foundation.md@aa7c0ff).
 * Pure types/helpers: zero platform imports or DOM dependencies.
 */
import type {
  BookComponent,
  BookId,
  DeviceId,
  HashHex,
  HybridClock,
  LocalEditionState,
  ReadingStatsMerge,
  RemoteFileRef,
  WorkMergeOutput,
} from "../sync/schema";

export type EditionAvailability = LocalEditionState["availability"];

export type SyncGlobalState =
  | "disabled"
  | "signed_out"
  | "idle"
  | "syncing"
  | "paused_offline"
  | "paused_manual"
  | "auth_expired"
  | "quota_exceeded"
  | "disk_full"
  | "error";

export type BookSyncStatus =
  | "synced"
  | "local_only"
  | "cloud_only"
  | "uploading"
  | "downloading"
  | "pending_upload"
  | "error";

export type EditionTransferState =
  | "synced"
  | "local_only"
  | "cloud_only"
  | "uploading"
  | "downloading"
  | "error";

export interface SyncAuthStatus {
  connected: boolean;
  accountId?: string;
  email?: string;
  displayName?: string;
  quotaUsageBytes?: number;
  quotaLimitBytes?: number;
}

export interface SyncTransferProgress {
  direction: "upload" | "download";
  bookId: BookId;
  fileHash: HashHex;
  title: string;
  loadedBytes: number;
  totalBytes: number;
}

export interface ObservedDeletionAck {
  memberBookIds: BookId[];
  deleteStampDigest: HashHex;
  deletedHlc: HybridClock;
}

export interface DeviceSyncStateInfo {
  schemaVersion?: 2;
  kind?: "drive-device-state";
  deviceId: DeviceId;
  deviceName?: string;
  appVersion?: string;
  /** Display-only timestamp in settings UI; NEVER used in §4.6.4 GC convergence decisions. */
  lastSyncedAt: number;
  /** Exact causal acknowledgement map for globally deleted components, keyed by canonicalBookId. */
  observedDeletions: Record<BookId, ObservedDeletionAck>;
}

export type SyncNoticeKind =
  | "conflict_note_diverged"
  | "conflict_delete_vs_edit"
  | "pending_relocation"
  | "strong_hint_same_book"
  | "cloud_file_missing"
  | "auth_expired"
  | "quota_exceeded"
  | "disk_full"
  | "schema_too_new";

export interface SyncNotice {
  id: string;
  level: "info" | "warning" | "error";
  kind: SyncNoticeKind;
  bookId?: BookId;
  fileHash?: HashHex;
  message: string;
  createdAt: number;
  dismissed?: boolean;
}

export interface SyncStatusSnapshot {
  state: SyncGlobalState;
  auth: SyncAuthStatus;
  lastSyncedAt?: number;
  pendingOutboxCount: number;
  activeTransfer?: SyncTransferProgress;
  /** key = canonicalBookId */
  bookStatuses: Record<BookId, BookSyncStatus>;
  /** key = edition fileHash */
  editionStatuses: Record<HashHex, EditionTransferState>;
  notices: SyncNotice[];
  lastError?: { code: string; message: string; at: number };
}

export type AuthoredShardRef =
  | { kind: "book_shard"; bookId: BookId; deviceId: DeviceId }
  | { kind: "progress_shard"; bookId: BookId; deviceId: DeviceId }
  | { kind: "links_shard"; deviceId: DeviceId }
  | { kind: "stats_shard"; deviceId: DeviceId };

export interface EditionDownloadCandidate {
  canonicalBookId: BookId;
  homeBookId: BookId;
  fileHash: HashHex;
  size: number;
  title: string;
  /** Whether this component already has another local edition on this device. */
  componentHasLocalEdition: boolean;
  /** Whether referenced by local or latest reading progress (prioritize). */
  referencedByLatestProgress: boolean;
}

export interface GloballyDeletedComponentInfo {
  canonicalBookId: BookId;
  memberBookIds: BookId[];
  componentDeleted: true;
  allMembersDeleted: boolean;
  deleteStampDigest: HashHex;
  deletedHlc: HybridClock;
  deletedAt: number;
  directDeletingDevices: DeviceId[];
  hasNewerRestoreStamp: boolean;
  unreferencedFileHashes: HashHex[];
}

export interface SyncFoundationAdapter {
  ensureV2Ready(): Promise<{ ready: boolean; deviceId: DeviceId }>;
  listOwnAuthoredShards(): Promise<AuthoredShardRef[]>;
  readOwnAuthoredShard(ref: AuthoredShardRef): Promise<string | null>;
  listLocalUploadableEditions(): Promise<Array<{
    canonicalBookId: BookId;
    homeBookId: BookId;
    fileHash: HashHex;
    size: number;
    title: string;
    localPath: string;
  }>>;
  writeRemoteShardToSyncRoot(
    ref: AuthoredShardRef,
    rawJson: string,
    conflictSuffix?: string,
  ): Promise<void>;
  rematerializeLocalLibrary(): Promise<{
    components: BookComponent[];
    mergedWorks: WorkMergeOutput[];
    mergedStats: ReadingStatsMerge;
    missingEditions: EditionDownloadCandidate[];
    globallyDeletedComponents: GloballyDeletedComponentInfo[];
    notices: SyncNotice[];
  }>;
  updateLocalEditionRemoteState(
    fileHash: HashHex,
    availability: EditionAvailability,
    remote?: RemoteFileRef,
  ): Promise<void>;
  installVerifiedDownloadedEdition(
    fileHash: HashHex,
    verifiedTempPath: string,
    remote: RemoteFileRef,
    size?: number,
  ): Promise<void>;
  subscribeOwnMutations(listener: (event:
    | { type: "authored_shard_written"; ref: AuthoredShardRef }
    | { type: "epub_installed"; fileHash: HashHex; bookId: BookId }
  ) => void): () => void;
  createPreSyncBackup(): Promise<{ backupId: string; path: string }>;
  restoreBackup(backupId: string): Promise<void>;
  listPreSyncBackups?(): Promise<Array<{ backupId: string; createdAt: number }>>;
  /** Enumerate all deviceIds appearing in any locally persisted shard under books/sync/{books,links,stats}/. */
  listLocalShardDeviceIds?(): Promise<DeviceId[]>;
}

/* ================= Transport & Rust IPC DTOs ================= */

export interface BuiltinClientInfo {
  configured: boolean;
  defaultDeviceName: string;
}

export interface CustomOAuthClientInput {
  clientId: string;
  clientSecret?: string;
}

export interface DriveFileMeta {
  id: string;
  name: string;
  mimeType?: string;
  parents?: string[];
  trashed?: boolean;
  version?: string;
  modifiedTime?: string;
  createdTime?: string;
  size?: string;
  sha256Checksum?: string;
  appProperties?: Record<string, string>;
}

export interface DriveLayout {
  rootFolderId: string;
  booksFolderId: string;
  dataFolderId: string;
  devicesFolderId: string;
  linksFolderId: string;
  statsFolderId: string;
  bookShardsFolderId: string;
}

export interface DriveChangeItem {
  fileId?: string;
  removed?: boolean;
  file?: DriveFileMeta;
}

export interface DriveChangesResponse {
  changes: DriveChangeItem[];
  newStartPageToken: string;
}

export interface DriveTransferProgress {
  direction: "upload" | "download";
  fileHash: HashHex;
  loadedBytes: number;
  totalBytes: number;
  sessionUri?: string;
}

export interface DriveUploadResult {
  file: DriveFileMeta;
  sha256: HashHex;
  size: number;
  remoteChecksumVerified: boolean;
}

export interface DriveDownloadResult {
  tempPath: string;
  sha256: HashHex;
  size: number;
}

export interface DriveTransport {
  builtinClientInfo(): Promise<BuiltinClientInfo>;
  authStart(customClient?: CustomOAuthClientInput | null): Promise<SyncAuthStatus>;
  authCancel(): Promise<void>;
  authStatus(): Promise<SyncAuthStatus>;
  authSignOut(): Promise<void>;
  ensureLayout(): Promise<DriveLayout>;
  getStartPageToken(): Promise<string>;
  listChanges(pageToken: string): Promise<DriveChangesResponse>;
  listFiles(query: string): Promise<DriveFileMeta[]>;
  readJson(fileId: string): Promise<string>;
  upsertJson(params: {
    fileId?: string | null;
    name: string;
    parentId: string;
    appProperties: Record<string, string>;
    jsonText: string;
  }): Promise<DriveFileMeta>;
  trashFile(fileId: string): Promise<DriveFileMeta>;
  untrashFile(fileId: string): Promise<DriveFileMeta>;
  uploadEpub(params: {
    fileHash: HashHex;
    localPath: string;
    fileName: string;
    booksFolderId: string;
    resumeSessionUri?: string | null;
    onProgress?: (ev: DriveTransferProgress) => void;
  }): Promise<DriveUploadResult>;
  downloadEpub(params: {
    fileHash: HashHex;
    driveFileId: string;
    tempPartPath: string;
    expectedSize: number;
    onProgress?: (ev: DriveTransferProgress) => void;
  }): Promise<DriveDownloadResult>;
  cancelTransfers(): Promise<void>;
}

/* ================= Local Sync Config & State Files ================= */

export interface DriveSyncConfig {
  schemaVersion: 1;
  enabled: boolean;
  /** Auto-download threshold in MB (default 50; 0 = manual only). */
  autoDownloadMaxMb: number;
  /** Remote EPUB grace period after component-level global delete (default 30 days). */
  remoteEpubGraceDays: number;
  /** Explicitly retired deviceIds excluded from §4.6.4 GC convergence check. */
  retiredDevices: DeviceId[];
  /** Optional BYO custom OAuth Client (secret stored in OS keychain on sign-in, not persisted here if empty). */
  customClientId?: string;
  /** Optional display name override for this device. */
  deviceName?: string;
  /** Manual pause flag (e.g. set automatically after backup rollback). */
  pausedManual?: boolean;
}

export const DEFAULT_DRIVE_SYNC_CONFIG: DriveSyncConfig = {
  schemaVersion: 1,
  enabled: false,
  autoDownloadMaxMb: 50,
  remoteEpubGraceDays: 30,
  retiredDevices: [],
};

export interface RemoteFileIndexEntry {
  fileId: string;
  name: string;
  parentId?: string;
  version?: string;
  modifiedTime?: string;
  createdTime?: string;
  size?: number;
  trashed?: boolean;
  sha256Checksum?: string;
  appProperties?: Record<string, string>;
  /** Last downloaded/pushed version we already processed locally. */
  lastProcessedVersion?: string;
  lastProcessedModifiedTime?: string;
}

export interface DriveSyncStateFile {
  schemaVersion: 1;
  accountId?: string;
  layout?: DriveLayout;
  startPageToken?: string;
  fullIndexValid: boolean;
  lastSyncedAt?: number;
  /** fileId -> remote metadata cache (built by bootstrap + incremental changes). */
  remoteFiles: Record<string, RemoteFileIndexEntry>;
  /** Local cached remote device state JSONs (deviceId -> DeviceSyncStateInfo). */
  deviceStates: Record<DeviceId, DeviceSyncStateInfo>;
  /** Our own last uploaded observedDeletions digest to avoid redundant device state uploads. */
  lastUploadedDeviceStateDigest?: string;
  /** Last uploaded SHA-256 per shard outbox key to skip redundant uploads when content is unchanged (P3-5). */
  lastUploadedSha256?: Record<string, HashHex>;
  /** Resumable upload session URIs keyed by fileHash. */
  uploadSessions: Record<HashHex, { uri: string; createdAt: number }>;
  /** FileHashes whose remote EPUB disappeared externally while component is still active. */
  cloudMissingFileHashes: HashHex[];
  /** Persisted dismissed notice IDs. */
  dismissedNoticeIds: string[];
}

export function emptyDriveSyncState(): DriveSyncStateFile {
  return {
    schemaVersion: 1,
    fullIndexValid: false,
    remoteFiles: {},
    deviceStates: {},
    lastUploadedSha256: {},
    uploadSessions: {},
    cloudMissingFileHashes: [],
    dismissedNoticeIds: [],
  };
}

export type OutboxItemKind =
  | "book_shard"
  | "progress_shard"
  | "links_shard"
  | "stats_shard"
  | "epub_upload";

export interface DriveOutboxItem {
  key: string;
  kind: OutboxItemKind;
  bookId?: BookId;
  deviceId?: DeviceId;
  fileHash?: HashHex;
  seq: number;
  enqueuedAt: number;
  attempts: number;
  nextRetryAt?: number;
  lastError?: string;
}

export interface DriveOutboxFile {
  schemaVersion: 1;
  nextSeq: number;
  items: DriveOutboxItem[];
}

export interface DriveSyncErrorMeta {
  status?: number;
  reason?: string;
  retryAfterSec?: number;
}

export class DriveSyncError extends Error {
  code: string;
  status?: number;
  reason?: string;
  retryAfterSec?: number;
  constructor(code: string, message: string, meta?: DriveSyncErrorMeta) {
    super(message);
    this.name = "DriveSyncError";
    this.code = code;
    if (meta?.status !== undefined) this.status = meta.status;
    if (meta?.reason !== undefined) this.reason = meta.reason;
    if (meta?.retryAfterSec !== undefined) this.retryAfterSec = meta.retryAfterSec;
  }
}

function fromStructuredPayload(obj: unknown, fallbackRaw: string): DriveSyncError | null {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  if (typeof rec.code !== "string" || !/^[a-z0-9_]+$/.test(rec.code)) return null;
  const message =
    typeof rec.message === "string" && rec.message.trim().length > 0
      ? rec.message
      : fallbackRaw;
  const meta: DriveSyncErrorMeta = {};
  if (typeof rec.status === "number" && Number.isFinite(rec.status)) meta.status = rec.status;
  if (typeof rec.reason === "string" && rec.reason.length > 0) meta.reason = rec.reason;
  if (typeof rec.retryAfterSec === "number" && Number.isFinite(rec.retryAfterSec)) {
    meta.retryAfterSec = rec.retryAfterSec;
  }
  return new DriveSyncError(rec.code, message, meta);
}

/**
 * Parse structured Rust Tauri IPC errors into a typed DriveSyncError.
 * Supports:
 * 1. Rust `DriveApiError::to_ipc_string()` / OAuth JSON strings (`{"code":...,"message":...,"status":...,"reason":...}`)
 *    including plain JSON strings, `Error(json)`, `"Error: {...}"`, or already-parsed structured objects
 * 2. Legacy `<code:message>` prefix strings
 */
export function parseDriveIpcError(err: unknown): DriveSyncError {
  if (err instanceof DriveSyncError) return err;

  if (err && typeof err === "object" && !(err instanceof Error)) {
    const direct = fromStructuredPayload(err, JSON.stringify(err));
    if (direct) return direct;
  }

  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "未知同步错误");
  const trimmed = raw.trim();
  const unwrapped = trimmed.replace(/^Error:\s*/i, "").trim();

  if (unwrapped.startsWith("{") && unwrapped.endsWith("}")) {
    try {
      const parsed = JSON.parse(unwrapped) as unknown;
      const structured = fromStructuredPayload(parsed, raw);
      if (structured) return structured;
    } catch {
      // Fall through to legacy prefix / unknown_error handling.
    }
  }

  const m = /^([a-z0-9_]+):([\s\S]*)$/.exec(unwrapped);
  if (m) {
    return new DriveSyncError(m[1], m[2].trim() || raw);
  }
  return new DriveSyncError("unknown_error", raw);
}

export function parseIsoMillis(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}
