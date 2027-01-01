/**
 * v1 -> v2 migration: plan-first backup state machine + pure conversion.
 * All disk access goes through StoragePort; workspace paths are logical to books/.
 */
import type {
  AnnotationRevision, AuthoredAnnotationRecord, AuthoredBookmarkRecord, BookId, ContentIdentity,
  DeviceBookShard, DeviceFile, DeviceProgressShard, DeviceStatsShard, EditionManifest, FieldStamp,
  HashHex, LocalBook, LocalEditionState, LocalLibraryState, ProgressRecord,
} from "./schema";
import type { EpubIdentity, BookmarkRevision } from "./schema";
import {
  BOOK_SHARD_SCHEMA_VERSION, SCHEMA_VERSION, validateBookId, validateDeviceId, validateHashHex,
} from "./schema";
import {
  BACKUPS_DIR, LOCAL_LIBRARY_FILE, MIGRATION_LOCK_FILE, MIGRATION_MARKER_FILE,
  bookFileRelPath, booksFilesRelPath, coverRelPath, joinLogical, legacyPdfDirRelPath,
  normalizePathSeparators, progressShardRelPath, shardRelPath, statsShardRelPath,
} from "./layout";
import type {
  MigrationMarker, MigrationSummary, MigrationStatus, StoragePort, V1BackupManifest,
} from "./backup";
import {
  buildBooksPlan, joinAbs, readBackupManifest, walkTree, writeBackupManifest,
} from "./backup";
import { ensureDevice, writeDevice } from "./device";
import { anchorFromSelection, quoteFingerprint } from "./identity";
import { normalizeShard, normalizeProgressShard, normalizeStatsShard, normalizeLinksShard } from "./schema";
import { sanitizeStatsDays } from "./stats";
import { isValidCalendarDate, sha256HexSync } from "./text";

/* ================= v1 shapes (local to migration) ================= */

export interface V1Highlight {
  id: string;
  cfi: string;
  text: string;
  color?: string;
  note?: string;
  chapter?: string;
  percent?: number;
  fav?: boolean;
  createdAt?: number;
  updatedAt?: number;
  dictionary?: unknown;
}

export interface V1Bookmark {
  id: string;
  cfi: string;
  chapter?: string;
  percent?: number;
  createdAt?: number;
}

export interface V1BookMeta {
  id: string;
  title?: string;
  author?: string;
  kind?: string;
  size?: number;
  addedAt?: number;
  mtime?: number;
  filePath?: string;
  sourcePath?: string;
  pagination?: { signature: string; perSpine: number[] };
  pageMap?: { sig: string; paths: string[]; multi?: number[] };
  fav?: boolean;
  folder?: string;
  tocMap?: Record<string, string>;
  titleEdited?: boolean;
  originalTitle?: string;
}

export interface V1LibraryFile {
  version: number;
  books: V1BookMeta[];
  progress: Record<string, { loc?: string; percent?: number; at: number }>;
}

export interface V1BookSnapshot {
  meta: V1BookMeta;
  filePresent: boolean;
  identity?: EpubIdentity;
  fingerprintError?: string;
  computedFileHash?: string;
  sourceAbsPath?: string;
  backupSourceFiles?: string[];
  annotations: V1Highlight[];
  bookmarks: V1Bookmark[];
  progress?: { loc?: string; percent?: number; at: number };
}

export interface V1Snapshot {
  root: string;
  library: V1LibraryFile;
  books: V1BookSnapshot[];
  statsLog?: Record<string, number>;
  device: DeviceFile;
  now: number;
}

export interface LegacyMapping {
  bookId: string;
  syncable: boolean;
  kind: "epub" | "pdf";
}

export interface V1Converted {
  bookShards: DeviceBookShard[];
  progressShards: DeviceProgressShard[];
  statsShard: DeviceStatsShard;
  localLibrary: LocalLibraryState;
  device: DeviceFile;
  legacyMappings: Record<string, LegacyMapping>;
  coverMappings: Array<{ legacyId: string; bookId: string; sourceRel: string }>;
  legacyCopies: Array<{
    legacyId: string;
    toDirRel: string;
    entries: Array<{ fromRel: string; name: string }>;
  }>;
  summary: MigrationSummary;
  diagnostics: string[];
  orphans: string[];
}

export function localLegacyBookId(legacyId: string): BookId {
  return `bk_local_${sha256HexSync(`legacy:${legacyId}`).slice(0, 24)}`;
}

function spineIndexFromCfi(cfi: string | undefined): number | undefined {
  if (!cfi) return undefined;
  const m = /^epubcfi\(\/(\d+)\/(\d+)/.exec(cfi);
  if (!m) return undefined;
  const pos = Math.floor(parseInt(m[2], 10) / 2 - 1);
  return Number.isFinite(pos) ? pos : undefined;
}

function validSpineIndex(cfi: string | undefined, content: ContentIdentity): number | undefined {
  const index = spineIndexFromCfi(cfi);
  if (index === undefined || index < 0) return undefined;
  if (index >= content.chapters.length && index >= content.spineCount) return undefined;
  return index;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/* ================= pure conversion ================= */

export function convertV1ToV2(snapshot: V1Snapshot): V1Converted {
  const now = snapshot.now;
  const device = clone(snapshot.device);
  const clockState = { hlc: { ...device.hlc }, nextSeq: Math.max(1, device.nextSeq) };
  const diagnostics: string[] = [];
  const tickTo = (floorMs: number): { wall: number; counter: number } => {
    const floor = Math.max(now, floorMs || 0);
    const wall = Math.max(floor, clockState.hlc.wall);
    if (wall === clockState.hlc.wall) clockState.hlc.counter += 1;
    else {
      clockState.hlc.wall = wall;
      clockState.hlc.counter = 0;
    }
    return { ...clockState.hlc };
  };
  const nextRevId = (): string => `${device.deviceId}:${clockState.nextSeq++}`;
  const stamp = <T,>(value: T, floorMs = now): FieldStamp<T> => ({
    value,
    hlc: tickTo(floorMs),
    deviceId: device.deviceId,
    updatedAt: now,
  });

  interface SyncGroup {
    bookId: BookId;
    books: V1BookSnapshot[];
  }
  const syncGroups = new Map<BookId, SyncGroup>();
  const legacySnapshots: V1BookSnapshot[] = [];
  for (const book of snapshot.books) {
    if (book.identity) {
      const id = book.identity.bookId;
      const group = syncGroups.get(id) ?? { bookId: id, books: [] };
      group.books.push(book);
      syncGroups.set(id, group);
    } else {
      legacySnapshots.push(book);
    }
  }

  const localLibrary: LocalLibraryState = {
    schemaVersion: 2,
    deviceId: device.deviceId,
    updatedAt: now,
    books: {},
  };
  const legacyMappings: Record<string, LegacyMapping> = {};
  const coverMappings: V1Converted["coverMappings"] = [];
  const legacyCopies: V1Converted["legacyCopies"] = [];
  const bookShards: DeviceBookShard[] = [];
  const progressShards: DeviceProgressShard[] = [];

  let epubCount = 0;
  let mergedDuplicateBooks = 0;
  let skipped = 0;
  let missing = 0;
  let pdfLegacy = 0;

  const orderedIds = [...syncGroups.keys()].sort();
  for (const bookId of orderedIds) {
    if (!validateBookId(bookId)) {
      diagnostics.push(`invalid-book-id:${bookId}`);
      continue;
    }
    const group = syncGroups.get(bookId)!;
    const books = group.books.slice().sort((a, b) => {
      const ao = Number(a.meta.addedAt) || 0, bo = Number(b.meta.addedAt) || 0;
      if (ao !== bo) return ao - bo;
      return (a.meta.id ?? "").localeCompare(b.meta.id ?? "");
    });
    epubCount += books.length;
    mergedDuplicateBooks += Math.max(0, books.length - 1);

    const legacyIds: string[] = [];
    for (const b of books) {
      if (b.meta.id && !legacyIds.includes(b.meta.id)) legacyIds.push(b.meta.id);
      legacyMappings[b.meta.id] = { bookId, syncable: true, kind: "epub" };
    }

    const editionsByHash = new Map<HashHex, { manifest: EditionManifest; meta: V1BookMeta }>();
    for (const b of books) {
      const identity = b.identity!;
      if (!editionsByHash.has(identity.fileHash)) {
        const manifest: EditionManifest = {
          fileHash: identity.fileHash,
          size: identity.size,
          content: clone(identity.content),
          hints: clone(identity.hints ?? {}),
          addedAt: Number(b.meta.addedAt) || now,
          addedBy: device.deviceId,
        };
        editionsByHash.set(identity.fileHash, { manifest, meta: b.meta });
      }
    }
    const editions = [...editionsByHash.values()].sort((a, b) => a.manifest.fileHash.localeCompare(b.manifest.fileHash));

    const localEditions: Record<HashHex, LocalEditionState> = {};
    for (const e of editions) {
      const fileHash = e.manifest.fileHash;
      localEditions[fileHash] = {
        fileHash,
        localPath: joinLogical(snapshot.root, bookFileRelPath(fileHash)),
        sourcePath: e.meta.sourcePath ?? e.meta.filePath,
        mtime: e.meta.mtime,
        size: e.manifest.size,
        availability: "local",
        lastVerifiedAt: now,
      };
    }
    const activeEntry = editions.slice().sort((a, b) => {
      const aa = Number(a.meta.addedAt) || 0, ba = Number(b.meta.addedAt) || 0;
      if (aa !== ba) return ba - aa;
      return a.manifest.fileHash.localeCompare(b.manifest.fileHash);
    })[0];
    const activeHash = activeEntry?.manifest.fileHash;
    const cacheEntry = activeEntry && (activeEntry.meta.pagination || activeEntry.meta.pageMap || activeEntry.meta.tocMap)
      ? activeEntry
      : editions.find((e) => e.meta.pagination || e.meta.pageMap || e.meta.tocMap);
    const cacheHash = cacheEntry?.manifest.fileHash;
    const cacheMeta = cacheEntry?.meta;
    const caches: NonNullable<LocalBook["caches"]> = {};
    if (cacheHash && cacheMeta?.pagination) {
      caches.pagination = {
        editionFileHash: cacheHash,
        signature: cacheMeta.pagination.signature,
        perSpine: Array.isArray(cacheMeta.pagination.perSpine) ? cacheMeta.pagination.perSpine.slice() : [],
      };
    }
    if (cacheHash && cacheMeta?.pageMap) {
      caches.pageMap = {
        editionFileHash: cacheHash,
        sig: cacheMeta.pageMap.sig,
        paths: Array.isArray(cacheMeta.pageMap.paths) ? cacheMeta.pageMap.paths.slice() : [],
        ...(cacheMeta.pageMap.multi ? { multi: cacheMeta.pageMap.multi.slice() } : {}),
      };
    }
    if (cacheMeta?.tocMap && typeof cacheMeta.tocMap === "object") {
      caches.tocMap = clone(cacheMeta.tocMap);
    }
    const localBook: LocalBook = {
      bookId,
      legacyIds,
      activeEditionHash: activeHash,
      editions: localEditions,
    };
    if (Object.keys(caches).length) localBook.caches = caches;
    localLibrary.books[bookId] = localBook;

    // meta contributions
    const meta: DeviceBookShard["meta"] = {};
    const titleEditedBook = books.find((b) => b.meta.titleEdited === true);
    if (titleEditedBook) {
      const title = titleEditedBook.meta.title ?? "";
      const originalTitle = titleEditedBook.meta.originalTitle ?? title;
      meta.titleOverride = stamp({ title, originalTitle });
    }
    const favBook = books.find((b) => b.meta.fav !== undefined);
    if (favBook) meta.fav = stamp(Boolean(favBook.meta.fav));
    const folderBook = books.find((b) => typeof b.meta.folder === "string" && b.meta.folder.length > 0);
    if (folderBook) meta.folder = stamp(folderBook.meta.folder as string);

    const records: AuthoredAnnotationRecord[] = [];
    const bookmarkRecords: AuthoredBookmarkRecord[] = [];
    let chosenProgress: { record: ProgressRecord; from: V1BookSnapshot } | undefined;

    for (const b of books) {
      const identity = b.identity!;
      const content = identity.content;
      const fileHash = identity.fileHash;
      for (const h of b.annotations ?? []) {
        if (!h || typeof h.id !== "string" || !h.id) continue;
        const legacyId = h.id;
        const quote = h.text ?? "";
        const fp = quoteFingerprint(quote);
        const spine = validSpineIndex(h.cfi, content);
        const chapter = spine !== undefined ? content.chapters[spine] : undefined;
        const anchor = anchorFromSelection({
          text: quote,
          quoteHash: fp.quoteHash,
          chapterHash: chapter?.textHash,
          chapterIndexHint: spine,
          chapterHrefHint: chapter?.href,
          chapterTitle: h.chapter,
          originFileHash: fileHash,
          originCfi: h.cfi || undefined,
          originPercent: h.percent,
        });
        const createdAt = Number(h.createdAt) || now;
        const updatedAt = Number(h.updatedAt ?? h.createdAt) || createdAt;
        const hlc = tickTo(Math.max(createdAt, updatedAt));
        const rev: AnnotationRevision = {
          revId: nextRevId(),
          deviceId: device.deviceId,
          hlc,
          updatedAt,
          createdAt,
          source: "migration-v1",
          parents: [],
          op: "create",
          color: h.color ?? "1",
        };
        if (h.note !== undefined && h.note.length > 0) rev.note = h.note;
        if (h.fav !== undefined) rev.fav = Boolean(h.fav);
        if (h.dictionary !== undefined) rev.dictionary = clone(h.dictionary) as AnnotationRevision["dictionary"];
        const placement = spine !== undefined && h.cfi
          ? {
              editionFileHash: fileHash,
              status: "located" as const,
              method: "legacy-cfi" as const,
              cfi: h.cfi,
              chapterIndex: spine,
              chapterHash: chapter?.textHash,
              chapterHref: chapter?.href,
              chapterTitle: h.chapter,
              percent: h.percent,
              hlc,
              deviceId: device.deviceId,
              updatedAt,
            }
          : {
              editionFileHash: fileHash,
              status: "pending" as const,
              reason: "invalid-cfi" as const,
              chapterIndex: spine,
              chapterHash: chapter?.textHash,
              chapterHref: chapter?.href,
              chapterTitle: h.chapter,
              percent: h.percent,
              hlc,
              deviceId: device.deviceId,
              updatedAt,
            };
        records.push({
          id: legacyId,
          anchor,
          revisions: [rev],
          placements: { [fileHash]: placement },
        });
      }

      for (const bm of b.bookmarks ?? []) {
        if (!bm || typeof bm.id !== "string" || !bm.id) continue;
        const fp = quoteFingerprint("");
        const spine = validSpineIndex(bm.cfi, content);
        const chapter = spine !== undefined ? content.chapters[spine] : undefined;
        const anchor = anchorFromSelection({
          text: "",
          quoteHash: fp.quoteHash,
          chapterHash: chapter?.textHash,
          chapterIndexHint: spine,
          chapterHrefHint: chapter?.href,
          chapterTitle: bm.chapter,
          originFileHash: fileHash,
          originCfi: bm.cfi || undefined,
          originPercent: bm.percent,
        });
        const createdAt = Number(bm.createdAt) || now;
        const hlc = tickTo(createdAt);
        const rev: BookmarkRevision = {
          revId: nextRevId(),
          deviceId: device.deviceId,
          hlc,
          updatedAt: createdAt,
          parents: [],
          op: "create",
        };
        const placement = spine !== undefined && bm.cfi
          ? {
              editionFileHash: fileHash,
              status: "located" as const,
              method: "legacy-cfi" as const,
              cfi: bm.cfi,
              chapterIndex: spine,
              chapterHash: chapter?.textHash,
              chapterHref: chapter?.href,
              chapterTitle: bm.chapter,
              percent: bm.percent,
              hlc,
              deviceId: device.deviceId,
              updatedAt: createdAt,
            }
          : {
              editionFileHash: fileHash,
              status: "pending" as const,
              reason: "invalid-cfi" as const,
              chapterIndex: spine,
              chapterHash: chapter?.textHash,
              chapterHref: chapter?.href,
              chapterTitle: bm.chapter,
              percent: bm.percent,
              hlc,
              deviceId: device.deviceId,
              updatedAt: createdAt,
            };
        bookmarkRecords.push({
          id: bm.id,
          anchor,
          revisions: [rev],
          placements: { [fileHash]: placement },
        });
      }

      if (b.progress && (b.progress.loc !== undefined || b.progress.percent !== undefined || Number(b.progress.at) > 0)) {
        const at = Number(b.progress.at) || now;
        if (!chosenProgress || at > chosenProgress.record.at) {
          const spine = spineIndexFromCfi(b.progress.loc);
          const chapter = spine !== undefined ? content.chapters[spine] : undefined;
          chosenProgress = {
            from: b,
            record: {
              deviceId: device.deviceId,
              hlc: { wall: 0, counter: 0 },
              at,
              loc: b.progress.loc ?? "",
              percent: Number.isFinite(Number(b.progress.percent)) ? Number(b.progress.percent) : 0,
              editionFileHash: fileHash,
              chapterHash: chapter?.textHash,
              updatedAt: at,
            },
          };
        }
      }

      if (b.meta.id) {
        const coverSourceRel = `${b.meta.id}.cover`;
        coverMappings.push({ legacyId: b.meta.id, bookId, sourceRel: coverSourceRel });
      }
    }

    const shard: DeviceBookShard = {
      schemaVersion: BOOK_SHARD_SCHEMA_VERSION,
      kind: "device-book",
      bookId,
      deviceId: device.deviceId,
      updatedAt: now,
      hlc: { ...clockState.hlc },
      meta,
      editions: editions.map((e) => e.manifest),
      annotations: records,
      bookmarks: bookmarkRecords,
    };
    bookShards.push(shard);

    if (chosenProgress) {
      const progress = chosenProgress.record;
      progress.hlc = tickTo(Math.max(now, progress.at));
      progressShards.push({
        schemaVersion: BOOK_SHARD_SCHEMA_VERSION,
        kind: "device-progress",
        bookId,
        deviceId: device.deviceId,
        updatedAt: now,
        hlc: progress.hlc,
        progress,
      });
    }
  }

  // Legacy local books: PDFs and EPUBs that failed fingerprinting / are missing.
  for (const b of legacySnapshots.slice().sort((x, y) => (x.meta.id ?? "").localeCompare(y.meta.id ?? ""))) {
    const legacyId = b.meta.id;
    if (!legacyId) continue;
    const kind: "epub" | "pdf" = b.meta.kind === "pdf" ? "pdf" : "epub";
    if (kind === "pdf") pdfLegacy++;
    else if (!b.filePresent) missing++;
    else {
      skipped++;
      diagnostics.push(`epub-skipped:${legacyId}:${b.fingerprintError ?? "fingerprint-failed"}`);
    }
    const bookId = localLegacyBookId(legacyId);
    legacyMappings[legacyId] = { bookId, syncable: false, kind };
    const legacyLocal: NonNullable<LocalBook["legacyLocal"]> = {
      kind,
      legacyId,
      title: b.meta.title ?? "",
      author: b.meta.author ?? "",
      annotations: clone(b.annotations ?? []),
      bookmarks: clone(b.bookmarks ?? []),
    };
    if (kind === "pdf" && b.filePresent) {
      legacyLocal.filePath = joinLogical(snapshot.root, `state/legacy/pdf/${legacyId}/${legacyId}.pdf`);
    } else if (b.sourceAbsPath && b.filePresent) {
      legacyLocal.filePath = b.sourceAbsPath;
    }
    if (b.progress) legacyLocal.progress = clone(b.progress);
    const localBook: LocalBook = {
      bookId,
      legacyIds: [legacyId],
      editions: {},
      legacyLocal,
    };
    if (kind === "epub" && b.filePresent && (b.computedFileHash || b.identity?.fileHash)) {
      const fileHash = b.computedFileHash ?? b.identity?.fileHash ?? "";
      if (validateHashHex(fileHash)) {
        localBook.fingerprintPending = {
          fileHash,
          reason: b.fingerprintError ?? "fingerprint-failed",
          detectedAt: now,
        };
      }
    }
    localLibrary.books[bookId] = localBook;
    coverMappings.push({ legacyId, bookId, sourceRel: `${legacyId}.cover` });
    if (kind === "pdf") {
      const entries: Array<{ fromRel: string; name: string }> = [];
      for (const rel of b.backupSourceFiles ?? []) {
        const name = rel.split("/").pop() ?? rel;
        if (name === `${legacyId}.pdf` || name === `${legacyId}.annotations.json` || name === `${legacyId}.bookmarks.json`) {
          entries.push({ fromRel: rel, name });
        }
      }
      entries.sort((x, y) => x.name.localeCompare(y.name));
      legacyCopies.push({ legacyId, toDirRel: legacyPdfDirRelPath(legacyId), entries });
    }
  }

  // Stable local library key order
  const sortedBooks: Record<BookId, LocalBook> = {};
  for (const key of Object.keys(localLibrary.books).sort()) sortedBooks[key] = localLibrary.books[key];
  localLibrary.books = sortedBooks;
  localLibrary.updatedAt = now;

  const { days, diagnostics: statsDiags } = sanitizeStatsDays(snapshot.statsLog ?? {});
  for (const d of statsDiags) diagnostics.push(`stats:${d}`);
  const sortedDays: Record<string, number> = {};
  for (const k of Object.keys(days).sort()) sortedDays[k] = days[k];
  const statsShard: DeviceStatsShard = {
    schemaVersion: BOOK_SHARD_SCHEMA_VERSION,
    kind: "device-stats",
    deviceId: device.deviceId,
    updatedAt: now,
    hlc: { ...clockState.hlc },
    days: sortedDays,
  };

  const summary: MigrationSummary = {
    books: snapshot.books.length,
    epub: epubCount,
    pdfLegacy,
    missing,
    skipped,
    mergedDuplicateBooks,
  };

  const deviceOut: DeviceFile = {
    schemaVersion: 2,
    kind: "device",
    deviceId: device.deviceId,
    createdAt: device.createdAt,
    hlc: { ...clockState.hlc },
    nextSeq: clockState.nextSeq,
  };

  return {
    bookShards: bookShards.sort((a, b) => a.bookId.localeCompare(b.bookId)),
    progressShards: progressShards.sort((a, b) => a.bookId.localeCompare(b.bookId)),
    statsShard,
    localLibrary,
    device: deviceOut,
    legacyMappings,
    coverMappings: coverMappings.sort((a, b) => a.legacyId.localeCompare(b.legacyId)),
    legacyCopies: legacyCopies.sort((a, b) => a.legacyId.localeCompare(b.legacyId)),
    summary,
    diagnostics: [...new Set(diagnostics)].sort(),
    orphans: [],
  };
}

/* ================= migration options / helpers ================= */

export interface MigrationOptions {
  now?: number;
  inspectEpub?: (path: string) => Promise<EpubIdentity>;
  installEpub?: (src: string, destBooksRoot: string) => Promise<EpubIdentity>;
  verifyEdition?: (path: string, expectedHash: string) => Promise<{ ok: boolean; size: number; sha256: string }>;
  onProgress?: (info: MigrationProgress) => void;
}

export type MigrationProgressPhase = "recover" | "backup" | "upgrade" | "commit" | "rollback";

export interface MigrationProgress {
  phase: MigrationProgressPhase;
  done: number;
  total: number;
  legacyId?: string;
}

function reportMigrationProgress(options: MigrationOptions, info: MigrationProgress): void {
  if (!options.onProgress) return;
  try {
    options.onProgress(info);
  } catch {
    /* progress listeners are UI-only and must never break storage migration */
  }
}

export interface MigrationResult {
  state: "migrated" | "v2-already";
  backupId?: string;
  summary?: MigrationSummary;
  counts: MigrationSummary;
}

function abs(root: string, rel: string): string {
  return joinLogical(root, rel);
}

async function readJson<T>(port: StoragePort, path: string): Promise<T | undefined> {
  try {
    const text = await port.readText(path);
    if (!text) return undefined;
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

async function pathExists(port: StoragePort, path: string): Promise<boolean> {
  try { return await port.exists(path); } catch { return false; }
}

async function writeLock(port: StoragePort, backupId: string, now: number): Promise<void> {
  const lockPath = abs(port.root, MIGRATION_LOCK_FILE);
  await port.mkdir(lockPath.slice(0, lockPath.lastIndexOf("/")));
  await port.writeTextAtomic(lockPath, JSON.stringify({ backupId, startedAt: now }, null, 2));
}

async function removeLock(port: StoragePort): Promise<void> {
  const lockPath = abs(port.root, MIGRATION_LOCK_FILE);
  if (await pathExists(port, lockPath)) {
    try { await port.remove(lockPath); } catch { /* ignore */ }
  }
}

async function writeMarker(port: StoragePort, marker: MigrationMarker): Promise<void> {
  const markerPath = abs(port.root, MIGRATION_MARKER_FILE);
  await port.mkdir(markerPath.slice(0, markerPath.lastIndexOf("/")));
  await port.writeTextAtomic(markerPath, JSON.stringify(marker, null, 2));
}

async function readMigrationMarker(port: StoragePort): Promise<MigrationMarker | undefined> {
  const marker = await readJson<MigrationMarker>(port, abs(port.root, MIGRATION_MARKER_FILE));
  if (!marker || marker.schemaVersion !== 2 || !marker.counts || typeof marker.migratedAt !== "number") return undefined;
  return marker;
}

async function writeLibraryV2(port: StoragePort, library: LocalLibraryState): Promise<string> {
  const text = JSON.stringify(library, null, 2);
  const target = abs(port.root, LOCAL_LIBRARY_FILE);
  await port.mkdir(target.slice(0, target.lastIndexOf("/")));
  await port.writeTextAtomic(target, text);
  return text;
}

function emptyCounts(): MigrationSummary {
  return { books: 0, epub: 0, pdfLegacy: 0, missing: 0, skipped: 0, mergedDuplicateBooks: 0 };
}

/** Old buggy builds could commit a migration where every pending EPUB failed. */
function isDegenerateMigrationSummary(counts: MigrationSummary | undefined): boolean {
  return Boolean(counts && counts.epub === 0 && counts.skipped > 0);
}

/** Local v2 library left by an all-skipped migration: every book still has zero editions and only pending fingerprints. */
function isDegenerateLocalLibraryJson(text: string | undefined): boolean {
  if (!text) return false;
  try {
    const raw = JSON.parse(text) as { schemaVersion?: unknown; books?: unknown };
    if (!raw || raw.schemaVersion !== 2 || !raw.books || typeof raw.books !== "object" || Array.isArray(raw.books)) return false;
    const books = Object.values(raw.books as Record<string, unknown>);
    if (!books.length) return false;
    let fingerprintPending = 0;
    let withEditions = 0;
    for (const entry of books) {
      if (!entry || typeof entry !== "object") continue;
      const lb = entry as { editions?: Record<string, unknown>; fingerprintPending?: unknown };
      if (lb.fingerprintPending) fingerprintPending++;
      if (lb.editions && typeof lb.editions === "object" && Object.keys(lb.editions).length > 0) withEditions++;
    }
    return fingerprintPending > 0 && withEditions === 0;
  } catch {
    return false;
  }
}

/**
 * Identify a degenerate done migration from any of its real-world artifacts:
 * manifest summary, state/migration.json counts, or the all-empty/fingerprintPending local library.
 * This must run before v2 verification so a damaged/partial v2 cannot turn it into a fatal error.
 */
async function isDegenerateDoneMigration(port: StoragePort, manifest: V1BackupManifest): Promise<boolean> {
  if (isDegenerateMigrationSummary(manifest.migrationSummary)) return true;
  const marker = await readMigrationMarker(port);
  if (marker?.backupId && marker.backupId !== manifest.backupId) return false;
  if (isDegenerateMigrationSummary(marker?.counts)) return true;
  const libraryText = await port.readText(abs(port.root, LOCAL_LIBRARY_FILE)).catch(() => undefined);
  return isDegenerateLocalLibraryJson(libraryText);
}

async function ensureEmptyV2Dirs(port: StoragePort): Promise<void> {
  for (const rel of [
    "books/files", "books/sync/books", "books/sync/links", "books/sync/stats", "state", "backups",
  ]) {
    await port.mkdir(abs(port.root, rel));
  }
}

export async function isV2Ready(port: StoragePort): Promise<boolean> {
  const marker = await readMigrationMarker(port);
  if (!marker) return false;
  if (isDegenerateMigrationSummary(marker.counts)) return false;
  const libraryText = await port.readText(abs(port.root, LOCAL_LIBRARY_FILE));
  if (!libraryText) return false;
  if (isDegenerateLocalLibraryJson(libraryText)) return false;
  try {
    const parsed = JSON.parse(libraryText) as Partial<LocalLibraryState>;
    if (parsed.schemaVersion !== 2 || typeof parsed.deviceId !== "string" || !parsed.books || typeof parsed.books !== "object") {
      return false;
    }
  } catch {
    return false;
  }
  return await pathExists(port, abs(port.root, "books/files")) && await pathExists(port, abs(port.root, "books/sync"));
}

async function listBackupIds(port: StoragePort): Promise<string[]> {
  const backupsAbs = abs(port.root, BACKUPS_DIR);
  if (!(await pathExists(port, backupsAbs))) return [];
  try {
    return (await port.list(backupsAbs)).sort();
  } catch {
    return [];
  }
}

async function listV1BackupIds(port: StoragePort): Promise<string[]> {
  return (await listBackupIds(port)).filter((name) => /^v1-\d{8}T\d{6}Z(-\d+)?$/.test(name));
}

async function v1FilesPresent(port: StoragePort): Promise<boolean> {
  const booksAbs = abs(port.root, "books");
  if (!(await pathExists(port, booksAbs))) return false;
  const names = await port.list(booksAbs).catch(() => [] as string[]);
  for (const name of names) {
    if (name === "library.json" || /\.(epub|pdf|cover|annotations\.json|bookmarks\.json)$/i.test(name)) {
      return true;
    }
  }
  return false;
}

async function v2ResiduePresent(port: StoragePort): Promise<boolean> {
  return await pathExists(port, abs(port.root, "books/files"))
    || await pathExists(port, abs(port.root, "books/sync"))
    || await pathExists(port, abs(port.root, LOCAL_LIBRARY_FILE));
}

/* ================= rollback / recovery ================= */

async function verifyPlanFilesInDir(port: StoragePort, dirAbs: string, plan: V1BackupManifest["plan"]): Promise<string[]> {
  const missing: string[] = [];
  for (const entry of plan.entries) {
    if (entry.type !== "file") continue;
    const target = joinAbs(dirAbs, entry.relPath);
    if (!(await pathExists(port, target))) {
      missing.push(`missing:${entry.relPath}`);
      continue;
    }
    try {
      const digest = await port.hashFile(target);
      if (digest.size !== entry.size || digest.sha256 !== entry.sha256) {
        missing.push(`mismatch:${entry.relPath}`);
      }
    } catch {
      missing.push(`unreadable:${entry.relPath}`);
    }
  }
  return missing;
}

async function verifyV2Files(port: StoragePort, booksAbs: string, stageVerification: NonNullable<V1BackupManifest["stageVerification"]>): Promise<boolean> {
  const tree = await walkTree(port, booksAbs);
  const actualFiles = tree.filter((e) => e.type === "file");
  const expected = new Map(stageVerification.v2Files.map((f) => [f.relPath, f]));
  if (actualFiles.length !== expected.size) return false;
  for (const entry of actualFiles) {
    const exp = expected.get(entry.rel);
    if (!exp) return false;
    try {
      const digest = await port.hashFile(entry.abs);
      if (digest.size !== exp.size || digest.sha256 !== exp.sha256) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function verifyLibrarySha(port: StoragePort, expected: string): Promise<boolean> {
  const text = await port.readText(abs(port.root, LOCAL_LIBRARY_FILE));
  if (text === undefined) return false;
  return sha256HexSync(text) === expected;
}

async function cleanupDerivedState(port: StoragePort): Promise<void> {
  for (const rel of ["state/library.v2.json", "state/library.v2.json.tmp", MIGRATION_MARKER_FILE, "state/legacy", "state/covers"]) {
    const target = abs(port.root, rel);
    if (await pathExists(port, target)) {
      try { await port.remove(target); } catch { /* ignore */ }
    }
  }
}

async function rollbackMigration(
  port: StoragePort,
  manifest: V1BackupManifest,
): Promise<void> {
  const backupAbs = abs(port.root, `${BACKUPS_DIR}/${manifest.backupId}`);
  manifest.status = "rolling-back";
  await writeBackupManifest(port, manifest);
  const booksAbs = abs(port.root, "books");
  const sourceAbs = joinAbs(backupAbs, "source");
  const planByRel = new Map(manifest.plan.entries.map((e) => [e.relPath, e]));

  // Remove any non-plan files/directories inside books (v2 leftover).
  if (await pathExists(port, booksAbs)) {
    const tree = await walkTree(port, booksAbs);
    for (const entry of tree.slice().sort((a, b) => b.rel.length - a.rel.length)) {
      const planned = planByRel.get(entry.rel);
      if (entry.type === "file" && !planned) {
        try { await port.remove(entry.abs); } catch { /* ignore */ }
      } else if (entry.type === "dir" && !planned) {
        try { await port.remove(entry.abs); } catch { /* ignore */ }
      }
    }
  }

  // Restore plan directories first.
  await port.mkdir(booksAbs);
  for (const entry of manifest.plan.entries) {
    if (entry.type === "dir") await port.mkdir(joinAbs(booksAbs, entry.relPath));
  }

  const failures: string[] = [];
  for (const entry of manifest.plan.entries) {
    if (entry.type !== "file") continue;
    const target = joinAbs(booksAbs, entry.relPath);
    const source = joinAbs(sourceAbs, entry.relPath);
    const targetOk = await (async () => {
      if (!(await pathExists(port, target))) return false;
      try {
        const digest = await port.hashFile(target);
        return digest.size === entry.size && digest.sha256 === entry.sha256;
      } catch { return false; }
    })();
    if (targetOk) continue;
    const sourceOk = await (async () => {
      if (!(await pathExists(port, source))) return false;
      try {
        const digest = await port.hashFile(source);
        return digest.size === entry.size && digest.sha256 === entry.sha256;
      } catch { return false; }
    })();
    if (!sourceOk) {
      failures.push(`${entry.relPath} (books/source 均缺失或损坏)`);
      continue;
    }
    try {
      await port.mkdir(target.slice(0, target.lastIndexOf("/")));
      await port.copy(source, target);
    } catch (error) {
      failures.push(`${entry.relPath} (${String(error)})`);
    }
  }
  if (failures.length) {
    manifest.error = `回滚失败：${failures.join("; ")}`;
    await writeBackupManifest(port, manifest);
    throw new Error(`迁移回滚失败，保留现场；备份路径：${backupAbs}；问题条目：${failures.join(", ")}`);
  }

  // Final full verification
  const remaining = await verifyPlanFilesInDir(port, booksAbs, manifest.plan);
  if (remaining.length) {
    manifest.error = `回滚校验失败：${remaining.join("; ")}`;
    await writeBackupManifest(port, manifest);
    throw new Error(`迁移回滚校验失败：${remaining.join(", ")}；备份路径：${backupAbs}`);
  }

  // Remove staging dir, derived state, migration marker/library.v2
  const stageAbs = abs(port.root, `books.stage.${manifest.backupId}`);
  if (await pathExists(port, stageAbs)) {
    try { await port.remove(stageAbs); } catch { /* ignore */ }
  }
  await cleanupDerivedState(port);
  await removeLock(port);
  manifest.status = "rolled-back";
  delete manifest.error;
  await writeBackupManifest(port, manifest);
}

function terminalStatus(status: MigrationStatus): boolean {
  return status === "done" || status === "rolled-back";
}

async function writeMarkerFromManifest(port: StoragePort, manifest: V1BackupManifest, now: number): Promise<void> {
  await writeMarker(port, {
    schemaVersion: 2,
    migratedAt: manifest.createdAt || now,
    backupId: manifest.backupId,
    counts: manifest.migrationSummary ?? emptyCounts(),
  });
}

export async function recoverMigration(
  port: StoragePort,
  options: MigrationOptions = {},
): Promise<{ state: "v2" | "v1" | "none"; backupId?: string; action: string }> {
  reportMigrationProgress(options, { phase: "recover", done: 0, total: 1 });
  try {
    return await recoverMigrationInternal(port, options);
  } finally {
    reportMigrationProgress(options, { phase: "recover", done: 1, total: 1 });
  }
}

async function recoverMigrationInternal(
  port: StoragePort,
  options: MigrationOptions = {},
): Promise<{ state: "v2" | "v1" | "none"; backupId?: string; action: string }> {
  const now = options.now ?? Date.now();
  const lockPath = abs(port.root, MIGRATION_LOCK_FILE);
  const lock = await readJson<{ backupId?: string; startedAt?: number }>(port, lockPath);
  const lockExists = await pathExists(port, lockPath);

  const backupIds = await listV1BackupIds(port);
  const manifests: V1BackupManifest[] = [];
  for (const id of backupIds) {
    const manifest = await readBackupManifest(port, id);
    if (manifest) manifests.push(manifest);
  }
  manifests.sort((a, b) => a.createdAt - b.createdAt || a.backupId.localeCompare(b.backupId));
  let target: V1BackupManifest | undefined;
  if (lock?.backupId) target = manifests.find((m) => m.backupId === lock.backupId);
  if (!target) {
    const nonTerminal = manifests.filter((m) => !terminalStatus(m.status));
    target = nonTerminal[nonTerminal.length - 1];
  }

  // Lock without manifest: nothing was moved yet (plan written before moves).
  if (lockExists && !target) {
    const stagingDirs = await listStagingDirs(port);
    for (const dir of stagingDirs) {
      try { await port.remove(dir); } catch { /* ignore */ }
    }
    // Remove empty backup dirs that have no manifest
    for (const id of backupIds) {
      const m = await readBackupManifest(port, id);
      if (m) continue;
      const dir = abs(port.root, `${BACKUPS_DIR}/${id}`);
      const tree = await walkTree(port, dir);
      if (!tree.some((e) => e.type === "file")) {
        try { await port.remove(dir); } catch { /* ignore */ }
      }
    }
    await removeLock(port);
    if (await isV2Ready(port)) return { state: "v2", action: "cleaned-lock-v2-ready" };
    return { state: "v1", action: "cleaned-orphan-lock" };
  }

  // v2 ready with no non-terminal manifest: just validate / repair marker if needed
  if (!target) {
    if (await isV2Ready(port)) {
      // cleanup stale lock/staging
      if (lockExists) await removeLock(port);
      for (const dir of await listStagingDirs(port)) {
        try { await port.remove(dir); } catch { /* ignore */ }
      }
      return { state: "v2", action: "v2-already" };
    }
    // done manifest but v2 marker missing
    const doneManifest = manifests.filter((m) => m.status === "done").pop();
    if (doneManifest) {
      if (await isDegenerateDoneMigration(port, doneManifest)) {
        await rollbackMigration(port, doneManifest);
        return { state: "v1", backupId: doneManifest.backupId, action: "rolled-back-degenerate-done" };
      }
      const booksAbs = abs(port.root, "books");
      const verified = doneManifest.stageVerification
        ? await verifyV2Files(port, booksAbs, doneManifest.stageVerification)
        : await pathExists(port, abs(port.root, "books/sync"));
      if (verified && await pathExists(port, abs(port.root, LOCAL_LIBRARY_FILE))) {
        await writeMarkerFromManifest(port, doneManifest, now);
        await removeLock(port);
        return { state: "v2", backupId: doneManifest.backupId, action: "repaired-marker" };
      }
      throw new Error(`v2 迁移完成标记缺失且当前 v2 不完整，请人工检查备份：${abs(port.root, `${BACKUPS_DIR}/${doneManifest.backupId}`)}`);
    }
    // Any v1 backup but no valid v2 marker -> if library.v2/books residue? handled by caller
    return { state: "none", action: "nothing-to-recover" };
  }

  const backupAbs = abs(port.root, `${BACKUPS_DIR}/${target.backupId}`);
  const stageAbs = abs(port.root, `books.stage.${target.backupId}`);
  const booksAbs = abs(port.root, "books");

  if (target.status === "planned" || target.status === "backup-moving" || target.status === "staged" || target.status === "rolling-back") {
    await rollbackMigration(port, target);
    return { state: "v1", backupId: target.backupId, action: "rolled-back" };
  }

  if (target.status === "done") {
    if (await isDegenerateDoneMigration(port, target)) {
      await rollbackMigration(port, target);
      return { state: "v1", backupId: target.backupId, action: "rolled-back-degenerate-done" };
    }
    const verified = target.stageVerification
      ? await verifyV2Files(port, booksAbs, target.stageVerification)
      : await pathExists(port, abs(port.root, "books/sync"));
    if (verified && await pathExists(port, abs(port.root, LOCAL_LIBRARY_FILE))) {
      await writeMarkerFromManifest(port, target, now);
      await removeLock(port);
      for (const dir of await listStagingDirs(port)) {
        try { await port.remove(dir); } catch { /* ignore */ }
      }
      return { state: "v2", backupId: target.backupId, action: "done-repaired" };
    }
    throw new Error(`v2 迁移标记为 done 但当前 v2 校验失败，拒绝降级为空 v2；备份：${backupAbs}`);
  }

  // committing / committed -> prefer roll-forward
  if (target.status === "committing" || target.status === "committed") {
    const sv = target.stageVerification;
    const stageComplete = sv ? await verifyV2Files(port, stageAbs, sv) : false;
    const booksComplete = sv ? await verifyV2Files(port, booksAbs, sv) : false;
    const libraryOk = sv ? await verifyLibrarySha(port, sv.libraryV2Sha256) : false;
    if (booksComplete && libraryOk) {
      target.status = "committed";
      await writeBackupManifest(port, target);
      await writeMarkerFromManifest(port, target, now);
      if (await pathExists(port, stageAbs)) {
        try { await port.remove(stageAbs); } catch { /* ignore */ }
      }
      target.status = "done";
      await writeBackupManifest(port, target);
      await removeLock(port);
      return { state: "v2", backupId: target.backupId, action: "rolled-forward-committed" };
    }
    if (!booksComplete && stageComplete && libraryOk) {
      // books absent or incomplete; if incomplete remove books before rename
      if (await pathExists(port, booksAbs)) {
        const tree = await walkTree(port, booksAbs);
        if (tree.some((e) => e.type === "file")) {
          try { await port.remove(booksAbs); } catch { /* ignore */ }
        }
      }
      if (!(await pathExists(port, booksAbs))) {
        await port.move(stageAbs, booksAbs);
      }
      target.status = "committed";
      await writeBackupManifest(port, target);
      await writeMarkerFromManifest(port, target, now);
      target.status = "done";
      await writeBackupManifest(port, target);
      await removeLock(port);
      return { state: "v2", backupId: target.backupId, action: "rolled-forward-renamed" };
    }
    // Cannot roll forward: clean incomplete v2 dirs and roll back if backup plan is intact.
    const backupSourceMissing = await verifyPlanFilesInDir(port, joinAbs(backupAbs, "source"), target.plan);
    const currentBooksMissing = await verifyPlanFilesInDir(port, booksAbs, target.plan);
    const recoverable = backupSourceMissing.length === 0 || (currentBooksMissing.length === 0 && backupSourceMissing.length === 0);
    if (recoverable) {
      for (const dir of [booksAbs, stageAbs]) {
        if (await pathExists(port, dir)) {
          try { await port.remove(dir); } catch { /* ignore */ }
        }
      }
      await cleanupDerivedState(port);
      await rollbackMigration(port, target);
      return { state: "v1", backupId: target.backupId, action: "rollback-after-incomplete-v2" };
    }
    throw new Error(`迁移中断后无法验证 v2 或备份完整性；请人工检查备份：${backupAbs}`);
  }

  return { state: "none", action: "unhandled" };
}

async function listStagingDirs(port: StoragePort): Promise<string[]> {
  try {
    const names = await port.list(port.root);
    return names.filter((n) => n.startsWith("books.stage.")).map((n) => joinLogical(port.root, n));
  } catch {
    return [];
  }
}

/* ================= run migration ================= */

/**
 * Guard against committing an empty v2 library when every pending EPUB failed.
 * A single corrupt EPUB is tolerated (it becomes fingerprintPending) as long as at
 * least one EPUB migrated; all-failed means a systemic runtime/interface failure
 * (e.g. an unbound port method) and must roll back to the intact v1 library.
 */
function assertEpubMigrationDidNotFailCompletely(converted: V1Converted): void {
  const { summary, diagnostics } = converted;
  if (summary.epub > 0 || summary.skipped <= 0) return;
  const samples = diagnostics.filter((d) => d.startsWith("epub-skipped:")).slice(0, 3);
  const runtimeLike = samples.some((d) => /this\.invoke|is not an object|undefined is not|TypeError/i.test(d));
  const reason = runtimeLike
    ? "疑似系统性运行时/接口错误（并非个别 EPUB 损坏）"
    : "所有待迁 EPUB 均无法解析或计算指纹";
  const detail = samples.length ? `；诊断：${samples.join("；")}` : "";
  throw new Error(
    `迁移中止：${reason}：v1 中有 ${summary.skipped} 本待迁 EPUB，成功 0 本（全部失败）。` +
    `已安全回滚到原 v1 书库，books/ 与迁移前一致，未写入 state/migration.json。` +
    `请检查应用版本或文件完整性后重试${detail}`,
  );
}

async function buildStagingFromV1(
  port: StoragePort,
  backupId: string,
  stageRoot: string,
  options: MigrationOptions,
  now: number,
  device: DeviceFile,
): Promise<{ converted: V1Converted; libraryText: string; summary: MigrationSummary; orphans: string[] }> {
  const backupAbs = abs(port.root, `${BACKUPS_DIR}/${backupId}`);
  const sourceAbs = joinAbs(backupAbs, "source");
  const library = (await readJson<V1LibraryFile>(port, joinAbs(sourceAbs, "library.json")))
    ?? { version: 1, books: [], progress: {} };
  const sourceFiles: string[] = [];
  const sourceTree = await walkTree(port, sourceAbs);
  for (const e of sourceTree) if (e.type === "file") sourceFiles.push(e.rel);
  const sourceSet = new Set(sourceFiles);
  // Always bind port methods before invoking detached as callbacks; class ports keep
  // their Tauri invoke / path resolution state on `this`.
  const install = options.installEpub ?? (port.installEpub ? port.installEpub.bind(port) : undefined);
  const inspect = options.inspectEpub ?? (port.inspectEpub ? port.inspectEpub.bind(port) : undefined);

  const readLegacy = async <T,>(rel: string): Promise<T | undefined> => {
    if (!sourceSet.has(rel)) return undefined;
    const text = await port.readText(joinAbs(sourceAbs, rel));
    if (!text) return undefined;
    try { return JSON.parse(text) as T; } catch { return undefined; }
  };

  const inputs: V1BookSnapshot[] = [];
  const referenced = new Set<string>();
  const totalBooks = Array.isArray(library.books) ? library.books.length : 0;
  reportMigrationProgress(options, { phase: "upgrade", done: 0, total: totalBooks });
  let processed = 0;
  for (const meta of Array.isArray(library.books) ? library.books : []) {
    if (!meta || typeof meta.id !== "string" || !meta.id) continue;
    processed++;
    reportMigrationProgress(options, { phase: "upgrade", done: processed, total: totalBooks, legacyId: meta.id });
    const legacyId = meta.id;
    const kind: "epub" | "pdf" = meta.kind === "pdf" ? "pdf" : "epub";
    const annotations = (await readLegacy<V1Highlight[]>(`${legacyId}.annotations.json`)) ?? [];
    const bookmarks = (await readLegacy<V1Bookmark[]>(`${legacyId}.bookmarks.json`)) ?? [];
    for (const suffix of [".annotations.json", ".bookmarks.json", ".cover"]) {
      if (sourceSet.has(`${legacyId}${suffix}`)) referenced.add(`${legacyId}${suffix}`);
    }
    const progress = library.progress?.[legacyId];
    if (kind === "pdf") {
      const rel = `${legacyId}.pdf`;
      const present = sourceSet.has(rel);
      if (present) referenced.add(rel);
      inputs.push({
        meta, filePresent: present, annotations, bookmarks, progress,
        backupSourceFiles: sourceFiles.filter((f) =>
          f === rel || f === `${legacyId}.annotations.json` || f === `${legacyId}.bookmarks.json`),
      });
      continue;
    }
    const backupRel = `${legacyId}.epub`;
    let src: string | undefined;
    if (sourceSet.has(backupRel)) {
      referenced.add(backupRel);
      src = joinAbs(sourceAbs, backupRel);
    } else if (meta.filePath && await pathExists(port, meta.filePath)) {
      src = meta.filePath;
    } else if (meta.sourcePath && await pathExists(port, meta.sourcePath)) {
      src = meta.sourcePath;
    }
    if (!src) {
      inputs.push({ meta, filePresent: false, annotations, bookmarks, progress });
      continue;
    }
    let identity: EpubIdentity | undefined;
    let fingerprintError: string | undefined;
    try {
      if (now < 0) throw new Error("unreachable");
      if (install) identity = await install(src, stageRoot);
      else if (inspect) {
        identity = await inspect(src);
        const target = joinAbs(stageRoot, booksFilesRelPath(identity.fileHash));
        await port.mkdir(target.slice(0, target.lastIndexOf("/")));
        await port.copy(src, target);
      } else throw new Error("缺少 EPUB 指纹/安装能力");
    } catch (error) {
      fingerprintError = error instanceof Error ? error.message : String(error);
      identity = undefined;
    }
    let computedFileHash: string | undefined;
    if (!identity) {
      try { computedFileHash = (await port.hashFile(src)).sha256; } catch { /* ignore */ }
    }
    const filePresent = true;
    inputs.push({
      meta, filePresent, identity, fingerprintError, computedFileHash,
      sourceAbsPath: src, annotations, bookmarks, progress,
      backupSourceFiles: sourceFiles.filter((f) => f === backupRel),
    });
  }
  const statsLog = (await readLegacy<Record<string, number>>("stats.json")) ?? {};
  if (sourceSet.has("stats.json")) referenced.add("stats.json");
  const orphans = sourceFiles.filter((f) => !referenced.has(f));
  const snapshot: V1Snapshot = { root: port.root, library, books: inputs, statsLog, device, now };
  const converted = convertV1ToV2(snapshot);
  assertEpubMigrationDidNotFailCompletely(converted);
  converted.orphans = orphans.sort();
  const libraryText = JSON.stringify(converted.localLibrary, null, 2);
  return { converted, libraryText, summary: converted.summary, orphans: converted.orphans };
}

async function verifyStaging(
  port: StoragePort,
  stageRoot: string,
  libraryText: string,
  converted: V1Converted,
  legacyIds: string[],
  root: string,
): Promise<NonNullable<V1BackupManifest["stageVerification"]>> {
  const stageAbs = stageRoot;
  const tree = await walkTree(port, stageAbs);
  const files = tree.filter((e) => e.type === "file");
  const v2Files: Array<{ relPath: string; size: number; sha256: string }> = [];
  const normalizedRoot = normalizePathSeparators(root);
  const forbiddenNeedles: Array<string | RegExp> = [
    "\"filePath\"", "\"sourcePath\"", root, normalizedRoot, "/Users/", /(^|[^A-Za-z0-9])[A-Za-z]:[\\/]/,
  ];
  for (const file of files) {
    const digest = await port.hashFile(file.abs);
    v2Files.push({ relPath: file.rel, size: digest.size, sha256: digest.sha256 });
    if (file.rel.startsWith("files/")) {
      const base = file.rel.slice("files/".length);
      if (!/^[0-9a-f]{64}\.epub$/.test(base)) throw new Error(`staging files 命名非法：${file.rel}`);
      if (base.slice(0, 64) !== digest.sha256) throw new Error(`staging edition 哈希不匹配：${file.rel}`);
    }
    if (file.rel.endsWith(".json")) {
      const text = await port.readText(file.abs);
      if (text === undefined) throw new Error(`staging JSON 不可读：${file.rel}`);
      let parsed: any;
      try { parsed = JSON.parse(text); } catch { throw new Error(`staging JSON 解析失败：${file.rel}`); }
      if (parsed?.schemaVersion !== SCHEMA_VERSION) throw new Error(`staging JSON schemaVersion 非 2：${file.rel}`);
      if (file.rel.startsWith("sync/books/") && !file.rel.split("/").pop()?.startsWith("progress.")) {
        if (!normalizeShard(parsed) && parsed?.kind !== "device-book") throw new Error(`staging book shard 非法：${file.rel}`);
        const shard = normalizeShard(parsed);
        if (!shard || !validateBookId(shard.bookId) || !validateDeviceId(shard.deviceId)) {
          throw new Error(`staging book shard 标识非法：${file.rel}`);
        }
        if (shard.annotations.some((r) => r.revisions.some((rv) => rv.revId))) {
          // valid
        }
      } else if (parsed?.kind === "device-progress") {
        const shard = normalizeProgressShard(parsed);
        if (!shard || !validateBookId(shard.bookId) || !validateDeviceId(shard.deviceId)) {
          throw new Error(`staging progress shard 非法：${file.rel}`);
        }
      } else if (parsed?.kind === "device-stats") {
        const shard = normalizeStatsShard(parsed);
        if (!shard || !validateDeviceId(shard.deviceId)) throw new Error(`staging stats shard 非法：${file.rel}`);
        for (const [k, v] of Object.entries(shard.days)) {
          if (!isValidCalendarDate(k) || !Number.isFinite(v) || Math.floor(v) !== v || v < 0) {
            throw new Error(`staging stats 日期/秒数非法：${file.rel}:${k}`);
          }
        }
      } else if (parsed?.kind === "device-links") {
        if (!normalizeLinksShard(parsed)) throw new Error(`staging links shard 非法：${file.rel}`);
      }
      for (const forbidden of forbiddenNeedles) {
        if (typeof forbidden === "string") {
          if (text.includes(forbidden)) throw new Error(`staging 同步 JSON 含本机路径：${file.rel}`);
        } else if (forbidden.test(text)) {
          throw new Error(`staging 同步 JSON 含本机路径：${file.rel}`);
        }
      }
    }
  }
  // Every legacy id must map to a sync book or local legacy book
  for (const legacyId of legacyIds) {
    const mapping = converted.legacyMappings[legacyId];
    if (!mapping) throw new Error(`v1 书 ${legacyId} 缺少迁移映射`);
    const local = converted.localLibrary.books[mapping.bookId];
    if (!local || !local.legacyIds.includes(legacyId)) {
      throw new Error(`v1 书 ${legacyId} 未映射到 LocalBook`);
    }
  }
  v2Files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return {
    v2Files,
    libraryV2Sha256: sha256HexSync(libraryText),
  };
}

export async function runMigrationV1ToV2(
  port: StoragePort,
  options: MigrationOptions = {},
): Promise<MigrationResult> {
  const now = options.now ?? Date.now();
  // Step 0: recover first if needed
  const lockPath = abs(port.root, MIGRATION_LOCK_FILE);
  const hasLock = await pathExists(port, lockPath);
  const backupIdsBefore = await listV1BackupIds(port);
  let nonTerminal = false;
  for (const id of backupIdsBefore) {
    const m = await readBackupManifest(port, id);
    if (m && !terminalStatus(m.status)) nonTerminal = true;
  }
  if (hasLock || nonTerminal || (await pathExists(port, abs(port.root, "state/library.v2.json"))) && !(await isV2Ready(port))) {
    const recovered = await recoverMigration(port, options);
    if (recovered.state === "v2") {
      const marker = await readMigrationMarker(port);
      const counts = marker?.counts ?? emptyCounts();
      return { state: "v2-already", backupId: recovered.backupId, summary: counts, counts };
    }
  }

  reportMigrationProgress(options, { phase: "backup", done: 0, total: 0 });
  const device = await ensureDevice(port, now);
  const booksAbs = abs(port.root, "books");

  // Step 1: read-only plan
  let plan: V1BackupManifest["plan"];
  try {
    plan = await buildBooksPlan(port, booksAbs);
  } catch (error) {
    await removeLock(port);
    throw error;
  }

  // allocate unique backup id, then create backup dir + plan manifest BEFORE moving anything
  let backupId = `v1-${timestampCompact(now)}`;
  let suffix = 1;
  while (await pathExists(port, abs(port.root, `${BACKUPS_DIR}/${backupId}`))) {
    backupId = `v1-${timestampCompact(now)}-${suffix++}`;
  }
  const backupAbs = abs(port.root, `${BACKUPS_DIR}/${backupId}`);
  const sourceAbs = joinAbs(backupAbs, "source");
  let manifest: V1BackupManifest | undefined;
  try {
    await port.mkdir(backupAbs);
    manifest = {
      schemaVersion: 1,
      kind: "migration-v1-backup",
      backupId,
      createdAt: now,
      deviceId: device.deviceId,
      appDataDir: port.root,
      status: "planned",
      plan,
    };
    await writeBackupManifest(port, manifest);
    await writeLock(port, backupId, now);
  } catch (error) {
    // failure before any move: books untouched; clean lock/empty backup dir
    await removeLock(port);
    try {
      const tree = await walkTree(port, backupAbs);
      if (!tree.some((e) => e.type === "file")) await port.remove(backupAbs);
    } catch { /* ignore */ }
    throw error;
  }
  const planFiles = manifest.plan.entries.filter((entry) => entry.type === "file");
  reportMigrationProgress(options, { phase: "backup", done: 0, total: planFiles.length });

  const failRollback = async (error: unknown): Promise<never> => {
    reportMigrationProgress(options, { phase: "rollback", done: 0, total: 1 });
    try {
      await rollbackMigration(port, manifest!);
    } catch (rollbackError) {
      throw rollbackError;
    }
    reportMigrationProgress(options, { phase: "rollback", done: 1, total: 1 });
    throw error;
  };

  // Step 2: move v1 files into backup/source
  try {
    manifest.status = "backup-moving";
    await writeBackupManifest(port, manifest);
    const moved: string[] = [];
    for (const entry of planFiles) {
      const src = joinAbs(booksAbs, entry.relPath);
      const dest = joinAbs(sourceAbs, entry.relPath);
      await port.mkdir(dest.slice(0, dest.lastIndexOf("/")));
      try {
        await port.move(src, dest);
      } catch {
        await port.copy(src, dest);
        const digest = await port.hashFile(dest);
        if (digest.size !== entry.size || digest.sha256 !== entry.sha256) {
          throw new Error(`备份复制校验失败：${entry.relPath}`);
        }
        await port.remove(src);
      }
      moved.push(entry.relPath);
      reportMigrationProgress(options, { phase: "backup", done: moved.length, total: planFiles.length });
    }
    manifest.movedEntries = moved;
    // verify backup/source and books actual contents
    const sourceMissing = await verifyPlanFilesInDir(port, sourceAbs, manifest.plan);
    if (sourceMissing.length) throw new Error(`备份实扫校验失败：${sourceMissing.join(", ")}`);
    const booksTree = await walkTree(port, booksAbs);
    const leftoverFiles = booksTree.filter((e) => e.type === "file");
    if (leftoverFiles.length) throw new Error(`books 仍有未迁移文件：${leftoverFiles[0].rel}`);
    // Remove empty books dirs (only dirs)
    const dirs = booksTree.filter((e) => e.type === "dir").sort((a, b) => b.rel.length - a.rel.length);
    for (const dir of dirs) {
      try { await port.remove(dir.abs); } catch { /* ignore */ }
    }
    if (await pathExists(port, booksAbs)) {
      const rest = await walkTree(port, booksAbs);
      if (rest.length === 0) {
        try { await port.remove(booksAbs); } catch { /* ignore */ }
      }
    }
    manifest.status = "staged";
    await writeBackupManifest(port, manifest);
  } catch (error) {
    return failRollback(error);
  }

  // Step 3: build staging
  const stageRoot = abs(port.root, `books.stage.${backupId}`);
  let converted: V1Converted;
  let libraryText: string;
  let summary: MigrationSummary;
  let legacyIds: string[];
  try {
    if (await pathExists(port, stageRoot)) await port.remove(stageRoot);
    await port.mkdir(stageRoot);
    // Build staging in two passes: install EPUBs into stageRoot/files via dedicated pass, then convert with precomputed identities.
    // To keep convertV1ToV2 pure we feed identities gathered from installEpub; reuse buildStagingFromV1 with install pointing to stageRoot.
    const built = await buildStagingFromV1(port, backupId, stageRoot, options, now, device);
    converted = built.converted;
    libraryText = built.libraryText;
    summary = built.summary;
    manifest.migrationSummary = summary;
    manifest.orphans = built.orphans;
    legacyIds = (await readJson<V1LibraryFile>(port, joinAbs(sourceAbs, "library.json")))?.books?.map((b) => b.id).filter((x): x is string => Boolean(x)) ?? [];

    // Write sync shards into staging (paths are relative to the books root, i.e. stageRoot)
    const stageRel = (rel: string): string => rel.replace(/^books\//, "");
    for (const shard of converted.bookShards) {
      const path = joinAbs(stageRoot, stageRel(shardRelPath(shard.bookId, shard.deviceId)));
      await port.mkdir(path.slice(0, path.lastIndexOf("/")));
      await port.writeTextAtomic(path, JSON.stringify(shard, null, 2));
    }
    for (const shard of converted.progressShards) {
      const path = joinAbs(stageRoot, stageRel(progressShardRelPath(shard.bookId, shard.deviceId)));
      await port.mkdir(path.slice(0, path.lastIndexOf("/")));
      await port.writeTextAtomic(path, JSON.stringify(shard, null, 2));
    }
    const statsPath = joinAbs(stageRoot, stageRel(statsShardRelPath(converted.statsShard.deviceId)));
    await port.mkdir(statsPath.slice(0, statsPath.lastIndexOf("/")));
    await port.writeTextAtomic(statsPath, JSON.stringify(converted.statsShard, null, 2));
    await port.mkdir(joinAbs(stageRoot, "sync/links"));
    await port.mkdir(joinAbs(stageRoot, "sync/books"));

    // Copy covers (optional; failures diagnosed)
    for (const cover of converted.coverMappings) {
      const srcRel = `source/${cover.sourceRel}`;
      if (!(await pathExists(port, joinAbs(backupAbs, srcRel)))) continue;
      const dest = abs(port.root, coverRelPath(cover.bookId));
      await port.mkdir(dest.slice(0, dest.lastIndexOf("/")));
      if (!(await pathExists(port, dest))) {
        await port.copy(joinAbs(backupAbs, srcRel), dest);
      }
    }

    // Copy PDF legacy bundles into state/legacy/pdf/<legacyId>/
    for (const legacy of converted.legacyCopies) {
      const dirAbs = abs(port.root, legacy.toDirRel);
      await port.mkdir(dirAbs);
      for (const entry of legacy.entries) {
        const src = joinAbs(backupAbs, `source/${entry.fromRel}`);
        if (!(await pathExists(port, src))) continue;
        await port.copy(src, joinAbs(dirAbs, entry.name));
      }
    }

    // Write updated device (nextSeq/hlc monotonic)
    await writeDevice(port, converted.device);

    // Stage 4 verification (inside try so validation failures rollback)
    const stageVerification = await verifyStaging(port, stageRoot, libraryText, converted, legacyIds, port.root);
    manifest.stageDir = `books.stage.${backupId}`;
    manifest.stageVerification = stageVerification;
    await writeBackupManifest(port, manifest);
  } catch (error) {
    return failRollback(error);
  }

  // Step 5: commit
  try {
    reportMigrationProgress(options, { phase: "commit", done: 0, total: 1 });
    await writeLibraryV2(port, converted.localLibrary);
    manifest.status = "committing";
    await writeBackupManifest(port, manifest);
    if (await pathExists(port, booksAbs)) {
      const leftover = await walkTree(port, booksAbs);
      if (leftover.length) throw new Error("提交点 books/ 非空，拒绝覆盖");
      await port.remove(booksAbs);
    }
    await port.move(stageRoot, booksAbs);
    manifest.status = "committed";
    await writeBackupManifest(port, manifest);
    await writeMarker(port, {
      schemaVersion: 2,
      migratedAt: now,
      backupId,
      counts: summary,
      ...(converted.diagnostics.length ? { diagnostics: converted.diagnostics } : {}),
    });
    if (await pathExists(port, stageRoot)) {
      try { await port.remove(stageRoot); } catch { /* ignore */ }
    }
    manifest.status = "done";
    await writeBackupManifest(port, manifest);
    await removeLock(port);
    reportMigrationProgress(options, { phase: "commit", done: 1, total: 1 });
  } catch (error) {
    return failRollback(error);
  }

  return { state: "migrated", backupId, summary, counts: summary };
}

function timestampCompact(now: number): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/* ================= startup preparation ================= */

export interface StartupResult {
  state: "v2" | "fresh" | "migrated";
  backupId?: string;
  counts?: MigrationSummary;
  migrated?: boolean;
}

async function initFreshV2(port: StoragePort, now: number): Promise<StartupResult> {
  const device = await ensureDevice(port, now);
  await ensureEmptyV2Dirs(port);
  await writeLibraryV2(port, { schemaVersion: 2, deviceId: device.deviceId, updatedAt: now, books: {} });
  const statsShard: DeviceStatsShard = {
    schemaVersion: BOOK_SHARD_SCHEMA_VERSION,
    kind: "device-stats",
    deviceId: device.deviceId,
    updatedAt: now,
    hlc: { ...device.hlc },
    days: {},
  };
  const statsPath = abs(port.root, statsShardRelPath(device.deviceId));
  await port.mkdir(statsPath.slice(0, statsPath.lastIndexOf("/")));
  await port.writeTextAtomic(statsPath, JSON.stringify(statsShard, null, 2));
  const counts = emptyCounts();
  await writeMarker(port, {
    schemaVersion: 2,
    migratedAt: now,
    freshInstall: true,
    counts,
  });
  return { state: "fresh", counts };
}

/**
 * Startup order (§5.1): recover first -> v2 -> v1 migration -> fresh install.
 * Never initializes empty v2 over an interrupted migration/partial residue.
 */
export async function prepareV2Storage(
  port: StoragePort,
  options: MigrationOptions = {},
): Promise<StartupResult> {
  const now = options.now ?? Date.now();
  await ensureDevice(port, now);

  const lockPath = abs(port.root, MIGRATION_LOCK_FILE);
  const lockExists = await pathExists(port, lockPath);
  const v1Backups = await listV1BackupIds(port);
  let anyNonTerminal = false;
  let anyDoneWithoutReady = false;
  const v2ReadyBefore = await isV2Ready(port);
  for (const id of v1Backups) {
    const m = await readBackupManifest(port, id);
    if (!m) continue;
    if (!terminalStatus(m.status)) anyNonTerminal = true;
    if (m.status === "done" && !v2ReadyBefore) anyDoneWithoutReady = true;
  }
  const libraryV2Exists = await pathExists(port, abs(port.root, LOCAL_LIBRARY_FILE));
  const marker = await readMigrationMarker(port);
  const residue = await v2ResiduePresent(port);
  const needRecovery = lockExists
    || anyNonTerminal
    || anyDoneWithoutReady
    || (v1Backups.length > 0 && !v2ReadyBefore)
    || (libraryV2Exists && !marker && !await v1FilesPresent(port)) // don't confuse clean v1
    || ((await pathExists(port, abs(port.root, "books/files"))) && !v2ReadyBefore && !await v1FilesPresent(port))
    || ((await pathExists(port, abs(port.root, "books/sync"))) && !v2ReadyBefore && !await v1FilesPresent(port));

  if (needRecovery) {
    const recovered = await recoverMigration(port, options);
    if (recovered.state === "v2") {
      const counts = (await readMigrationMarker(port))?.counts ?? emptyCounts();
      return { state: "v2", backupId: recovered.backupId, counts };
    }
    if (recovered.state === "none") {
      // fall through to stricter checks below
    }
  }

  if (await isV2Ready(port)) {
    // quarantine re-imported v1 library.json without overwriting v2
    const v1LibraryPath = abs(port.root, "books/library.json");
    if (await pathExists(port, v1LibraryPath)) {
      const quarantineId = `v1-reimport-${timestampCompact(now)}`;
      let qid = quarantineId;
      let n = 1;
      while (await pathExists(port, abs(port.root, `${BACKUPS_DIR}/${qid}`))) {
        qid = `${quarantineId}-${n++}`;
      }
      const qDir = abs(port.root, `${BACKUPS_DIR}/${qid}`);
      await port.mkdir(qDir);
      await port.move(v1LibraryPath, joinAbs(qDir, "library.json"));
      const markerNow = await readMigrationMarker(port);
      if (markerNow) {
        markerNow.diagnostics = [...(markerNow.diagnostics ?? []), `v1-library-quarantined:${qid}`];
        await writeMarker(port, markerNow);
      }
    }
    const counts = (await readMigrationMarker(port))?.counts ?? emptyCounts();
    return { state: "v2", counts };
  }

  if (await v1FilesPresent(port) || (await pathExists(port, abs(port.root, "books/library.json")))) {
    // verify v1 library parseable if present
    const libPath = abs(port.root, "books/library.json");
    if (await pathExists(port, libPath)) {
      const lib = await readJson<V1LibraryFile>(port, libPath);
      if (!lib || Number(lib.version) !== 1 || !Array.isArray(lib.books)) {
        throw new Error(`v1 library.json 无法解析或版本不符，拒绝迁移；备份路径：${abs(port.root, BACKUPS_DIR)}`);
      }
    }
    const result = await runMigrationV1ToV2(port, options);
    return { state: "migrated", backupId: result.backupId, counts: result.counts, migrated: true };
  }

  // Fresh install only when no lock / no v1 backups / no v2 residue
  const currentV1Backups = await listV1BackupIds(port);
  let hasV1Manifest = false;
  for (const id of currentV1Backups) {
    if (await readBackupManifest(port, id)) { hasV1Manifest = true; break; }
  }
  const freshAllowed = !(await pathExists(port, lockPath))
    && !hasV1Manifest
    && !(await pathExists(port, LOCAL_LIBRARY_FILE))
    && !(await pathExists(port, abs(port.root, "books/files")))
    && !(await pathExists(port, abs(port.root, "books/sync")))
    && !residue;
  if (freshAllowed) {
    return initFreshV2(port, now);
  }
  throw new Error(
    `存储初始化中止：检测到不完整的迁移/v2 状态，无法验证完整 v1 或 v2；拒绝创建空 v2。请检查备份目录：${abs(port.root, BACKUPS_DIR)}`,
  );
}
