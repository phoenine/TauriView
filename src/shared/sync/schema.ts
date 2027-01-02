/**
 * Schema v2 types and constants for the cross-device merge foundation.
 * Pure module: no I/O, no platform APIs.
 */
import type { DictionarySnapshot } from "../dictionary/stardict";

export const SCHEMA_VERSION = 2 as const;
export const DEVICE_FILE_SCHEMA_VERSION = 2 as const;
export const BOOK_SHARD_SCHEMA_VERSION = 2 as const;
export const NORMALIZER_VERSION = 1 as const;

export const MIN_CHAPTER_CHARS = 40;
export const MIN_BOOK_CHARS = 200;
export const ANCHOR_CONTEXT_LIMIT = 48;
export const TOMBSTONE_MIN_AGE_DAYS = 180;
export const BACKUP_KEEP_MIGRATION = 3;
export const BACKUP_KEEP_SYNC = 5;
export const BACKUP_SYNC_MAX_AGE_DAYS = 30;

export type HashHex = string;
export type DeviceId = string;
export type BookId = string;
export type BookKind = "epub" | "pdf";

export interface ChapterFingerprint {
  index: number;
  href: string;
  textHash: HashHex;
  charCount: number;
}

export interface ContentIdentity {
  scheme: "epub-text-v1";
  normalizerVersion: typeof NORMALIZER_VERSION;
  spineCount: number;
  chapters: ChapterFingerprint[];
  chapterSetDigest: HashHex;
  textDigest: HashHex;
  totalChars: number;
  strong: boolean;
  computedAt: number;
}

export interface IdentityHints {
  title?: string;
  author?: string;
  language?: string;
  isbn10?: string;
  isbn13?: string;
  publisher?: string;
  sourceFileName?: string;
}

export interface EpubIdentity {
  bookId: BookId;
  fileHash: HashHex;
  size: number;
  content: ContentIdentity;
  hints: IdentityHints;
}

export interface HybridClock {
  wall: number;
  counter: number;
}

export interface FieldStamp<T> {
  value: T;
  hlc: HybridClock;
  deviceId: DeviceId;
  updatedAt: number;
}

export interface Anchor {
  quote: string;
  quoteNorm: string;
  quoteHash: HashHex;
  chapterHash?: HashHex;
  chapterIndexHint?: number;
  chapterHrefHint?: string;
  chapterTitle?: string;
  position?: { offset: number; occurrence: number; charLength: number };
  contextBefore?: string;
  contextAfter?: string;
  contextBeforeKey?: HashHex;
  contextAfterKey?: HashHex;
  originFileHash?: HashHex;
  originCfi?: string;
  originPercent?: number;
  normalizerVersion: typeof NORMALIZER_VERSION;
}

export type PlacementStatus = "located" | "relocated" | "pending";
export type RelocationFailureReason =
  | "edition-missing"
  | "chapter-missing"
  | "chapter-unreadable"
  | "invalid-cfi"
  | "text-not-found"
  | "ambiguous-context"
  | "ambiguous-occurrence"
  | "insufficient-anchor";

export type PlacementMethod =
  | "exact-cfi"
  | "text-context"
  | "text-unique"
  | "cross-chapter-text"
  | "manual"
  | "legacy-cfi";

export interface Placement {
  editionFileHash: HashHex;
  status: PlacementStatus;
  cfi?: string;
  chapterIndex?: number;
  chapterHash?: HashHex;
  chapterHref?: string;
  chapterTitle?: string;
  percent?: number;
  method?: PlacementMethod;
  placedKey?: HashHex;
  reason?: RelocationFailureReason;
  hlc: HybridClock;
  deviceId: DeviceId;
  updatedAt: number;
}

export type RevisionOp = "create" | "edit" | "delete" | "merge";
export type RevisionSource =
  | "reader"
  | "annotation-panel"
  | "ai"
  | "dictionary"
  | "migration-v1"
  | "manual-merge"
  | "sync";

export interface AnnotationRevision {
  revId: string;
  deviceId: DeviceId;
  hlc: HybridClock;
  updatedAt: number;
  createdAt?: number;
  source: RevisionSource;
  parents: string[];
  op: RevisionOp;
  color?: string;
  note?: string;
  fav?: boolean;
  dictionary?: DictionarySnapshot;
  mergedFrom?: string[];
}

export interface AnnotationConflict {
  kind: "note-diverged" | "delete-vs-edit";
  heads: string[];
  deletionRevIds?: string[];
  noteVersions?: string[];
}

export interface Annotation {
  id: string;
  anchor: Anchor;
  originAnchors: Anchor[];
  selectionKey: string;
  revisions: AnnotationRevision[];
  placements: Record<HashHex, Placement>;
  homeBookId?: BookId;
  aliases?: string[];
  createdAt: number;
  createdBy: DeviceId;
  conflict?: AnnotationConflict;
}

export type BookmarkRevisionOp = "create" | "delete";
export interface BookmarkRevision {
  revId: string;
  deviceId: DeviceId;
  hlc: HybridClock;
  updatedAt: number;
  parents: string[];
  op: BookmarkRevisionOp;
}

export interface Bookmark {
  id: string;
  anchor: Anchor;
  bookmarkKey: string;
  revisions: BookmarkRevision[];
  placements: Record<HashHex, Placement>;
  homeBookId?: BookId;
  aliases?: string[];
  createdAt: number;
  createdBy: DeviceId;
  deletedAt?: number;
  /** Set when an active create head coexists with a delete head (UI hint only). */
  deleteConflict?: boolean;
}

export interface ProgressRecord {
  deviceId: DeviceId;
  hlc: HybridClock;
  at: number;
  loc: string;
  percent: number;
  editionFileHash?: HashHex;
  chapterHash?: HashHex;
  anchor?: Pick<
    Anchor,
    "quote" | "quoteNorm" | "quoteHash" | "chapterHash" | "position" | "contextBefore" | "contextAfter"
  >;
  updatedAt: number;
}

export interface ProgressState {
  byDevice: Record<DeviceId, ProgressRecord>;
  latest?: ProgressRecord;
  local?: ProgressRecord;
}

export interface RemoteFileRef {
  provider: "google-drive";
  fileId?: string;
  revision?: string;
  modifiedTime?: number;
  lastSyncedAt?: number;
}

export interface EditionManifest {
  fileHash: HashHex;
  size: number;
  content: ContentIdentity;
  hints: IdentityHints;
  addedAt: number;
  addedBy: DeviceId;
  remote?: RemoteFileRef;
}

export interface BookMetaContribution {
  titleOverride?: FieldStamp<{ title: string; originalTitle?: string } | null>;
  authorOverride?: FieldStamp<string>;
  fav?: FieldStamp<boolean>;
  folder?: FieldStamp<string | null>;
  /** Omitted by default. Only deleteBookEverywhere writes true; only restore writes false. */
  deleted?: FieldStamp<boolean>;
}

export interface ManualWorkLink {
  kind: "confirmed-same-work";
  source?: "hint-prompt" | "explicit-add-edition";
  id: string;
  bookIdA: BookId;
  bookIdB: BookId;
  hlc: HybridClock;
  deviceId: DeviceId;
  updatedAt: number;
  deleted?: boolean;
}

export interface AuthoredAnnotationRecord {
  id: string;
  anchor?: Anchor;
  revisions: AnnotationRevision[];
  placements?: Record<HashHex, Placement>;
  aliases?: string[];
}

export interface AuthoredBookmarkRecord {
  id: string;
  anchor?: Anchor;
  revisions: BookmarkRevision[];
  placements?: Record<HashHex, Placement>;
  aliases?: string[];
}

export interface DeviceBookShard {
  schemaVersion: typeof BOOK_SHARD_SCHEMA_VERSION;
  kind: "device-book";
  bookId: BookId;
  deviceId: DeviceId;
  updatedAt: number;
  hlc: HybridClock;
  meta: BookMetaContribution;
  editions: EditionManifest[];
  annotations: AuthoredAnnotationRecord[];
  bookmarks: AuthoredBookmarkRecord[];
}

export interface DeviceLinksShard {
  schemaVersion: typeof BOOK_SHARD_SCHEMA_VERSION;
  kind: "device-links";
  deviceId: DeviceId;
  updatedAt: number;
  hlc: HybridClock;
  links: ManualWorkLink[];
}

export interface DeviceProgressShard {
  schemaVersion: typeof BOOK_SHARD_SCHEMA_VERSION;
  kind: "device-progress";
  bookId: BookId;
  deviceId: DeviceId;
  updatedAt: number;
  hlc: HybridClock;
  progress: ProgressRecord;
}

export interface DeviceStatsShard {
  schemaVersion: typeof BOOK_SHARD_SCHEMA_VERSION;
  kind: "device-stats";
  deviceId: DeviceId;
  updatedAt: number;
  hlc: HybridClock;
  days: Record<string, number>;
}

export interface ReadingStatsMerge {
  byDevice: Record<DeviceId, Record<string, number>>;
  totalByDate: Record<string, number>;
  diagnostics: string[];
}

export interface MergedBook {
  bookId: BookId;
  baseTitle: string;
  baseAuthor: string;
  titleOverride?: FieldStamp<{ title: string; originalTitle?: string } | null>;
  authorOverride?: FieldStamp<string>;
  fav: boolean;
  folder?: string;
  deleted: boolean;
  deletedHlc?: HybridClock;
  editions: EditionManifest[];
}

export interface MergedEdition extends EditionManifest {
  homeBookId: BookId;
}

export interface BookComponent {
  canonicalBookId: BookId;
  memberBookIds: BookId[];
  aliasBookIds: Record<BookId, BookId>;
  fileHashes: HashHex[];
  reasons: Array<"file-hash" | "text-digest" | "confirmed-link">;
  deleted: boolean;
}

export interface MergeInput {
  bookId: BookId;
  shards: DeviceBookShard[];
  progressShards: DeviceProgressShard[];
  localDeviceId: DeviceId;
}

export interface MergeOutput {
  book: MergedBook;
  editions: MergedEdition[];
  annotations: Annotation[];
  bookmarks: Bookmark[];
  progress: ProgressState;
  aliasMap: Record<string, string>;
  diagnostics: string[];
}

export interface WorkMergeInput {
  component: BookComponent;
  shards: DeviceBookShard[];
  progressShards: DeviceProgressShard[];
  workLinks: ManualWorkLink[];
  localDeviceId: DeviceId;
}

export interface WorkMergeOutput extends MergeOutput {
  component: BookComponent;
  workLinks: ManualWorkLink[];
}

export interface NoteVersionView {
  revId: string;
  note?: string;
  deviceId: DeviceId;
  updatedAt: number;
  isHead: boolean;
}

export interface AnnotationView {
  id: string;
  effective: { color: string; note?: string; fav: boolean; dictionary?: DictionarySnapshot } | null;
  noteVersions: NoteVersionView[];
  conflict?: AnnotationConflict;
  placements: Record<HashHex, Placement>;
  pending: boolean;
}

export interface HighlightSyncView {
  anchor: Anchor;
  originAnchors?: Anchor[];
  selectionKey: string;
  placements?: Record<HashHex, Placement>;
  pending?: boolean;
  pendingReason?: RelocationFailureReason;
  conflict?: AnnotationConflict;
  noteVersions?: NoteVersionView[];
  aliases?: string[];
}

export interface BookmarkSyncView {
  anchor: Anchor;
  bookmarkKey: string;
  placements?: Record<HashHex, Placement>;
  pending?: boolean;
  pendingReason?: RelocationFailureReason;
  aliases?: string[];
  deleteConflict?: boolean;
}

export interface PendingAnnotationItem {
  annotationId: string;
  quote: string;
  note?: string;
  chapterTitle?: string;
  reason: RelocationFailureReason;
  triedEditions: HashHex[];
}

export type LocalEditionAvailability = "local" | "missing" | "pending-download" | "evicted";

export interface LocalEditionRemoteState extends RemoteFileRef {
  /** Last remotely verified SHA-256 (matches fileHash) before eviction / sync. */
  verifiedSha256?: HashHex;
  /** Last remotely verified byte size. */
  verifiedSize?: number;
  /** Timestamp (ms) of the last remote integrity verification. */
  verifiedAt?: number;
}

export interface LocalEditionState {
  fileHash: HashHex;
  localPath?: string;
  sourcePath?: string;
  mtime?: number;
  size?: number;
  availability: LocalEditionAvailability;
  lastVerifiedAt?: number;
  remote?: LocalEditionRemoteState;
  /* Device-private local space optimization state (never written into books/sync shards). */
  /** User pinned this edition to always stay on this device (never auto-evicted). */
  pinnedLocal?: boolean;
  /** Last time the local reader opened this edition on this device (ms). */
  lastOpenedLocalAt?: number;
  /** Last time the edition body was downloaded/imported locally (ms), used for 24h cooldown. */
  downloadedAt?: number;
  /** Last time the local edition file was evicted (ms). */
  evictedAt?: number;
  /** Source of the last eviction: manual releases are never auto-downloaded again. */
  evictedBy?: "auto" | "manual";
}

export interface LocalBook {
  bookId: BookId;
  legacyIds: string[];
  activeEditionHash?: HashHex;
  hiddenOnThisDevice?: boolean;
  fingerprintPending?: { fileHash: HashHex; reason: string; detectedAt: number };
  editions: Record<HashHex, LocalEditionState>;
  caches?: {
    pagination?: { editionFileHash: HashHex; signature: string; perSpine: number[] };
    pageMap?: { editionFileHash: HashHex; sig: string; paths: string[]; multi?: number[] };
    tocMap?: Record<string, string>;
  };
  legacyLocal?: {
    kind: BookKind;
    legacyId: string;
    title: string;
    author: string;
    filePath?: string;
    annotations?: unknown[];
    bookmarks?: unknown[];
    progress?: { loc?: string; percent?: number; at: number };
  };
}

export interface LocalLibraryState {
  schemaVersion: 2;
  deviceId: DeviceId;
  updatedAt: number;
  books: Record<BookId, LocalBook>;
}

export interface DeviceFile {
  schemaVersion: 2;
  kind: "device";
  deviceId: DeviceId;
  createdAt: number;
  hlc: HybridClock;
  nextSeq: number;
}

export function emptyLocalLibrary(deviceId: DeviceId, now = 0): LocalLibraryState {
  return { schemaVersion: 2, deviceId, updatedAt: now, books: {} };
}

export function validateHashHex(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

export function validateBookId(value: string): boolean {
  return /^bk_[0-9a-f]{32}$/.test(value) || /^bk_local_[0-9a-f]{24}$/.test(value);
}

export function validateDeviceId(value: string): boolean {
  return /^dev_[0-9a-f-]{36}$/.test(value);
}

export function normalizeShard(input: unknown): DeviceBookShard | undefined {
  if (!input || typeof input !== "object") return undefined;
  const shard = input as Partial<DeviceBookShard>;
  if (shard.kind !== "device-book") return undefined;
  if (typeof shard.schemaVersion !== "number" || shard.schemaVersion > SCHEMA_VERSION) return undefined;
  if (!shard.bookId || typeof shard.bookId !== "string" || !shard.deviceId || typeof shard.deviceId !== "string") {
    return undefined;
  }
  return {
    schemaVersion: BOOK_SHARD_SCHEMA_VERSION,
    kind: "device-book",
    bookId: shard.bookId,
    deviceId: shard.deviceId,
    updatedAt: Number(shard.updatedAt) || 0,
    hlc: shard.hlc ?? { wall: 0, counter: 0 },
    meta: shard.meta ?? {},
    editions: Array.isArray(shard.editions) ? shard.editions : [],
    annotations: Array.isArray(shard.annotations) ? shard.annotations : [],
    bookmarks: Array.isArray(shard.bookmarks) ? shard.bookmarks : [],
  };
}

export function normalizeLinksShard(input: unknown): DeviceLinksShard | undefined {
  if (!input || typeof input !== "object") return undefined;
  const shard = input as Partial<DeviceLinksShard>;
  if (shard.kind !== "device-links") return undefined;
  if (typeof shard.schemaVersion !== "number" || shard.schemaVersion > SCHEMA_VERSION) return undefined;
  if (!shard.deviceId || typeof shard.deviceId !== "string") return undefined;
  return {
    schemaVersion: BOOK_SHARD_SCHEMA_VERSION,
    kind: "device-links",
    deviceId: shard.deviceId,
    updatedAt: Number(shard.updatedAt) || 0,
    hlc: shard.hlc ?? { wall: 0, counter: 0 },
    links: Array.isArray(shard.links) ? shard.links : [],
  };
}

export function normalizeProgressShard(input: unknown): DeviceProgressShard | undefined {
  if (!input || typeof input !== "object") return undefined;
  const shard = input as Partial<DeviceProgressShard>;
  if (shard.kind !== "device-progress") return undefined;
  if (typeof shard.schemaVersion !== "number" || shard.schemaVersion > SCHEMA_VERSION) return undefined;
  if (!shard.bookId || typeof shard.bookId !== "string") return undefined;
  if (!shard.deviceId || typeof shard.deviceId !== "string") return undefined;
  if (!shard.progress || typeof shard.progress !== "object") return undefined;
  return {
    schemaVersion: BOOK_SHARD_SCHEMA_VERSION,
    kind: "device-progress",
    bookId: shard.bookId,
    deviceId: shard.deviceId,
    updatedAt: Number(shard.updatedAt) || 0,
    hlc: shard.hlc ?? { wall: 0, counter: 0 },
    progress: shard.progress,
  };
}

export function normalizeStatsShard(input: unknown): DeviceStatsShard | undefined {
  if (!input || typeof input !== "object") return undefined;
  const shard = input as Partial<DeviceStatsShard>;
  if (shard.kind !== "device-stats") return undefined;
  if (typeof shard.schemaVersion !== "number" || shard.schemaVersion > SCHEMA_VERSION) return undefined;
  if (!shard.deviceId || typeof shard.deviceId !== "string") return undefined;
  if (!shard.days || typeof shard.days !== "object" || Array.isArray(shard.days)) return undefined;
  return {
    schemaVersion: BOOK_SHARD_SCHEMA_VERSION,
    kind: "device-stats",
    deviceId: shard.deviceId,
    updatedAt: Number(shard.updatedAt) || 0,
    hlc: shard.hlc ?? { wall: 0, counter: 0 },
    days: shard.days as Record<string, number>,
  };
}
