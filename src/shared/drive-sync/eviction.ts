/**
 * Pure local space optimization / eviction policy logic (Item #209).
 *
 * Zero I/O and zero platform APIs: shared by the sync engine, UI, and unit tests.
 * Hard safety invariants (docs/proposals/cloud-ondemand-books.md):
 * - PDF / non-syncable editions are hard-locked and NEVER evicted.
 * - Eviction requires connected & healthy Drive sync, fullIndexValid, empty outbox for the
 *   edition/component, no cloud-missing warning, and a matching remote SHA-256 + size.
 * - Reading protections apply to automatic eviction (open reader, hero book, pinned local,
 *   active reading within keepReadingDays, top keepReadingCount recent reading books,
 *   24h cooldown after download/import, done/unstarted policies).
 * - Manual release is allowed for protected-but-safe books (except open reader / hard locks);
 *   pinnedLocal is allowed manually (with unpin) and open-reader book requires closing first.
 */
import type {
  BookSyncStatus,
  CloudNewBookDownloadPolicy,
  DriveSyncConfig,
  EvictedBookPolicy,
  SyncGlobalState,
  SyncStatusSnapshot,
  UnstartedBookPolicy,
} from "./types";

export const MS_PER_HOUR = 3_600_000;
export const EVICTION_MS_PER_DAY = 86_400_000;
export const COOLDOWN_24H_MS = 24 * MS_PER_HOUR;
export const DONE_GRACE_7D_MS = 7 * EVICTION_MS_PER_DAY;
export const UNSTARTED_GRACE_7D_MS = 7 * EVICTION_MS_PER_DAY;

export type ReadingStatus = "unstarted" | "reading" | "done";

export interface EvictionPolicySettings {
  autoOffloadEnabled: boolean;
  keepReadingDays: number;
  keepReadingCount: number;
  donePolicy: EvictedBookPolicy;
  unstartedPolicy: UnstartedBookPolicy;
}

export function evictionPolicyFromConfig(config: Pick<
  DriveSyncConfig,
  "autoOffloadEnabled" | "keepReadingDays" | "keepReadingCount" | "donePolicy" | "unstartedPolicy"
>): EvictionPolicySettings {
  return {
    autoOffloadEnabled: Boolean(config.autoOffloadEnabled),
    keepReadingDays: Number.isFinite(config.keepReadingDays) ? config.keepReadingDays : 14,
    keepReadingCount: Number.isFinite(config.keepReadingCount) ? config.keepReadingCount : 3,
    donePolicy: config.donePolicy ?? "after_sync",
    unstartedPolicy: config.unstartedPolicy ?? "after_24h",
  };
}

export function readingStatusOf(percent: number): ReadingStatus {
  if (percent >= 0.99) return "done";
  if (percent > 0.001) return "reading";
  return "unstarted";
}

export interface EvictionBookSnapshot {
  bookId: string;
  canonicalBookId: string;
  memberBookIds?: string[];
  title: string;
  kind: "epub" | "pdf";
  syncable: boolean;
  availability: string;
  isLocal: boolean;
  fileHash?: string;
  size: number;
  pinnedLocal: boolean;
  addedAt: number;
  downloadedAt?: number;
  lastOpenedLocalAt?: number;
  evictedAt?: number;
  evictedBy?: "auto" | "manual";
  percent: number;
  lastReadAt?: number;
  coverPresent?: boolean;
}

export interface RemoteEvictionEvidence {
  fileId: string;
  trashed?: boolean;
  sha256Checksum?: string;
  size?: number | string;
  appProperties?: Record<string, string>;
}

export interface EvictionSyncContext {
  connected: boolean;
  enabled: boolean;
  pausedManual: boolean;
  globalState: SyncGlobalState;
  fullIndexValid: boolean;
  cloudMissing: boolean;
  outboxPending: boolean;
  remoteEntry?: RemoteEvictionEvidence;
  /** Internal: auto eviction runs at the tail of a successful sync pass before state flips to idle. */
  allowWhileSyncing?: boolean;
}

export interface EvictionEvaluationContext {
  now: number;
  settings: EvictionPolicySettings;
  openReaderBookId?: string;
  heroBookId?: string;
  topRecentReadingIds?: string[];
}

export type EvictionBlockCode =
  | "eligible"
  | "cloud_only"
  | "pdf_hard_lock"
  | "not_syncable"
  | "sync_disabled"
  | "not_connected"
  | "sync_paused"
  | "sync_offline"
  | "sync_auth_expired"
  | "sync_in_progress"
  | "sync_error"
  | "full_index_invalid"
  | "outbox_pending"
  | "cloud_missing"
  | "remote_missing"
  | "remote_hash_mismatch"
  | "remote_size_mismatch"
  | "remote_checksum_unavailable"
  | "reader_open"
  | "pinned_local"
  | "hero_book"
  | "recent_reading"
  | "recent_keep_count"
  | "cooldown_24h"
  | "done_keep_local"
  | "done_grace"
  | "unstarted_keep_local"
  | "unstarted_grace"
  | "auto_disabled";

export const EVICTION_REASON_LABEL: Record<EvictionBlockCode, string> = {
  eligible: "已同步云端且可安全释放",
  cloud_only: "仅在云端（本地无正文副本）",
  pdf_hard_lock: "PDF 当前仅本机保存，尚未接入云同步（安全保护）",
  not_syncable: "本机唯一副本且未接入云同步（安全保护）",
  sync_disabled: "云同步未开启（安全保护）",
  not_connected: "未连接 Google Drive（安全保护）",
  sync_paused: "云同步已暂停（安全保护）",
  sync_offline: "离线状态下无法实时复检云端副本，暂禁释放",
  sync_auth_expired: "Google Drive 授权已失效，请重新登录后再释放",
  sync_in_progress: "正在同步中，请等待同步完成后再释放",
  sync_error: "云同步异常，已暂停释放本地文件（安全保护）",
  full_index_invalid: "云端索引尚未完整校验（安全保护）",
  outbox_pending: "尚有未上传的书籍/批注分片（安全保护）",
  cloud_missing: "云端副本已被移除，已锁定本机副本（安全保护）",
  remote_missing: "云端尚未确认存在完整副本（安全保护）",
  remote_hash_mismatch: "云端 SHA-256 与本地文件不一致（安全保护）",
  remote_size_mismatch: "云端文件大小与本地不一致（安全保护）",
  remote_checksum_unavailable: "云端条目缺少 SHA-256 校验值，需先完成实时校验",
  reader_open: "当前阅读器正在打开此书，请先关闭阅读中的书籍",
  pinned_local: "已手动固定「始终保留在本地」（自动清理跳过）",
  hero_book: "首页「继续阅读」主书（自动清理跳过）",
  recent_reading: "活跃在读（最近阅读在保留天数内，自动清理跳过）",
  recent_keep_count: "命中最近保底在读书籍（自动清理跳过）",
  cooldown_24h: "导入/下载不满 24 小时冷却保护（自动清理跳过）",
  done_keep_local: "策略设为「已读完始终保留本地」（自动清理跳过）",
  done_grace: "读完未满 7 天保留期（自动清理跳过）",
  unstarted_keep_local: "策略设为「未开始始终保留本地」（自动清理跳过）",
  unstarted_grace: "未开始入库不满保留期（自动清理跳过）",
  auto_disabled: "自动优化未开启（仅手动释放）",
};

export interface EvictionEvaluation {
  manualEligible: boolean;
  autoEligible: boolean;
  /** Hard safety gate false => neither auto nor manual may ever evict. */
  hardBlocked: boolean;
  reasonCode: EvictionBlockCode;
  reasonLabel: string;
  category: "evictable" | "protected" | "hard_locked" | "cloud_only";
  /** UI may still invoke a live-verified manual attempt when only the cached checksum is missing. */
  canAttemptLiveManual: boolean;
  readingStatus: ReadingStatus;
}

function result(
  partial: Partial<EvictionEvaluation> & { reasonCode: EvictionBlockCode; readingStatus: ReadingStatus },
): EvictionEvaluation {
  const reasonLabel = partial.reasonLabel ?? EVICTION_REASON_LABEL[partial.reasonCode];
  const hardBlocked = Boolean(partial.hardBlocked);
  const manualEligible = Boolean(partial.manualEligible);
  const autoEligible = Boolean(partial.autoEligible);
  const category = partial.category ?? (
    hardBlocked ? "hard_locked" : manualEligible || autoEligible ? "evictable" : "protected"
  );
  return {
    manualEligible,
    autoEligible,
    hardBlocked,
    reasonCode: partial.reasonCode,
    reasonLabel,
    category,
    canAttemptLiveManual: Boolean(partial.canAttemptLiveManual),
    readingStatus: partial.readingStatus,
  };
}

function hardBlock(
  reasonCode: EvictionBlockCode,
  readingStatus: ReadingStatus,
  category: EvictionEvaluation["category"] = "hard_locked",
  canAttemptLiveManual = false,
): EvictionEvaluation {
  return result({
    manualEligible: false,
    autoEligible: false,
    hardBlocked: true,
    reasonCode,
    reasonLabel: EVICTION_REASON_LABEL[reasonCode],
    category,
    canAttemptLiveManual,
    readingStatus,
  });
}

export function computeTopRecentReadingIds(
  books: EvictionBookSnapshot[],
  keepCount: number,
): string[] {
  if (!Number.isFinite(keepCount) || keepCount <= 0) return [];
  return books
    .filter((b) => readingStatusOf(b.percent) === "reading")
    .sort((a, b) => (b.lastReadAt ?? 0) - (a.lastReadAt ?? 0) || a.bookId.localeCompare(b.bookId))
    .slice(0, Math.floor(keepCount))
    .map((b) => b.bookId);
}

export function computeHeroBookId(books: EvictionBookSnapshot[]): string | undefined {
  let best: { id: string; at: number } | undefined;
  for (const b of books) {
    const at = b.lastReadAt ?? 0;
    if (!at) continue;
    // Only an active "reading" hero book is protected; finished books should remain auto-evictable.
    if (readingStatusOf(b.percent) !== "reading") continue;
    if (!best || at > best.at || (at === best.at && b.bookId < best.id)) {
      best = { id: b.bookId, at };
    }
  }
  return best?.id;
}

/**
 * Full eviction evaluation:
 * 1. Hard safety gates (format/PDF, sync health, outbox, remote SHA-256/size/trashed/cloud missing).
 * 2. Manual eligibility (blocks PDF/non-syncable/unsynced/reader-open; allows pinned/hero/reading).
 * 3. Automatic retention policy (reading protections, policies, 24h cooldown).
 */
export function evaluateEvictionEligibility(
  book: EvictionBookSnapshot,
  sync: EvictionSyncContext,
  ctx: EvictionEvaluationContext,
): EvictionEvaluation {
  const readingStatus = readingStatusOf(book.percent);

  // PDF / non-syncable hard lock — never release automatically or manually.
  if (book.kind === "pdf") return hardBlock("pdf_hard_lock", readingStatus);
  if (!book.syncable) return hardBlock("not_syncable", readingStatus);
  if (!book.isLocal || book.availability !== "local") {
    return hardBlock("cloud_only", readingStatus, "cloud_only");
  }
  if (!book.fileHash) return hardBlock("not_syncable", readingStatus);

  // Gate 1: sync status & format.
  if (!sync.enabled) return hardBlock("sync_disabled", readingStatus);
  if (!sync.connected) return hardBlock("not_connected", readingStatus);
  if (sync.pausedManual) return hardBlock("sync_paused", readingStatus);
  if (sync.globalState === "auth_expired") return hardBlock("sync_auth_expired", readingStatus);
  if (sync.globalState === "paused_offline") return hardBlock("sync_offline", readingStatus);
  if (sync.globalState === "disabled" || sync.globalState === "signed_out") {
    return hardBlock("sync_disabled", readingStatus);
  }
  if (sync.globalState === "syncing" && !sync.allowWhileSyncing) {
    return hardBlock("sync_in_progress", readingStatus);
  }
  if (sync.globalState === "error" || sync.globalState === "quota_exceeded" || sync.globalState === "disk_full") {
    return hardBlock("sync_error", readingStatus);
  }
  if (!sync.fullIndexValid) return hardBlock("full_index_invalid", readingStatus);

  // Gate 2: outbox empty for edition & component shards.
  if (sync.outboxPending) return hardBlock("outbox_pending", readingStatus);

  // Gate 3: remote existence & fingerprint (cached; engine performs live recheck before delete).
  if (sync.cloudMissing) return hardBlock("cloud_missing", readingStatus);
  const remote = sync.remoteEntry;
  if (!remote || remote.trashed) return hardBlock("remote_missing", readingStatus);
  const remoteHash = remote.appProperties?.tv_file_hash ?? remote.appProperties?.tv_hash;
  if (remoteHash && remoteHash !== book.fileHash) {
    return hardBlock("remote_hash_mismatch", readingStatus);
  }
  if (!remote.sha256Checksum) {
    return hardBlock("remote_checksum_unavailable", readingStatus, "hard_locked", true);
  }
  if (remote.sha256Checksum !== book.fileHash) {
    return hardBlock("remote_hash_mismatch", readingStatus);
  }
  const remoteSize = Number(remote.size);
  if (!Number.isFinite(remoteSize) || remoteSize <= 0) {
    return hardBlock("remote_checksum_unavailable", readingStatus, "hard_locked", true);
  }
  const localSize = Number(book.size) || 0;
  if (localSize > 0 && remoteSize !== localSize) {
    return hardBlock("remote_size_mismatch", readingStatus);
  }

  // Hard gate passed. Manual P0: current open reader requires closing the book first.
  if (ctx.openReaderBookId && ctx.openReaderBookId === book.bookId) {
    return hardBlock("reader_open", readingStatus, "hard_locked");
  }

  // Manual eligibility is now granted; automatic eligibility applies retention policies.
  const blockedAuto = (code: EvictionBlockCode): EvictionEvaluation =>
    result({
      manualEligible: true,
      autoEligible: false,
      hardBlocked: false,
      reasonCode: code,
      reasonLabel: EVICTION_REASON_LABEL[code],
      category: "protected",
      readingStatus,
      canAttemptLiveManual: false,
    });
  const autoOk = (): EvictionEvaluation =>
    result({
      manualEligible: true,
      autoEligible: true,
      hardBlocked: false,
      reasonCode: "eligible",
      reasonLabel: EVICTION_REASON_LABEL.eligible,
      category: "evictable",
      readingStatus,
      canAttemptLiveManual: false,
    });

  // Retention eligibility is independent of the global auto-offload switch so the settings pane
  // can preview/clean evictable books while automatic background cleanup remains OFF by default.
  if (book.pinnedLocal) return blockedAuto("pinned_local");
  if (ctx.heroBookId && ctx.heroBookId === book.bookId) return blockedAuto("hero_book");

  // P3: 24h cooldown since download/import.
  const cooledFrom = Math.max(Number(book.downloadedAt) || 0, Number(book.addedAt) || 0);
  if (cooledFrom > 0 && ctx.now - cooledFrom < COOLDOWN_24H_MS) return blockedAuto("cooldown_24h");

  const lastActivity = Math.max(
    Number(book.lastReadAt) || 0,
    Number(book.lastOpenedLocalAt) || 0,
  );

  if (readingStatus === "done") {
    if (ctx.settings.donePolicy === "keep_local") return blockedAuto("done_keep_local");
    if (ctx.settings.donePolicy === "after_7d") {
      const doneAt = lastActivity || Number(book.addedAt) || 0;
      if (ctx.now - doneAt < DONE_GRACE_7D_MS) return blockedAuto("done_grace");
    }
    return autoOk();
  }

  if (readingStatus === "reading") {
    const keepDaysMs = Math.max(0, Number(ctx.settings.keepReadingDays) || 0) * EVICTION_MS_PER_DAY;
    if (lastActivity > 0 && keepDaysMs > 0 && ctx.now - lastActivity <= keepDaysMs) {
      return blockedAuto("recent_reading");
    }
    const keepCount = Math.max(0, Math.floor(Number(ctx.settings.keepReadingCount) || 0));
    if (keepCount > 0) {
      const top = ctx.topRecentReadingIds
        ? new Set(ctx.topRecentReadingIds)
        : new Set<string>();
      if (ctx.topRecentReadingIds === undefined) {
        // Caller did not precompute; conservatively treat reading book as protected when keepCount > 0.
        return blockedAuto("recent_keep_count");
      }
      if (top.has(book.bookId)) return blockedAuto("recent_keep_count");
    }
    return autoOk();
  }

  // unstarted
  if (ctx.settings.unstartedPolicy === "keep_local") return blockedAuto("unstarted_keep_local");
  if (ctx.settings.unstartedPolicy === "after_7d") {
    const base = Number(book.addedAt) || 0;
    if (base > 0 && ctx.now - base < UNSTARTED_GRACE_7D_MS) return blockedAuto("unstarted_grace");
  }
  return autoOk();
}

export interface SpaceOptimizationSummaryInput {
  books: EvictionBookSnapshot[];
  syncForBook: (book: EvictionBookSnapshot) => EvictionSyncContext;
  context: EvictionEvaluationContext;
}

export interface SpaceOptimizationItem {
  book: EvictionBookSnapshot;
  evaluation: EvictionEvaluation;
}

export interface SpaceOptimizationSummary {
  localBooks: number;
  cloudBooks: number;
  localBytes: number;
  readingBytes: number;
  evictableBytes: number;
  localOnlyBytes: number;
  evictable: SpaceOptimizationItem[];
  protected: SpaceOptimizationItem[];
  localOnly: SpaceOptimizationItem[];
  cloudOnly: SpaceOptimizationItem[];
  all: SpaceOptimizationItem[];
}

export function summarizeSpaceOptimization(input: SpaceOptimizationSummaryInput): SpaceOptimizationSummary {
  const all: SpaceOptimizationItem[] = input.books.map((book) => ({
    book,
    evaluation: evaluateEvictionEligibility(book, input.syncForBook(book), input.context),
  }));
  const local = all.filter((x) => x.book.isLocal && x.book.availability === "local");
  const cloudOnly = all.filter((x) => !x.book.isLocal || x.book.availability !== "local");
  const evictable: SpaceOptimizationItem[] = [];
  const protectedItems: SpaceOptimizationItem[] = [];
  const localOnly: SpaceOptimizationItem[] = [];
  let readingBytes = 0;
  let evictableBytes = 0;
  let localOnlyBytes = 0;
  let localBytes = 0;
  for (const item of local) {
    const size = Math.max(0, Number(item.book.size) || 0);
    localBytes += size;
    if (item.evaluation.category === "hard_locked") {
      localOnly.push(item);
      localOnlyBytes += size;
    } else if (item.evaluation.autoEligible) {
      evictable.push(item);
      evictableBytes += size;
    } else {
      protectedItems.push(item);
      readingBytes += size;
    }
  }
  return {
    localBooks: local.length,
    cloudBooks: cloudOnly.length,
    localBytes,
    readingBytes,
    evictableBytes,
    localOnlyBytes,
    evictable,
    protected: protectedItems,
    localOnly,
    cloudOnly,
    all,
  };
}

export function shouldShowAutoOffloadGuide(
  snap: SyncStatusSnapshot | null | undefined,
  config: Pick<DriveSyncConfig, "enabled" | "pausedManual" | "autoOffloadEnabled" | "autoOffloadGuideDismissed"> | null | undefined,
): boolean {
  if (!snap || !config) return false;
  if (!snap.auth?.connected || !config.enabled || config.pausedManual) return false;
  if (config.autoOffloadEnabled || config.autoOffloadGuideDismissed) return false;
  if (snap.lastSyncedAt === undefined || snap.lastSyncedAt === null) return false;
  return snap.state === "idle";
}

export function autoDownloadPolicyFromConfig(config: Pick<DriveSyncConfig, "autoDownloadMaxMb" | "autoDownloadPolicy">): CloudNewBookDownloadPolicy {
  if (config.autoDownloadPolicy) return config.autoDownloadPolicy;
  if (!config.autoDownloadMaxMb || config.autoDownloadMaxMb <= 0) return "on_demand";
  if (config.autoDownloadMaxMb >= 2048) return "all";
  return "up_to_50mb";
}

export function applyAutoDownloadPolicy(
  policy: CloudNewBookDownloadPolicy,
): { autoDownloadPolicy: CloudNewBookDownloadPolicy; autoDownloadMaxMb: number } {
  switch (policy) {
    case "on_demand":
      return { autoDownloadPolicy: policy, autoDownloadMaxMb: 0 };
    case "reading_only":
      return { autoDownloadPolicy: policy, autoDownloadMaxMb: 50 };
    case "up_to_50mb":
      return { autoDownloadPolicy: policy, autoDownloadMaxMb: 50 };
    case "all":
      return { autoDownloadPolicy: policy, autoDownloadMaxMb: 2048 };
  }
}

export function effectiveBookSyncStatus(
  book: { id: string; syncable?: boolean; localAvailability?: string; kind?: string },
  snap: SyncStatusSnapshot | null | undefined,
): BookSyncStatus | "pending_fingerprint" | null {
  const fromEngine = snap?.bookStatuses?.[book.id];
  if (fromEngine) return fromEngine;
  if (book.syncable) {
    if (book.localAvailability === "cloud-only") return "cloud_only";
    if (book.localAvailability === "missing") return "cloud_only";
  }
  return null;
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}
