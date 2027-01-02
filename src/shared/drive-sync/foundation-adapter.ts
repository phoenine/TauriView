/**
 * SyncFoundationAdapter implementations bridging DriveSyncEngine to TauriView's v2 merge foundation.
 *
 * Strictly obeys foundation invariants (docs/sync-foundation.md@aa7c0ff):
 * - Own authored shards are read-only during Push; merged views are NEVER written back to authored shards.
 * - Reading stats use foundation `DeviceStatsShard.days` + `mergeReadingStats()` (`ReadingStatsMerge.totalByDate`),
 *   NEVER creating `state/stats.json` or writing merged totals into `localStorage`.
 * - Remote pulls write ONLY foreign device shards (or `__drv_<fileId8>.json` conflict copies) directly into
 *   `books/sync/` without triggering own-mutation outbox events.
 */
import * as storage from "../storage";
import type { StoragePort } from "../sync/backup";
import { createBackup, joinAbs, restoreBackup } from "../sync/backup";
import { ensureDevice } from "../sync/device";
import { resolveBookComponents } from "../sync/identity";
import {
  BACKUPS_DIR,
  bookFileRelPath,
  joinLogical,
  linksShardRelPath,
  LOCAL_LIBRARY_FILE,
  progressShardRelPath,
  shardRelPath,
  statsShardRelPath,
} from "../sync/layout";
import { mergeWorkGroup } from "../sync/merge";
import type {
  BookComponent,
  BookId,
  DeviceBookShard,
  DeviceId,
  DeviceProgressShard,
  DeviceStatsShard,
  HashHex,
  LocalEditionState,
  LocalLibraryState,
  ManualWorkLink,
  ReadingStatsMerge,
  WorkMergeOutput,
} from "../sync/schema";
import {
  normalizeLinksShard,
  normalizeProgressShard,
  normalizeShard,
  normalizeStatsShard,
  SCHEMA_VERSION,
  validateBookId,
  validateDeviceId,
  validateHashHex,
} from "../sync/schema";
import { mergeReadingStats } from "../sync/stats";
import { canonicalJson, strongHintMatch } from "../sync/text";
import { compareVersion } from "../sync/clock";
import { analyzeDeletedComponents } from "./gc";
import type {
  AuthoredShardRef,
  EditionDownloadCandidate,
  SyncFoundationAdapter,
  SyncNotice,
} from "./types";
import { DriveSyncError } from "./types";

function isSyncBookId(id: string): boolean {
  return /^bk_[0-9a-f]{32}$/.test(id);
}

export function shardRefToRelPath(ref: AuthoredShardRef, conflictSuffix?: string): string {
  const withConflict = (base: string): string => {
    if (!conflictSuffix) return base;
    const safe = conflictSuffix.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16);
    if (!safe) return base;
    return base.replace(/\.json$/, `__drv_${safe}.json`);
  };
  switch (ref.kind) {
    case "book_shard":
      return withConflict(shardRelPath(ref.bookId, ref.deviceId));
    case "progress_shard":
      return withConflict(progressShardRelPath(ref.bookId, ref.deviceId));
    case "links_shard":
      return withConflict(linksShardRelPath(ref.deviceId));
    case "stats_shard":
      return withConflict(statsShardRelPath(ref.deviceId));
  }
}

async function listJsonFilesInDir(port: StoragePort, dirAbs: string): Promise<string[]> {
  if (!(await port.exists(dirAbs))) return [];
  let names: string[] = [];
  try {
    names = await port.list(dirAbs);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".json"))
    .sort()
    .map((n) => joinAbs(dirAbs, n));
}

async function readJsonSafe(port: StoragePort, absPath: string): Promise<unknown | undefined> {
  try {
    const text = await port.readText(absPath);
    if (!text) return undefined;
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function mergeLinkRecords(records: ManualWorkLink[]): ManualWorkLink[] {
  const byId = new Map<string, ManualWorkLink>();
  for (const raw of records) {
    if (!raw || raw.kind !== "confirmed-same-work" || !raw.id || !raw.bookIdA || !raw.bookIdB) continue;
    const copy: ManualWorkLink = {
      ...raw,
      hlc: { wall: Number(raw.hlc?.wall) || 0, counter: Number(raw.hlc?.counter) || 0 },
      updatedAt: Number(raw.updatedAt) || 0,
    };
    const existing = byId.get(copy.id);
    if (!existing) {
      byId.set(copy.id, copy);
      continue;
    }
    const c = compareVersion(copy, existing);
    if (c > 0 || (c === 0 && canonicalJson(copy) > canonicalJson(existing))) {
      byId.set(copy.id, copy);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function validateRemoteShardJson(ref: AuthoredShardRef, rawJson: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new DriveSyncError("parse_error", "远端同步分片 JSON 格式损坏");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DriveSyncError("parse_error", "远端同步分片根节点非对象");
  }
  const sv = (parsed as { schemaVersion?: unknown }).schemaVersion;
  if (typeof sv === "number" && sv > SCHEMA_VERSION) {
    throw new DriveSyncError(
      "schema_too_new",
      `远端同步分片版本（schemaVersion=${sv}）高于当前应用支持版本（${SCHEMA_VERSION}），请升级应用后再同步`,
    );
  }
  switch (ref.kind) {
    case "book_shard": {
      const n = normalizeShard(parsed);
      if (!n || !validateBookId(n.bookId) || !validateDeviceId(n.deviceId)) {
        throw new DriveSyncError("parse_error", "远端书籍分片结构非法");
      }
      break;
    }
    case "progress_shard": {
      const n = normalizeProgressShard(parsed);
      if (!n || !validateBookId(n.bookId) || !validateDeviceId(n.deviceId)) {
        throw new DriveSyncError("parse_error", "远端进度分片结构非法");
      }
      break;
    }
    case "links_shard": {
      const n = normalizeLinksShard(parsed);
      if (!n || !validateDeviceId(n.deviceId)) {
        throw new DriveSyncError("parse_error", "远端同书链接分片结构非法");
      }
      break;
    }
    case "stats_shard": {
      const n = normalizeStatsShard(parsed);
      if (!n || !validateDeviceId(n.deviceId)) {
        throw new DriveSyncError("parse_error", "远端阅读统计分片结构非法");
      }
      break;
    }
  }
}

export async function listPreSyncBackupsInPort(
  port: StoragePort,
): Promise<Array<{ backupId: string; createdAt: number }>> {
  const backupsAbs = joinLogical(port.root, BACKUPS_DIR);
  if (!(await port.exists(backupsAbs))) return [];
  let names: string[] = [];
  try {
    names = await port.list(backupsAbs);
  } catch {
    return [];
  }
  const out: Array<{ backupId: string; createdAt: number }> = [];
  for (const name of names.sort()) {
    if (!name.startsWith("sync-")) continue;
    const raw = await readJsonSafe(port, joinLogical(port.root, `${BACKUPS_DIR}/${name}/manifest.json`));
    if (raw && typeof raw === "object" && (raw as { kind?: unknown }).kind === "pre-sync") {
      out.push({
        backupId: name,
        createdAt: Number((raw as { createdAt?: unknown }).createdAt) || 0,
      });
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt || b.backupId.localeCompare(a.backupId));
}

function buildDerivedSyncView(input: {
  port: StoragePort;
  deviceId: DeviceId;
  localLibrary: LocalLibraryState;
  components: BookComponent[];
  bookShards: DeviceBookShard[];
  progressShards: DeviceProgressShard[];
  activeLinks: ManualWorkLink[];
  mergedStats: ReadingStatsMerge;
  now: number;
}): {
  components: BookComponent[];
  mergedWorks: WorkMergeOutput[];
  mergedStats: ReadingStatsMerge;
  missingEditions: EditionDownloadCandidate[];
  globallyDeletedComponents: ReturnType<typeof analyzeDeletedComponents>;
  notices: SyncNotice[];
} {
  const { components, bookShards, progressShards, activeLinks, localLibrary, deviceId, mergedStats, now } = input;
  const mergedWorks: WorkMergeOutput[] = [];
  const missingEditions: EditionDownloadCandidate[] = [];
  const notices: SyncNotice[] = [];

  for (const comp of components) {
    const memberSet = new Set(comp.memberBookIds);
    const compShards = bookShards.filter((s) => memberSet.has(s.bookId));
    const compProgress = progressShards.filter((s) => memberSet.has(s.bookId));
    const compLinks = activeLinks.filter((l) => memberSet.has(l.bookIdA) && memberSet.has(l.bookIdB));
    const view = mergeWorkGroup({
      component: comp,
      shards: compShards,
      progressShards: compProgress,
      workLinks: compLinks,
      localDeviceId: deviceId,
    });
    mergedWorks.push(view);

    // Component-level local hide check (D12): if hidden on this device or globally deleted, do not download editions.
    const hiddenLocally = comp.memberBookIds.some((m) => localLibrary.books[m]?.hiddenOnThisDevice === true);
    if (comp.deleted || hiddenLocally) continue;

    // Collect conflicts and pending relocations for user-visible notices.
    const title = view.book.titleOverride?.value?.title || view.book.baseTitle || comp.canonicalBookId;
    let noteConflictCount = 0;
    let deleteVsEditCount = 0;
    let pendingCount = 0;
    for (const ann of view.annotations) {
      if (ann.conflict?.kind === "note-diverged") noteConflictCount += 1;
      if (ann.conflict?.kind === "delete-vs-edit") deleteVsEditCount += 1;
      const placements = Object.values(ann.placements ?? {});
      if (placements.some((p) => p.status === "pending")) pendingCount += 1;
    }
    if (noteConflictCount > 0) {
      notices.push({
        id: `conflict_note:${comp.canonicalBookId}`,
        level: "warning",
        kind: "conflict_note_diverged",
        bookId: comp.canonicalBookId,
        message: `《${title}》有 ${noteConflictCount} 条笔记在多端同时修改，已保留全部版本供选择`,
        createdAt: now,
      });
    }
    if (deleteVsEditCount > 0) {
      notices.push({
        id: `conflict_del_edit:${comp.canonicalBookId}`,
        level: "warning",
        kind: "conflict_delete_vs_edit",
        bookId: comp.canonicalBookId,
        message: `《${title}》有 ${deleteVsEditCount} 条批注存在删除与修改冲突，已保留修改版本`,
        createdAt: now,
      });
    }
    if (pendingCount > 0) {
      notices.push({
        id: `pending_reloc:${comp.canonicalBookId}`,
        level: "info",
        kind: "pending_relocation",
        bookId: comp.canonicalBookId,
        message: `《${title}》有 ${pendingCount} 条跨版本批注待重新定位`,
        createdAt: now,
      });
    }

    // Identify missing editions for download queue.
    const isEditionLocal = (fileHash: HashHex): boolean => {
      for (const m of comp.memberBookIds) {
        if (localLibrary.books[m]?.editions?.[fileHash]?.availability === "local") return true;
      }
      return false;
    };
    const componentHasLocalEdition = view.editions.some((e) => isEditionLocal(e.fileHash));
    const latestProgressHash = view.progress.latest?.editionFileHash ?? view.progress.local?.editionFileHash;

    const localStateForHash = (fileHash: HashHex) => {
      for (const m of comp.memberBookIds) {
        const st = localLibrary.books[m]?.editions?.[fileHash];
        if (st) return st;
      }
      return undefined;
    };
    for (const ed of view.editions) {
      if (isEditionLocal(ed.fileHash)) continue;
      const st = localStateForHash(ed.fileHash);
      missingEditions.push({
        canonicalBookId: comp.canonicalBookId,
        homeBookId: ed.homeBookId || comp.canonicalBookId,
        fileHash: ed.fileHash,
        size: ed.size,
        title,
        componentHasLocalEdition,
        referencedByLatestProgress: latestProgressHash === ed.fileHash,
        evicted: Boolean(st?.evictedAt !== undefined || st?.evictedBy !== undefined || st?.availability === "evicted"),
        evictedBy: st?.evictedBy,
      });
    }
  }

  // Detect strong-hint same-book candidates between distinct active components (ISBN / title+author).
  const activeWorks = mergedWorks.filter((w) => !w.component.deleted);
  for (let i = 0; i < activeWorks.length; i++) {
    for (let j = i + 1; j < activeWorks.length; j++) {
      const a = activeWorks[i];
      const b = activeWorks[j];
      let matched = false;
      for (const ea of a.editions) {
        for (const eb of b.editions) {
          if (strongHintMatch(ea.hints ?? {}, eb.hints ?? {}).strong) {
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
      if (matched) {
        const titleA = a.book.titleOverride?.value?.title || a.book.baseTitle || a.component.canonicalBookId;
        const pairKey = [a.component.canonicalBookId, b.component.canonicalBookId].sort().join(":");
        notices.push({
          id: `strong_hint:${pairKey}`,
          level: "info",
          kind: "strong_hint_same_book",
          bookId: a.component.canonicalBookId,
          message: `检测到《${titleA}》疑似存在不同版本的同一本书，可在书架中手工确认合并为同书`,
          createdAt: now,
        });
      }
    }
  }

  const globallyDeletedComponents = analyzeDeletedComponents({ components, bookShards });

  return {
    components,
    mergedWorks,
    mergedStats,
    missingEditions,
    globallyDeletedComponents,
    notices,
  };
}

/**
 * Production adapter wired directly to the singleton `src/shared/storage.ts` runtime.
 */
export function createAppFoundationAdapter(): SyncFoundationAdapter {
  const requireRuntime = async () => {
    let rt = storage.getStorageDriveRuntime();
    if (!rt) {
      await storage.initStorage();
      rt = storage.getStorageDriveRuntime();
    }
    if (!rt) throw new Error("本地 v2 存储尚未就绪");
    return rt;
  };

  return {
    async ensureV2Ready() {
      const rt = await requireRuntime();
      return { ready: true, deviceId: rt.device.deviceId };
    },

    async listOwnAuthoredShards() {
      const rt = await requireRuntime();
      return listOwnAuthoredShardsInPort(rt.port, rt.device.deviceId);
    },

    async readOwnAuthoredShard(ref) {
      const rt = await requireRuntime();
      if (ref.deviceId !== rt.device.deviceId) return null;
      const absPath = joinLogical(rt.port.root, shardRefToRelPath(ref));
      const text = await rt.port.readText(absPath);
      return text ?? null;
    },

    async listLocalUploadableEditions() {
      const rt = await requireRuntime();
      return listLocalUploadableEditionsFromState(rt.port, rt.components, rt.bookShards, rt.localLibrary);
    },

    async writeRemoteShardToSyncRoot(ref, rawJson, conflictSuffix) {
      const rt = await requireRuntime();
      validateRemoteShardJson(ref, rawJson);
      const relPath = shardRefToRelPath(ref, conflictSuffix);
      const absPath = joinLogical(rt.port.root, relPath);
      await rt.port.mkdir(absPath.slice(0, absPath.lastIndexOf("/")));
      await rt.port.writeTextAtomic(absPath, rawJson);
    },

    async rematerializeLocalLibrary() {
      await storage.refreshSyncState();
      const rt = await requireRuntime();
      const mergedStats = await storage.loadMergedReadingStats();
      return buildDerivedSyncView({
        port: rt.port,
        deviceId: rt.device.deviceId,
        localLibrary: rt.localLibrary,
        components: rt.components,
        bookShards: rt.bookShards,
        progressShards: rt.progressShards,
        activeLinks: rt.activeLinks,
        mergedStats,
        now: Date.now(),
      });
    },

    async updateLocalEditionRemoteState(fileHash, availability, remote) {
      await storage.updateLocalEditionRemoteState(fileHash, availability, remote);
    },

    async installVerifiedDownloadedEdition(fileHash, verifiedTempPath, remote, size) {
      await storage.installDownloadedEditionFile(fileHash, verifiedTempPath, remote, size);
    },

    subscribeOwnMutations(listener) {
      return storage.subscribeOwnSyncMutations(listener);
    },

    async createPreSyncBackup() {
      return storage.createPreSyncBackupInStorage();
    },

    async restoreBackup(backupId) {
      await storage.restoreSyncBackupAndReload(backupId);
    },

    async listPreSyncBackups() {
      const rt = await requireRuntime();
      return listPreSyncBackupsInPort(rt.port);
    },

    async listLocalShardDeviceIds() {
      const rt = await requireRuntime();
      return listLocalShardDeviceIdsInPort(rt.port);
    },

    async listEvictionBooks() {
      return storage.listEvictionBooks();
    },

    async evictLocalEditionFile(input) {
      return storage.evictLocalEditionFile(input);
    },

    async setEditionPinnedLocal(bookId, pinned) {
      await storage.setEditionPinnedLocal(bookId, pinned);
    },

    async markEditionOpened(bookId) {
      await storage.markEditionOpened(bookId);
    },

    async listLocalCoverUploads() {
      return storage.listLocalCoverUploadsForStorage();
    },

    async hasLocalCover(canonicalBookId) {
      return storage.hasLocalCoverForStorage(canonicalBookId);
    },

    async installDownloadedCover(canonicalBookId, tempPath) {
      return storage.installDownloadedCoverFile(canonicalBookId, tempPath);
    },
  };
}

/**
 * Scan books/sync/{books,links,stats}/ for every deviceId present in any locally persisted shard
 * (including `__drv_` conflict copies), per docs/google-drive-sync.md §4.6.4.
 */
export async function listLocalShardDeviceIdsInPort(port: StoragePort): Promise<DeviceId[]> {
  const found = new Set<DeviceId>();
  const recordFromName = (name: string) => {
    const m = /(dev_[0-9a-f-]{36})(?:__drv_[A-Za-z0-9_-]+)?\.json$/.exec(name);
    if (m && validateDeviceId(m[1])) found.add(m[1]);
  };
  const recordFromFile = async (absPath: string) => {
    const base = absPath.split("/").pop() ?? "";
    recordFromName(base);
    const parsed = await readJsonSafe(port, absPath);
    const devId = parsed && typeof parsed === "object" ? (parsed as { deviceId?: unknown }).deviceId : undefined;
    if (typeof devId === "string" && validateDeviceId(devId)) found.add(devId);
  };

  const booksRoot = joinLogical(port.root, "books/sync/books");
  if (await port.exists(booksRoot)) {
    let bookDirs: string[] = [];
    try {
      bookDirs = (await port.list(booksRoot)).sort();
    } catch {
      bookDirs = [];
    }
    for (const bookDir of bookDirs) {
      for (const file of await listJsonFilesInDir(port, joinAbs(booksRoot, bookDir))) {
        await recordFromFile(file);
      }
    }
  }
  for (const relDir of ["books/sync/links", "books/sync/stats"]) {
    for (const file of await listJsonFilesInDir(port, joinLogical(port.root, relDir))) {
      await recordFromFile(file);
    }
  }
  return [...found].sort();
}

export async function listOwnAuthoredShardsInPort(
  port: StoragePort,
  deviceId: DeviceId,
): Promise<AuthoredShardRef[]> {
  const out: AuthoredShardRef[] = [];
  const booksRoot = joinLogical(port.root, "books/sync/books");
  if (await port.exists(booksRoot)) {
    let bookDirs: string[] = [];
    try {
      bookDirs = (await port.list(booksRoot)).sort();
    } catch {
      bookDirs = [];
    }
    for (const bookId of bookDirs) {
      if (!isSyncBookId(bookId)) continue;
      if (await port.exists(joinLogical(port.root, shardRelPath(bookId, deviceId)))) {
        out.push({ kind: "book_shard", bookId, deviceId });
      }
      if (await port.exists(joinLogical(port.root, progressShardRelPath(bookId, deviceId)))) {
        out.push({ kind: "progress_shard", bookId, deviceId });
      }
    }
  }
  if (await port.exists(joinLogical(port.root, linksShardRelPath(deviceId)))) {
    out.push({ kind: "links_shard", deviceId });
  }
  if (await port.exists(joinLogical(port.root, statsShardRelPath(deviceId)))) {
    out.push({ kind: "stats_shard", deviceId });
  }
  return out;
}

export async function listLocalUploadableEditionsFromState(
  port: StoragePort,
  components: BookComponent[],
  bookShards: DeviceBookShard[],
  localLibrary: LocalLibraryState,
): Promise<Array<{
  canonicalBookId: BookId;
  homeBookId: BookId;
  fileHash: HashHex;
  size: number;
  title: string;
  localPath: string;
}>> {
  const out: Array<{
    canonicalBookId: BookId;
    homeBookId: BookId;
    fileHash: HashHex;
    size: number;
    title: string;
    localPath: string;
  }> = [];
  const seen = new Set<HashHex>();

  for (const comp of components) {
    if (comp.deleted) continue;
    const memberSet = new Set(comp.memberBookIds);
    const compShards = bookShards.filter((s) => memberSet.has(s.bookId));
    for (const shard of compShards) {
      for (const ed of shard.editions ?? []) {
        if (!validateHashHex(ed.fileHash) || seen.has(ed.fileHash)) continue;
        // Check local availability across component members
        let localEd = localLibrary.books[shard.bookId]?.editions?.[ed.fileHash];
        if (!localEd || localEd.availability !== "local") {
          for (const m of comp.memberBookIds) {
            const candidate = localLibrary.books[m]?.editions?.[ed.fileHash];
            if (candidate?.availability === "local") {
              localEd = candidate;
              break;
            }
          }
        }
        const localPath = localEd?.localPath ?? joinLogical(port.root, bookFileRelPath(ed.fileHash));
        if (localEd?.availability !== "local" && !(await port.exists(localPath))) continue;
        if (!(await port.exists(localPath))) continue;
        seen.add(ed.fileHash);
        const title =
          shard.meta?.titleOverride?.value?.title ||
          ed.hints?.title ||
          comp.canonicalBookId;
        out.push({
          canonicalBookId: comp.canonicalBookId,
          homeBookId: shard.bookId,
          fileHash: ed.fileHash,
          size: ed.size || localEd?.size || 0,
          title,
          localPath,
        });
      }
    }
  }
  return out.sort((a, b) => a.fileHash.localeCompare(b.fileHash));
}

/**
 * Isolated StoragePort-backed SyncFoundationAdapter for multi-device automated E2E tests
 * (allows running Device A and Device B concurrently in the same Node process).
 */
export function createPortFoundationAdapter(
  port: StoragePort,
  options: { nowFn?: () => number } = {},
): SyncFoundationAdapter & {
  notifyOwnMutation: (event:
    | { type: "authored_shard_written"; ref: AuthoredShardRef }
    | { type: "epub_installed"; fileHash: HashHex; bookId: BookId }
  ) => void;
  getPort: () => StoragePort;
} {
  const nowFn = options.nowFn ?? (() => Date.now());
  const listeners = new Set<(event:
    | { type: "authored_shard_written"; ref: AuthoredShardRef }
    | { type: "epub_installed"; fileHash: HashHex; bookId: BookId }
  ) => void>();

  const loadLocalLib = async (deviceId: DeviceId): Promise<LocalLibraryState> => {
    const raw = await readJsonSafe(port, joinLogical(port.root, LOCAL_LIBRARY_FILE));
    if (raw && typeof raw === "object" && (raw as LocalLibraryState).schemaVersion === 2) {
      return raw as LocalLibraryState;
    }
    return { schemaVersion: 2, deviceId, updatedAt: nowFn(), books: {} };
  };

  const saveLocalLib = async (lib: LocalLibraryState): Promise<void> => {
    lib.updatedAt = nowFn();
    const p = joinLogical(port.root, LOCAL_LIBRARY_FILE);
    await port.mkdir(p.slice(0, p.lastIndexOf("/")));
    await port.writeTextAtomic(p, JSON.stringify(lib, null, 2));
  };

  const scanSync = async () => {
    const bookShards: DeviceBookShard[] = [];
    const progressShards: DeviceProgressShard[] = [];
    const links: ManualWorkLink[] = [];
    const statsRaw: DeviceStatsShard[] = [];

    const booksRoot = joinLogical(port.root, "books/sync/books");
    if (await port.exists(booksRoot)) {
      const dirs = (await port.list(booksRoot)).sort();
      for (const dir of dirs) {
        const files = await listJsonFilesInDir(port, joinAbs(booksRoot, dir));
        for (const f of files) {
          const parsed = await readJsonSafe(port, f);
          if (!parsed || typeof parsed !== "object") continue;
          const kind = (parsed as { kind?: unknown }).kind;
          if (kind === "device-book") {
            const n = normalizeShard(parsed);
            if (n && isSyncBookId(n.bookId)) bookShards.push(n);
          } else if (kind === "device-progress") {
            const n = normalizeProgressShard(parsed);
            if (n && isSyncBookId(n.bookId)) progressShards.push(n);
          }
        }
      }
    }

    for (const f of await listJsonFilesInDir(port, joinLogical(port.root, "books/sync/links"))) {
      const parsed = await readJsonSafe(port, f);
      const n = parsed ? normalizeLinksShard(parsed) : undefined;
      if (n) {
        for (const l of n.links) {
          if (l && l.kind === "confirmed-same-work") links.push(l);
        }
      }
    }

    for (const f of await listJsonFilesInDir(port, joinLogical(port.root, "books/sync/stats"))) {
      const parsed = await readJsonSafe(port, f);
      if (parsed && typeof parsed === "object") statsRaw.push(parsed as DeviceStatsShard);
    }

    const allLinks = mergeLinkRecords(links);
    const activeLinks = allLinks.filter((l) => !l.deleted);
    const components = resolveBookComponents(bookShards, activeLinks);
    const mergedStats = mergeReadingStats(statsRaw);
    return { bookShards, progressShards, allLinks, activeLinks, components, mergedStats };
  };

  return {
    getPort: () => port,
    notifyOwnMutation(event) {
      for (const l of [...listeners]) l(event);
    },

    async ensureV2Ready() {
      const dev = await ensureDevice(port, nowFn());
      return { ready: true, deviceId: dev.deviceId };
    },

    async listOwnAuthoredShards() {
      const dev = await ensureDevice(port, nowFn());
      return listOwnAuthoredShardsInPort(port, dev.deviceId);
    },

    async readOwnAuthoredShard(ref) {
      const dev = await ensureDevice(port, nowFn());
      if (ref.deviceId !== dev.deviceId) return null;
      const text = await port.readText(joinLogical(port.root, shardRefToRelPath(ref)));
      return text ?? null;
    },

    async listLocalUploadableEditions() {
      const dev = await ensureDevice(port, nowFn());
      const scanned = await scanSync();
      const lib = await loadLocalLib(dev.deviceId);
      return listLocalUploadableEditionsFromState(port, scanned.components, scanned.bookShards, lib);
    },

    async writeRemoteShardToSyncRoot(ref, rawJson, conflictSuffix) {
      validateRemoteShardJson(ref, rawJson);
      const absPath = joinLogical(port.root, shardRefToRelPath(ref, conflictSuffix));
      await port.mkdir(absPath.slice(0, absPath.lastIndexOf("/")));
      await port.writeTextAtomic(absPath, rawJson);
    },

    async rematerializeLocalLibrary() {
      const dev = await ensureDevice(port, nowFn());
      const scanned = await scanSync();
      const lib = await loadLocalLib(dev.deviceId);
      let dirty = false;

      // Ensure LocalBook / LocalEditionState entries reflect materialized components without touching shards.
      for (const comp of scanned.components) {
        for (const shard of scanned.bookShards.filter((s) => comp.memberBookIds.includes(s.bookId))) {
          const lb = lib.books[shard.bookId] ?? (lib.books[shard.bookId] = {
            bookId: shard.bookId,
            legacyIds: [],
            editions: {},
          });
          for (const ed of shard.editions ?? []) {
            if (!lb.editions[ed.fileHash]) {
              const targetAbs = joinLogical(port.root, bookFileRelPath(ed.fileHash));
              const exists = await port.exists(targetAbs);
              lb.editions[ed.fileHash] = {
                fileHash: ed.fileHash,
                size: ed.size,
                availability: exists ? "local" : "missing",
                ...(exists ? { localPath: targetAbs } : {}),
              };
              dirty = true;
            }
          }
        }
      }
      if (dirty) await saveLocalLib(lib);

      return buildDerivedSyncView({
        port,
        deviceId: dev.deviceId,
        localLibrary: lib,
        components: scanned.components,
        bookShards: scanned.bookShards,
        progressShards: scanned.progressShards,
        activeLinks: scanned.activeLinks,
        mergedStats: scanned.mergedStats,
        now: nowFn(),
      });
    },

    async updateLocalEditionRemoteState(fileHash, availability, remote) {
      const dev = await ensureDevice(port, nowFn());
      const lib = await loadLocalLib(dev.deviceId);
      let updated = false;
      for (const lb of Object.values(lib.books)) {
        const ed = lb.editions?.[fileHash];
        if (!ed) continue;
        ed.availability = availability === "pending-download" && ed.evictedAt !== undefined ? "evicted" : availability;
        if (remote) ed.remote = { ...(ed.remote ?? {}), ...remote, provider: "google-drive" };
        updated = true;
      }
      if (updated) await saveLocalLib(lib);
    },

    async installVerifiedDownloadedEdition(fileHash, verifiedTempPath, remote, size) {
      if (!validateHashHex(fileHash)) throw new Error("无效的 edition fileHash");
      const dev = await ensureDevice(port, nowFn());
      const targetAbs = joinLogical(port.root, bookFileRelPath(fileHash));
      await port.mkdir(targetAbs.slice(0, targetAbs.lastIndexOf("/")));
      if (await port.exists(targetAbs)) {
        if (await port.exists(verifiedTempPath)) await port.remove(verifiedTempPath).catch(() => {});
      } else {
        try {
          await port.move(verifiedTempPath, targetAbs);
        } catch {
          await port.copy(verifiedTempPath, targetAbs);
          await port.remove(verifiedTempPath).catch(() => {});
        }
      }
      const lib = await loadLocalLib(dev.deviceId);
      const scanned = await scanSync();
      let matched = false;
      for (const lb of Object.values(lib.books)) {
        const ed = lb.editions?.[fileHash];
        if (!ed) continue;
        ed.localPath = targetAbs;
        ed.availability = "local";
        ed.lastVerifiedAt = nowFn();
        ed.downloadedAt = nowFn();
        ed.lastOpenedLocalAt = nowFn();
        delete ed.evictedAt;
        delete ed.evictedBy;
        if (size !== undefined) ed.size = size;
        ed.remote = { ...(ed.remote ?? { provider: "google-drive" }), ...remote };
        matched = true;
      }
      if (!matched) {
        const comp = scanned.components.find((c) => c.fileHashes.includes(fileHash));
        const owner = comp?.canonicalBookId;
        if (owner) {
          const lb = lib.books[owner] ?? (lib.books[owner] = { bookId: owner, legacyIds: [], editions: {} });
          lb.editions[fileHash] = {
            fileHash,
            localPath: targetAbs,
            size,
            availability: "local",
            lastVerifiedAt: nowFn(),
            downloadedAt: nowFn(),
            lastOpenedLocalAt: nowFn(),
            remote: { ...remote },
          };
        }
      }
      await saveLocalLib(lib);
    },

    subscribeOwnMutations(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async createPreSyncBackup() {
      return createBackup(port, "pre-sync", nowFn());
    },

    async restoreBackup(backupId) {
      await restoreBackup(port, backupId);
    },

    async listPreSyncBackups() {
      return listPreSyncBackupsInPort(port);
    },

    async listLocalShardDeviceIds() {
      return listLocalShardDeviceIdsInPort(port);
    },

    async listEvictionBooks() {
      const dev = await ensureDevice(port, nowFn());
      const scanned = await scanSync();
      const lib = await loadLocalLib(dev.deviceId);
      const out = [];
      for (const comp of scanned.components) {
        if (comp.deleted) continue;
        const hidden = comp.memberBookIds.some((m) => lib.books[m]?.hiddenOnThisDevice === true);
        if (hidden) continue;
        const memberSet = new Set(comp.memberBookIds);
        const compShards = scanned.bookShards.filter((x) => memberSet.has(x.bookId));
        const compProgress = scanned.progressShards.filter((x) => memberSet.has(x.bookId));
        const compLinks = scanned.activeLinks.filter((l) => memberSet.has(l.bookIdA) && memberSet.has(l.bookIdB));
        const view = mergeWorkGroup({
          component: comp,
          shards: compShards,
          progressShards: compProgress,
          workLinks: compLinks,
          localDeviceId: dev.deviceId,
        });
        // Locate active hash: prefer an existing local edition; otherwise canonical preference.
        let activeHash: HashHex | undefined;
        for (const m of comp.memberBookIds) {
          const h = lib.books[m]?.activeEditionHash;
          if (h && comp.fileHashes.includes(h) && lib.books[m]?.editions?.[h]?.availability === "local") {
            activeHash = h;
            break;
          }
        }
        if (!activeHash) {
          for (const fh of comp.fileHashes) {
            const local = comp.memberBookIds.some((m) => lib.books[m]?.editions?.[fh]?.availability === "local");
            if (local) { activeHash = fh; break; }
          }
        }
        if (!activeHash) activeHash = lib.books[comp.canonicalBookId]?.activeEditionHash ?? comp.fileHashes[0];
        let edState: LocalEditionState | undefined;
        for (const m of comp.memberBookIds) {
          if (lib.books[m]?.editions?.[activeHash]) { edState = lib.books[m].editions[activeHash]; break; }
        }
        const edManifest = view.editions.find((e) => e.fileHash === activeHash);
        const latest = view.progress.latest ?? view.progress.local;
        let coverPresent = false;
        for (const id of [comp.canonicalBookId, ...comp.memberBookIds]) {
          if (await port.exists(joinLogical(port.root, `state/covers/${id}.cover`))) { coverPresent = true; break; }
        }
        const title = view.book.titleOverride?.value?.title || view.book.baseTitle || comp.canonicalBookId;
        const availability = edState?.availability ?? "missing";
        out.push({
          bookId: comp.canonicalBookId,
          canonicalBookId: comp.canonicalBookId,
          memberBookIds: comp.memberBookIds.slice(),
          title,
          kind: "epub" as const,
          syncable: true,
          fileHash: activeHash,
          availability,
          isLocal: availability === "local",
          size: Number(edState?.size) || Number(edManifest?.size) || 0,
          pinnedLocal: Boolean(edState?.pinnedLocal),
          addedAt: Number(edManifest?.addedAt) || 0,
          downloadedAt: edState?.downloadedAt,
          lastOpenedLocalAt: edState?.lastOpenedLocalAt,
          evictedAt: edState?.evictedAt,
          evictedBy: edState?.evictedBy,
          percent: Number(latest?.percent) || 0,
          lastReadAt: latest?.at || undefined,
          coverPresent,
          hidden: false,
        });
      }
      for (const lb of Object.values(lib.books)) {
        const known = scanned.components.some((c) => c.memberBookIds.includes(lb.bookId));
        if (known || lb.hiddenOnThisDevice || !lb.legacyLocal) continue;
        const filePath = lb.legacyLocal.filePath;
        let size = 0;
        if (filePath && port.stat) {
          const st = await port.stat(filePath).catch(() => undefined);
          if (st?.isFile) size = st.size;
        }
        const coverPresent = await port.exists(joinLogical(port.root, `state/covers/${lb.bookId}.cover`));
        out.push({
          bookId: lb.bookId,
          canonicalBookId: lb.bookId,
          memberBookIds: [lb.bookId],
          title: lb.legacyLocal.title || "(未命名)",
          kind: lb.legacyLocal.kind,
          syncable: false,
          fileHash: undefined,
          availability: "legacy-local" as const,
          isLocal: true,
          size,
          pinnedLocal: false,
          addedAt: lb.legacyLocal.progress?.at ?? 0,
          percent: Number(lb.legacyLocal.progress?.percent) || 0,
          lastReadAt: lb.legacyLocal.progress?.at || undefined,
          coverPresent,
          hidden: false,
        });
      }
      return out;
    },

    async evictLocalEditionFile(input) {
      const dev = await ensureDevice(port, nowFn());
      const scanned = await scanSync();
      const lib = await loadLocalLib(dev.deviceId);
      const comp = scanned.components.find((c) => c.canonicalBookId === input.bookId || c.memberBookIds.includes(input.bookId));
      if (!comp) {
        const lb = lib.books[input.bookId];
        if (lb?.legacyLocal) throw new Error("pdf_hard_lock");
        throw new Error("not_syncable");
      }
      if (comp.deleted) throw new Error("not_syncable");
      const evicted = await this_evictPort(port, lib, comp, input, nowFn());
      await saveLocalLib(lib);
      const memberSet = new Set(comp.memberBookIds);
      const compShards = scanned.bookShards.filter((x) => memberSet.has(x.bookId));
      const compProgress = scanned.progressShards.filter((x) => memberSet.has(x.bookId));
      const workLinks = scanned.activeLinks.filter((l) => memberSet.has(l.bookIdA) && memberSet.has(l.bookIdB));
      const view = mergeWorkGroup({ component: comp, shards: compShards, progressShards: compProgress, workLinks, localDeviceId: dev.deviceId });
      const title = view.book.titleOverride?.value?.title || view.book.baseTitle || comp.canonicalBookId;
      return { canonicalBookId: comp.canonicalBookId, fileHash: evicted.fileHash, freedBytes: evicted.freedBytes, title };
    },

    async setEditionPinnedLocal(bookId, pinned) {
      const dev = await ensureDevice(port, nowFn());
      const lib = await loadLocalLib(dev.deviceId);
      const scanned = await scanSync();
      const comp = scanned.components.find((c) => c.canonicalBookId === bookId || c.memberBookIds.includes(bookId));
      if (!comp) throw new Error("not_syncable");
      const activeHash = lib.books[comp.canonicalBookId]?.activeEditionHash ?? comp.fileHashes[0];
      for (const lb of Object.values(lib.books)) {
        const ed = activeHash ? lb.editions?.[activeHash] : undefined;
        if (!ed) continue;
        if (pinned) ed.pinnedLocal = true;
        else delete ed.pinnedLocal;
      }
      await saveLocalLib(lib);
    },

    async markEditionOpened(bookId) {
      const dev = await ensureDevice(port, nowFn());
      const lib = await loadLocalLib(dev.deviceId);
      const scanned = await scanSync();
      const comp = scanned.components.find((c) => c.canonicalBookId === bookId || c.memberBookIds.includes(bookId));
      if (!comp) return;
      const hash = lib.books[comp.canonicalBookId]?.activeEditionHash ?? comp.fileHashes[0];
      for (const lb of Object.values(lib.books)) {
        const ed = hash ? lb.editions?.[hash] : undefined;
        if (ed && ed.availability === "local") ed.lastOpenedLocalAt = nowFn();
      }
      await saveLocalLib(lib);
    },

    async listLocalCoverUploads() {
      const scanned = await scanSync();
      const dev = await ensureDevice(port, nowFn());
      const lib = await loadLocalLib(dev.deviceId);
      const out = [];
      for (const comp of scanned.components) {
        if (comp.deleted) continue;
        let thumbPath: string | undefined;
        for (const id of [comp.canonicalBookId, ...comp.memberBookIds]) {
          const p = joinLogical(port.root, `state/covers/${id}.thumb.webp`);
          if (await port.exists(p)) { thumbPath = p; break; }
        }
        if (!thumbPath) continue;
        const hidden = comp.memberBookIds.some((m) => lib.books[m]?.hiddenOnThisDevice === true);
        if (hidden) continue;
        const title = comp.canonicalBookId;
        for (const fh of comp.fileHashes) {
          out.push({ canonicalBookId: comp.canonicalBookId, fileHash: fh, title, localPath: thumbPath });
        }
      }
      return out;
    },

    async hasLocalCover(canonicalBookId) {
      const scanned = await scanSync();
      const comp = scanned.components.find((c) => c.canonicalBookId === canonicalBookId || c.memberBookIds.includes(canonicalBookId));
      const ids = comp ? [comp.canonicalBookId, ...comp.memberBookIds] : [canonicalBookId];
      for (const id of ids) {
        if (await port.exists(joinLogical(port.root, `state/covers/${id}.cover`))) return true;
      }
      return false;
    },

    async installDownloadedCover(canonicalBookId, tempPath) {
      const scanned = await scanSync();
      const comp = scanned.components.find((c) => c.canonicalBookId === canonicalBookId || c.memberBookIds.includes(canonicalBookId));
      const ids = comp ? [comp.canonicalBookId, ...comp.memberBookIds] : [canonicalBookId];
      for (const id of ids) {
        if (await port.exists(joinLogical(port.root, `state/covers/${id}.cover`))) {
          await port.remove(tempPath).catch(() => {});
          return false;
        }
      }
      const bytes = await port.readBytes?.(tempPath).catch(() => undefined);
      if (!bytes || !bytes.byteLength) {
        await port.remove(tempPath).catch(() => {});
        return false;
      }
      const dest = joinLogical(port.root, `state/covers/${canonicalBookId}.cover`);
      await port.mkdir(dest.slice(0, dest.lastIndexOf("/")));
      if (port.writeBytesAtomic) await port.writeBytesAtomic(dest, bytes);
      await port.remove(tempPath).catch(() => {});
      return true;
    },
  };
}

/* Helper for port adapter eviction (keeps main adapter object lean). */
async function this_evictPort(
  port: StoragePort,
  lib: LocalLibraryState,
  comp: BookComponent,
  input: { bookId: string; fileHash?: HashHex; evictedBy: "auto" | "manual"; verifiedRemote?: { sha256: HashHex; size: number; verifiedAt: number; fileId?: string; revision?: string } },
  now: number,
): Promise<{ fileHash: HashHex; freedBytes: number }> {
  const hash = input.fileHash ?? lib.books[comp.canonicalBookId]?.activeEditionHash ?? comp.fileHashes[0];
  if (!hash) throw new Error("edition_not_found");
  let edState: LocalEditionState | undefined;
  for (const m of comp.memberBookIds) {
    const ed = lib.books[m]?.editions?.[hash];
    if (ed) { edState = ed; break; }
  }
  if (!edState) edState = lib.books[comp.canonicalBookId]?.editions?.[hash];
  if (!edState || edState.availability !== "local") throw new Error("not_local");
  const fileRel = `books/files/${hash}.epub`;
  const absFile = joinLogical(port.root, fileRel);
  if (!(await port.exists(absFile))) throw new Error("local_file_missing");
  let coverPresent = false;
  for (const id of [comp.canonicalBookId, ...comp.memberBookIds]) {
    if (await port.exists(joinLogical(port.root, `state/covers/${id}.cover`))) { coverPresent = true; break; }
  }
  if (!coverPresent) throw new Error("cover_missing");
  let freedBytes = Number(edState.size) || 0;
  if (port.stat) {
    const stat = await port.stat(absFile).catch(() => undefined);
    if (stat?.isFile) freedBytes = stat.size;
  }
  await port.remove(absFile);
  for (const lb of Object.values(lib.books)) {
    const ed = lb.editions?.[hash];
    if (!ed) continue;
    ed.availability = "evicted";
    ed.evictedAt = now;
    ed.evictedBy = input.evictedBy;
    if (input.evictedBy === "manual") delete ed.pinnedLocal;
    delete ed.localPath;
    if (input.verifiedRemote) {
      ed.remote = {
        ...(ed.remote ?? { provider: "google-drive" }),
        provider: "google-drive",
        verifiedSha256: input.verifiedRemote.sha256,
        verifiedSize: input.verifiedRemote.size,
        verifiedAt: input.verifiedRemote.verifiedAt,
      };
    }
  }
  return { fileHash: hash, freedBytes };
}
