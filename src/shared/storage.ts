/**
 * 存储层：整个应用只有这一个模块碰持久化（v2 layout）。
 *  - Tauri：appDataDir 下 device.json / state/ / backups/ / books/（同步根）
 *  - 浏览器开发：StoragePort 虚拟文件系统（localStorage + IndexedDB）
 * 同步分片与合并逻辑全部通过 StoragePort + 纯函数模块完成。
 */

import { isTauri } from "../platform";
import type {
  Anchor, Annotation, AnnotationConflict, AnnotationRevision, AuthoredAnnotationRecord, AuthoredBookmarkRecord,
  BookComponent, BookmarkRevision, ContentIdentity, DeviceBookShard, DeviceFile, DeviceLinksShard,
  DeviceProgressShard, DeviceStatsShard, EditionManifest, EpubIdentity, HashHex, HighlightSyncView,
  BookmarkSyncView, IdentityHints, LocalBook, LocalEditionState, LocalLibraryState, ManualWorkLink,
  NoteVersionView, PendingAnnotationItem, Placement, ProgressRecord, ProgressState, ReadingStatsMerge,
  RelocationFailureReason, WorkMergeOutput,
} from "./sync/schema";
import {
  BOOK_SHARD_SCHEMA_VERSION, SCHEMA_VERSION, normalizeShard, normalizeLinksShard, normalizeProgressShard,
  normalizeStatsShard,
} from "./sync/schema";
import { cloneClock, compareHlc, compareVersion, tickHlc } from "./sync/clock";
import {
  buildAnnotationId, buildBookmarkId, buildBookmarkKey, buildPlacedKey, buildSelectionKey,
  buildWorkLinkId, contentFromChapters, positionKeyOfPosition, quoteFingerprint, resolveBookComponents,
} from "./sync/identity";
import { mergePlacementMap, mergeWorkGroup, resolveAnnotationHeads } from "./sync/merge";
import { mergeReadingStats as mergeReadingStatsImpl, sanitizeStatsDays } from "./sync/stats";
import { canonicalJson, normalizeForMatch, sha256HexSync, strongHintMatch } from "./sync/text";
import {
  DEVICE_FILE, LOCAL_LIBRARY_FILE, MIGRATION_MARKER_FILE, bookFileRelPath, coverRelPath, coverThumbRelPath,
  joinLogical, legacyPdfDirRelPath, linksShardRelPath, normalizePathSeparators, progressShardRelPath,
  resolveNativeStoragePath, shardRelPath, statsShardRelPath,
} from "./sync/layout";
import type { EvictionBookInfo } from "./drive-sync/types";
import type { MigrationMarker, StoragePort } from "./sync/backup";
import { createBackup, pruneBackups, restoreBackup, joinAbs } from "./sync/backup";
import { ensureDevice, newDeviceId } from "./sync/device";
import { prepareV2Storage, type MigrationProgress } from "./sync/migrate";

export type { MigrationProgress, MigrationProgressPhase } from "./sync/migrate";

export type BookKind = "epub" | "pdf";
export type { LocalBook, LocalEditionState, LocalLibraryState } from "./sync/schema";

export interface BookMeta {
  id: string;
  title: string;
  author: string;
  kind: BookKind;
  size: number;
  addedAt: number;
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
  // v2 additions
  legacyIds?: string[];
  syncable?: boolean;
  activeEditionHash?: HashHex;
  content?: ContentIdentity;
  hints?: IdentityHints;
  editions?: Array<{
    fileHash: HashHex;
    size: number;
    availability: LocalEditionState["availability"];
    addedAt: number;
    hints: IdentityHints;
  }>;
  /* Device-private local space optimization state derived from LocalEditionState. */
  localAvailability?: "local" | "cloud-only" | "missing";
  pinnedLocal?: boolean;
  downloadedAt?: number;
  lastOpenedLocalAt?: number;
  evictedAt?: number;
  evictedBy?: "auto" | "manual";
  coverPresent?: boolean;
}

export type CoverExtractor = (bytes: ArrayBuffer) => Promise<Uint8Array | undefined>;
let registeredCoverExtractor: CoverExtractor | null = null;

/** Register the shared EPUB cover extractor (provided by the reader layer) for pre-eviction cover backfill. */
export function registerCoverExtractor(extractor: CoverExtractor | null): void {
  registeredCoverExtractor = extractor;
}

export class LocalEvictionError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "LocalEvictionError";
    this.code = code;
  }
}

export interface Highlight {
  dictionary?: any;
  id: string;
  cfi: string;
  text: string;
  color: string;
  note?: string;
  chapter?: string;
  percent?: number;
  fav?: boolean;
  createdAt: number;
  updatedAt?: number;
  sync?: HighlightSyncView;
}

export interface Bookmark {
  id: string;
  cfi: string;
  chapter?: string;
  percent: number;
  createdAt: number;
  sync?: BookmarkSyncView;
}

export const COMPONENT_DELETED_RESTORE_FIRST = "COMPONENT_DELETED_RESTORE_FIRST";

export class ConflictError extends Error {
  constructor(message = "存在未解决的批注冲突，请先在冲突面板中处理。") {
    super(message);
    this.name = "ConflictError";
  }
}

export class ComponentDeletedRestoreFirstError extends Error {
  code = COMPONENT_DELETED_RESTORE_FIRST;
  constructor(message = "该书已从所有设备删除，请先恢复整个组件。") {
    super(`${COMPONENT_DELETED_RESTORE_FIRST}: ${message}`);
    this.name = "ComponentDeletedRestoreFirstError";
  }
}

export function isComponentDeletedError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as any).code === COMPONENT_DELETED_RESTORE_FIRST);
}

/** 写入被拒绝（未知 schemaVersion / 损坏 JSON / 分片身份不匹配）；原文件必须保持字节不变。 */
export class ShardWriteRejectedError extends Error {
  code: string;
  path: string;
  quarantinePath?: string;
  schemaVersion?: number;
  constructor(code: string, path: string, message: string, options: { quarantinePath?: string; schemaVersion?: number } = {}) {
    super(message);
    this.name = "ShardWriteRejectedError";
    this.code = code;
    this.path = path;
    if (options.quarantinePath) this.quarantinePath = options.quarantinePath;
    if (options.schemaVersion !== undefined) this.schemaVersion = options.schemaVersion;
  }
}

export class UnsupportedSchemaVersionError extends ShardWriteRejectedError {
  constructor(label: string, path: string, foundVersion: number) {
    super("SCHEMA_VERSION_UNSUPPORTED", path,
      `${label}由更高版本创建（schemaVersion=${foundVersion}，当前支持 ${SCHEMA_VERSION}），请升级应用；已保留原文件：${path}`,
      { schemaVersion: foundVersion });
    this.name = "UnsupportedSchemaVersionError";
  }
}

export class CorruptShardError extends ShardWriteRejectedError {
  constructor(label: string, path: string, detail: string, quarantinePath?: string) {
    super("CORRUPT_SHARD", path,
      `${label}无法解析或规范化（${detail}），已拒绝写入并保留原文件：${path}${quarantinePath ? `；隔离副本：${quarantinePath}` : ""}`,
      { quarantinePath });
    this.name = "CorruptShardError";
  }
}

export class LocalLibraryCorruptError extends ShardWriteRejectedError {
  constructor(path: string, detail: string, quarantinePath?: string) {
    super("LOCAL_LIBRARY_CORRUPT", path,
      `本地书架库无法解析且没有可用备份（${detail}）；原文件已保留：${path}${quarantinePath ? `；隔离副本：${quarantinePath}` : ""}。请从 backups/ 目录手工恢复。`,
      { quarantinePath });
    this.name = "LocalLibraryCorruptError";
  }
}

/* ================= Ports ================= */

const sha256Bytes = async (bytes: Uint8Array): Promise<string> => {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    try {
      const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    } catch { /* fall through to sync sha */ }
  }
  return sha256HexSync(bytes);
};

function nativeTempName(path: string): string {
  const rand = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(16).slice(2, 10);
  return `${path}.tmp.${rand}`;
}

export class NativeStoragePort implements StoragePort {
  root: string;
  fs: any;
  invoke: any;
  constructor(root: string, fs: any, invoke: any) {
    this.root = root;
    this.fs = fs;
    this.invoke = invoke;
    // Every port method may be passed as a detached callback (migration, verification,
    // import pipeline). Bind the prototype methods so `this.invoke` etc. stay available.
    this.readText = this.readText.bind(this);
    this.writeTextAtomic = this.writeTextAtomic.bind(this);
    this.readBytes = this.readBytes.bind(this);
    this.writeBytesAtomic = this.writeBytesAtomic.bind(this);
    this.exists = this.exists.bind(this);
    this.stat = this.stat.bind(this);
    this.move = this.move.bind(this);
    this.copy = this.copy.bind(this);
    this.remove = this.remove.bind(this);
    this.list = this.list.bind(this);
    this.mkdir = this.mkdir.bind(this);
    this.hashFile = this.hashFile.bind(this);
    this.inspectEpub = this.inspectEpub.bind(this);
    this.installEpub = this.installEpub.bind(this);
    this.verifyEdition = this.verifyEdition.bind(this);
  }
  private resolvePath(path: string, options: { allowOutside?: boolean } = {}): string {
    return resolveNativeStoragePath(this.root, path, options);
  }
  async readText(path: string): Promise<string | undefined> {
    const p = this.resolvePath(path, { allowOutside: true });
    try {
      if (typeof this.fs.exists === "function" && !(await this.fs.exists(p))) return undefined;
      return await this.fs.readTextFile(p);
    } catch {
      return undefined;
    }
  }
  async writeTextAtomic(path: string, text: string): Promise<void> {
    const p = this.resolvePath(path);
    await this.mkdir(p.slice(0, p.lastIndexOf("/")));
    const tmp = nativeTempName(p);
    await this.fs.writeTextFile(tmp, text);
    try {
      await this.fs.rename(tmp, p);
    } catch (error) {
      try { if (await this.fs.exists(tmp)) await this.fs.remove(tmp); } catch { /* ignore */ }
      throw error;
    }
  }
  async readBytes(path: string): Promise<Uint8Array | undefined> {
    const p = this.resolvePath(path, { allowOutside: true });
    try {
      if (typeof this.fs.exists === "function" && !(await this.fs.exists(p))) return undefined;
      const data = await this.fs.readFile(p);
      return data instanceof Uint8Array ? data : new Uint8Array(data);
    } catch {
      return undefined;
    }
  }
  async writeBytesAtomic(path: string, bytes: Uint8Array): Promise<void> {
    const p = this.resolvePath(path);
    await this.mkdir(p.slice(0, p.lastIndexOf("/")));
    const tmp = nativeTempName(p);
    await this.fs.writeFile(tmp, bytes);
    try {
      await this.fs.rename(tmp, p);
    } catch (error) {
      try { if (await this.fs.exists(tmp)) await this.fs.remove(tmp); } catch { /* ignore */ }
      throw error;
    }
  }
  async exists(path: string): Promise<boolean> {
    const p = this.resolvePath(path, { allowOutside: true });
    try { return Boolean(await this.fs.exists(p)); } catch { return false; }
  }
  async stat(path: string): Promise<{ size: number; isFile: boolean; isDir: boolean } | undefined> {
    const p = this.resolvePath(path, { allowOutside: true });
    try {
      const info = await this.fs.stat(p);
      return {
        size: Number(info?.size) || 0,
        isFile: info?.isFile !== false && !info?.isDirectory,
        isDir: Boolean(info?.isDirectory),
      };
    } catch {
      return undefined;
    }
  }
  async move(src: string, dest: string): Promise<void> {
    const s = this.resolvePath(src), d = this.resolvePath(dest);
    await this.mkdir(d.slice(0, d.lastIndexOf("/")));
    await this.fs.rename(s, d);
  }
  async copy(src: string, dest: string): Promise<void> {
    const s = this.resolvePath(src, { allowOutside: true }), d = this.resolvePath(dest);
    await this.mkdir(d.slice(0, d.lastIndexOf("/")));
    await this.fs.copyFile(s, d);
  }
  async remove(path: string): Promise<void> {
    const p = this.resolvePath(path);
    try {
      await this.fs.remove(p, { recursive: true });
    } catch (error) {
      try {
        if (!(await this.fs.exists(p))) return;
      } catch { /* ignore */ }
      throw error;
    }
  }
  async list(dir: string): Promise<string[]> {
    const p = this.resolvePath(dir);
    const entries = await this.fs.readDir(p);
    return entries.map((entry: any) => String(entry.name));
  }
  async mkdir(dir: string): Promise<void> {
    if (!dir) return;
    const p = this.resolvePath(dir);
    await this.fs.mkdir(p, { recursive: true });
  }
  async hashFile(path: string): Promise<{ sha256: string; size: number }> {
    const p = this.resolvePath(path, { allowOutside: true });
    const result = await this.invoke("sync_hash_file", { path: p });
    return { sha256: String(result.sha256), size: Number(result.size) || 0 };
  }
  async inspectEpub(path: string): Promise<EpubIdentity> {
    const p = this.resolvePath(path, { allowOutside: true });
    return await this.invoke("sync_inspect_epub", { path: p });
  }
  async installEpub(src: string, destBooksRoot: string): Promise<EpubIdentity> {
    return await this.invoke("sync_install_epub", {
      src: this.resolvePath(src, { allowOutside: true }),
      destBooksRoot: this.resolvePath(destBooksRoot),
    });
  }
  async verifyEdition(path: string, expectedHash: string): Promise<{ ok: boolean; size: number; sha256: string }> {
    const p = this.resolvePath(path);
    return await this.invoke("sync_verify_edition", { path: p, expectedHash });
  }
}

class BrowserPort implements StoragePort {
  root = "browser://appdata";
  private dirs = new Set<string>();
  private dirsLoaded = false;
  private dbPromise: Promise<IDBDatabase> | null = null;

  private key(path: string): string { return `tauriview.v2fs:${path}`; }
  private loadDirs(): void {
    if (this.dirsLoaded) return;
    this.dirsLoaded = true;
    try {
      const raw = localStorage.getItem("tauriview.v2dirs");
      if (raw) for (const d of JSON.parse(raw) as string[]) this.dirs.add(d);
    } catch { /* ignore */ }
  }
  private saveDirs(): void {
    try { localStorage.setItem("tauriview.v2dirs", JSON.stringify([...this.dirs])); } catch { /* ignore */ }
  }
  private openDb(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open("tauriview-v2", 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("files")) db.createObjectStore("files");
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return this.dbPromise;
  }
  private async idbGet(path: string): Promise<Uint8Array | undefined> {
    try {
      const db = await this.openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction("files", "readonly");
        const req = tx.objectStore("files").get(path);
        req.onsuccess = () => resolve(req.result as Uint8Array | undefined);
        req.onerror = () => reject(req.error);
      });
    } catch { return undefined; }
  }
  private async idbPut(path: string, bytes: Uint8Array): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").put(bytes, path);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  private async idbDelete(path: string): Promise<void> {
    try {
      const db = await this.openDb();
      await new Promise<void>((resolve) => {
        const tx = db.transaction("files", "readwrite");
        tx.objectStore("files").delete(path);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch { /* ignore */ }
  }
  private async idbKeys(): Promise<string[]> {
    try {
      const db = await this.openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction("files", "readonly");
        const req = tx.objectStore("files").getAllKeys();
        req.onsuccess = () => resolve((req.result as IDBValidKey[]).map(String));
        req.onerror = () => reject(req.error);
      });
    } catch { return []; }
  }
  private textKeys(): string[] {
    const out: string[] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith("tauriview.v2fs:")) out.push(k.slice("tauriview.v2fs:".length));
      }
    } catch { /* ignore */ }
    return out;
  }
  private async allKeys(): Promise<string[]> {
    return [...new Set([...this.textKeys(), ...(await this.idbKeys())])];
  }
  private parent(path: string): string {
    return path.slice(0, path.lastIndexOf("/"));
  }
  async mkdir(dir: string): Promise<void> {
    this.loadDirs();
    let cur = dir;
    while (cur && cur.length > this.root.length) {
      this.dirs.add(cur);
      cur = this.parent(cur);
    }
    this.dirs.add(this.root);
    this.saveDirs();
  }
  async readText(path: string): Promise<string | undefined> {
    try {
      const v = localStorage.getItem(this.key(path));
      return v === null ? undefined : v;
    } catch { return undefined; }
  }
  async writeTextAtomic(path: string, text: string): Promise<void> {
    await this.mkdir(this.parent(path));
    localStorage.setItem(this.key(path), text);
  }
  async readBytes(path: string): Promise<Uint8Array | undefined> {
    return this.idbGet(path);
  }
  async writeBytesAtomic(path: string, bytes: Uint8Array): Promise<void> {
    await this.mkdir(this.parent(path));
    await this.idbPut(path, bytes);
  }
  async exists(path: string): Promise<boolean> {
    this.loadDirs();
    if (this.dirs.has(path)) return true;
    try { if (localStorage.getItem(this.key(path)) !== null) return true; } catch { /* ignore */ }
    if (await this.idbGet(path)) return true;
    return (await this.allKeys()).some((k) => k.startsWith(`${path}/`));
  }
  async stat(path: string): Promise<{ size: number; isFile: boolean; isDir: boolean } | undefined> {
    const text = await this.readText(path);
    if (text !== undefined) return { size: new TextEncoder().encode(text).length, isFile: true, isDir: false };
    const bytes = await this.idbGet(path);
    if (bytes) return { size: bytes.byteLength, isFile: true, isDir: false };
    if (await this.exists(path)) return { size: 0, isFile: false, isDir: true };
    return undefined;
  }
  async list(dir: string): Promise<string[]> {
    this.loadDirs();
    const names = new Set<string>();
    for (const k of await this.allKeys()) {
      if (!k.startsWith(`${dir}/`)) continue;
      const rest = k.slice(dir.length + 1);
      names.add(rest.split("/")[0]);
    }
    for (const d of this.dirs) {
      if (!d.startsWith(`${dir}/`) || d === dir) continue;
      names.add(d.slice(dir.length + 1).split("/")[0]);
    }
    return [...names].sort();
  }
  async move(src: string, dest: string): Promise<void> {
    await this.copy(src, dest);
    await this.remove(src);
  }
  async copy(src: string, dest: string): Promise<void> {
    const text = await this.readText(src);
    if (text !== undefined) {
      await this.writeTextAtomic(dest, text);
      return;
    }
    const bytes = await this.idbGet(src);
    if (bytes) {
      await this.writeBytesAtomic(dest, bytes);
      return;
    }
    // directory copy
    const names = await this.list(src);
    await this.mkdir(dest);
    for (const name of names) {
      const child = `${src}/${name}`;
      const st = await this.stat(child);
      if (st?.isDir) await this.copy(child, `${dest}/${name}`);
      else await this.copy(child, `${dest}/${name}`);
    }
  }
  async remove(path: string): Promise<void> {
    try { localStorage.removeItem(this.key(path)); } catch { /* ignore */ }
    await this.idbDelete(path);
    for (const k of this.textKeys()) if (k.startsWith(`${path}/`)) {
      try { localStorage.removeItem(this.key(k)); } catch { /* ignore */ }
    }
    for (const k of await this.idbKeys()) if (k.startsWith(`${path}/`)) await this.idbDelete(k);
    for (const d of [...this.dirs]) if (d === path || d.startsWith(`${path}/`)) this.dirs.delete(d);
    this.saveDirs();
  }
  async hashFile(path: string): Promise<{ sha256: string; size: number }> {
    const bytes = await this.idbGet(path);
    if (!bytes) throw new Error(`文件不存在：${path}`);
    return { sha256: await sha256Bytes(bytes), size: bytes.byteLength };
  }
  async inspectEpub(path: string): Promise<EpubIdentity> {
    const bytes = await this.idbGet(path);
    if (!bytes) throw new Error(`文件不存在：${path}`);
    const fileHash = await sha256Bytes(bytes);
    const content = contentFromChapters({ chapters: [], spineCount: 0 });
    const hints: IdentityHints = {};
    const name = path.split("/").pop();
    if (name) hints.sourceFileName = name;
    return {
      bookId: `bk_${sha256HexSync(`tv:book-id:v1\nfile:${fileHash}`).slice(0, 32)}`,
      fileHash,
      size: bytes.byteLength,
      content,
      hints,
    };
  }
  async installEpub(src: string, destBooksRoot: string): Promise<EpubIdentity> {
    const identity = await this.inspectEpub(src);
    const target = joinLogical(destBooksRoot, `files/${identity.fileHash}.epub`);
    if (!(await this.exists(target))) {
      const bytes = await this.idbGet(src);
      if (!bytes) throw new Error(`文件不存在：${src}`);
      await this.writeBytesAtomic(target, bytes);
    }
    return identity;
  }
  async verifyEdition(path: string, expectedHash: string): Promise<{ ok: boolean; size: number; sha256: string }> {
    const bytes = await this.idbGet(path);
    if (!bytes) return { ok: false, size: 0, sha256: "" };
    const sha256 = await sha256Bytes(bytes);
    return { ok: sha256 === expectedHash, size: bytes.byteLength, sha256 };
  }
}

let injectedPort: StoragePort | null = null;
let portPromise: Promise<StoragePort> | null = null;

/** Test hook: inject a StoragePort (Node fs / memory) and reset runtime state. */
export function __setStoragePortForTests(port: StoragePort | null): void {
  injectedPort = port;
  portPromise = null;
  state = null;
  pendingProgress.clear();
  if (progressTimer !== undefined) {
    clearTimeout(progressTimer as any);
    progressTimer = undefined;
  }
  pathQueues.clear();
  readingIndexDb = undefined;
}

async function createTauriPort(): Promise<StoragePort> {
  const fs: any = await import("@tauri-apps/plugin-fs");
  const path: any = await import("@tauri-apps/api/path");
  const core: any = await import("@tauri-apps/api/core");
  const base: string = await path.appDataDir();
  const root = normalizePathSeparators(base).replace(/\/+$/, "");
  await fs.mkdir(root, { recursive: true });
  return new NativeStoragePort(root, fs, (cmd: string, args?: any) => core.invoke(cmd, args));
}

export { NativeStoragePort as NativePort };

async function resolvePort(): Promise<StoragePort> {
  if (injectedPort) return injectedPort;
  if (!portPromise) {
    portPromise = isTauri ? createTauriPort() : Promise.resolve(new BrowserPort());
  }
  return portPromise;
}

function requireState(): RuntimeState {
  if (!state) throw new Error("存储尚未初始化，请先调用 initStorage()");
  return state;
}

let nowFn: () => number = () => Date.now();
/** Test hook to inject a deterministic clock for storage operations. */
export function __setStorageClockForTests(fn: (() => number) | null): void {
  nowFn = fn ?? (() => Date.now());
}
const nowMs = (): number => nowFn();

/* ================= queues / state ================= */

const pathQueues = new Map<string, Promise<unknown>>();
function enqueuePath<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = pathQueues.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const settled = run.then(() => undefined, () => undefined);
  pathQueues.set(key, settled);
  void settled.finally(() => {
    if (pathQueues.get(key) === settled) pathQueues.delete(key);
  });
  return run;
}

interface RuntimeState {
  port: StoragePort;
  device: DeviceFile;
  localLibrary: LocalLibraryState;
  shelf: BookMeta[];
  components: BookComponent[];
  bookShards: DeviceBookShard[];
  progressShards: DeviceProgressShard[];
  allLinks: ManualWorkLink[];
  activeLinks: ManualWorkLink[];
  progressCache: Map<string, ProgressState>;
}
let state: RuntimeState | null = null;

function abs(rel: string): string {
  return joinLogical(requireState().port.root, rel);
}

/** Copy a corrupt JSON file into state/quarantine (best-effort) while keeping the original untouched. */
async function quarantineCorruptFile(port: StoragePort, path: string, text: string): Promise<string | undefined> {
  try {
    const root = normalizePathSeparators(port.root).replace(/\/+$/, "");
    const rel = path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
    const safe = rel.replace(/[\\/]+/g, "__").replace(/[^A-Za-z0-9._-]/g, "_");
    const hash = sha256HexSync(text).slice(0, 8);
    const dest = joinLogical(port.root, `state/quarantine/${safe}.${hash}.json`);
    await port.mkdir(dest.slice(0, dest.lastIndexOf("/")));
    if (!(await port.exists(dest))) {
      try {
        if (text.length === 0 && typeof port.readBytes === "function" && typeof port.writeBytesAtomic === "function") {
          const bytes = await port.readBytes(path);
          if (bytes) await port.writeBytesAtomic(dest, bytes);
          else await port.writeTextAtomic(dest, text);
        } else {
          await port.writeTextAtomic(dest, text);
        }
      } catch { /* best-effort quarantine */ }
    }
    return dest;
  } catch {
    return undefined;
  }
}

/** Read an existing JSON file for a write path; throws instead of treating corrupt files as absent. */
async function readExistingJsonForWrite(
  port: StoragePort,
  path: string,
  label: string,
): Promise<unknown | undefined> {
  const text = await port.readText(path);
  if (text === undefined) {
    if (await port.exists(path).catch(() => false)) {
      const quarantinePath = await quarantineCorruptFile(port, path, "").catch(() => undefined);
      throw new CorruptShardError(label, path, "文件存在但无法读取", quarantinePath);
    }
    return undefined;
  }
  if (!text.trim()) {
    const quarantinePath = await quarantineCorruptFile(port, path, text);
    throw new CorruptShardError(label, path, "文件为空", quarantinePath);
  }
  try {
    return JSON.parse(text);
  } catch {
    const quarantinePath = await quarantineCorruptFile(port, path, text);
    throw new CorruptShardError(label, path, "JSON 语法错误", quarantinePath);
  }
}

/**
 * Read and validate an existing own shard before mutating it.
 * - schemaVersion > SCHEMA_VERSION -> UnsupportedSchemaVersionError (file preserved, no overwrite)
 * - invalid/corrupt JSON/shape -> CorruptShardError (file preserved + quarantined)
 * - identity mismatch -> CorruptShardError (file preserved)
 */
async function readExistingShardForWrite<T>(
  port: StoragePort,
  path: string,
  label: string,
  normalize: (input: unknown) => T | undefined,
  validate: (shard: T) => boolean,
): Promise<T | undefined> {
  const parsed = await readExistingJsonForWrite(port, path, label);
  if (parsed === undefined) return undefined;
  if (parsed && typeof parsed === "object") {
    const version = (parsed as any).schemaVersion;
    if (typeof version === "number" && version > SCHEMA_VERSION) {
      throw new UnsupportedSchemaVersionError(label, path, version);
    }
  }
  const normalized = normalize(parsed);
  if (!normalized) {
    let quarantinePath: string | undefined;
    try {
      const text = await port.readText(path);
      if (text !== undefined) quarantinePath = await quarantineCorruptFile(port, path, text);
    } catch { /* ignore */ }
    throw new CorruptShardError(label, path, "字段缺失或类型不符", quarantinePath);
  }
  if (!validate(normalized)) throw new CorruptShardError(label, path, "分片 bookId/deviceId 与目标不匹配");
  return normalized;
}

function parseLocalLibraryJson(input: unknown): LocalLibraryState | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const parsed = input as Partial<LocalLibraryState>;
  if (parsed.schemaVersion !== 2) return undefined;
  if (!parsed.books || typeof parsed.books !== "object" || Array.isArray(parsed.books)) return undefined;
  for (const [bookId, lb] of Object.entries(parsed.books as Record<string, unknown>)) {
    if (!lb || typeof lb !== "object" || Array.isArray(lb)) return undefined;
    if ((lb as any).bookId !== bookId) return undefined;
    if ((lb as any).editions && typeof (lb as any).editions !== "object") return undefined;
  }
  return {
    schemaVersion: 2,
    deviceId: typeof parsed.deviceId === "string" ? parsed.deviceId : "",
    updatedAt: Number(parsed.updatedAt) || 0,
    books: parsed.books as Record<string, LocalBook>,
  };
}

async function findValidLocalLibraryBackup(
  port: StoragePort,
): Promise<{ backupId: string; library: LocalLibraryState } | undefined> {
  const backupsAbs = joinLogical(port.root, "backups");
  let names: string[] = [];
  try { names = (await port.list(backupsAbs)).sort().reverse(); } catch { return undefined; }
  for (const name of names) {
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) continue;
    const candidatePath = joinLogical(port.root, `backups/${name}/state/library.v2.json`);
    const text = await port.readText(candidatePath).catch(() => undefined);
    if (!text) continue;
    try {
      const raw = JSON.parse(text);
      if (raw && typeof raw === "object" && typeof (raw as any).schemaVersion === "number" && (raw as any).schemaVersion > SCHEMA_VERSION) continue;
      const library = parseLocalLibraryJson(raw);
      if (library) return { backupId: name, library };
    } catch { /* try next backup */ }
  }
  return undefined;
}

function withStartupDeviceLibrary(library: LocalLibraryState, deviceId: string, now: number): LocalLibraryState {
  return {
    schemaVersion: 2,
    deviceId,
    updatedAt: Number(library.updatedAt) || now,
    books: library.books ?? {},
  };
}

function isSyncBookId(id: string): boolean {
  return /^bk_[0-9a-f]{32}$/.test(id);
}

function ensureLocalBook(bookId: string, legacyLocal?: LocalBook["legacyLocal"]): LocalBook {
  const st = requireState();
  let lb = st.localLibrary.books[bookId];
  if (!lb) {
    lb = { bookId, legacyIds: [], editions: {} };
    if (legacyLocal) lb.legacyLocal = legacyLocal;
    st.localLibrary.books[bookId] = lb;
    return lb;
  }
  if (legacyLocal && !lb.legacyLocal) lb.legacyLocal = legacyLocal;
  return lb;
}

async function persistDevice(): Promise<void> {
  const st = requireState();
  const path = joinLogical(st.port.root, DEVICE_FILE);
  const snapshot = JSON.stringify(st.device, null, 2);
  await enqueuePath(path, () => st.port.writeTextAtomic(path, snapshot));
}

async function persistLocalLibrary(): Promise<void> {
  const st = requireState();
  st.localLibrary.deviceId = st.device.deviceId;
  st.localLibrary.updatedAt = nowMs();
  const path = joinLogical(st.port.root, LOCAL_LIBRARY_FILE);
  const snapshot = JSON.stringify(st.localLibrary, null, 2);
  await enqueuePath(path, async () => {
    // Never overwrite a corrupt or newer-version local library; preserve its bytes and report.
    await readExistingShardForWrite(st.port, path, "本地书架库", parseLocalLibraryJson, () => true);
    await st.port.writeTextAtomic(path, snapshot);
  });
}

async function nextHlc(): Promise<{ wall: number; counter: number }> {
  const st = requireState();
  st.device.hlc = tickHlc(st.device.hlc, nowMs());
  await persistDevice();
  return cloneClock(st.device.hlc);
}

async function nextRevId(): Promise<string> {
  const st = requireState();
  const seq = st.device.nextSeq;
  st.device.nextSeq = seq + 1;
  await persistDevice();
  return `${st.device.deviceId}:${seq}`;
}

function observeRemoteClock(hlc: { wall: number; counter: number } | undefined): boolean {
  if (!hlc) return false;
  const st = requireState();
  if (compareHlc(hlc, st.device.hlc) > 0) {
    st.device.hlc = { wall: Number(hlc.wall) || 0, counter: Number(hlc.counter) || 0 };
    return true;
  }
  return false;
}

/* ================= sync scanning ================= */

async function readJsonFile(port: StoragePort, path: string): Promise<unknown | undefined> {
  try {
    const text = await port.readText(path);
    if (!text) return undefined;
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function listJsonFiles(port: StoragePort, dirAbs: string): Promise<string[]> {
  if (!(await port.exists(dirAbs))) return [];
  let names: string[] = [];
  try { names = await port.list(dirAbs); } catch { return []; }
  return names.filter((n) => n.endsWith(".json")).sort().map((n) => joinAbs(dirAbs, n));
}

async function scanAllSync(port: StoragePort): Promise<{
  bookShards: DeviceBookShard[];
  progressShards: DeviceProgressShard[];
  links: ManualWorkLink[];
  statsRaw: unknown[];
}> {
  const bookShards: DeviceBookShard[] = [];
  const progressShards: DeviceProgressShard[] = [];
  const links: ManualWorkLink[] = [];
  const statsRaw: unknown[] = [];
  const booksRoot = joinLogical(port.root, "books/sync/books");
  if (await port.exists(booksRoot)) {
    let bookDirs: string[] = [];
    try { bookDirs = (await port.list(booksRoot)).sort(); } catch { bookDirs = []; }
    for (const bookDir of bookDirs) {
      const dirAbs = joinAbs(booksRoot, bookDir);
      let files: string[] = [];
      try { files = (await port.list(dirAbs)).filter((n) => n.endsWith(".json")).sort(); } catch { continue; }
      for (const name of files) {
        const parsed = await readJsonFile(port, joinAbs(dirAbs, name));
        if (!parsed || typeof parsed !== "object") continue;
        const kind = (parsed as any).kind;
        if (kind === "device-book") {
          const shard = normalizeShard(parsed);
          if (shard && isSyncBookId(shard.bookId)) bookShards.push(shard);
        } else if (kind === "device-progress") {
          const shard = normalizeProgressShard(parsed);
          if (shard && isSyncBookId(shard.bookId)) progressShards.push(shard);
        }
      }
    }
  }
  const linksRoot = joinLogical(port.root, "books/sync/links");
  for (const file of await listJsonFiles(port, linksRoot)) {
    const parsed = await readJsonFile(port, file);
    if (!parsed) continue;
    const shard = normalizeLinksShard(parsed);
    if (shard) for (const link of shard.links) if (link && link.kind === "confirmed-same-work") links.push(link);
  }
  const statsRoot = joinLogical(port.root, "books/sync/stats");
  for (const file of await listJsonFiles(port, statsRoot)) {
    const parsed = await readJsonFile(port, file);
    if (parsed && typeof parsed === "object") statsRaw.push(parsed);
  }
  return { bookShards, progressShards, links, statsRaw };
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
    if (!existing) { byId.set(copy.id, copy); continue; }
    const c = compareVersion(copy, existing);
    if (c > 0 || (c === 0 && canonicalJson(copy) > canonicalJson(existing))) byId.set(copy.id, copy);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function findLocalEditionStateInLocalBooks(
  component: BookComponent,
  fileHash: string,
  localLibrary: LocalLibraryState,
): { state: LocalEditionState; bookId: string } | undefined {
  for (const member of component.memberBookIds) {
    const st = localLibrary.books[member]?.editions?.[fileHash];
    if (st) return { state: st, bookId: member };
  }
  return undefined;
}

function activeEditionForComponent(
  component: BookComponent,
  view: WorkMergeOutput,
  localLibrary: LocalLibraryState,
): HashHex | undefined {
  const editionHashes = new Set(view.editions.map((e) => e.fileHash));
  const canonical = localLibrary.books[component.canonicalBookId];
  if (canonical?.activeEditionHash && editionHashes.has(canonical.activeEditionHash)) {
    const st = findLocalEditionStateInLocalBooks(component, canonical.activeEditionHash, localLibrary);
    if (!st || st.state.availability === "local") return canonical.activeEditionHash;
  }
  for (const member of component.memberBookIds) {
    const hash = localLibrary.books[member]?.activeEditionHash;
    if (!hash || !editionHashes.has(hash)) continue;
    const st = findLocalEditionStateInLocalBooks(component, hash, localLibrary);
    if (!st || st.state.availability === "local") return hash;
  }
  // preferred primary order among local editions
  const ordered = [...view.editions].sort((a, b) => {
    const ca = a.content?.strong ? 1 : 0, cb = b.content?.strong ? 1 : 0;
    if (ca !== cb) return cb - ca;
    return a.fileHash.localeCompare(b.fileHash);
  });
  for (const e of ordered) {
    const st = findLocalEditionStateInLocalBooks(component, e.fileHash, localLibrary);
    if (st?.state.availability === "local") return e.fileHash;
  }
  if (canonical?.activeEditionHash && editionHashes.has(canonical.activeEditionHash)) return canonical.activeEditionHash;
  return ordered[0]?.fileHash;
}

function buildBookMetaForComponent(
  component: BookComponent,
  view: WorkMergeOutput,
  localLibrary: LocalLibraryState,
  localDirty: { value: boolean },
): BookMeta {
  // ensure local edition state exists for all component editions (missing if absent)
  for (const e of view.editions) {
    const owner = e.homeBookId || component.canonicalBookId;
    const lb = ensureLocalBook(owner);
    if (!lb.editions[e.fileHash]) {
      lb.editions[e.fileHash] = { fileHash: e.fileHash, size: e.size, availability: "missing" };
      localDirty.value = true;
    }
  }
  const activeHash = activeEditionForComponent(component, view, localLibrary);
  const activeEdition = view.editions.find((e) => e.fileHash === activeHash) ?? view.editions[0];
  const activeLocal = activeHash ? findLocalEditionStateInLocalBooks(component, activeHash, localLibrary)?.state : undefined;
  const activeLocalExists = activeLocal?.availability === "local";
  const localAvailability: BookMeta["localAvailability"] = activeLocalExists
    ? "local"
    : activeLocal?.availability === "missing"
      ? "missing"
      : "cloud-only";
  const canonicalLocal = ensureLocalBook(component.canonicalBookId);
  if (activeHash && canonicalLocal.activeEditionHash !== activeHash && !canonicalLocal.activeEditionHash) {
    canonicalLocal.activeEditionHash = activeHash;
    localDirty.value = true;
  }
  const override = view.book.titleOverride;
  const hasOverride = Boolean(override && override.value !== null && override.value !== undefined);
  const baseTitle = view.book.baseTitle || activeEdition?.hints?.title || "";
  const title = hasOverride ? override!.value!.title : baseTitle;
  const originalTitle = hasOverride ? override!.value!.originalTitle : undefined;
  const author = view.book.authorOverride?.value ?? view.book.baseAuthor ?? activeEdition?.hints?.author ?? "";
  const legacyIds = new Set<string>();
  for (const member of component.memberBookIds) {
    const lb = localLibrary.books[member];
    if (lb) for (const id of lb.legacyIds ?? []) legacyIds.add(id);
  }
  const meta: BookMeta = {
    id: component.canonicalBookId,
    title,
    author,
    kind: "epub",
    size: activeEdition?.size ?? activeLocal?.size ?? 0,
    addedAt: activeEdition?.addedAt ?? activeLocal?.mtime ?? 0,
    mtime: activeLocal?.mtime,
    filePath: activeLocal?.localPath,
    sourcePath: activeLocal?.sourcePath,
    fav: view.book.fav,
    folder: view.book.folder,
    titleEdited: hasOverride,
    originalTitle: hasOverride ? originalTitle : undefined,
    legacyIds: [...legacyIds].sort(),
    syncable: true,
    activeEditionHash: activeHash,
    content: activeEdition?.content,
    hints: activeEdition?.hints,
    editions: view.editions.map((e) => {
      const st = findLocalEditionStateInLocalBooks(component, e.fileHash, localLibrary)?.state;
      return {
        fileHash: e.fileHash,
        size: e.size,
        availability: st?.availability ?? "missing",
        addedAt: e.addedAt,
        hints: e.hints ?? {},
      };
    }),
    localAvailability,
    pinnedLocal: Boolean(activeLocal?.pinnedLocal),
    downloadedAt: activeLocal?.downloadedAt,
    lastOpenedLocalAt: activeLocal?.lastOpenedLocalAt,
    evictedAt: activeLocal?.evictedAt,
    evictedBy: activeLocal?.evictedBy,
  };
  if (canonicalLocal.caches) {
    const caches = canonicalLocal.caches;
    if (caches.pagination && caches.pagination.editionFileHash === activeHash) {
      meta.pagination = { signature: caches.pagination.signature, perSpine: caches.pagination.perSpine.slice() };
    }
    if (caches.pageMap && caches.pageMap.editionFileHash === activeHash) {
      meta.pageMap = {
        sig: caches.pageMap.sig,
        paths: caches.pageMap.paths.slice(),
        ...(caches.pageMap.multi ? { multi: caches.pageMap.multi.slice() } : {}),
      };
    }
    if (caches.tocMap) meta.tocMap = { ...caches.tocMap };
  }
  return meta;
}

function buildLegacyBookMeta(lb: LocalBook): BookMeta | undefined {
  if (!lb.legacyLocal) return undefined;
  const ll = lb.legacyLocal;
  return {
    id: lb.bookId,
    title: ll.title || "(未命名)",
    author: ll.author || "",
    kind: ll.kind === "pdf" ? "pdf" : "epub",
    size: 0,
    addedAt: ll.progress?.at ?? 0,
    filePath: ll.filePath,
    syncable: false,
    editions: [],
    legacyIds: lb.legacyIds.slice(),
    localAvailability: "local",
  };
}

function overlayPendingProgress(): void {
  if (!state) return;
  for (const [canonical, entry] of pendingProgress) {
    const stateProgress = state.progressCache.get(canonical) ?? { byDevice: {} };
    stateProgress.byDevice = stateProgress.byDevice ?? {};
    stateProgress.byDevice[state.device.deviceId] = entry.record;
    const all = Object.values(stateProgress.byDevice).sort((a, b) => compareVersion(a, b) || canonicalJson(a).localeCompare(canonicalJson(b)));
    stateProgress.latest = all[all.length - 1];
    stateProgress.local = entry.record;
    state.progressCache.set(canonical, stateProgress);
  }
}

async function refreshSyncStateAndShelf(): Promise<void> {
  const st = requireState();
  const port = st.port;
  const scanned = await scanAllSync(port);
  const observed = [...scanned.bookShards, ...scanned.progressShards, ...scanned.links, ...scanned.statsRaw];
  let clockChanged = false;
  for (const item of observed) {
    if (item && typeof item === "object" && (item as any).hlc) {
      if (observeRemoteClock((item as any).hlc)) clockChanged = true;
    }
    if (item && typeof item === "object") {
      const meta = (item as DeviceBookShard).meta;
      if (meta) {
        for (const stamp of Object.values(meta)) {
          if (stamp && (stamp as any).hlc) {
            if (observeRemoteClock((stamp as any).hlc)) clockChanged = true;
          }
        }
      }
      for (const rec of [...((item as DeviceBookShard).annotations ?? []), ...((item as DeviceBookShard).bookmarks ?? [])]) {
        for (const rev of [...(rec.revisions ?? []), ...Object.values(rec.placements ?? {})]) {
          if (rev && (rev as any).hlc && observeRemoteClock((rev as any).hlc)) clockChanged = true;
        }
      }
      const progress = (item as DeviceProgressShard).progress;
      if (progress?.hlc && observeRemoteClock(progress.hlc)) clockChanged = true;
    }
  }
  if (clockChanged) await persistDevice();

  const allLinks = mergeLinkRecords(scanned.links);
  const activeLinks = allLinks.filter((l) => l.deleted !== true);
  const components = resolveBookComponents(scanned.bookShards, activeLinks);
  const localDirty = { value: false };
  const progressCache = new Map<string, ProgressState>();
  const shelf: BookMeta[] = [];

  for (const component of components) {
    const existingMembers = component.memberBookIds.filter((id) => st.localLibrary.books[id]);
    const previouslyHidden = existingMembers.length > 0
      && existingMembers.every((id) => st.localLibrary.books[id]?.hiddenOnThisDevice === true);
    for (const member of component.memberBookIds) {
      if (!st.localLibrary.books[member]) {
        const created = ensureLocalBook(member);
        if (previouslyHidden) created.hiddenOnThisDevice = true;
        localDirty.value = true;
      } else if (previouslyHidden && st.localLibrary.books[member].hiddenOnThisDevice !== true) {
        st.localLibrary.books[member].hiddenOnThisDevice = true;
        localDirty.value = true;
      }
    }
    const memberSet = new Set(component.memberBookIds);
    const memberShards = scanned.bookShards.filter((s) => memberSet.has(s.bookId));
    const memberProgress = scanned.progressShards.filter((s) => memberSet.has(s.bookId));
    const compLinks = allLinks.filter((l) => memberSet.has(l.bookIdA) && memberSet.has(l.bookIdB));
    const view = mergeWorkGroup({
      component,
      shards: memberShards,
      progressShards: memberProgress,
      workLinks: compLinks,
      localDeviceId: st.device.deviceId,
    });
    progressCache.set(component.canonicalBookId, view.progress);
    const hidden = component.memberBookIds.every((id) => st.localLibrary.books[id]?.hiddenOnThisDevice === true);
    if (view.component.deleted || hidden) continue;
    shelf.push(buildBookMetaForComponent(view.component, view, st.localLibrary, localDirty));
  }

  const syncedBookIds = new Set<string>();
  for (const component of components) for (const id of component.memberBookIds) syncedBookIds.add(id);
  for (const lb of Object.values(st.localLibrary.books)) {
    if (syncedBookIds.has(lb.bookId)) continue;
    if (lb.hiddenOnThisDevice) continue;
    const meta = buildLegacyBookMeta(lb);
    if (meta) shelf.push(meta);
  }

  st.bookShards = scanned.bookShards;
  st.progressShards = scanned.progressShards;
  st.allLinks = allLinks;
  st.activeLinks = activeLinks;
  st.components = components;
  st.progressCache = progressCache;
  st.shelf = shelf;
  overlayPendingProgress();
  if (localDirty.value) await persistLocalLibrary();
}

async function loadBookViewForComponent(component: BookComponent): Promise<WorkMergeOutput> {
  const st = requireState();
  const port = st.port;
  const memberSet = new Set(component.memberBookIds);
  const bookShards: DeviceBookShard[] = [];
  const progressShards: DeviceProgressShard[] = [];
  const booksRoot = joinLogical(port.root, "books/sync/books");
  for (const member of component.memberBookIds) {
    const dirAbs = joinAbs(booksRoot, member);
    let files: string[] = [];
    try { files = (await port.list(dirAbs)).filter((n) => n.endsWith(".json")).sort(); } catch { continue; }
    for (const name of files) {
      const parsed = await readJsonFile(port, joinAbs(dirAbs, name));
      if (!parsed || typeof parsed !== "object") continue;
      const kind = (parsed as any).kind;
      if (kind === "device-book") {
        const shard = normalizeShard(parsed);
        if (shard && shard.bookId === member) bookShards.push(shard);
      } else if (kind === "device-progress") {
        const shard = normalizeProgressShard(parsed);
        if (shard && shard.bookId === member) progressShards.push(shard);
      }
    }
  }
  const linksRoot = joinLogical(port.root, "books/sync/links");
  const rawLinks: ManualWorkLink[] = [];
  for (const file of await listJsonFiles(port, linksRoot)) {
    const parsed = await readJsonFile(port, file);
    if (!parsed) continue;
    const shard = normalizeLinksShard(parsed);
    if (shard) for (const link of shard.links) if (link && link.kind === "confirmed-same-work") rawLinks.push(link);
  }
  const allLinks = mergeLinkRecords(rawLinks);
  const compLinks = allLinks.filter((l) => memberSet.has(l.bookIdA) && memberSet.has(l.bookIdB));
  return mergeWorkGroup({
    component,
    shards: bookShards,
    progressShards,
    workLinks: compLinks,
    localDeviceId: st.device.deviceId,
  });
}

function resolveComponentInState(id: string): { component?: BookComponent; localBook?: LocalBook } {
  const st = requireState();
  let component = st.components.find((c) => c.canonicalBookId === id || c.memberBookIds.includes(id));
  if (component) return { component };
  const lb = findLocalBookByAnyId(id);
  if (!lb) return {};
  component = st.components.find((c) => c.memberBookIds.includes(lb.bookId));
  if (component) return { component, localBook: lb };
  return { localBook: lb };
}

function findLocalBookByAnyId(id: string): LocalBook | undefined {
  if (!state) return undefined;
  const direct = state.localLibrary.books[id];
  if (direct) return direct;
  return Object.values(state.localLibrary.books).find((lb) => (lb.legacyIds ?? []).includes(id));
}

async function ensureComponentLoaded(bookId: string): Promise<{ component?: BookComponent; localBook?: LocalBook }> {
  const st = requireState();
  let resolved = resolveComponentInState(bookId);
  if (!resolved.component && !resolved.localBook) {
    await refreshSyncStateAndShelf();
    resolved = resolveComponentInState(bookId);
  }
  if (!resolved.component) {
    // targeted refresh once more (external shard/link files may have appeared)
    await refreshSyncStateAndShelf();
    resolved = resolveComponentInState(bookId);
  }
  void st;
  return resolved;
}

async function loadViewForBookId(bookId: string): Promise<{ component: BookComponent; view: WorkMergeOutput; localBook?: LocalBook } | undefined> {
  const resolved = await ensureComponentLoaded(bookId);
  if (!resolved.component) return undefined;
  const view = await loadBookViewForComponent(resolved.component);
  return { component: resolved.component, view, localBook: resolved.localBook };
}

/* ================= init / flush ================= */

async function restoreOrThrowLocalLibrary(
  port: StoragePort,
  path: string,
  text: string,
  deviceId: string,
  now: number,
  reason: string,
): Promise<LocalLibraryState> {
  const quarantinePath = await quarantineCorruptFile(port, path, text);
  const backup = await findValidLocalLibraryBackup(port);
  if (!backup) throw new LocalLibraryCorruptError(path, reason, quarantinePath);
  const restored = withStartupDeviceLibrary(backup.library, deviceId, now);
  await port.writeTextAtomic(path, JSON.stringify(restored, null, 2));
  try { console.warn(`本地书架库损坏，已从备份 ${backup.backupId} 恢复；隔离副本：${quarantinePath ?? "无"}`); } catch { /* ignore */ }
  return restored;
}

/**
 * Load state/library.v2.json strictly for startup.
 * - schemaVersion > 2 -> reject (never overwrite/delete unknown versions)
 * - corrupt/invalid JSON -> quarantine copy + restore newest valid backup; if none, throw
 * - missing -> empty library (fresh install path is governed by prepareV2Storage)
 */
async function loadLocalLibraryForStartup(
  port: StoragePort,
  deviceId: string,
  now: number,
): Promise<LocalLibraryState> {
  const path = joinLogical(port.root, LOCAL_LIBRARY_FILE);
  const text = await port.readText(path);
  if (text === undefined) {
    if (await port.exists(path).catch(() => false)) {
      return await restoreOrThrowLocalLibrary(port, path, "", deviceId, now, "文件存在但无法读取");
    }
    return { schemaVersion: 2, deviceId, updatedAt: now, books: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return await restoreOrThrowLocalLibrary(port, path, text, deviceId, now, "JSON 语法错误");
  }
  if (parsed && typeof parsed === "object" && typeof (parsed as any).schemaVersion === "number"
    && (parsed as any).schemaVersion > SCHEMA_VERSION) {
    throw new UnsupportedSchemaVersionError("本地书架库", path, (parsed as any).schemaVersion);
  }
  const library = parseLocalLibraryJson(parsed);
  if (!library) return await restoreOrThrowLocalLibrary(port, path, text, deviceId, now, "结构非法");
  return withStartupDeviceLibrary(library, deviceId, now);
}

export interface InitStorageOptions {
  onProgress?: (info: MigrationProgress) => void;
}

export async function initStorage(options: InitStorageOptions = {}): Promise<void> {
  const port = await resolvePort();
  const now = nowMs();
  // Preflight the local library before prepareV2Storage so a corrupt/newer local library can be
  // quarantined (and restored from backup) instead of silently becoming an empty library.
  const markerPath = joinLogical(port.root, MIGRATION_MARKER_FILE);
  const markerRaw = await readJsonFile(port, markerPath).catch(() => undefined);
  const markerValid = Boolean(markerRaw && typeof markerRaw === "object" && (markerRaw as any).schemaVersion === 2);
  if (markerValid) {
    const libPath = joinLogical(port.root, LOCAL_LIBRARY_FILE);
    if (await port.exists(libPath).catch(() => false)) {
      const deviceProbe = await ensureDevice(port, now);
      // Parse/validate now; throws or restores before prepareV2Storage makes its v2/fresh decision.
      await loadLocalLibraryForStartup(port, deviceProbe.deviceId, now);
    }
  }
  const result = await prepareV2Storage(port, { now, onProgress: options.onProgress });
  const device = await ensureDevice(port, now);
  const localLibrary = await loadLocalLibraryForStartup(port, device.deviceId, now);
  state = {
    port,
    device,
    localLibrary,
    shelf: [],
    components: [],
    bookShards: [],
    progressShards: [],
    allLinks: [],
    activeLinks: [],
    progressCache: new Map(),
  };
  if (progressTimer !== undefined) {
    clearTimeout(progressTimer as any);
    progressTimer = undefined;
  }
  pendingProgress.clear();
  await refreshSyncStateAndShelf();
  // retention cleanup after migration/startup
  try {
    const pruned = await pruneBackups(port, now);
    if (pruned.deleted.length) {
      const marker = await readJsonFile(port, joinLogical(port.root, MIGRATION_MARKER_FILE)) as MigrationMarker | undefined;
      if (marker && marker.schemaVersion === 2) {
        marker.prunedBackups = [...new Set([...(marker.prunedBackups ?? []), ...pruned.deleted])].sort();
        await port.writeTextAtomic(joinLogical(port.root, MIGRATION_MARKER_FILE), JSON.stringify(marker, null, 2));
      }
    }
  } catch { /* backup cleanup failure must not block startup */ }
  if (result.state === "migrated") {
    await clearLegacyReadingIndex().catch(() => {});
  }
}

const flushHooks = new Set<() => Promise<void> | void>();
export function __registerFlushHook(fn: () => Promise<void> | void): void {
  flushHooks.add(fn);
}

export function getDeviceId(): string | null {
  return state?.device.deviceId ?? null;
}

export async function flushStorage(): Promise<void> {
  for (const hook of [...flushHooks]) {
    try { await hook(); } catch { /* ignore individual hook failure */ }
  }
  if (progressTimer !== undefined) {
    clearTimeout(progressTimer as any);
    progressTimer = undefined;
  }
  await flushPendingProgress();
  for (let guard = 0; guard < 50; guard++) {
    if (!pathQueues.size) break;
    await Promise.all([...pathQueues.values()]);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/* ================= reading index (existing) ================= */

export interface ReadingIndexEntry {
  section: number;
  signature: string;
  filter: Uint32Array;
  listCounts: number[];
}

const INDEX_TERMS = "terms";
let readingIndexDb: Promise<IDBDatabase> | undefined;

function openReadingIndexDb(): Promise<IDBDatabase> {
  return readingIndexDb ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") { reject(new Error("IndexedDB 不可用")); return; }
    const req = indexedDB.open("tauriview-reading-index", 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (db.objectStoreNames.contains("sections")) db.deleteObjectStore("sections");
      if (db.objectStoreNames.contains(INDEX_TERMS)) req.transaction!.objectStore(INDEX_TERMS).clear();
      else db.createObjectStore(INDEX_TERMS);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); readingIndexDb = undefined; };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("前文索引正在升级"));
  }).catch((error) => {
    readingIndexDb = undefined;
    throw error;
  });
}

function readingIndexRange(bookId: string): IDBKeyRange {
  return IDBKeyRange.bound([bookId, 0], [bookId, Number.MAX_SAFE_INTEGER]);
}

async function clearLegacyReadingIndex(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const db = await openReadingIndexDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(INDEX_TERMS, "readwrite");
    tx.objectStore(INDEX_TERMS).clear();
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

export async function loadReadingIndex(bookId: string, signature: string): Promise<ReadingIndexEntry[]> {
  let db: IDBDatabase;
  try { db = await openReadingIndexDb(); } catch { return []; }
  return new Promise((resolve, reject) => {
    const entries: ReadingIndexEntry[] = [];
    const tx = db.transaction(INDEX_TERMS, "readwrite");
    const req = tx.objectStore(INDEX_TERMS).openCursor(readingIndexRange(bookId));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const entry = cursor.value as ReadingIndexEntry;
      if (entry.signature === signature) entries.push(entry);
      else cursor.delete();
      cursor.continue();
    };
    tx.oncomplete = () => resolve(entries);
    tx.onabort = () => reject(tx.error);
  });
}

export async function saveReadingIndexSection(bookId: string, entry: ReadingIndexEntry): Promise<void> {
  if (!state) return;
  if (!state.localLibrary.books[bookId] && !state.components.some((c) => c.memberBookIds.includes(bookId))) return;
  let db: IDBDatabase;
  try { db = await openReadingIndexDb(); } catch { return; }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(INDEX_TERMS, "readwrite");
    tx.objectStore(INDEX_TERMS).put(entry, [bookId, entry.section]);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

async function clearReadingIndex(bookId: string): Promise<void> {
  let db: IDBDatabase;
  try { db = await openReadingIndexDb(); } catch { return; }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(INDEX_TERMS, "readwrite");
    tx.objectStore(INDEX_TERMS).delete(readingIndexRange(bookId));
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

export function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : Math.random().toString(36).slice(2);
}

/* ================= book list / compat API ================= */

let pendingProgress = new Map<string, { homeBookId: string; record: ProgressRecord }>();
let progressTimer: ReturnType<typeof setTimeout> | number | undefined;

export function listBooks(): BookMeta[] {
  if (!state) return [];
  return [...state.shelf].sort((a, b) => (b.addedAt - a.addedAt) || a.id.localeCompare(b.id));
}

export function getBookComponents(): BookComponent[] {
  return state ? state.components.slice() : [];
}

export function findComponentByFileHash(fileHash: string): BookComponent | undefined {
  return state?.components.find((c) => c.fileHashes.includes(fileHash));
}

export function findComponentByBookId(bookId: string): BookComponent | { localBook: LocalBook } | undefined {
  if (!state) return undefined;
  const resolved = resolveComponentInState(bookId);
  if (resolved.component) return resolved.component;
  if (resolved.localBook) return { localBook: resolved.localBook };
  return undefined;
}

export async function refreshSyncState(): Promise<void> {
  if (!state) return;
  await refreshSyncStateAndShelf();
}

export async function upsertBook(meta: BookMeta): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  const resolved = await ensureComponentLoaded(meta.id);
  if (!resolved.component) {
    // legacy local / PDF path
    if (resolved.localBook?.legacyLocal) {
      const ll = resolved.localBook.legacyLocal;
      if (meta.title && meta.title !== ll.title) ll.title = meta.title;
      if (meta.author !== undefined && meta.author !== ll.author) ll.author = meta.author;
      if (meta.filePath && !ll.filePath) ll.filePath = meta.filePath;
      await persistLocalLibrary();
      await refreshSyncStateAndShelf();
      return;
    }
    if (meta.kind === "pdf" || meta.syncable === false) {
      const legacyId = meta.id;
      const lb = ensureLocalBook(legacyId, {
        kind: meta.kind,
        legacyId,
        title: meta.title,
        author: meta.author,
        filePath: meta.filePath,
        annotations: [],
        bookmarks: [],
      });
      if (lb.legacyLocal) {
        lb.legacyLocal.title = meta.title || lb.legacyLocal.title;
        lb.legacyLocal.author = meta.author || lb.legacyLocal.author;
        if (meta.filePath) lb.legacyLocal.filePath = meta.filePath;
      }
      await persistLocalLibrary();
      await refreshSyncStateAndShelf();
    }
    return;
  }

  const component = resolved.component;
  const view = await loadBookViewForComponent(component);
  const activeHash = activeEditionForComponent(component, view, st.localLibrary);
  const activeEdition = view.editions.find((e) => e.fileHash === activeHash) ?? view.editions[0];
  const homeBookId = activeEdition?.homeBookId ?? component.canonicalBookId;
  const canonicalLocal = ensureLocalBook(component.canonicalBookId);
  let shardDirty = false;
  const mutate = (shard: DeviceBookShard) => {
    const metaContribution = shard.meta ?? (shard.meta = {});
    const now = nowMs();
    if (meta.titleEdited === true) {
      const next = { title: meta.title, originalTitle: meta.originalTitle ?? meta.title };
      const existing = metaContribution.titleOverride;
      if (!existing || existing.value === null || existing.value.title !== next.title || existing.value.originalTitle !== next.originalTitle) {
        metaContribution.titleOverride = { value: next, hlc: tickHlc(st.device.hlc, now), deviceId: st.device.deviceId, updatedAt: now };
        st.device.hlc = metaContribution.titleOverride.hlc;
        shardDirty = true;
      }
    } else if (metaContribution.titleOverride && metaContribution.titleOverride.value !== null) {
      metaContribution.titleOverride = { value: null, hlc: tickHlc(st.device.hlc, now), deviceId: st.device.deviceId, updatedAt: now };
      st.device.hlc = metaContribution.titleOverride.hlc;
      shardDirty = true;
    }
    if (meta.fav !== undefined && Boolean(meta.fav) !== view.book.fav) {
      metaContribution.fav = { value: Boolean(meta.fav), hlc: tickHlc(st.device.hlc, now), deviceId: st.device.deviceId, updatedAt: now };
      st.device.hlc = metaContribution.fav.hlc;
      shardDirty = true;
    }
    if (meta.folder !== view.book.folder) {
      metaContribution.folder = { value: meta.folder ?? null, hlc: tickHlc(st.device.hlc, now), deviceId: st.device.deviceId, updatedAt: now };
      st.device.hlc = metaContribution.folder.hlc;
      shardDirty = true;
    }
    if (shardDirty) {
      shard.updatedAt = now;
      shard.hlc = cloneClock(st.device.hlc);
    }
  };
  const needsMetaWrite = meta.titleEdited === true
    || (!meta.titleEdited && Boolean(view.book.titleOverride && view.book.titleOverride.value !== null))
    || (meta.fav !== undefined && Boolean(meta.fav) !== view.book.fav)
    || (meta.folder !== view.book.folder);
  if (needsMetaWrite) await writeOwnBookShardInternal(homeBookId, mutate, false);

  // update auto-extracted hints on our own edition manifest when missing
  const autoTitle = meta.titleEdited ? undefined : meta.title;
  const autoAuthor = meta.author;
  if ((autoTitle || autoAuthor) && activeHash && activeEdition) {
    const hints = activeEdition.hints ?? {};
    const needTitle = autoTitle && !hints.title;
    const needAuthor = autoAuthor && !hints.author;
    if (needTitle || needAuthor) {
      await writeOwnBookShardInternal(homeBookId, (shard) => {
        const edition = shard.editions.find((e) => e.fileHash === activeHash);
        if (!edition) return;
        edition.hints = edition.hints ?? {};
        if (needTitle) edition.hints.title = autoTitle;
        if (needAuthor) edition.hints.author = autoAuthor;
        shard.updatedAt = nowMs();
        shard.hlc = cloneClock(st.device.hlc);
      }, false);
    }
  }

  // local-only fields/caches
  if (activeHash) {
    const ownerLocal = ensureLocalBook(homeBookId);
    const edState = ownerLocal.editions[activeHash] ?? { fileHash: activeHash, size: activeEdition?.size, availability: "missing" as const };
    ownerLocal.editions[activeHash] = edState;
    if (meta.filePath !== undefined) edState.localPath = meta.filePath;
    if (meta.sourcePath !== undefined) edState.sourcePath = meta.sourcePath;
    if (meta.mtime !== undefined) edState.mtime = meta.mtime;
    if (meta.filePath && await st.port.exists(meta.filePath)) {
      edState.availability = "local";
      edState.lastVerifiedAt = nowMs();
    }
    if (canonicalLocal.activeEditionHash !== activeHash) canonicalLocal.activeEditionHash = activeHash;
  }
  if (meta.pagination || meta.pageMap || meta.tocMap) {
    canonicalLocal.caches = canonicalLocal.caches ?? {};
    if (meta.pagination && activeHash) {
      canonicalLocal.caches.pagination = {
        editionFileHash: activeHash,
        signature: meta.pagination.signature,
        perSpine: meta.pagination.perSpine.slice(),
      };
    }
    if (meta.pageMap && activeHash) {
      canonicalLocal.caches.pageMap = {
        editionFileHash: activeHash,
        sig: meta.pageMap.sig,
        paths: meta.pageMap.paths.slice(),
        ...(meta.pageMap.multi ? { multi: meta.pageMap.multi.slice() } : {}),
      };
    }
    if (meta.tocMap) canonicalLocal.caches.tocMap = { ...meta.tocMap };
  }
  await persistDevice();
  await persistLocalLibrary();
  await refreshSyncStateAndShelf();
}

export async function removeBook(id: string): Promise<void> {
  await removeLocalBook(id);
}

/* ================= bytes / covers ================= */

export async function putBytes(id: string, bytes: ArrayBuffer | Uint8Array, kind: BookKind): Promise<string | undefined> {
  if (!state) await initStorage();
  const st = requireState();
  if (!/^[A-Za-z0-9_.-]+$/.test(id)) throw new Error("无效的书籍标识");
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const rel = `state/legacy/${kind}/${id}/${id}.${kind}`;
  const path = abs(rel);
  if (!st.port.writeBytesAtomic) throw new Error("当前存储后端不支持写入字节");
  await st.port.writeBytesAtomic(path, data);
  return path;
}

export async function getBytes(meta: BookMeta): Promise<ArrayBuffer | undefined> {
  if (!state) await initStorage();
  const st = requireState();
  const port = st.port;
  if (!port.readBytes) return undefined;
  const toBuffer = (bytes: Uint8Array): ArrayBuffer =>
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

  const resolved = resolveComponentInState(meta.id);
  if (resolved.component) {
    const component = resolved.component;
    const view = await loadBookViewForComponent(component);
    const candidates: HashHex[] = [];
    const activeHash = meta.activeEditionHash ?? activeEditionForComponent(component, view, st.localLibrary);
    if (activeHash) candidates.push(activeHash);
    for (const e of view.editions) if (!candidates.includes(e.fileHash)) candidates.push(e.fileHash);
    for (const hash of candidates) {
      const local = findLocalEditionStateInLocalBooks(component, hash, st.localLibrary);
      const stateEdition = local?.state;
      const manifest = view.editions.find((e) => e.fileHash === hash);
      const path = stateEdition?.localPath ?? abs(bookFileRelPath(hash));
      let bytes: Uint8Array | undefined;
      try { bytes = await port.readBytes(path); } catch { bytes = undefined; }
      if (!bytes) continue;
      if (manifest && manifest.size && bytes.byteLength !== manifest.size) {
        if (port.verifyEdition) {
          const verify = await port.verifyEdition(path, hash).catch(() => undefined);
          if (!verify?.ok) continue;
        } else {
          continue;
        }
      } else if (stateEdition?.size && bytes.byteLength !== stateEdition.size) {
        if (port.verifyEdition) {
          const verify = await port.verifyEdition(path, hash).catch(() => undefined);
          if (!verify?.ok) continue;
        } else continue;
      }
      return toBuffer(bytes);
    }
    return undefined;
  }
  // legacy local / PDF
  const lb = resolved.localBook ?? findLocalBookByAnyId(meta.id);
  const path = lb?.legacyLocal?.filePath ?? meta.filePath;
  if (path) {
    const bytes = await port.readBytes(path).catch(() => undefined);
    if (bytes) return toBuffer(bytes);
  }
  return undefined;
}

export async function putCover(id: string, bytes: Uint8Array): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  if (!st.port.writeBytesAtomic) return;
  let target = id;
  const resolved = resolveComponentInState(id);
  if (resolved.component) target = resolved.component.canonicalBookId;
  if (!/^[A-Za-z0-9_.-]+$/.test(target)) return;
  await st.port.writeBytesAtomic(abs(coverRelPath(target)), bytes);
}

/** Persist the lightweight WebP thumbnail used for cross-device cover sync (max 420px, ~30KB). */
export async function putCoverThumb(id: string, bytes: Uint8Array): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  if (!st.port.writeBytesAtomic) return;
  let target = id;
  const resolved = resolveComponentInState(id);
  if (resolved.component) target = resolved.component.canonicalBookId;
  if (!/^[A-Za-z0-9_.-]+$/.test(target)) return;
  await st.port.writeBytesAtomic(abs(coverThumbRelPath(target)), bytes);
}

export async function hasCoverThumbForStorage(id: string): Promise<boolean> {
  if (!state) return false;
  const st = requireState();
  let target = id;
  const resolved = resolveComponentInState(id);
  if (resolved.component) target = resolved.component.canonicalBookId;
  if (!/^[A-Za-z0-9_.-]+$/.test(target)) return false;
  return st.port.exists(abs(coverThumbRelPath(target))).catch(() => false);
}

export async function readLocalCoverBytes(id: string): Promise<Uint8Array | undefined> {
  if (!state) return undefined;
  const st = requireState();
  const resolved = resolveComponentInState(id);
  const ids = new Set<string>([id]);
  if (resolved.component) {
    ids.add(resolved.component.canonicalBookId);
    for (const m of resolved.component.memberBookIds) ids.add(m);
  }
  for (const candidate of ids) {
    if (!/^[A-Za-z0-9_.-]+$/.test(candidate)) continue;
    try {
      const bytes = await st.port.readBytes?.(abs(coverRelPath(candidate)));
      if (bytes && bytes.byteLength) return bytes;
    } catch { /* try next */ }
  }
  return undefined;
}

export async function getCoverUrl(id: string): Promise<string | undefined> {
  if (!state) return undefined;
  const st = requireState();
  if (!st.port.readBytes) return undefined;
  const resolved = resolveComponentInState(id);
  const candidates = new Set<string>([id]);
  if (resolved.component) {
    candidates.add(resolved.component.canonicalBookId);
    for (const m of resolved.component.memberBookIds) candidates.add(m);
  }
  for (const candidate of candidates) {
    try {
      const bytes = await st.port.readBytes(abs(coverRelPath(candidate)));
      if (bytes && bytes.byteLength) {
        return URL.createObjectURL(new Blob([bytes as unknown as BlobPart]));
      }
    } catch { /* try next */ }
  }
  return undefined;
}

/* ================= progress ================= */

function chooseProgressState(canonicalBookId: string): ProgressState | undefined {
  if (!state) return undefined;
  return state.progressCache.get(canonicalBookId);
}

export function getProgress(id: string): { loc?: string; percent?: number } {
  if (!state) return {};
  const resolved = resolveComponentInState(id);
  if (resolved.component) {
    const ps = chooseProgressState(resolved.component.canonicalBookId);
    if (!ps) return {};
    const chosen = ps.byDevice?.[state.device.deviceId] ?? ps.local ?? ps.latest;
    if (!chosen) return {};
    return { loc: chosen.loc || undefined, percent: chosen.percent };
  }
  const lb = resolved.localBook ?? findLocalBookByAnyId(id);
  const prog = lb?.legacyLocal?.progress;
  if (prog) return { loc: prog.loc, percent: prog.percent };
  return {};
}

export function progressAt(id: string): number {
  if (!state) return 0;
  const resolved = resolveComponentInState(id);
  if (resolved.component) {
    const ps = chooseProgressState(resolved.component.canonicalBookId);
    if (!ps) return 0;
    const chosen = ps.byDevice?.[state.device.deviceId] ?? ps.local ?? ps.latest;
    return chosen?.at ?? 0;
  }
  const lb = resolved.localBook ?? findLocalBookByAnyId(id);
  return lb?.legacyLocal?.progress?.at ?? 0;
}

export function lastRead(): { id: string; percent: number; at: number } | null {
  if (!state) return null;
  let best: { id: string; percent: number; at: number } | null = null;
  for (const book of state.shelf) {
    const resolved = resolveComponentInState(book.id);
    let at = 0, percent = 0;
    if (resolved.component) {
      const ps = chooseProgressState(resolved.component.canonicalBookId);
      const chosen = ps?.byDevice?.[state.device.deviceId] ?? ps?.local ?? ps?.latest;
      at = chosen?.at ?? 0;
      percent = chosen?.percent ?? 0;
    } else {
      const lb = resolved.localBook ?? findLocalBookByAnyId(book.id);
      at = lb?.legacyLocal?.progress?.at ?? 0;
      percent = lb?.legacyLocal?.progress?.percent ?? 0;
    }
    if (!at) continue;
    if (!best || at > best.at || (at === best.at && book.id < best.id)) {
      best = { id: book.id, percent, at };
    }
  }
  return best;
}

export async function listProgress(bookId: string): Promise<ProgressState> {
  const loaded = await loadViewForBookId(bookId);
  if (loaded) return loaded.view.progress;
  const resolved = resolveComponentInState(bookId).localBook ?? findLocalBookByAnyId(bookId);
  const legacy = resolved?.legacyLocal?.progress;
  if (!legacy) return { byDevice: {} };
  const record: ProgressRecord = {
    deviceId: requireState().device.deviceId,
    hlc: { wall: 0, counter: 0 },
    at: legacy.at,
    loc: legacy.loc ?? "",
    percent: legacy.percent ?? 0,
    updatedAt: legacy.at,
  };
  return { byDevice: { [record.deviceId]: record }, latest: record, local: record };
}

export async function writeProgressShardInternal(
  homeBookId: string,
  record: ProgressRecord,
  opts: { refresh: boolean } = { refresh: true },
): Promise<ProgressRecord> {
  const st = requireState();
  if (!isSyncBookId(homeBookId)) throw new Error("无效的 member bookId");
  const port = st.port;
  const path = abs(progressShardRelPath(homeBookId, st.device.deviceId));
  const full: ProgressRecord = {
    ...record,
    deviceId: st.device.deviceId,
    hlc: record.hlc && (record.hlc.wall || record.hlc.counter) ? record.hlc : await nextHlc(),
    updatedAt: nowMs(),
    loc: record.loc ?? "",
    percent: Number.isFinite(Number(record.percent)) ? Number(record.percent) : 0,
  };
  const shard: DeviceProgressShard = {
    schemaVersion: BOOK_SHARD_SCHEMA_VERSION,
    kind: "device-progress",
    bookId: homeBookId,
    deviceId: st.device.deviceId,
    updatedAt: nowMs(),
    hlc: full.hlc,
    progress: full,
  };
  await enqueuePath(path, async () => {
    await readExistingShardForWrite(
      port, path, "进度分片", normalizeProgressShard,
      (candidate) => candidate.bookId === homeBookId && candidate.deviceId === st.device.deviceId,
    );
    await port.writeTextAtomic(path, JSON.stringify(shard, null, 2));
  });
  await persistDevice();
  emitOwnSyncMutation({
    type: "authored_shard_written",
    ref: { kind: "progress_shard", bookId: homeBookId, deviceId: st.device.deviceId },
  });
  if (opts.refresh) await refreshSyncStateAndShelf();
  return full;
}

export async function setProgressV2(
  bookId: string,
  record: Omit<ProgressRecord, "deviceId" | "hlc" | "updatedAt">,
): Promise<void> {
  const loaded = await loadViewForBookId(bookId);
  if (!loaded) throw new Error(`未找到书籍：${bookId}`);
  const st = requireState();
  const hash = record.editionFileHash ?? activeEditionForComponent(loaded.component, loaded.view, st.localLibrary);
  const edition = loaded.view.editions.find((e) => e.fileHash === hash);
  const homeBookId = edition?.homeBookId ?? loaded.component.canonicalBookId;
  const hlc = await nextHlc();
  const now = nowMs();
  const full: ProgressRecord = {
    deviceId: st.device.deviceId,
    hlc,
    at: Number.isFinite(Number(record.at)) ? Number(record.at) : now,
    loc: record.loc ?? "",
    percent: Number.isFinite(Number(record.percent)) ? Number(record.percent) : 0,
    editionFileHash: hash,
    chapterHash: record.chapterHash,
    anchor: record.anchor,
    updatedAt: now,
  };
  pendingProgress.delete(loaded.component.canonicalBookId);
  await writeProgressShardInternal(homeBookId, full, { refresh: true });
}

async function flushPendingProgress(): Promise<void> {
  if (!state || !pendingProgress.size) return;
  const entries = [...pendingProgress.entries()];
  for (const [key, entry] of entries) {
    await writeProgressShardInternal(entry.homeBookId, entry.record, { refresh: false });
    if (pendingProgress.get(key) === entry) pendingProgress.delete(key);
  }
  await refreshSyncStateAndShelf();
}

function scheduleProgressFlush(): void {
  if (progressTimer !== undefined) clearTimeout(progressTimer as any);
  const run = () => {
    progressTimer = undefined;
    void flushPendingProgress().catch(() => {});
  };
  progressTimer = setTimeout(run, 1000) as any;
  const maybeUnref = progressTimer as any;
  if (maybeUnref && typeof maybeUnref.unref === "function") maybeUnref.unref();
}

export async function setProgress(id: string, loc: string | undefined, percent: number | undefined): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  const resolved = resolveComponentInState(id);
  if (resolved.component) {
    const component = resolved.component;
    const view = await loadBookViewForComponent(component);
    const activeHash = activeEditionForComponent(component, view, st.localLibrary);
    const edition = view.editions.find((e) => e.fileHash === activeHash);
    const homeBookId = edition?.homeBookId ?? component.canonicalBookId;
    if (!isSyncBookId(homeBookId)) return;
    const hlc = await nextHlc();
    const now = nowMs();
    const record: ProgressRecord = {
      deviceId: st.device.deviceId,
      hlc,
      at: now,
      loc: loc ?? "",
      percent: Number.isFinite(Number(percent)) ? Number(percent) : 0,
      editionFileHash: activeHash,
      updatedAt: now,
    };
    pendingProgress.set(component.canonicalBookId, { homeBookId, record });
    overlayPendingProgress();
    scheduleProgressFlush();
    return;
  }
  const lb = resolved.localBook ?? findLocalBookByAnyId(id);
  if (lb?.legacyLocal) {
    lb.legacyLocal.progress = { loc, percent, at: nowMs() };
    await persistLocalLibrary();
    await refreshSyncStateAndShelf();
  }
}

export async function writeOwnProgress(homeBookId: string, record: Partial<ProgressRecord> & Pick<ProgressRecord, "loc" | "percent">): Promise<void> {
  const st = requireState();
  const now = nowMs();
  const hlc = record.hlc && (record.hlc.wall || record.hlc.counter) ? record.hlc : await nextHlc();
  const full: ProgressRecord = {
    deviceId: st.device.deviceId,
    hlc,
    at: record.at ?? now,
    loc: record.loc ?? "",
    percent: Number(record.percent) || 0,
    editionFileHash: record.editionFileHash,
    chapterHash: record.chapterHash,
    anchor: record.anchor,
    updatedAt: record.updatedAt ?? now,
  };
  await writeProgressShardInternal(homeBookId, full, { refresh: true });
}

export async function fileSignature(meta: BookMeta): Promise<string> {
  if (!state) await initStorage();
  const st = requireState();
  const resolved = resolveComponentInState(meta.id);
  if (resolved.component) {
    const hash = meta.activeEditionHash;
    const local = hash ? findLocalEditionStateInLocalBooks(resolved.component, hash, st.localLibrary)?.state : undefined;
    const path = local?.localPath ?? (hash ? abs(bookFileRelPath(hash)) : undefined);
    let size = local?.size ?? meta.size ?? 0;
    let mtime = local?.mtime ?? meta.mtime ?? 0;
    if (path && st.port.stat) {
      const stat = await st.port.stat(path).catch(() => undefined);
      if (stat?.isFile) {
        size = stat.size;
      }
    }
    return `${hash ?? ""}:${size}:${mtime}`;
  }
  const path = meta.filePath;
  if (path && st.port.stat) {
    const stat = await st.port.stat(path).catch(() => undefined);
    if (stat?.isFile) return `${meta.size}:${stat.size}`;
  }
  return `${meta.size}:${meta.mtime ?? meta.addedAt ?? 0}`;
}

/* ================= annotation / bookmark materialization ================= */

function normalizeNoteValue(note: string | undefined | null): string | undefined {
  if (typeof note !== "string" || note.length === 0) return undefined;
  return note;
}

function buildNoteVersions(annotation: Annotation): NoteVersionView[] {
  const { activeHeads } = resolveAnnotationHeads(annotation.revisions);
  const byNote = new Map<string, AnnotationRevision>();
  for (const head of activeHeads) {
    const key = head.note && head.note.length > 0 ? head.note : "";
    const existing = byNote.get(key);
    if (!existing || compareVersion(head, existing) > 0 || (compareVersion(head, existing) === 0 && head.revId > existing.revId)) {
      byNote.set(key, head);
    }
  }
  const views: NoteVersionView[] = [...byNote.values()].map((rev) => {
    const view: NoteVersionView = {
      revId: rev.revId,
      deviceId: rev.deviceId,
      updatedAt: rev.updatedAt,
      isHead: true,
    };
    if (rev.note && rev.note.length > 0) view.note = rev.note;
    return view;
  });
  views.sort((a, b) => (a.updatedAt - b.updatedAt) || a.revId.localeCompare(b.revId));
  if (!views.length && annotation.revisions.length) {
    const rev = annotation.revisions[annotation.revisions.length - 1];
    const view: NoteVersionView = { revId: rev.revId, deviceId: rev.deviceId, updatedAt: rev.updatedAt, isHead: true };
    if (rev.note && rev.note.length > 0) view.note = rev.note;
    views.push(view);
  }
  return views;
}

function latestActiveHead(annotation: Annotation): AnnotationRevision | undefined {
  const { activeHeads } = resolveAnnotationHeads(annotation.revisions);
  if (!activeHeads.length) return undefined;
  return [...activeHeads].sort((a, b) => {
    const c = compareVersion(a, b);
    if (c !== 0) return c;
    return a.revId.localeCompare(b.revId);
  })[activeHeads.length - 1];
}

function effectiveAnnotationFields(annotation: Annotation): {
  color?: string;
  note?: string;
  fav?: boolean;
  dictionary?: any;
} | null {
  if (annotation.conflict) return null;
  const head = latestActiveHead(annotation);
  if (!head) return null;
  return {
    color: head.color ?? "1",
    note: head.note && head.note.length > 0 ? head.note : undefined,
    fav: Boolean(head.fav),
    dictionary: head.dictionary,
  };
}

function materializeAnnotation(
  annotation: Annotation,
  currentEdition: HashHex | undefined,
  localAvailable: boolean,
): Highlight {
  const placement = currentEdition ? annotation.placements?.[currentEdition] : undefined;
  const success = placement && (placement.status === "located" || placement.status === "relocated");
  const pending = !success;
  const pendingReason: RelocationFailureReason | undefined = pending
    ? (placement?.reason ?? ((!currentEdition || !localAvailable) ? "edition-missing" : "insufficient-anchor"))
    : undefined;
  const effective = effectiveAnnotationFields(annotation);
  const head = latestActiveHead(annotation);
  const conflict = annotation.conflict ? JSON.parse(JSON.stringify(annotation.conflict)) as AnnotationConflict : undefined;
  const noteVersions = buildNoteVersions(annotation);
  const anchor = annotation.anchor;
  const chapter = success
    ? (placement?.chapterTitle ?? placement?.chapterHref ?? anchor.chapterTitle ?? anchor.chapterHrefHint)
    : (anchor.chapterTitle ?? anchor.chapterHrefHint);
  const percent = placement?.percent ?? anchor.originPercent ?? 0;
  const sync: HighlightSyncView = {
    anchor: JSON.parse(JSON.stringify(anchor)),
    originAnchors: (annotation.originAnchors ?? [anchor]).map((a) => JSON.parse(JSON.stringify(a))),
    selectionKey: annotation.selectionKey,
    placements: JSON.parse(JSON.stringify(annotation.placements ?? {})),
    pending,
    noteVersions,
  };
  if (pending) sync.pendingReason = pendingReason;
  if (conflict) sync.conflict = conflict;
  if (annotation.aliases?.length) sync.aliases = annotation.aliases.slice();
  const highlight: Highlight = {
    id: annotation.id,
    cfi: success ? (placement?.cfi ?? "") : "",
    text: anchor.quote,
    color: effective?.color ?? "1",
    chapter,
    percent,
    createdAt: annotation.createdAt,
    updatedAt: head?.updatedAt ?? annotation.createdAt,
    sync,
  };
  if (effective?.note) highlight.note = effective.note;
  if (effective?.fav !== undefined) highlight.fav = effective.fav;
  if (effective?.dictionary !== undefined) highlight.dictionary = JSON.parse(JSON.stringify(effective.dictionary));
  return highlight;
}

function materializeBookmark(
  bookmark: any,
  currentEdition: HashHex | undefined,
  localAvailable: boolean,
): Bookmark {
  const placement = currentEdition ? bookmark.placements?.[currentEdition] : undefined;
  const success = placement && (placement.status === "located" || placement.status === "relocated");
  const pending = !success;
  const pendingReason: RelocationFailureReason | undefined = pending
    ? (placement?.reason ?? ((!currentEdition || !localAvailable) ? "edition-missing" : "insufficient-anchor"))
    : undefined;
  const anchor = bookmark.anchor;
  const sync: BookmarkSyncView = {
    anchor: JSON.parse(JSON.stringify(anchor)),
    bookmarkKey: bookmark.bookmarkKey,
    placements: JSON.parse(JSON.stringify(bookmark.placements ?? {})),
    pending,
  };
  if (pending) sync.pendingReason = pendingReason;
  if (bookmark.aliases?.length) sync.aliases = bookmark.aliases.slice();
  if (bookmark.deleteConflict) sync.deleteConflict = true;
  const result: Bookmark = {
    id: bookmark.id,
    cfi: success ? (placement?.cfi ?? "") : "",
    chapter: success
      ? (placement?.chapterTitle ?? placement?.chapterHref ?? anchor.chapterTitle ?? anchor.chapterHrefHint)
      : (anchor.chapterTitle ?? anchor.chapterHrefHint),
    percent: placement?.percent ?? anchor.originPercent ?? 0,
    createdAt: bookmark.createdAt,
    sync,
  };
  return result;
}

function localAvailabilityForEdition(component: BookComponent, hash: HashHex | undefined): boolean {
  if (!hash || !state) return false;
  const found = findLocalEditionStateInLocalBooks(component, hash, state.localLibrary);
  return found?.state.availability === "local";
}

function rawLegacyHighlight(h: any): Highlight {
  const out: any = JSON.parse(JSON.stringify(h ?? {}));
  if (!out.id) out.id = newId();
  if (typeof out.cfi !== "string") out.cfi = "";
  if (typeof out.text !== "string") out.text = "";
  if (typeof out.color !== "string") out.color = "1";
  if (typeof out.createdAt !== "number") out.createdAt = 0;
  return out as Highlight;
}

function rawLegacyBookmark(b: any): Bookmark {
  const out: any = JSON.parse(JSON.stringify(b ?? {}));
  if (!out.id) out.id = newId();
  if (typeof out.cfi !== "string") out.cfi = "";
  if (typeof out.percent !== "number") out.percent = 0;
  if (typeof out.createdAt !== "number") out.createdAt = 0;
  return out as Bookmark;
}

export async function loadAnnotations(bookId: string): Promise<Highlight[]> {
  if (!state) await initStorage();
  const resolved = resolveComponentInState(bookId);
  if (resolved.component) {
    const component = resolved.component;
    const view = await loadBookViewForComponent(component);
    const current = activeEditionForComponent(component, view, requireState().localLibrary);
    const localAvailable = localAvailabilityForEdition(component, current);
    return view.annotations
      .map((ann) => materializeAnnotation(ann, current, localAvailable))
      .sort((a, b) => (a.createdAt - b.createdAt) || a.id.localeCompare(b.id));
  }
  const lb = resolved.localBook ?? findLocalBookByAnyId(bookId);
  if (lb?.legacyLocal) {
    return (lb.legacyLocal.annotations ?? []).map(rawLegacyHighlight);
  }
  return [];
}

export async function loadBookmarks(bookId: string): Promise<Bookmark[]> {
  if (!state) await initStorage();
  const resolved = resolveComponentInState(bookId);
  if (resolved.component) {
    const component = resolved.component;
    const view = await loadBookViewForComponent(component);
    const current = activeEditionForComponent(component, view, requireState().localLibrary);
    const localAvailable = localAvailabilityForEdition(component, current);
    return view.bookmarks
      .map((bm) => materializeBookmark(bm, current, localAvailable))
      .sort((a, b) => (a.createdAt - b.createdAt) || a.id.localeCompare(b.id));
  }
  const lb = resolved.localBook ?? findLocalBookByAnyId(bookId);
  if (lb?.legacyLocal) {
    return (lb.legacyLocal.bookmarks ?? []).map(rawLegacyBookmark);
  }
  return [];
}

/* ================= CFI / anchor helpers for compat APIs ================= */

function parseCfiSpineIndex(cfi: string | undefined): number | undefined {
  if (!cfi) return undefined;
  const m = /^epubcfi\(\/(\d+)\/(\d+)/.exec(cfi);
  if (!m) return undefined;
  const idx = Math.floor(parseInt(m[2], 10) / 2 - 1);
  return Number.isFinite(idx) && idx >= 0 ? idx : undefined;
}

function validCfiSpine(cfi: string | undefined, view: WorkMergeOutput, activeHash: HashHex | undefined): number | undefined {
  const idx = parseCfiSpineIndex(cfi);
  if (idx === undefined) return undefined;
  const edition = view.editions.find((e) => e.fileHash === activeHash) ?? view.editions[0];
  const content = edition?.content;
  if (content && (idx >= content.chapters.length && idx >= content.spineCount)) return undefined;
  return idx;
}

function anchorFromCompatHighlight(h: Highlight, view: WorkMergeOutput, activeHash: HashHex | undefined): Anchor {
  if (h.sync?.anchor && typeof h.sync.anchor === "object") {
    const cloned = JSON.parse(JSON.stringify(h.sync.anchor)) as Anchor;
    if (!cloned.normalizerVersion) cloned.normalizerVersion = 1;
    if (!cloned.quoteNorm) cloned.quoteNorm = normalizeForMatch(cloned.quote ?? "");
    if (!cloned.quoteHash) cloned.quoteHash = quoteFingerprint(cloned.quote ?? "").quoteHash;
    return cloned;
  }
  const quote = h.text ?? "";
  const fp = quoteFingerprint(quote);
  const edition = view.editions.find((e) => e.fileHash === activeHash) ?? view.editions[0];
  const content = edition?.content;
  const spine = validCfiSpine(h.cfi, view, activeHash);
  const chapter = content && spine !== undefined ? content.chapters[spine] : undefined;
  const anchor: Anchor = {
    quote,
    quoteNorm: fp.quoteNorm,
    quoteHash: fp.quoteHash,
    chapterHash: chapter?.textHash,
    chapterIndexHint: spine,
    chapterHrefHint: chapter?.href,
    chapterTitle: h.chapter,
    originFileHash: activeHash,
    originCfi: h.cfi || undefined,
    originPercent: h.percent,
    normalizerVersion: 1,
  };
  return anchor;
}

function anchorFromCompatBookmark(b: Bookmark, view: WorkMergeOutput, activeHash: HashHex | undefined): Anchor {
  if (b.sync?.anchor && typeof b.sync.anchor === "object") {
    const cloned = JSON.parse(JSON.stringify(b.sync.anchor)) as Anchor;
    if (!cloned.normalizerVersion) cloned.normalizerVersion = 1;
    if (!cloned.quoteNorm) cloned.quoteNorm = normalizeForMatch(cloned.quote ?? "");
    if (!cloned.quoteHash) cloned.quoteHash = quoteFingerprint(cloned.quote ?? "").quoteHash;
    return cloned;
  }
  const fp = quoteFingerprint("");
  const edition = view.editions.find((e) => e.fileHash === activeHash) ?? view.editions[0];
  const content = edition?.content;
  const spine = validCfiSpine(b.cfi, view, activeHash);
  const chapter = content && spine !== undefined ? content.chapters[spine] : undefined;
  return {
    quote: "",
    quoteNorm: fp.quoteNorm,
    quoteHash: fp.quoteHash,
    chapterHash: chapter?.textHash,
    chapterIndexHint: spine,
    chapterHrefHint: chapter?.href,
    chapterTitle: b.chapter,
    originFileHash: activeHash,
    originCfi: b.cfi || undefined,
    originPercent: b.percent,
    normalizerVersion: 1,
  };
}

function editionHomeBookId(component: BookComponent, view: WorkMergeOutput, hash: HashHex | undefined): string {
  const edition = hash ? view.editions.find((e) => e.fileHash === hash) : undefined;
  return edition?.homeBookId ?? component.canonicalBookId;
}

function ensureAnnotationRecordInShard(
  shard: DeviceBookShard,
  id: string,
  anchor: Anchor | undefined,
  revisions: AnnotationRevision[],
  placements?: Record<HashHex, Placement>,
): void {
  let rec = shard.annotations.find((r) => r.id === id);
  if (!rec) {
    rec = { id, revisions: [], placements: {} };
    if (anchor) rec.anchor = JSON.parse(JSON.stringify(anchor));
    shard.annotations.push(rec);
  } else if (!rec.anchor && anchor) {
    rec.anchor = JSON.parse(JSON.stringify(anchor));
  }
  rec.revisions = rec.revisions ?? [];
  for (const rev of revisions) {
    if (!rec.revisions.some((r) => r.revId === rev.revId)) rec.revisions.push(rev);
  }
  if (placements && Object.keys(placements).length) {
    rec.placements = mergePlacementMap([rec.placements ?? {}, placements], []);
  } else if (!rec.placements) {
    rec.placements = {};
  }
}

function ensureBookmarkRecordInShard(
  shard: DeviceBookShard,
  id: string,
  anchor: Anchor | undefined,
  revisions: BookmarkRevision[],
  placements?: Record<HashHex, Placement>,
): void {
  let rec = shard.bookmarks.find((r) => r.id === id);
  if (!rec) {
    rec = { id, revisions: [], placements: {} };
    if (anchor) rec.anchor = JSON.parse(JSON.stringify(anchor));
    shard.bookmarks.push(rec);
  } else if (!rec.anchor && anchor) {
    rec.anchor = JSON.parse(JSON.stringify(anchor));
  }
  rec.revisions = rec.revisions ?? [];
  for (const rev of revisions) {
    if (!rec.revisions.some((r) => r.revId === rev.revId)) rec.revisions.push(rev);
  }
  if (placements && Object.keys(placements).length) {
    rec.placements = mergePlacementMap([rec.placements ?? {}, placements], []);
  } else if (!rec.placements) {
    rec.placements = {};
  }
}

function placementForAnchor(
  anchor: Anchor,
  editionHash: HashHex,
  deviceId: string,
  hlc: { wall: number; counter: number },
  now: number,
  opts: { preferLegacy?: boolean } = {},
): Placement {
  const spine = parseCfiSpineIndex(anchor.originCfi);
  const complete = Boolean(anchor.chapterHash && anchor.quoteHash && anchor.position);
  const placedKey = complete && anchor.position
    ? buildPlacedKey(editionHash, anchor.chapterHash, positionKeyOfPosition(anchor.position)!, anchor.quoteHash)
    : undefined;
  if (anchor.originCfi && spine !== undefined) {
    const placement: Placement = {
      editionFileHash: editionHash,
      status: "located",
      method: opts.preferLegacy || !complete ? "legacy-cfi" : "exact-cfi",
      cfi: anchor.originCfi,
      chapterIndex: spine,
      chapterHash: anchor.chapterHash,
      chapterHref: anchor.chapterHrefHint,
      chapterTitle: anchor.chapterTitle,
      percent: anchor.originPercent,
      hlc,
      deviceId,
      updatedAt: now,
    };
    if (placedKey) placement.placedKey = placedKey;
    return placement;
  }
  if (complete && anchor.position) {
    const placement: Placement = {
      editionFileHash: editionHash,
      status: "located",
      method: "text-context",
      chapterIndex: anchor.chapterIndexHint,
      chapterHash: anchor.chapterHash,
      chapterHref: anchor.chapterHrefHint,
      chapterTitle: anchor.chapterTitle,
      percent: anchor.originPercent,
      hlc,
      deviceId,
      updatedAt: now,
    };
    if (placedKey) placement.placedKey = placedKey;
    if (anchor.originCfi) placement.cfi = anchor.originCfi;
    // a located placement without a CFI is not displayable; mark pending instead
    if (!placement.cfi) {
      return {
        editionFileHash: editionHash,
        status: "pending",
        reason: "insufficient-anchor",
        percent: anchor.originPercent,
        hlc,
        deviceId,
        updatedAt: now,
      };
    }
    return placement;
  }
  return {
    editionFileHash: editionHash,
    status: "pending",
    reason: anchor.originCfi ? "invalid-cfi" : "insufficient-anchor",
    percent: anchor.originPercent,
    hlc,
    deviceId,
    updatedAt: now,
  };
}

/* ================= saveAnnotations / saveBookmarks compat diff ================= */

export async function saveAnnotations(bookId: string, list: Highlight[]): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  const resolved = resolveComponentInState(bookId);
  if (!resolved.component) {
    const lb = resolved.localBook ?? findLocalBookByAnyId(bookId);
    if (lb?.legacyLocal) {
      lb.legacyLocal.annotations = JSON.parse(JSON.stringify(list ?? []));
      await persistLocalLibrary();
      await refreshSyncStateAndShelf();
      return;
    }
    throw new Error(`未找到书籍：${bookId}`);
  }
  const component = resolved.component;
  const view = await loadBookViewForComponent(component);
  // P2-4: any unresolved conflict rejects the whole legacy batch before any write.
  if (view.annotations.some((ann) => ann.conflict)) {
    throw new ConflictError();
  }
  const activeHash = activeEditionForComponent(component, view, st.localLibrary);
  const home = editionHomeBookId(component, view, activeHash);
  const existing = view.annotations.slice();
  const byId = new Map<string, Annotation>();
  const aliasToId = new Map<string, Annotation>();
  for (const ann of existing) {
    byId.set(ann.id, ann);
    for (const alias of ann.aliases ?? []) aliasToId.set(alias, ann);
  }
  const findExisting = (item: Highlight): Annotation | undefined => {
    if (byId.has(item.id)) return byId.get(item.id);
    if (aliasToId.has(item.id)) return aliasToId.get(item.id);
    for (const alias of item.sync?.aliases ?? []) {
      if (byId.has(alias)) return byId.get(alias);
      if (aliasToId.has(alias)) return aliasToId.get(alias);
    }
    if (item.sync?.selectionKey) {
      const byKey = existing.find((ann) => ann.selectionKey === item.sync!.selectionKey);
      if (byKey) return byKey;
    }
    return undefined;
  };
  type Action =
    | { kind: "create"; home: string; id: string; anchor: Anchor; revision: AnnotationRevision; placement?: Placement }
    | { kind: "edit"; home: string; annotation: Annotation; revision: AnnotationRevision }
    | { kind: "delete"; home: string; annotation: Annotation; revision: AnnotationRevision };
  const actions: Action[] = [];
  const matched = new Set<string>();
  const now = nowMs();
  for (const item of list ?? []) {
    if (!item || typeof item.id !== "string") continue;
    const found = findExisting(item);
    if (!found) {
      const anchor = anchorFromCompatHighlight(item, view, activeHash);
      const id = item.id || buildAnnotationId(anchor);
      const hlc = tickHlc(st.device.hlc, now);
      st.device.hlc = hlc;
      const revId = await nextRevId();
      const createdAt = Number(item.createdAt) || now;
      const rev: AnnotationRevision = {
        revId,
        deviceId: st.device.deviceId,
        hlc,
        updatedAt: Number(item.updatedAt) || createdAt,
        createdAt,
        source: "reader",
        parents: [],
        op: "create",
        color: item.color ?? "1",
      };
      const note = normalizeNoteValue(item.note);
      if (note !== undefined) rev.note = note;
      if (item.fav !== undefined) rev.fav = Boolean(item.fav);
      if (item.dictionary !== undefined) rev.dictionary = JSON.parse(JSON.stringify(item.dictionary));
      const placement = placementForAnchor(anchor, activeHash ?? home, st.device.deviceId, hlc, now, { preferLegacy: true });
      actions.push({ kind: "create", home, id, anchor, revision: rev, placement });
      continue;
    }
    matched.add(found.id);
    const head = latestActiveHead(found);
    const currentColor = head?.color ?? "1";
    const currentNote = normalizeNoteValue(head?.note);
    const currentFav = Boolean(head?.fav);
    const nextNote = normalizeNoteValue(item.note);
    const nextColor = item.color ?? currentColor;
    const nextFav = item.fav === undefined ? currentFav : Boolean(item.fav);
    const dictChanged = canonicalJson(item.dictionary ?? null) !== canonicalJson(head?.dictionary ?? null);
    if (nextColor !== currentColor || nextNote !== currentNote || nextFav !== currentFav || dictChanged) {
      const hlc = tickHlc(st.device.hlc, now);
      st.device.hlc = hlc;
      const revId = await nextRevId();
      const heads = resolveAnnotationHeads(found.revisions).heads.map((h) => h.revId).sort();
      const rev: AnnotationRevision = {
        revId,
        deviceId: st.device.deviceId,
        hlc,
        updatedAt: now,
        source: "annotation-panel",
        parents: heads,
        op: "edit",
        color: nextColor,
      };
      if (nextNote !== undefined) rev.note = nextNote;
      rev.fav = nextFav;
      if (item.dictionary !== undefined) rev.dictionary = JSON.parse(JSON.stringify(item.dictionary));
      actions.push({ kind: "edit", home: found.homeBookId ?? home, annotation: found, revision: rev });
    }
  }
  const listedIds = new Set<string>();
  for (const item of list ?? []) {
    if (!item || typeof item.id !== "string") continue;
    const found = findExisting(item);
    if (found) listedIds.add(found.id);
  }
  for (const ann of existing) {
    if (listedIds.has(ann.id)) continue;
    const hlc = tickHlc(st.device.hlc, now);
    st.device.hlc = hlc;
    const revId = await nextRevId();
    const heads = resolveAnnotationHeads(ann.revisions).heads.map((h) => h.revId).sort();
    const rev: AnnotationRevision = {
      revId,
      deviceId: st.device.deviceId,
      hlc,
      updatedAt: now,
      source: "annotation-panel",
      parents: heads,
      op: "delete",
    };
    actions.push({ kind: "delete", home: ann.homeBookId ?? home, annotation: ann, revision: rev });
  }
  if (actions.length) {
    // group by home to minimize shard read/write cycles; written sequentially
    for (const action of actions) {
      await writeOwnBookShardInternal(action.home, (shard) => {
        if (action.kind === "create") {
          ensureAnnotationRecordInShard(shard, action.id, action.anchor, [action.revision], action.placement ? { [action.placement.editionFileHash]: action.placement } : undefined);
        } else {
          ensureAnnotationRecordInShard(shard, action.annotation.id, action.annotation.anchor, [action.revision]);
        }
        shard.updatedAt = now;
        shard.hlc = cloneClock(st.device.hlc);
      }, false);
    }
    await persistDevice();
    await refreshSyncStateAndShelf();
  }
  void matched;
}

export async function saveBookmarks(bookId: string, list: Bookmark[]): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  const resolved = resolveComponentInState(bookId);
  if (!resolved.component) {
    const lb = resolved.localBook ?? findLocalBookByAnyId(bookId);
    if (lb?.legacyLocal) {
      lb.legacyLocal.bookmarks = JSON.parse(JSON.stringify(list ?? []));
      await persistLocalLibrary();
      await refreshSyncStateAndShelf();
      return;
    }
    throw new Error(`未找到书籍：${bookId}`);
  }
  const component = resolved.component;
  const view = await loadBookViewForComponent(component);
  if (view.bookmarks.some((bm: any) => bm.deleteConflict)) {
    throw new ConflictError("存在未解决的书签删除冲突，请先处理。");
  }
  const activeHash = activeEditionForComponent(component, view, st.localLibrary);
  const home = editionHomeBookId(component, view, activeHash);
  const existing = view.bookmarks as any[];
  const byId = new Map<string, any>();
  for (const bm of existing) {
    byId.set(bm.id, bm);
    for (const alias of bm.aliases ?? []) byId.set(alias, bm);
  }
  const listed = new Set<string>();
  const actions: Array<
    | { kind: "create"; home: string; id: string; anchor: Anchor; revision: BookmarkRevision; placement?: Placement }
    | { kind: "delete"; home: string; bookmark: any; revision: BookmarkRevision }
  > = [];
  const now = nowMs();
  for (const item of list ?? []) {
    if (!item || typeof item.id !== "string") continue;
    const found = byId.get(item.id) ?? (item.sync?.aliases ?? []).map((a) => byId.get(a)).find(Boolean);
    if (found) { listed.add(found.id); continue; }
    const anchor = anchorFromCompatBookmark(item, view, activeHash);
    const id = item.id || buildBookmarkId(anchor);
    const hlc = tickHlc(st.device.hlc, now);
    st.device.hlc = hlc;
    const revId = await nextRevId();
    const rev: BookmarkRevision = {
      revId,
      deviceId: st.device.deviceId,
      hlc,
      updatedAt: Number(item.createdAt) || now,
      parents: [],
      op: "create",
    };
    const placement = placementForAnchor(anchor, activeHash ?? home, st.device.deviceId, hlc, now, { preferLegacy: true });
    actions.push({ kind: "create", home, id, anchor, revision: rev, placement });
  }
  for (const bm of existing) {
    if (listed.has(bm.id)) continue;
    const hlc = tickHlc(st.device.hlc, now);
    st.device.hlc = hlc;
    const revId = await nextRevId();
    const rev: BookmarkRevision = {
      revId,
      deviceId: st.device.deviceId,
      hlc,
      updatedAt: now,
      parents: (bm.revisions ?? []).filter((r: any) => !(bm.revisions ?? []).some((other: any) => (other.parents ?? []).includes(r.revId))).map((r: any) => r.revId).sort(),
      op: "delete",
    };
    actions.push({ kind: "delete", home: bm.homeBookId ?? home, bookmark: bm, revision: rev });
  }
  if (actions.length) {
    for (const action of actions) {
      await writeOwnBookShardInternal(action.home, (shard) => {
        if (action.kind === "create") {
          ensureBookmarkRecordInShard(shard, action.id, action.anchor, [action.revision], action.placement ? { [action.placement.editionFileHash]: action.placement } : undefined);
        } else {
          ensureBookmarkRecordInShard(shard, action.bookmark.id, action.bookmark.anchor, [action.revision]);
        }
        shard.updatedAt = now;
        shard.hlc = cloneClock(st.device.hlc);
      }, false);
    }
    await persistDevice();
    await refreshSyncStateAndShelf();
  }
}

/* ================= shard writers / low-level APIs ================= */

async function writeOwnBookShardInternal(
  homeBookId: string,
  mutate: (shard: DeviceBookShard) => void | Promise<void>,
  refresh = true,
): Promise<void> {
  const st = requireState();
  if (!isSyncBookId(homeBookId)) throw new Error(`无效的 member bookId：${homeBookId}`);
  const port = st.port;
  const path = abs(shardRelPath(homeBookId, st.device.deviceId));
  await enqueuePath(path, async () => {
    const existing = await readExistingShardForWrite(
      port, path, "书籍分片", normalizeShard,
      (candidate) => candidate.bookId === homeBookId && candidate.deviceId === st.device.deviceId,
    );
    let shard: DeviceBookShard = existing ?? {
      schemaVersion: BOOK_SHARD_SCHEMA_VERSION,
      kind: "device-book",
      bookId: homeBookId,
      deviceId: st.device.deviceId,
      updatedAt: nowMs(),
      hlc: cloneClock(st.device.hlc),
      meta: {},
      editions: [],
      annotations: [],
      bookmarks: [],
    };
    if (!shard.meta) shard.meta = {};
    if (!Array.isArray(shard.editions)) shard.editions = [];
    if (!Array.isArray(shard.annotations)) shard.annotations = [];
    if (!Array.isArray(shard.bookmarks)) shard.bookmarks = [];
    await mutate(shard);
    shard.updatedAt = nowMs();
    shard.hlc = cloneClock(st.device.hlc);
    await port.writeTextAtomic(path, JSON.stringify(shard, null, 2));
  });
  emitOwnSyncMutation({
    type: "authored_shard_written",
    ref: { kind: "book_shard", bookId: homeBookId, deviceId: st.device.deviceId },
  });
  if (refresh) await refreshSyncStateAndShelf();
}

export async function writeOwnBookShard(
  homeBookId: string,
  mutate: (shard: DeviceBookShard) => void | Promise<void>,
): Promise<void> {
  await writeOwnBookShardInternal(homeBookId, mutate, true);
}

export async function writeMetaStamp(
  homeBookId: string,
  patchOrFn: Partial<DeviceBookShard["meta"]> | ((meta: DeviceBookShard["meta"]) => void),
): Promise<void> {
  const st = requireState();
  await writeOwnBookShardInternal(homeBookId, (shard) => {
    shard.meta = shard.meta ?? {};
    if (typeof patchOrFn === "function") patchOrFn(shard.meta);
    else Object.assign(shard.meta, JSON.parse(JSON.stringify(patchOrFn)));
    void st;
  }, true);
}

export async function appendAnnotationRevision(
  bookIdOrHome: string,
  annotationId: string,
  revision: AnnotationRevision,
  anchor?: Anchor,
  placements?: Record<HashHex, Placement>,
): Promise<void> {
  await writeOwnBookShardInternal(bookIdOrHome, (shard) => {
    ensureAnnotationRecordInShard(shard, annotationId, anchor, [revision], placements);
  }, true);
}

export async function appendBookmarkRevision(
  bookIdOrHome: string,
  bookmarkId: string,
  revision: BookmarkRevision,
  anchor?: Anchor,
  placements?: Record<HashHex, Placement>,
): Promise<void> {
  await writeOwnBookShardInternal(bookIdOrHome, (shard) => {
    ensureBookmarkRecordInShard(shard, bookmarkId, anchor, [revision], placements);
  }, true);
}

async function collectDirectoryBaseRecords(homeBookId: string): Promise<{
  annotations: Array<{ record: AuthoredAnnotationRecord; anchor?: Anchor }>;
  bookmarks: Array<{ record: AuthoredBookmarkRecord; anchor?: Anchor }>;
}> {
  const st = requireState();
  const port = st.port;
  const dirAbs = joinAbs(joinLogical(port.root, "books/sync/books"), homeBookId);
  const annotations: Array<{ record: AuthoredAnnotationRecord; anchor?: Anchor }> = [];
  const bookmarks: Array<{ record: AuthoredBookmarkRecord; anchor?: Anchor }> = [];
  let files: string[] = [];
  try { files = (await port.list(dirAbs)).filter((n) => n.endsWith(".json")).sort(); } catch { files = []; }
  for (const name of files) {
    const parsed = await readJsonFile(port, joinAbs(dirAbs, name));
    if (!parsed) continue;
    const shard = normalizeShard(parsed);
    if (!shard || shard.bookId !== homeBookId) continue;
    for (const rec of shard.annotations) {
      if (rec && Array.isArray(rec.revisions) && rec.revisions.length > 0) annotations.push({ record: rec, anchor: rec.anchor });
    }
    for (const rec of shard.bookmarks) {
      if (rec && Array.isArray(rec.revisions) && rec.revisions.length > 0) bookmarks.push({ record: rec, anchor: rec.anchor });
    }
  }
  return { annotations, bookmarks };
}

async function normalizePlacementsForWrite(
  placements: Record<HashHex, Placement>,
  anchor?: Anchor,
): Promise<Record<HashHex, Placement>> {
  const st = requireState();
  const out: Record<HashHex, Placement> = {};
  for (const key of Object.keys(placements ?? {}).sort()) {
    const raw = placements[key];
    if (!raw) continue;
    const p: Placement = JSON.parse(JSON.stringify(raw));
    p.editionFileHash = p.editionFileHash || key;
    if (!p.deviceId) p.deviceId = st.device.deviceId;
    if (!p.hlc || (!p.hlc.wall && !p.hlc.counter)) p.hlc = await nextHlc();
    if (!p.updatedAt) p.updatedAt = nowMs();
    if ((p.status === "located" || p.status === "relocated") && !p.placedKey && anchor?.chapterHash && anchor.position && anchor.quoteHash) {
      p.placedKey = buildPlacedKey(p.editionFileHash, anchor.chapterHash, positionKeyOfPosition(anchor.position)!, anchor.quoteHash);
    }
    out[key] = p;
  }
  return out;
}

export async function appendPlacementOnly(
  homeBookId: string,
  annotationId: string,
  placements: Record<HashHex, Placement>,
): Promise<void> {
  const st = requireState();
  if (!isSyncBookId(homeBookId)) throw new Error("无效的 homeBookId");
  const bases = await collectDirectoryBaseRecords(homeBookId);
  const base = bases.annotations.find((b) => b.record.id === annotationId || (b.record.aliases ?? []).includes(annotationId));
  if (!base) throw new Error(`placement-only 需要同目录已有基础批注：${homeBookId}/${annotationId}`);
  // Always anchor the placement-only record on the directory's base record id,
  // even when the caller used one of its aliases (merged view id).
  const baseId = base.record.id;
  const normalizedPlacements = await normalizePlacementsForWrite(placements, base.anchor);
  await writeOwnBookShardInternal(homeBookId, (shard) => {
    let rec = shard.annotations.find((r) => r.id === baseId || (r.aliases ?? []).includes(baseId));
    if (!rec) {
      rec = { id: baseId, revisions: [], placements: {} };
      if (base.anchor) rec.anchor = JSON.parse(JSON.stringify(base.anchor));
      shard.annotations.push(rec);
    } else if (!rec.anchor && base.anchor) {
      rec.anchor = JSON.parse(JSON.stringify(base.anchor));
    }
    rec.revisions = rec.revisions ?? [];
    rec.placements = mergePlacementMap([rec.placements ?? {}, normalizedPlacements], []);
    void st;
  }, true);
}

export async function appendBookmarkPlacementOnly(
  homeBookId: string,
  bookmarkId: string,
  placements: Record<HashHex, Placement>,
): Promise<void> {
  const st = requireState();
  if (!isSyncBookId(homeBookId)) throw new Error("无效的 homeBookId");
  const bases = await collectDirectoryBaseRecords(homeBookId);
  const base = bases.bookmarks.find((b) => b.record.id === bookmarkId || (b.record.aliases ?? []).includes(bookmarkId));
  if (!base) throw new Error(`placement-only 需要同目录已有基础书签：${homeBookId}/${bookmarkId}`);
  const baseId = base.record.id;
  const normalizedPlacements = await normalizePlacementsForWrite(placements, base.anchor);
  await writeOwnBookShardInternal(homeBookId, (shard) => {
    let rec = shard.bookmarks.find((r) => r.id === baseId || (r.aliases ?? []).includes(baseId));
    if (!rec) {
      rec = { id: baseId, revisions: [], placements: {} };
      if (base.anchor) rec.anchor = JSON.parse(JSON.stringify(base.anchor));
      shard.bookmarks.push(rec);
    } else if (!rec.anchor && base.anchor) {
      rec.anchor = JSON.parse(JSON.stringify(base.anchor));
    }
    rec.revisions = rec.revisions ?? [];
    rec.placements = mergePlacementMap([rec.placements ?? {}, normalizedPlacements], []);
    void st;
  }, true);
}

async function appendWorkLinkInternal(link: ManualWorkLink, refresh = true): Promise<void> {
  const st = requireState();
  const port = st.port;
  const path = abs(linksShardRelPath(st.device.deviceId));
  await enqueuePath(path, async () => {
    const existing = await readExistingShardForWrite(
      port, path, "链接分片", normalizeLinksShard,
      (candidate) => candidate.deviceId === st.device.deviceId,
    );
    const shard: DeviceLinksShard = existing ?? {
      schemaVersion: BOOK_SHARD_SCHEMA_VERSION,
      kind: "device-links",
      deviceId: st.device.deviceId,
      updatedAt: nowMs(),
      hlc: cloneClock(st.device.hlc),
      links: [],
    };
    const next = { ...link, hlc: link.hlc ?? cloneClock(st.device.hlc), updatedAt: link.updatedAt ?? nowMs() };
    shard.links = [...(shard.links ?? []).filter((l) => l.id !== next.id), next];
    shard.updatedAt = nowMs();
    shard.hlc = cloneClock(st.device.hlc);
    await port.writeTextAtomic(path, JSON.stringify(shard, null, 2));
  });
  emitOwnSyncMutation({
    type: "authored_shard_written",
    ref: { kind: "links_shard", deviceId: st.device.deviceId },
  });
  if (refresh) await refreshSyncStateAndShelf();
}

export async function appendWorkLink(link: ManualWorkLink): Promise<void> {
  await appendWorkLinkInternal(link, true);
}

/* ================= stats API (own bucket vs merged view) ================= */

export async function writeOwnStats(log: Record<string, number>): Promise<void> {
  const st = requireState();
  const port = st.port;
  const { days } = sanitizeStatsDays(log);
  const sortedDays: Record<string, number> = {};
  for (const date of Object.keys(days).sort()) sortedDays[date] = days[date];
  const hlc = await nextHlc();
  const now = nowMs();
  const shard: DeviceStatsShard = {
    schemaVersion: BOOK_SHARD_SCHEMA_VERSION,
    kind: "device-stats",
    deviceId: st.device.deviceId,
    updatedAt: now,
    hlc,
    days: sortedDays,
  };
  const path = abs(statsShardRelPath(st.device.deviceId));
  await enqueuePath(path, async () => {
    await readExistingShardForWrite(
      port, path, "统计分片", normalizeStatsShard,
      (candidate) => candidate.deviceId === st.device.deviceId,
    );
    await port.writeTextAtomic(path, JSON.stringify(shard, null, 2));
  });
  await persistDevice();
  emitOwnSyncMutation({
    type: "authored_shard_written",
    ref: { kind: "stats_shard", deviceId: st.device.deviceId },
  });
}

export async function loadOwnReadingStats(): Promise<Record<string, number>> {
  if (!state) await initStorage();
  const st = requireState();
  const path = abs(statsShardRelPath(st.device.deviceId));
  const shard = await readExistingShardForWrite(
    st.port, path, "统计分片", normalizeStatsShard,
    (candidate) => candidate.deviceId === st.device.deviceId,
  );
  if (!shard) return {};
  return sanitizeStatsDays(shard.days).days;
}

export async function saveOwnReadingStats(log: Record<string, number>): Promise<void> {
  await writeOwnStats(log);
}

export async function loadMergedReadingStats(): Promise<ReadingStatsMerge> {
  if (!state) await initStorage();
  const st = requireState();
  const statsRoot = joinLogical(st.port.root, "books/sync/stats");
  const raw: unknown[] = [];
  for (const file of await listJsonFiles(st.port, statsRoot)) {
    const parsed = await readJsonFile(st.port, file);
    if (parsed && typeof parsed === "object") raw.push(parsed);
  }
  return mergeReadingStatsImpl(raw as DeviceStatsShard[]);
}

export async function loadReadingStats(): Promise<Record<string, number>> {
  return loadOwnReadingStats();
}

export async function saveReadingStats(log: Record<string, number>): Promise<void> {
  await writeOwnStats(log);
}

/* ================= sync view / pending / versions ================= */

export async function loadBookSyncView(bookId: string): Promise<WorkMergeOutput> {
  if (!state) await initStorage();
  const loaded = await loadViewForBookId(bookId);
  if (!loaded) throw new Error(`未找到书籍：${bookId}`);
  return loaded.view;
}

function findAnnotationInView(view: WorkMergeOutput, id: string): Annotation | undefined {
  return view.annotations.find((a) => a.id === id || (a.aliases ?? []).includes(id));
}

function findBookmarkInView(view: WorkMergeOutput, id: string): any | undefined {
  return (view.bookmarks as any[]).find((b) => b.id === id || (b.aliases ?? []).includes(id));
}

export async function listNoteVersions(bookId: string, annotationId: string): Promise<NoteVersionView[]> {
  const loaded = await loadViewForBookId(bookId);
  if (!loaded) return [];
  const ann = findAnnotationInView(loaded.view, annotationId);
  if (!ann) return [];
  return buildNoteVersions(ann);
}

export async function listPendingAnnotations(bookId: string, editionFileHash?: HashHex): Promise<PendingAnnotationItem[]> {
  if (!state) await initStorage();
  const loaded = await loadViewForBookId(bookId);
  if (!loaded) return [];
  const { component, view } = loaded;
  const current = editionFileHash ?? activeEditionForComponent(component, view, requireState().localLibrary);
  const localAvailable = localAvailabilityForEdition(component, current);
  const items: PendingAnnotationItem[] = [];
  for (const ann of view.annotations) {
    const highlight = materializeAnnotation(ann, current, localAvailable);
    if (!highlight.sync?.pending) continue;
    const effective = effectiveAnnotationFields(ann);
    const item: PendingAnnotationItem = {
      annotationId: ann.id,
      quote: ann.anchor.quote,
      chapterTitle: highlight.chapter,
      reason: highlight.sync.pendingReason ?? "insufficient-anchor",
      triedEditions: Object.keys(ann.placements ?? {}).sort(),
    };
    const note = effective?.note ?? highlight.sync.noteVersions?.find((v) => v.note)?.note;
    if (note) item.note = note;
    items.push(item);
  }
  items.sort((a, b) => a.annotationId.localeCompare(b.annotationId));
  return items;
}

/* ================= explicit annotation APIs ================= */

async function refreshAndFindHighlight(bookId: string, id: string): Promise<Highlight> {
  await refreshSyncStateAndShelf();
  const list = await loadAnnotations(bookId);
  const hit = list.find((h) => h.id === id || (h.sync?.aliases ?? []).includes(id));
  if (!hit) throw new Error(`未找到批注：${id}`);
  return hit;
}

async function refreshAndFindBookmark(bookId: string, id: string): Promise<Bookmark> {
  await refreshSyncStateAndShelf();
  const list = await loadBookmarks(bookId);
  const hit = list.find((b) => b.id === id || (b.sync?.aliases ?? []).includes(id));
  if (!hit) throw new Error(`未找到书签：${id}`);
  return hit;
}

function normalizeCreateAnchor(anchor: Anchor, editionHash: HashHex): Anchor {
  const out = JSON.parse(JSON.stringify(anchor)) as Anchor;
  out.quote = out.quote ?? "";
  if (!out.quoteNorm) out.quoteNorm = normalizeForMatch(out.quote);
  if (!out.quoteHash) out.quoteHash = quoteFingerprint(out.quote).quoteHash;
  out.normalizerVersion = 1;
  if (!out.originFileHash) out.originFileHash = editionHash;
  return out;
}

function isAnchorComplete(anchor: Anchor): boolean {
  return Boolean(anchor.chapterHash && anchor.quoteHash && anchor.position);
}

export async function createAnnotation(
  bookId: string,
  input: { anchor: Anchor; color: string; note?: string; fav?: boolean; dictionary?: any },
): Promise<Highlight> {
  if (!state) await initStorage();
  const st = requireState();
  const loaded = await loadViewForBookId(bookId);
  if (!loaded) throw new Error(`未找到书籍：${bookId}`);
  const { component, view } = loaded;
  if (component.deleted) throw new ComponentDeletedRestoreFirstError();
  const activeHash = activeEditionForComponent(component, view, st.localLibrary);
  const editionHash = input.anchor.originFileHash && view.editions.some((e) => e.fileHash === input.anchor.originFileHash)
    ? input.anchor.originFileHash
    : activeHash;
  if (!editionHash) throw new Error("无法确定当前 edition");
  const anchor = normalizeCreateAnchor(input.anchor, editionHash);
  if (!isAnchorComplete(anchor)) throw new Error("新同步批注的锚点必须完整（chapterHash + quoteHash + position）");
  const selectionKey = buildSelectionKey(anchor);
  const id = buildAnnotationId(anchor);
  const home = editionHomeBookId(component, view, editionHash);
  const hlc = await nextHlc();
  const revId = await nextRevId();
  const now = nowMs();
  const rev: AnnotationRevision = {
    revId,
    deviceId: st.device.deviceId,
    hlc,
    updatedAt: now,
    createdAt: now,
    source: "reader",
    parents: [],
    op: "create",
    color: input.color || "1",
  };
  const note = normalizeNoteValue(input.note);
  if (note !== undefined) rev.note = note;
  rev.fav = Boolean(input.fav);
  if (input.dictionary !== undefined) rev.dictionary = JSON.parse(JSON.stringify(input.dictionary));
  const placedKey = buildPlacedKey(editionHash, anchor.chapterHash, positionKeyOfPosition(anchor.position)!, anchor.quoteHash);
  const placement: Placement = anchor.originCfi
    ? {
        editionFileHash: editionHash,
        status: "located",
        method: "exact-cfi",
        cfi: anchor.originCfi,
        chapterIndex: anchor.chapterIndexHint,
        chapterHash: anchor.chapterHash,
        chapterHref: anchor.chapterHrefHint,
        chapterTitle: anchor.chapterTitle,
        percent: anchor.originPercent,
        placedKey,
        hlc,
        deviceId: st.device.deviceId,
        updatedAt: now,
      }
    : {
        editionFileHash: editionHash,
        status: "pending",
        reason: "insufficient-anchor",
        chapterIndex: anchor.chapterIndexHint,
        chapterHash: anchor.chapterHash,
        chapterHref: anchor.chapterHrefHint,
        chapterTitle: anchor.chapterTitle,
        percent: anchor.originPercent,
        hlc,
        deviceId: st.device.deviceId,
        updatedAt: now,
      };
  await writeOwnBookShardInternal(home, (shard) => {
    ensureAnnotationRecordInShard(shard, id, anchor, [rev], { [editionHash]: placement });
  }, false);
  await persistDevice();
  void selectionKey;
  return refreshAndFindHighlight(component.canonicalBookId, id);
}

async function loadedAnnotationForMutation(bookId: string, id: string): Promise<{
  component: BookComponent;
  view: WorkMergeOutput;
  annotation: Annotation;
  st: RuntimeState;
}> {
  if (!state) await initStorage();
  const loaded = await loadViewForBookId(bookId);
  if (!loaded) throw new Error(`未找到书籍：${bookId}`);
  const ann = findAnnotationInView(loaded.view, id);
  if (!ann) throw new Error(`未找到批注：${id}`);
  return { component: loaded.component, view: loaded.view, annotation: ann, st: requireState() };
}

function normalizedParents(parents: string[]): string[] {
  const out: string[] = [];
  for (const p of parents) if (typeof p === "string" && p && !out.includes(p)) out.push(p);
  return out;
}

export async function editAnnotation(
  bookId: string,
  id: string,
  patch: { color?: string; note?: string; fav?: boolean; dictionary?: any },
  baseRevIds: string[],
): Promise<Highlight> {
  const { component, annotation, st } = await loadedAnnotationForMutation(bookId, id);
  if (component.deleted) throw new ComponentDeletedRestoreFirstError();
  const head = latestActiveHead(annotation) ?? annotation.revisions[annotation.revisions.length - 1];
  const heads = resolveAnnotationHeads(annotation.revisions).heads.map((h) => h.revId);
  const parents = normalizedParents(baseRevIds && baseRevIds.length ? baseRevIds : heads);
  const hlc = await nextHlc();
  const revId = await nextRevId();
  const now = nowMs();
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(patch, key);
  const rev: AnnotationRevision = {
    revId,
    deviceId: st.device.deviceId,
    hlc,
    updatedAt: now,
    source: "annotation-panel",
    parents,
    op: "edit",
    color: has("color") ? (patch.color || "1") : (head?.color ?? "1"),
  };
  const note = has("note") ? normalizeNoteValue(patch.note) : normalizeNoteValue(head?.note);
  if (note !== undefined) rev.note = note;
  rev.fav = has("fav") ? Boolean(patch.fav) : Boolean(head?.fav);
  const dictionary = has("dictionary") ? patch.dictionary : head?.dictionary;
  if (dictionary !== undefined) rev.dictionary = JSON.parse(JSON.stringify(dictionary));
  const home = annotation.homeBookId ?? component.canonicalBookId;
  await writeOwnBookShardInternal(home, (shard) => {
    ensureAnnotationRecordInShard(shard, annotation.id, annotation.anchor, [rev]);
  }, false);
  await persistDevice();
  return refreshAndFindHighlight(component.canonicalBookId, annotation.id);
}

export async function deleteAnnotation(bookId: string, id: string, baseRevIds: string[]): Promise<void> {
  const { component, annotation, st } = await loadedAnnotationForMutation(bookId, id);
  const heads = resolveAnnotationHeads(annotation.revisions).heads.map((h) => h.revId);
  const parents = normalizedParents(baseRevIds && baseRevIds.length ? baseRevIds : heads);
  const hlc = await nextHlc();
  const revId = await nextRevId();
  const now = nowMs();
  const rev: AnnotationRevision = {
    revId,
    deviceId: st.device.deviceId,
    hlc,
    updatedAt: now,
    source: "annotation-panel",
    parents,
    op: "delete",
  };
  const home = annotation.homeBookId ?? component.canonicalBookId;
  await writeOwnBookShardInternal(home, (shard) => {
    ensureAnnotationRecordInShard(shard, annotation.id, annotation.anchor, [rev]);
  }, false);
  await persistDevice();
  await refreshSyncStateAndShelf();
}

export async function mergeAnnotationVersions(
  bookId: string,
  id: string,
  merged: { color?: string; note?: string; fav?: boolean },
  baseRevIds: string[],
): Promise<Highlight> {
  const { component, annotation, st } = await loadedAnnotationForMutation(bookId, id);
  if (component.deleted) throw new ComponentDeletedRestoreFirstError();
  const heads = resolveAnnotationHeads(annotation.revisions).heads.map((h) => h.revId);
  const parents = normalizedParents(baseRevIds && baseRevIds.length ? baseRevIds : heads);
  const activeHeads = resolveAnnotationHeads(annotation.revisions).activeHeads;
  const baseHead = activeHeads.slice().sort((a, b) => compareVersion(a, b))[activeHeads.length - 1];
  const hlc = await nextHlc();
  const revId = await nextRevId();
  const now = nowMs();
  const rev: AnnotationRevision = {
    revId,
    deviceId: st.device.deviceId,
    hlc,
    updatedAt: now,
    source: "manual-merge",
    parents,
    op: "merge",
    mergedFrom: parents.slice(),
    color: merged.color ?? baseHead?.color ?? "1",
  };
  const note = merged.note !== undefined ? normalizeNoteValue(merged.note) : normalizeNoteValue(baseHead?.note);
  if (note !== undefined) rev.note = note;
  rev.fav = merged.fav !== undefined ? Boolean(merged.fav) : Boolean(baseHead?.fav);
  if (baseHead?.dictionary !== undefined) rev.dictionary = JSON.parse(JSON.stringify(baseHead.dictionary));
  const home = annotation.homeBookId ?? component.canonicalBookId;
  await writeOwnBookShardInternal(home, (shard) => {
    ensureAnnotationRecordInShard(shard, annotation.id, annotation.anchor, [rev]);
  }, false);
  await persistDevice();
  return refreshAndFindHighlight(component.canonicalBookId, annotation.id);
}

export async function confirmDeleteConflict(bookId: string, id: string, choice: "keep-edit" | "delete"): Promise<void> {
  const { component, annotation, st } = await loadedAnnotationForMutation(bookId, id);
  const resolvedHeads = resolveAnnotationHeads(annotation.revisions);
  const heads = resolvedHeads.heads.map((h) => h.revId);
  const hlc = await nextHlc();
  const revId = await nextRevId();
  const now = nowMs();
  let rev: AnnotationRevision;
  if (choice === "delete") {
    rev = {
      revId,
      deviceId: st.device.deviceId,
      hlc,
      updatedAt: now,
      source: "annotation-panel",
      parents: normalizedParents(heads),
      op: "delete",
    };
  } else {
    const active = resolvedHeads.activeHeads.slice().sort((a, b) => compareVersion(a, b));
    const head = active[active.length - 1];
    rev = {
      revId,
      deviceId: st.device.deviceId,
      hlc,
      updatedAt: now,
      source: "manual-merge",
      parents: normalizedParents(heads),
      op: "merge",
      mergedFrom: normalizedParents(heads),
      color: head?.color ?? "1",
    };
    const note = normalizeNoteValue(head?.note);
    if (note !== undefined) rev.note = note;
    rev.fav = Boolean(head?.fav);
    if (head?.dictionary !== undefined) rev.dictionary = JSON.parse(JSON.stringify(head.dictionary));
  }
  const home = annotation.homeBookId ?? component.canonicalBookId;
  await writeOwnBookShardInternal(home, (shard) => {
    ensureAnnotationRecordInShard(shard, annotation.id, annotation.anchor, [rev]);
  }, false);
  await persistDevice();
  await refreshSyncStateAndShelf();
}

/* ================= explicit bookmark APIs ================= */

function resolveBookmarkHeads(revisions: BookmarkRevision[]): { heads: BookmarkRevision[]; activeHeads: BookmarkRevision[]; deleteHeads: BookmarkRevision[] } {
  const sorted = [...revisions].sort((a, b) => a.revId.localeCompare(b.revId));
  const referenced = new Set<string>();
  for (const rev of sorted) for (const parent of rev.parents ?? []) referenced.add(parent);
  const heads = sorted.filter((rev) => !referenced.has(rev.revId));
  return {
    heads,
    activeHeads: heads.filter((h) => h.op !== "delete"),
    deleteHeads: heads.filter((h) => h.op === "delete"),
  };
}

async function allBookmarkRevisionIdsFor(component: BookComponent, bookmarkKey: string): Promise<string[]> {
  const st = requireState();
  const memberSet = new Set(component.memberBookIds);
  const ids = new Set<string>();
  for (const shard of st.bookShards) {
    if (!memberSet.has(shard.bookId)) continue;
    for (const rec of shard.bookmarks ?? []) {
      const anchor = rec.anchor;
      if (!anchor) continue;
      if (buildBookmarkKey(anchor) === bookmarkKey) {
        for (const rev of rec.revisions ?? []) ids.add(rev.revId);
      }
    }
  }
  return [...ids].sort();
}

export async function addBookmark(bookId: string, anchorInput: Anchor): Promise<Bookmark> {
  if (!state) await initStorage();
  const st = requireState();
  const loaded = await loadViewForBookId(bookId);
  if (!loaded) throw new Error(`未找到书籍：${bookId}`);
  const { component, view } = loaded;
  if (component.deleted) throw new ComponentDeletedRestoreFirstError();
  const activeHash = activeEditionForComponent(component, view, st.localLibrary);
  const editionHash = anchorInput.originFileHash && view.editions.some((e) => e.fileHash === anchorInput.originFileHash)
    ? anchorInput.originFileHash
    : activeHash;
  if (!editionHash) throw new Error("无法确定当前 edition");
  const anchor = normalizeCreateAnchor(anchorInput, editionHash);
  if (!anchor.chapterHash || !anchor.position) throw new Error("新同步书签的锚点必须包含 chapterHash + position");
  const bookmarkKey = buildBookmarkKey(anchor);
  const id = buildBookmarkId(anchor);
  const existing = (view.bookmarks as any[]).find((b) => b.id === id || (b.aliases ?? []).includes(id) || b.bookmarkKey === bookmarkKey);
  if (existing) {
    const list = await loadBookmarks(component.canonicalBookId);
    const hit = list.find((b) => b.id === existing.id || (b.sync?.aliases ?? []).includes(existing.id));
    if (hit) return hit;
  }
  const parents = await allBookmarkRevisionIdsFor(component, bookmarkKey);
  const hlc = await nextHlc();
  const revId = await nextRevId();
  const now = nowMs();
  const rev: BookmarkRevision = {
    revId,
    deviceId: st.device.deviceId,
    hlc,
    updatedAt: now,
    parents: normalizedParents(parents),
    op: "create",
  };
  const spine = validCfiSpine(anchor.originCfi, view, editionHash) ?? anchor.chapterIndexHint;
  const placedKey = buildPlacedKey(editionHash, anchor.chapterHash, positionKeyOfPosition(anchor.position)!, anchor.quoteHash);
  const placement: Placement = anchor.originCfi && spine !== undefined
    ? {
        editionFileHash: editionHash,
        status: "located",
        method: "exact-cfi",
        cfi: anchor.originCfi,
        chapterIndex: spine,
        chapterHash: anchor.chapterHash,
        chapterHref: anchor.chapterHrefHint,
        chapterTitle: anchor.chapterTitle,
        percent: anchor.originPercent,
        placedKey,
        hlc,
        deviceId: st.device.deviceId,
        updatedAt: now,
      }
    : {
        editionFileHash: editionHash,
        status: "pending",
        reason: anchor.originCfi ? "invalid-cfi" : "insufficient-anchor",
        chapterIndex: spine,
        chapterHash: anchor.chapterHash,
        chapterHref: anchor.chapterHrefHint,
        chapterTitle: anchor.chapterTitle,
        percent: anchor.originPercent,
        hlc,
        deviceId: st.device.deviceId,
        updatedAt: now,
      };
  const home = editionHomeBookId(component, view, editionHash);
  await writeOwnBookShardInternal(home, (shard) => {
    ensureBookmarkRecordInShard(shard, id, anchor, [rev], { [editionHash]: placement });
  }, false);
  await persistDevice();
  return refreshAndFindBookmark(component.canonicalBookId, id);
}

export async function removeBookmark(bookId: string, id: string, baseRevIds: string[]): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  const loaded = await loadViewForBookId(bookId);
  if (!loaded) throw new Error(`未找到书籍：${bookId}`);
  const bm = findBookmarkInView(loaded.view, id);
  if (!bm) throw new Error(`未找到书签：${id}`);
  const resolvedHeads = resolveBookmarkHeads((bm.revisions ?? []) as BookmarkRevision[]);
  const heads = resolvedHeads.heads.map((h) => h.revId);
  const parents = normalizedParents(baseRevIds && baseRevIds.length ? baseRevIds : heads);
  const hlc = await nextHlc();
  const revId = await nextRevId();
  const now = nowMs();
  const rev: BookmarkRevision = {
    revId,
    deviceId: st.device.deviceId,
    hlc,
    updatedAt: now,
    parents,
    op: "delete",
  };
  const home = bm.homeBookId ?? loaded.component.canonicalBookId;
  await writeOwnBookShardInternal(home, (shard) => {
    ensureBookmarkRecordInShard(shard, bm.id, bm.anchor, [rev]);
  }, false);
  await persistDevice();
  await refreshSyncStateAndShelf();
}

/* ================= component operations ================= */

async function resolveComponentForOperation(bookId: string): Promise<{
  component?: BookComponent;
  localBook?: LocalBook;
  view?: WorkMergeOutput;
}> {
  if (!state) await initStorage();
  const resolved = await ensureComponentLoaded(bookId);
  if (resolved.component) {
    const view = await loadBookViewForComponent(resolved.component);
    return { component: resolved.component, localBook: resolved.localBook, view };
  }
  return { localBook: resolved.localBook };
}

async function removeLegacyLocalBook(lb: LocalBook): Promise<void> {
  const st = requireState();
  const legacyId = lb.legacyLocal?.legacyId;
  if (legacyId) {
    const dir = abs(legacyPdfDirRelPath(legacyId));
    if (await st.port.exists(dir)) await st.port.remove(dir).catch(() => {});
  }
  delete st.localLibrary.books[lb.bookId];
  await persistLocalLibrary();
  await refreshSyncStateAndShelf();
}

export async function removeLocalBook(componentOrBookId: string): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  const resolved = await resolveComponentForOperation(componentOrBookId);
  if (!resolved.component) {
    if (resolved.localBook) await removeLegacyLocalBook(resolved.localBook);
    return;
  }
  const component = resolved.component;
  const view = resolved.view ?? await loadBookViewForComponent(component);
  for (const member of component.memberBookIds) {
    const lb = ensureLocalBook(member);
    lb.hiddenOnThisDevice = true;
    delete lb.caches;
    for (const edition of Object.values(lb.editions ?? {})) {
      edition.availability = "missing";
      delete edition.localPath;
    }
    delete lb.fingerprintPending;
    delete lb.legacyLocal;
    const cover = abs(coverRelPath(member));
    if (await st.port.exists(cover)) await st.port.remove(cover).catch(() => {});
  }
  const canonicalLb = ensureLocalBook(component.canonicalBookId);
  canonicalLb.hiddenOnThisDevice = true;
  delete canonicalLb.caches;
  delete canonicalLb.fingerprintPending;
  delete canonicalLb.legacyLocal;
  for (const hash of new Set(view.editions.map((e) => e.fileHash))) {
    const file = abs(bookFileRelPath(hash));
    if (await st.port.exists(file)) await st.port.remove(file).catch(() => {});
  }
  await clearReadingIndex(component.canonicalBookId).catch(() => {});
  await persistLocalLibrary();
  await refreshSyncStateAndShelf();
}

export async function restoreLocalBook(componentOrBookId: string): Promise<void> {
  if (!state) await initStorage();
  const resolved = await resolveComponentForOperation(componentOrBookId);
  if (!resolved.component) {
    if (resolved.localBook) {
      delete resolved.localBook.hiddenOnThisDevice;
      await persistLocalLibrary();
      await refreshSyncStateAndShelf();
    }
    return;
  }
  for (const member of resolved.component.memberBookIds) {
    const lb = ensureLocalBook(member);
    delete lb.hiddenOnThisDevice;
  }
  await persistLocalLibrary();
  await refreshSyncStateAndShelf();
}

export async function deleteBookEverywhere(
  componentOrBookId: string,
  options: { purgeAnnotations?: boolean } = {},
): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  const resolved = await resolveComponentForOperation(componentOrBookId);
  if (!resolved.component) {
    if (resolved.localBook) await removeLegacyLocalBook(resolved.localBook);
    return;
  }
  const component = resolved.component;
  const view = resolved.view ?? await loadBookViewForComponent(component);
  const now = nowMs();
  let lastHlc = cloneClock(st.device.hlc);
  for (const member of [...component.memberBookIds].sort()) {
    lastHlc = await nextHlc();
    const stampHlc = lastHlc;
    await writeOwnBookShardInternal(member, (shard) => {
      shard.meta = shard.meta ?? {};
      shard.meta.deleted = { value: true, hlc: stampHlc, deviceId: st.device.deviceId, updatedAt: now };
      shard.updatedAt = now;
      shard.hlc = cloneClock(st.device.hlc);
    }, false);
  }
  if (options.purgeAnnotations) {
    for (const ann of view.annotations) {
      const heads = resolveAnnotationHeads(ann.revisions).heads.map((h) => h.revId);
      const hlc = await nextHlc();
      const revId = await nextRevId();
      const rev: AnnotationRevision = {
        revId,
        deviceId: st.device.deviceId,
        hlc,
        updatedAt: nowMs(),
        source: "annotation-panel",
        parents: normalizedParents(heads),
        op: "delete",
      };
      const home = ann.homeBookId ?? component.canonicalBookId;
      await writeOwnBookShardInternal(home, (shard) => {
        ensureAnnotationRecordInShard(shard, ann.id, ann.anchor, [rev]);
      }, false);
    }
  }
  await persistDevice();
  await refreshSyncStateAndShelf();
}

export async function restoreBookEverywhere(componentOrBookId: string): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  const resolved = await resolveComponentForOperation(componentOrBookId);
  if (!resolved.component) throw new Error(`未找到书籍组件：${componentOrBookId}`);
  const component = resolved.component;
  const now = nowMs();
  for (const member of [...component.memberBookIds].sort()) {
    const hlc = await nextHlc();
    await writeOwnBookShardInternal(member, (shard) => {
      shard.meta = shard.meta ?? {};
      shard.meta.deleted = { value: false, hlc, deviceId: st.device.deviceId, updatedAt: now };
      shard.updatedAt = now;
      shard.hlc = cloneClock(st.device.hlc);
    }, false);
    const lb = ensureLocalBook(member);
    delete lb.hiddenOnThisDevice;
  }
  await persistDevice();
  await persistLocalLibrary();
  await refreshSyncStateAndShelf();
}

export async function confirmSameWork(
  bookA: string,
  bookB: string,
  source: "hint-prompt" | "explicit-add-edition",
): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  const resA = await resolveComponentForOperation(bookA);
  const resB = await resolveComponentForOperation(bookB);
  if (!resA.component || !resB.component) throw new Error("确认同书需要两本已导入的书籍");
  if (resA.component.deleted || resB.component.deleted) throw new ComponentDeletedRestoreFirstError();
  if (resA.component.canonicalBookId === resB.component.canonicalBookId) return;
  const canonicalA = resA.component.canonicalBookId;
  const canonicalB = resB.component.canonicalBookId;
  const hlc = await nextHlc();
  const now = nowMs();
  const link: ManualWorkLink = {
    kind: "confirmed-same-work",
    source,
    id: buildWorkLinkId(canonicalA, canonicalB),
    bookIdA: canonicalA,
    bookIdB: canonicalB,
    hlc,
    deviceId: st.device.deviceId,
    updatedAt: now,
  };
  const hiddenA = resA.component.memberBookIds.length > 0
    && resA.component.memberBookIds.every((id) => st.localLibrary.books[id]?.hiddenOnThisDevice === true);
  const hiddenB = resB.component.memberBookIds.length > 0
    && resB.component.memberBookIds.every((id) => st.localLibrary.books[id]?.hiddenOnThisDevice === true);
  await appendWorkLinkInternal(link, false);
  if (hiddenA || hiddenB) {
    for (const member of [...resA.component.memberBookIds, ...resB.component.memberBookIds]) {
      ensureLocalBook(member).hiddenOnThisDevice = true;
    }
    await persistLocalLibrary();
  }
  await persistDevice();
  await refreshSyncStateAndShelf();
}

export async function unlinkSameWork(bookA: string, bookB: string): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  const resA = await resolveComponentForOperation(bookA);
  const resB = await resolveComponentForOperation(bookB);
  if (resA.component?.deleted || resB.component?.deleted) throw new ComponentDeletedRestoreFirstError();
  if (!resA.component || !resB.component) throw new Error("未找到书籍组件");
  if (resA.component.canonicalBookId !== resB.component.canonicalBookId) return;
  const component = resA.component;
  const memberSet = new Set(component.memberBookIds);
  const active = requireState().activeLinks.filter((l) => memberSet.has(l.bookIdA) && memberSet.has(l.bookIdB));
  if (!active.length) return;
  // Only revoke the link(s) between the two specified sides; never touch unrelated links
  // in a multi-member component (UI revokes all links by iterating listWorkLinks()).
  const chosen = active.filter((l) => {
    const endpoints = new Set([l.bookIdA, l.bookIdB]);
    return l.id === buildWorkLinkId(bookA, bookB) || (endpoints.has(bookA) && endpoints.has(bookB));
  });
  if (!chosen.length) return;
  const now = nowMs();
  for (const link of chosen) {
    const hlc = await nextHlc();
    const next: ManualWorkLink = {
      ...link,
      deleted: true,
      hlc,
      deviceId: st.device.deviceId,
      updatedAt: now,
    };
    await appendWorkLinkInternal(next, false);
  }
  await persistDevice();
  await refreshSyncStateAndShelf();
}

export async function setActiveEdition(bookId: string, fileHash: string): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  const loaded = await loadViewForBookId(bookId);
  if (!loaded) throw new Error(`未找到书籍：${bookId}`);
  if (!loaded.view.editions.some((e) => e.fileHash === fileHash)) throw new Error("edition 不属于该书");
  const canonical = ensureLocalBook(loaded.component.canonicalBookId);
  canonical.activeEditionHash = fileHash;
  await persistLocalLibrary();
  await refreshSyncStateAndShelf();
  void st;
}

export async function refreshAvailability(): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  let dirty = false;
  for (const lb of Object.values(st.localLibrary.books)) {
    if (lb.legacyLocal) continue;
    for (const [hash, edition] of Object.entries(lb.editions ?? {})) {
      const path = edition.localPath ?? abs(bookFileRelPath(hash));
      let exists = await st.port.exists(path).catch(() => false);
      if (exists && st.port.stat) {
        const stat = await st.port.stat(path).catch(() => undefined);
        if (!stat?.isFile) exists = false;
        else if (edition.size !== undefined && stat.size !== edition.size) {
          if (st.port.verifyEdition) {
            const verify = await st.port.verifyEdition(path, hash).catch(() => undefined);
            exists = Boolean(verify?.ok);
            if (exists) {
              edition.size = verify!.size;
              edition.lastVerifiedAt = nowMs();
              dirty = true;
            }
          } else exists = false;
        }
      }
      let next: LocalEditionState["availability"] = exists ? "local" : "missing";
      if (!exists && (edition.availability === "evicted" || edition.availability === "pending-download")) {
        // Keep cloud-only / evicted states intact across refreshes instead of degrading to "missing".
        next = edition.availability;
      }
      if (edition.availability !== next) {
        edition.availability = next;
        dirty = true;
      }
      if (exists) {
        if (edition.evictedAt !== undefined || edition.evictedBy !== undefined) {
          delete edition.evictedAt;
          delete edition.evictedBy;
          dirty = true;
        }
        if (!edition.localPath) { edition.localPath = path; dirty = true; }
        if (!edition.lastVerifiedAt) { edition.lastVerifiedAt = nowMs(); dirty = true; }
      } else if (edition.localPath && !exists) {
        // keep localPath for diagnostics? clear to avoid stale path
        delete edition.localPath;
        dirty = true;
      }
    }
  }
  if (dirty) await persistLocalLibrary();
  await refreshSyncStateAndShelf();
}

/* ================= import APIs ================= */

export type ImportClassificationKind = "existing-edition" | "existing-book" | "deleted-component" | "new-book";

export interface StrongHintCandidate {
  canonicalBookId: string;
  title: string;
  author: string;
  reasons: string[];
  memberBookIds: string[];
}

export interface EpubImportPreview {
  identity: EpubIdentity;
  classification: ImportClassificationKind;
  component?: BookComponent;
  targetBookId?: string;
  ownerBookId?: string;
  sourcePath?: string;
  tempPath?: string;
  digestMatchesDeletedComponent?: boolean;
  strongHintCandidates: StrongHintCandidate[];
}

export interface EpubImportResult {
  canonicalBookId: string;
  ownerBookId: string;
  editionFileHash: string;
  createdNew: boolean;
  component: BookComponent;
}

function editionOwnerBookId(component: BookComponent, fileHash: string): string {
  if (!state) return component.canonicalBookId;
  const owners = state.bookShards
    .filter((s) => component.memberBookIds.includes(s.bookId))
    .filter((s) => (s.editions ?? []).some((e) => e.fileHash === fileHash))
    .map((s) => s.bookId)
    .sort();
  return owners[0] ?? component.canonicalBookId;
}

function classifyIdentityInState(identity: EpubIdentity): {
  classification: ImportClassificationKind;
  component?: BookComponent;
  targetBookId?: string;
  ownerBookId?: string;
  digestMatchesDeletedComponent?: boolean;
} {
  if (!state) return { classification: "new-book", targetBookId: identity.bookId, ownerBookId: identity.bookId };
  const byFile = state.components.find((c) => c.fileHashes.includes(identity.fileHash));
  const byBook = state.components.find((c) => c.memberBookIds.includes(identity.bookId));
  const component = byFile ?? byBook;
  if (component) {
    if (component.deleted) {
      return { classification: "deleted-component", component, targetBookId: component.canonicalBookId };
    }
    if (component.fileHashes.includes(identity.fileHash)) {
      return {
        classification: "existing-edition",
        component,
        targetBookId: component.canonicalBookId,
        ownerBookId: editionOwnerBookId(component, identity.fileHash),
      };
    }
    if (component.memberBookIds.includes(identity.bookId)) {
      return {
        classification: "existing-book",
        component,
        targetBookId: component.canonicalBookId,
        ownerBookId: identity.bookId,
      };
    }
  }
  // Only when digest matches but bookId truly differs and the digest component is deleted,
  // an active new book may remain independent (P2-1 exception).
  if (identity.content?.strong && identity.content.chapterSetDigest) {
    const digest = identity.content.chapterSetDigest;
    const digestComponent = state.components.find((c) => {
      if (!c.deleted) return false;
      return state!.bookShards.some((s) => c.memberBookIds.includes(s.bookId) && (s.editions ?? []).some((e) =>
        e.content?.strong && e.content.chapterSetDigest === digest));
    });
    if (digestComponent) {
      return {
        classification: "new-book",
        targetBookId: identity.bookId,
        ownerBookId: identity.bookId,
        digestMatchesDeletedComponent: true,
      };
    }
  }
  return { classification: "new-book", targetBookId: identity.bookId, ownerBookId: identity.bookId };
}

async function computeStrongHintCandidates(hints: IdentityHints): Promise<StrongHintCandidate[]> {
  if (!state) return [];
  const out: StrongHintCandidate[] = [];
  for (const component of state.components) {
    if (component.deleted) continue;
    const view = await loadBookViewForComponent(component);
    const reasons = new Set<string>();
    let matchedHints: IdentityHints | undefined;
    for (const edition of view.editions) {
      const result = strongHintMatch(hints, edition.hints ?? {});
      if (result.strong) {
        for (const r of result.reasons) reasons.add(r);
        if (!matchedHints) matchedHints = edition.hints ?? {};
      }
    }
    if (!reasons.size) continue;
    const title = view.book.titleOverride?.value?.title
      ?? matchedHints?.title
      ?? view.book.baseTitle
      ?? "";
    const author = view.book.authorOverride?.value
      ?? matchedHints?.author
      ?? view.book.baseAuthor
      ?? "";
    out.push({
      canonicalBookId: component.canonicalBookId,
      title,
      author,
      reasons: [...reasons].sort(),
      memberBookIds: component.memberBookIds.slice(),
    });
  }
  return out.sort((a, b) => a.canonicalBookId.localeCompare(b.canonicalBookId));
}

function localLegacyBookIdFor(legacyId: string): string {
  return `bk_local_${sha256HexSync(`legacy:${legacyId}`).slice(0, 24)}`;
}

function fileLabelFromPath(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? path;
  return base.replace(/\.epub$/i, "") || base;
}

function validateHashHexValue(value: string | undefined): value is HashHex {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/**
 * New import fingerprint failure: keep local pending state (no sync bookId/shard),
 * store the file for later retry, and report the error. Never publishes a file: identity.
 */
async function recordFingerprintPendingOnImport(
  src: string,
  reason: string,
  options: { originalName?: string } = {},
): Promise<{ bookId: string; storedPath: string } | undefined> {
  const st = requireState();
  let fileHash: HashHex | undefined;
  try {
    if (st.port.hashFile) {
      const digest = await st.port.hashFile(src);
      if (validateHashHexValue(digest?.sha256)) fileHash = digest.sha256;
    }
    if (!fileHash && typeof st.port.readBytes === "function") {
      const bytes = await st.port.readBytes(src);
      if (bytes) fileHash = sha256HexSync(bytes);
    }
  } catch { /* file may be unreadable; still keep local legacy card if possible */ }
  const now = nowMs();
  const titleFromName = options.originalName ? fileLabelFromPath(options.originalName) : fileLabelFromPath(src);
  // Reuse an existing pending local book for the same fileHash instead of duplicating cards.
  const existing = Object.values(st.localLibrary.books).find((lb) =>
    (fileHash && lb.fingerprintPending?.fileHash === fileHash)
    || (lb.legacyLocal?.kind === "epub" && lb.legacyLocal.filePath !== undefined
      && normalizePathSeparators(lb.legacyLocal.filePath) === normalizePathSeparators(src)));
  if (existing) {
    if (fileHash) {
      existing.fingerprintPending = { fileHash, reason, detectedAt: now };
    }
    const storedPath = existing.legacyLocal?.filePath ?? src;
    await persistLocalLibrary();
    await refreshSyncStateAndShelf();
    return { bookId: existing.bookId, storedPath };
  }
  const legacyId = newId();
  const bookId = localLegacyBookIdFor(legacyId);
  const storedRel = `state/legacy/epub/${legacyId}/${legacyId}.epub`;
  const storedAbs = abs(storedRel);
  let storedPath: string | undefined;
  try {
    await st.port.mkdir(storedAbs.slice(0, storedAbs.lastIndexOf("/")));
    await st.port.copy(src, storedAbs);
    storedPath = storedAbs;
  } catch {
    try {
      if (typeof st.port.readBytes === "function" && typeof st.port.writeBytesAtomic === "function") {
        const bytes = await st.port.readBytes(src);
        if (bytes) {
          await st.port.writeBytesAtomic(storedAbs, bytes);
          storedPath = storedAbs;
        }
      }
    } catch { /* fall back to original path */ }
  }
  const finalPath = storedPath ?? src;
  const localBook: LocalBook = {
    bookId,
    legacyIds: [legacyId],
    editions: {},
    legacyLocal: {
      kind: "epub",
      legacyId,
      title: titleFromName,
      author: "",
      annotations: [],
      bookmarks: [],
      filePath: finalPath,
    },
  };
  if (fileHash) localBook.fingerprintPending = { fileHash, reason, detectedAt: now };
  st.localLibrary.books[bookId] = localBook;
  await persistLocalLibrary();
  await refreshSyncStateAndShelf();
  return { bookId, storedPath: finalPath };
}

export async function previewEpubImportFromPath(
  src: string,
  options: { originalName?: string } = {},
): Promise<EpubImportPreview> {
  if (!state) await initStorage();
  const st = requireState();
  if (!st.port.inspectEpub) throw new Error("当前存储后端不支持 EPUB 指纹检查");
  let identity: EpubIdentity;
  try {
    identity = await st.port.inspectEpub(src);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    let pending: { bookId: string; storedPath: string } | undefined;
    try {
      pending = await recordFingerprintPendingOnImport(src, detail, options);
    } catch { /* keep original inspect error */ }
    const wrapped = new Error(
      `EPUB 指纹计算失败：${detail}${pending ? `（已保存为本地待重试书籍；可在书架再次尝试导入）` : ""}`,
    ) as Error & { fingerprintPending?: boolean; pendingBookId?: string; pendingFilePath?: string };
    wrapped.fingerprintPending = true;
    if (pending) {
      wrapped.pendingBookId = pending.bookId;
      wrapped.pendingFilePath = pending.storedPath;
    }
    throw wrapped;
  }
  const classified = classifyIdentityInState(identity);
  const candidates = await computeStrongHintCandidates(identity.hints ?? {});
  const preview: EpubImportPreview = {
    identity,
    classification: classified.classification,
    targetBookId: classified.targetBookId,
    ownerBookId: classified.ownerBookId,
    sourcePath: src,
    strongHintCandidates: candidates,
  };
  if (classified.component) preview.component = classified.component;
  if (classified.digestMatchesDeletedComponent) preview.digestMatchesDeletedComponent = true;
  return preview;
}

export async function previewEpubImportFromBytes(
  name: string,
  bytes: ArrayBuffer | Uint8Array,
): Promise<EpubImportPreview> {
  if (!state) await initStorage();
  const st = requireState();
  if (!st.port.writeBytesAtomic) throw new Error("当前存储后端不支持写入字节");
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const tmpDir = abs("state/import-tmp");
  const safeName = `${newId()}.epub`;
  const tempPath = joinAbs(tmpDir, safeName);
  await st.port.writeBytesAtomic(tempPath, data);
  try {
    const preview = await previewEpubImportFromPath(tempPath, { originalName: name });
    preview.tempPath = tempPath;
    if (name) {
      preview.identity = { ...preview.identity, hints: { ...(preview.identity.hints ?? {}), sourceFileName: preview.identity.hints?.sourceFileName ?? name } };
    }
    return preview;
  } catch (error) {
    const pendingPath = (error as any)?.pendingFilePath;
    if (!pendingPath || pendingPath !== tempPath) {
      await st.port.remove(tempPath).catch(() => {});
    }
    throw error;
  }
}

export async function discardEpubImport(previewOrPath: { tempPath?: string } | string): Promise<void> {
  if (!state) return;
  const st = requireState();
  const rawTempPath = typeof previewOrPath === "string" ? previewOrPath : previewOrPath.tempPath;
  if (!rawTempPath) return;
  const tempPath = normalizePathSeparators(rawTempPath);
  const allowedPrefix = abs("state/import-tmp");
  if (!tempPath.startsWith(`${allowedPrefix}/`)) return;
  const tail = tempPath.slice(allowedPrefix.length + 1);
  if (!tail || tail === "." || tail === ".." || tail.includes("/") || tail.includes("\\")) return;
  if (await st.port.exists(tempPath)) await st.port.remove(tempPath).catch(() => {});
}

export async function commitEpubImport(
  preview: EpubImportPreview,
  options: { sourcePath?: string; originalPath?: string; mtime?: number } = {},
): Promise<EpubImportResult> {
  if (!state) await initStorage();
  const st = requireState();
  const sourcePath = preview.sourcePath ?? preview.tempPath ?? options.sourcePath;
  if (!sourcePath) throw new Error("导入缺少源文件");
  // Pre-check deleted component before installing anything (P2-1: cancel writes nothing).
  const pre = classifyIdentityInState(preview.identity);
  if (pre.classification === "deleted-component") throw new ComponentDeletedRestoreFirstError();
  if (!st.port.installEpub) throw new Error("当前存储后端不支持 EPUB 安装");
  const installed = await st.port.installEpub(sourcePath, abs("books"));
  const identity = installed;
  if (!/^bk_[0-9a-f]{32}$/.test(identity.bookId)) throw new Error("指纹返回了非法 bookId");
  const fresh = classifyIdentityInState(identity);
  if (fresh.classification === "deleted-component") throw new ComponentDeletedRestoreFirstError();
  const now = nowMs();
  const localPath = abs(bookFileRelPath(identity.fileHash));
  const setLocalEdition = async (component: BookComponent, ownerBookId: string, clearHidden: boolean) => {
    const owner = ensureLocalBook(ownerBookId);
    owner.editions[identity.fileHash] = {
      fileHash: identity.fileHash,
      localPath,
      sourcePath: options.originalPath ?? preview.sourcePath,
      mtime: options.mtime,
      size: identity.size,
      availability: "local",
      lastVerifiedAt: now,
      downloadedAt: now,
    };
    delete owner.fingerprintPending;
    if (clearHidden) {
      for (const member of component.memberBookIds) {
        const lb = ensureLocalBook(member);
        delete lb.hiddenOnThisDevice;
      }
    }
    const canonical = ensureLocalBook(component.canonicalBookId);
    canonical.activeEditionHash = identity.fileHash;
  };

  let createdNew = false;
  let ownerBookId = fresh.ownerBookId ?? identity.bookId;
  let canonicalBookId = fresh.targetBookId ?? identity.bookId;

  if (fresh.classification === "existing-edition" && fresh.component) {
    canonicalBookId = fresh.component.canonicalBookId;
    ownerBookId = fresh.ownerBookId ?? editionOwnerBookId(fresh.component, identity.fileHash);
    await setLocalEdition(fresh.component, ownerBookId, true);
  } else if (fresh.classification === "existing-book" && fresh.component) {
    canonicalBookId = fresh.component.canonicalBookId;
    ownerBookId = fresh.ownerBookId ?? identity.bookId;
    // add edition manifest to own shard of ownerBookId; never write meta.deleted
    await writeOwnBookShardInternal(ownerBookId, (shard) => {
      const existing = shard.editions.find((e) => e.fileHash === identity.fileHash);
      const manifest: EditionManifest = {
        fileHash: identity.fileHash,
        size: identity.size,
        content: JSON.parse(JSON.stringify(identity.content)),
        hints: JSON.parse(JSON.stringify(identity.hints ?? {})),
        addedAt: existing?.addedAt ?? Number((identity.content as any).computedAt) ?? now,
        addedBy: existing?.addedBy ?? st.device.deviceId,
      };
      if (existing) {
        // keep addedAt/addedBy; update content/hints
        existing.size = manifest.size;
        existing.content = manifest.content;
        existing.hints = manifest.hints;
      } else {
        manifest.addedAt = now;
        shard.editions.push(manifest);
      }
      shard.updatedAt = now;
      shard.hlc = cloneClock(st.device.hlc);
      shard.updatedAt = now;
    }, false);
    await setLocalEdition(fresh.component, ownerBookId, true);
  } else {
    createdNew = true;
    ownerBookId = identity.bookId;
    canonicalBookId = identity.bookId;
    // Transfer legacy local pending book with same fileHash (failed fingerprint re-import)
    const pendingOwners = Object.values(st.localLibrary.books).filter((lb) =>
      lb.fingerprintPending?.fileHash === identity.fileHash && lb.legacyLocal?.kind === "epub");
    const legacyIdsToKeep: string[] = [];
    for (const pending of pendingOwners) {
      for (const id of pending.legacyIds ?? []) legacyIdsToKeep.push(id);
      delete st.localLibrary.books[pending.bookId];
    }
    await writeOwnBookShardInternal(identity.bookId, (shard) => {
      const existing = shard.editions.find((e) => e.fileHash === identity.fileHash);
      if (!existing) {
        shard.editions.push({
          fileHash: identity.fileHash,
          size: identity.size,
          content: JSON.parse(JSON.stringify(identity.content)),
          hints: JSON.parse(JSON.stringify(identity.hints ?? {})),
          addedAt: now,
          addedBy: st.device.deviceId,
        });
      } else {
        existing.content = JSON.parse(JSON.stringify(identity.content));
        existing.hints = JSON.parse(JSON.stringify(identity.hints ?? {}));
      }
      // Never write meta.deleted on new/imported books (P3-N1)
      shard.updatedAt = now;
      shard.hlc = cloneClock(st.device.hlc);
    }, false);
    const localBook = ensureLocalBook(identity.bookId);
    for (const id of legacyIdsToKeep) if (!localBook.legacyIds.includes(id)) localBook.legacyIds.push(id);
    await setLocalEdition({ canonicalBookId: identity.bookId, memberBookIds: [identity.bookId], aliasBookIds: { [identity.bookId]: identity.bookId }, fileHashes: [identity.fileHash], reasons: [], deleted: false }, identity.bookId, false);
  }
  await persistDevice();
  await persistLocalLibrary();
  await refreshSyncStateAndShelf();
  emitOwnSyncMutation({
    type: "epub_installed",
    fileHash: identity.fileHash,
    bookId: ownerBookId,
  });
  const finalRes = resolveComponentInState(identity.bookId) ?? resolveComponentInState(canonicalBookId);
  const component = finalRes.component ?? {
    canonicalBookId,
    memberBookIds: [identity.bookId],
    aliasBookIds: { [identity.bookId]: canonicalBookId },
    fileHashes: [identity.fileHash],
    reasons: [],
    deleted: false,
  };
  return {
    canonicalBookId: component.canonicalBookId,
    ownerBookId,
    editionFileHash: identity.fileHash,
    createdNew,
    component,
  };
}

export async function importLegacyLocalBook(input: {
  kind: BookKind;
  title: string;
  author?: string;
  sourcePath?: string;
  bytes?: ArrayBuffer | Uint8Array;
  originalPath?: string;
  mtime?: number;
}): Promise<BookMeta> {
  if (!state) await initStorage();
  const st = requireState();
  const legacyId = newId();
  const localId = `bk_local_${sha256HexSync(`legacy:${legacyId}`).slice(0, 24)}`;
  const ext = input.kind === "pdf" ? "pdf" : "epub";
  const targetRel = `state/legacy/${ext}/${legacyId}/${legacyId}.${ext}`;
  const targetAbs = abs(targetRel);
  let filePath: string | undefined;
  if (input.bytes) {
    if (!st.port.writeBytesAtomic) throw new Error("当前存储后端不支持写入字节");
    const data = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes);
    await st.port.writeBytesAtomic(targetAbs, data);
    filePath = targetAbs;
  } else if (input.sourcePath) {
    if (!(await st.port.exists(input.sourcePath))) throw new Error("源文件不存在");
    await st.port.mkdir(targetAbs.slice(0, targetAbs.lastIndexOf("/")));
    await st.port.copy(input.sourcePath, targetAbs);
    filePath = targetAbs;
  }
  const legacyLocal: NonNullable<LocalBook["legacyLocal"]> = {
    kind: input.kind,
    legacyId,
    title: input.title,
    author: input.author ?? "",
    filePath,
    annotations: [],
    bookmarks: [],
  };
  const lb: LocalBook = {
    bookId: localId,
    legacyIds: [legacyId],
    editions: {},
    legacyLocal,
  };
  st.localLibrary.books[localId] = lb;
  await persistLocalLibrary();
  await refreshSyncStateAndShelf();
  const meta = listBooks().find((b) => b.id === localId);
  if (!meta) throw new Error("本地遗留书创建失败");
  return meta;
}

/** Regenerate the device identity; old shards/buckets remain read-only and keep merging. */
export async function resetDeviceId(): Promise<string> {
  if (!state) await initStorage();
  const st = requireState();
  const old = st.device;
  const now = nowMs();
  const nextId = newDeviceId();
  st.device = {
    schemaVersion: 2,
    kind: "device",
    deviceId: nextId,
    createdAt: now,
    hlc: cloneClock(old.hlc),
    nextSeq: 1,
  };
  st.localLibrary.deviceId = nextId;
  // The hot localStorage ledger belongs to the old device bucket; clear it so initStats
  // does not copy historical seconds into the new device bucket (would double count).
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem("tauriview.readseconds");
  } catch { /* ignore */ }
  await persistDevice();
  await persistLocalLibrary();
  await refreshSyncStateAndShelf();
  return nextId;
}

/* ================= relocation API hooks (reader layer registers resolver) ================= */

export interface RelocationResolver {
  locate(bookId: string, annotationId: string, editionFileHash: string): Promise<Placement>;
}

let relocationResolver: RelocationResolver | null = null;

export function setRelocationResolver(resolver: RelocationResolver | null): void {
  relocationResolver = resolver;
}

export function __setRelocationResolverForTests(resolver: RelocationResolver | null): void {
  relocationResolver = resolver;
}

export function listWorkLinks(bookIdOrComponent?: string): ManualWorkLink[] {
  if (!state) return [];
  if (!bookIdOrComponent) return state.activeLinks.slice();
  const resolved = resolveComponentInState(bookIdOrComponent);
  if (!resolved.component) return [];
  const memberSet = new Set(resolved.component.memberBookIds);
  return state.activeLinks.filter((l) => memberSet.has(l.bookIdA) && memberSet.has(l.bookIdB));
}

export async function setManualPlacement(
  bookId: string,
  annotationId: string,
  editionFileHash: string,
  cfi: string,
  method: "manual" = "manual",
): Promise<Placement> {
  if (!state) await initStorage();
  const st = requireState();
  const loaded = await loadViewForBookId(bookId);
  if (!loaded) throw new Error(`未找到书籍：${bookId}`);
  const ann = findAnnotationInView(loaded.view, annotationId);
  if (!ann) throw new Error(`未找到批注：${annotationId}`);
  if (!loaded.view.editions.some((e) => e.fileHash === editionFileHash)) throw new Error("edition 不属于该书");
  const hlc = await nextHlc();
  const now = nowMs();
  const positionKey = anglePositionKey(ann.anchor);
  const placedKey = ann.anchor.chapterHash && positionKey
    ? buildPlacedKey(editionFileHash, ann.anchor.chapterHash, positionKey, ann.anchor.quoteHash)
    : undefined;
  const placement: Placement = {
    editionFileHash,
    status: "located",
    method,
    cfi,
    chapterIndex: ann.anchor.chapterIndexHint,
    chapterHash: ann.anchor.chapterHash,
    chapterHref: ann.anchor.chapterHrefHint,
    chapterTitle: ann.anchor.chapterTitle,
    percent: ann.anchor.originPercent,
    hlc,
    deviceId: st.device.deviceId,
    updatedAt: now,
  };
  if (placedKey) placement.placedKey = placedKey;
  const home = ann.homeBookId ?? loaded.component.canonicalBookId;
  await appendPlacementOnly(home, ann.id, { [editionFileHash]: placement });
  return placement;
}

function anglePositionKey(anchor: Anchor): string | undefined {
  if (anchor.position) return positionKeyOfPosition(anchor.position);
  return undefined;
}

export async function retryRelocation(
  bookId: string,
  annotationId: string,
  editionFileHash: string,
): Promise<Placement> {
  if (!state) await initStorage();
  const st = requireState();
  const loaded = await loadViewForBookId(bookId);
  if (!loaded) throw new Error(`未找到书籍：${bookId}`);
  const ann = findAnnotationInView(loaded.view, annotationId);
  if (!ann) throw new Error(`未找到批注：${annotationId}`);
  if (!relocationResolver) throw new Error("重定位需要打开阅读器（当前没有可用的章节文本解析器）");
  const computed = await relocationResolver.locate(bookId, annotationId, editionFileHash);
  const placement: Placement = {
    ...computed,
    editionFileHash,
    hlc: computed.hlc && (computed.hlc.wall || computed.hlc.counter) ? computed.hlc : await nextHlc(),
    deviceId: st.device.deviceId,
    updatedAt: computed.updatedAt || nowMs(),
  };
  const home = ann.homeBookId ?? loaded.component.canonicalBookId;
  await appendPlacementOnly(home, ann.id, { [editionFileHash]: placement });
  return placement;
}

/* ================= Drive sync adapter hooks (read-only/local-state only) ================= */

export type AuthoredShardMutationRef =
  | { kind: "book_shard"; bookId: string; deviceId: string }
  | { kind: "progress_shard"; bookId: string; deviceId: string }
  | { kind: "links_shard"; deviceId: string }
  | { kind: "stats_shard"; deviceId: string };

export type OwnSyncMutationEvent =
  | { type: "authored_shard_written"; ref: AuthoredShardMutationRef }
  | { type: "epub_installed"; fileHash: HashHex; bookId: string };

const ownSyncMutationListeners = new Set<(event: OwnSyncMutationEvent) => void>();

function emitOwnSyncMutation(event: OwnSyncMutationEvent): void {
  for (const listener of [...ownSyncMutationListeners]) {
    try {
      listener(event);
    } catch { /* listener failure must not break local persistence */ }
  }
}

export function subscribeOwnSyncMutations(
  listener: (event: OwnSyncMutationEvent) => void,
): () => void {
  ownSyncMutationListeners.add(listener);
  return () => {
    ownSyncMutationListeners.delete(listener);
  };
}

export function getStorageDriveRuntime(): {
  port: StoragePort;
  device: DeviceFile;
  localLibrary: LocalLibraryState;
  components: BookComponent[];
  bookShards: DeviceBookShard[];
  progressShards: DeviceProgressShard[];
  allLinks: ManualWorkLink[];
  activeLinks: ManualWorkLink[];
} | null {
  if (!state) return null;
  return {
    port: state.port,
    device: state.device,
    localLibrary: state.localLibrary,
    components: state.components,
    bookShards: state.bookShards,
    progressShards: state.progressShards,
    allLinks: state.allLinks,
    activeLinks: state.activeLinks,
  };
}

export async function updateLocalEditionRemoteState(
  fileHash: HashHex,
  availability: LocalEditionState["availability"],
  remote?: LocalEditionState["remote"],
): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  let updated = false;
  for (const lb of Object.values(st.localLibrary.books)) {
    const ed = lb.editions?.[fileHash];
    if (!ed) continue;
    ed.availability = availability === "pending-download" && ed.evictedAt !== undefined ? "evicted" : availability;
    if (remote) {
      const prevVerifiedSha256 = ed.remote?.verifiedSha256;
      const prevVerifiedSize = ed.remote?.verifiedSize;
      const prevVerifiedAt = ed.remote?.verifiedAt;
      ed.remote = { ...(ed.remote ?? {}), ...remote, provider: "google-drive" };
      if (prevVerifiedSha256 !== undefined && ed.remote.verifiedSha256 === undefined) ed.remote.verifiedSha256 = prevVerifiedSha256;
      if (prevVerifiedSize !== undefined && ed.remote.verifiedSize === undefined) ed.remote.verifiedSize = prevVerifiedSize;
      if (prevVerifiedAt !== undefined && ed.remote.verifiedAt === undefined) ed.remote.verifiedAt = prevVerifiedAt;
    }
    updated = true;
  }
  if (!updated) {
    const comp = st.components.find((c) => c.fileHashes.includes(fileHash));
    if (comp) {
      const owner = editionOwnerBookId(comp, fileHash);
      const lb = ensureLocalBook(owner);
      lb.editions[fileHash] = {
        fileHash,
        availability,
        ...(remote ? { remote: { ...remote } } : {}),
      };
      updated = true;
    }
  }
  if (updated) {
    await persistLocalLibrary();
    await refreshSyncStateAndShelf();
  }
}

export async function installDownloadedEditionFile(
  fileHash: HashHex,
  verifiedTempPath: string,
  remote: NonNullable<LocalEditionState["remote"]>,
  size?: number,
): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  if (!/^[0-9a-f]{64}$/.test(fileHash)) throw new Error("无效的 edition fileHash");
  const targetAbs = abs(bookFileRelPath(fileHash));
  await st.port.mkdir(targetAbs.slice(0, targetAbs.lastIndexOf("/")));
  const alreadyExists = await st.port.exists(targetAbs);
  if (alreadyExists) {
    if (await st.port.exists(verifiedTempPath)) {
      await st.port.remove(verifiedTempPath).catch(() => {});
    }
  } else {
    try {
      await st.port.move(verifiedTempPath, targetAbs);
    } catch {
      await st.port.copy(verifiedTempPath, targetAbs);
      await st.port.remove(verifiedTempPath).catch(() => {});
    }
  }
  let fileSize = size;
  if (fileSize === undefined && st.port.stat) {
    fileSize = (await st.port.stat(targetAbs))?.size;
  }
  const now = nowMs();
  let matched = false;
  for (const lb of Object.values(st.localLibrary.books)) {
    const ed = lb.editions?.[fileHash];
    if (!ed) continue;
    ed.localPath = targetAbs;
    ed.availability = "local";
    ed.lastVerifiedAt = now;
    ed.downloadedAt = now;
    ed.lastOpenedLocalAt = now;
    delete ed.evictedAt;
    delete ed.evictedBy;
    if (fileSize !== undefined) ed.size = fileSize;
    ed.remote = { ...(ed.remote ?? { provider: "google-drive" }), ...remote };
    matched = true;
  }
  if (!matched) {
    const comp = st.components.find((c) => c.fileHashes.includes(fileHash));
    const owner = comp ? editionOwnerBookId(comp, fileHash) : undefined;
    if (owner) {
      const lb = ensureLocalBook(owner);
      lb.editions[fileHash] = {
        fileHash,
        localPath: targetAbs,
        size: fileSize,
        availability: "local",
        lastVerifiedAt: now,
        downloadedAt: now,
        lastOpenedLocalAt: now,
        remote: { ...remote },
      };
    }
  }
  await persistLocalLibrary();
  await refreshSyncStateAndShelf();
}

/* ================= Local space optimization / eviction (Item #209) ================= */

export interface EvictLocalEditionInput {
  bookId: string;
  fileHash?: HashHex;
  evictedBy: "auto" | "manual";
  verifiedRemote?: {
    sha256: HashHex;
    size: number;
    verifiedAt: number;
    fileId?: string;
    revision?: string;
  };
}

export interface EvictLocalEditionResult {
  canonicalBookId: string;
  fileHash: HashHex;
  freedBytes: number;
  title: string;
}

/**
 * Evict ONLY the local EPUB body file `books/files/<fileHash>.epub`.
 * Preserves cover (`state/covers/`), metadata, progress, annotations, bookmarks, statistics,
 * `books/sync/**` shards and the shelf card itself (never sets `hiddenOnThisDevice`).
 * Requires an existing local cover (extracts and saves it first if missing) and rolls back
 * availability to "local" if deleting the file fails.
 */
export async function evictLocalEditionFile(input: EvictLocalEditionInput): Promise<EvictLocalEditionResult> {
  if (!state) await initStorage();
  const st = requireState();
  const resolved = await resolveComponentForOperation(input.bookId);
  if (!resolved.component) {
    const lb = resolved.localBook ?? findLocalBookByAnyId(input.bookId);
    if (lb?.legacyLocal?.kind === "pdf") {
      throw new LocalEvictionError("pdf_hard_lock", "PDF 当前仅本机保存，永不释放本地文件");
    }
    throw new LocalEvictionError("not_syncable", "该书无法安全释放本地文件");
  }
  const component = resolved.component;
  if (component.deleted) throw new LocalEvictionError("not_syncable", "已删除的组件不可释放");
  const view = resolved.view ?? await loadBookViewForComponent(component);
  const hash = input.fileHash ?? activeEditionForComponent(component, view, st.localLibrary) ?? view.editions[0]?.fileHash;
  if (!hash) throw new LocalEvictionError("edition_not_found", "未找到可释放的书籍版本");
  const found = findLocalEditionStateInLocalBooks(component, hash, st.localLibrary);
  const ownerLb = found?.bookId ? st.localLibrary.books[found.bookId] : st.localLibrary.books[component.canonicalBookId];
  const edState = found?.state ?? ownerLb?.editions?.[hash];
  if (!edState) throw new LocalEvictionError("edition_not_found", "未找到本地版本状态");
  if (edState.availability !== "local") {
    throw new LocalEvictionError("not_local", "该版本当前不在本机");
  }
  // Safety: eviction ONLY ever targets the canonical `books/files/<fileHash>.epub` body file.
  const fileAbs = abs(bookFileRelPath(hash));
  const exists = await st.port.exists(fileAbs).catch(() => false);
  if (!exists) {
    throw new LocalEvictionError("local_file_missing", "本地正文文件不存在");
  }
  let freedBytes = Number(edState.size) || 0;
  if (st.port.stat) {
    const stat = await st.port.stat(fileAbs).catch(() => undefined);
    if (stat?.isFile) freedBytes = stat.size;
  }

  // Requirement: ensure a local cover exists before deleting the EPUB.
  const coverIds = new Set<string>([component.canonicalBookId, ...component.memberBookIds]);
  let coverPresent = false;
  for (const id of coverIds) {
    if (await st.port.exists(abs(coverRelPath(id))).catch(() => false)) {
      coverPresent = true;
      break;
    }
  }
  if (!coverPresent) {
    const extractor = registeredCoverExtractor;
    if (!extractor || !st.port.readBytes) {
      throw new LocalEvictionError("cover_missing", "尚未生成本地封面，无法释放正文");
    }
    try {
      const raw = await st.port.readBytes(fileAbs);
      if (!raw || !raw.byteLength) throw new Error("empty");
      const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
      const cover = await extractor(ab);
      if (!cover || !cover.byteLength) throw new Error("no-cover");
      await putCover(component.canonicalBookId, cover);
      coverPresent = true;
    } catch {
      throw new LocalEvictionError("cover_missing", "未能先抽取并保存封面，已中止释放");
    }
  }

  // 1. Atomically persist the device-private evicted state BEFORE deleting the body file.
  const now = nowMs();
  const previousStates: Array<{ ed: LocalEditionState; snapshot: LocalEditionState }> = [];
  for (const lb of Object.values(st.localLibrary.books)) {
    const ed = lb.editions?.[hash];
    if (!ed) continue;
    previousStates.push({ ed, snapshot: JSON.parse(JSON.stringify(ed)) as LocalEditionState });
    ed.availability = "evicted";
    ed.evictedAt = now;
    ed.evictedBy = input.evictedBy;
    if (input.evictedBy === "manual") delete ed.pinnedLocal;
    delete ed.localPath;
    if (input.verifiedRemote) {
      const vr = input.verifiedRemote;
      ed.remote = {
        ...(ed.remote ?? { provider: "google-drive" }),
        provider: "google-drive",
        ...(vr.fileId ? { fileId: vr.fileId } : {}),
        ...(vr.revision ? { revision: vr.revision } : {}),
        verifiedSha256: vr.sha256,
        verifiedSize: vr.size,
        verifiedAt: vr.verifiedAt,
      };
      ed.lastVerifiedAt = vr.verifiedAt;
    }
  }
  await persistLocalLibrary();

  // 2. Delete ONLY the canonical books/files/<fileHash>.epub body file.
  try {
    await st.port.remove(fileAbs);
  } catch (error) {
    // Roll back persisted availability: never report success while local file remains.
    for (const { ed, snapshot } of previousStates) {
      for (const key of Object.keys(ed)) delete (ed as unknown as Record<string, unknown>)[key];
      Object.assign(ed, snapshot);
    }
    await persistLocalLibrary().catch(() => {});
    await refreshSyncStateAndShelf().catch(() => {});
    throw new LocalEvictionError(
      "delete_failed",
      `删除本地文件失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await refreshSyncStateAndShelf();
  const title = view.book.titleOverride?.value?.title || view.book.baseTitle || component.canonicalBookId;
  return { canonicalBookId: component.canonicalBookId, fileHash: hash, freedBytes, title };
}

export async function setEditionPinnedLocal(bookId: string, pinned: boolean, fileHash?: HashHex): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  const loaded = await loadViewForBookId(bookId);
  if (!loaded) throw new Error(`未找到书籍：${bookId}`);
  const comp = loaded.component;
  const activeHash = fileHash ?? activeEditionForComponent(comp, loaded.view, st.localLibrary) ?? loaded.view.editions[0]?.fileHash;
  if (!activeHash) return;
  let touched = false;
  for (const lb of Object.values(st.localLibrary.books)) {
    const ed = lb.editions?.[activeHash];
    if (!ed) continue;
    if (pinned) ed.pinnedLocal = true;
    else delete ed.pinnedLocal;
    touched = true;
  }
  if (!touched) {
    const owner = editionOwnerBookId(comp, activeHash);
    const lb = ensureLocalBook(owner);
    lb.editions[activeHash] = {
      ...(lb.editions[activeHash] ?? { fileHash: activeHash, availability: "missing" }),
      fileHash: activeHash,
      availability: lb.editions[activeHash]?.availability ?? "missing",
      ...(pinned ? { pinnedLocal: true } : {}),
    };
    if (!pinned) delete lb.editions[activeHash].pinnedLocal;
  }
  await persistLocalLibrary();
  await refreshSyncStateAndShelf();
}

export async function markEditionOpened(bookId: string, fileHash?: HashHex): Promise<void> {
  if (!state) return;
  const st = requireState();
  const resolved = resolveComponentInState(bookId);
  if (!resolved.component) return;
  const comp = resolved.component;
  const hash = fileHash ?? st.localLibrary.books[comp.canonicalBookId]?.activeEditionHash ?? comp.fileHashes[0];
  if (!hash) return;
  let changed = false;
  const now = nowMs();
  for (const lb of Object.values(st.localLibrary.books)) {
    const ed = lb.editions?.[hash];
    if (!ed || ed.availability !== "local") continue;
    ed.lastOpenedLocalAt = now;
    changed = true;
  }
  if (changed) await persistLocalLibrary();
}

function progressSummaryForComponent(
  canonicalBookId: string,
): { percent: number; lastReadAt?: number } {
  if (!state) return { percent: 0 };
  const ps = state.progressCache.get(canonicalBookId);
  if (!ps) return { percent: 0 };
  const candidates = [
    ps.latest,
    ps.local,
    ...Object.values(ps.byDevice ?? {}),
  ].filter((x): x is ProgressRecord => Boolean(x));
  if (!candidates.length) return { percent: 0 };
  candidates.sort((a, b) => compareVersion(a, b) || canonicalJson(a).localeCompare(canonicalJson(b)));
  const chosen = candidates[candidates.length - 1];
  return { percent: Number(chosen.percent) || 0, lastReadAt: chosen.at || undefined };
}

/** Enumerate shelf books with local space optimization metadata for pure policy evaluation. */
export async function listEvictionBooks(): Promise<EvictionBookInfo[]> {
  if (!state) await initStorage();
  const st = requireState();
  const out: EvictionBookInfo[] = [];
  for (const meta of st.shelf) {
    const resolved = resolveComponentInState(meta.id);
    if (resolved.component) {
      const comp = resolved.component;
      if (comp.deleted) continue;
      const activeHash = meta.activeEditionHash ?? activeEditionForComponent(comp, await loadBookViewForComponent(comp), st.localLibrary);
      const found = activeHash ? findLocalEditionStateInLocalBooks(comp, activeHash, st.localLibrary) : undefined;
      const edState = found?.state;
      const prog = progressSummaryForComponent(comp.canonicalBookId);
      let coverPresent = false;
      for (const id of [comp.canonicalBookId, ...comp.memberBookIds]) {
        if (await st.port.exists(abs(coverRelPath(id))).catch(() => false)) {
          coverPresent = true;
          break;
        }
      }
      const availability = edState?.availability ?? "missing";
      out.push({
        bookId: comp.canonicalBookId,
        canonicalBookId: comp.canonicalBookId,
        memberBookIds: comp.memberBookIds.slice(),
        title: meta.title,
        kind: meta.kind,
        syncable: Boolean(meta.syncable),
        fileHash: activeHash,
        availability,
        isLocal: availability === "local",
        size: Number(meta.size) || Number(edState?.size) || 0,
        pinnedLocal: Boolean(edState?.pinnedLocal),
        addedAt: meta.addedAt || 0,
        downloadedAt: edState?.downloadedAt,
        lastOpenedLocalAt: edState?.lastOpenedLocalAt,
        evictedAt: edState?.evictedAt,
        evictedBy: edState?.evictedBy,
        percent: prog.percent,
        lastReadAt: prog.lastReadAt,
        coverPresent,
        hidden: false,
      });
      continue;
    }
    // Legacy local books (including PDF hard-locked editions).
    const lb = resolved.localBook ?? findLocalBookByAnyId(meta.id);
    if (!lb?.legacyLocal) continue;
    if (lb.hiddenOnThisDevice) continue;
    let size = Number(meta.size) || 0;
    const filePath = lb.legacyLocal.filePath ?? meta.filePath;
    if (!size && filePath && st.port.stat) {
      const stat = await st.port.stat(filePath).catch(() => undefined);
      if (stat?.isFile) size = stat.size;
    }
    const prog = lb.legacyLocal.progress;
    let coverPresent = false;
    if (await st.port.exists(abs(coverRelPath(lb.bookId))).catch(() => false)) coverPresent = true;
    out.push({
      bookId: meta.id,
      canonicalBookId: meta.id,
      memberBookIds: [lb.bookId],
      title: meta.title,
      kind: meta.kind,
      syncable: false,
      fileHash: undefined,
      availability: "legacy-local",
      isLocal: true,
      size,
      pinnedLocal: false,
      addedAt: meta.addedAt || 0,
      percent: Number(prog?.percent) || 0,
      lastReadAt: prog?.at || undefined,
      coverPresent,
      hidden: false,
    });
  }
  return out;
}

/** Local WebP cover thumbnail upload candidates for Drive `data/covers/` sync. */
export async function listLocalCoverUploadsForStorage(): Promise<Array<{
  canonicalBookId: string;
  fileHash: HashHex;
  title: string;
  localPath: string;
}>> {
  if (!state) await initStorage();
  const st = requireState();
  const out: Array<{ canonicalBookId: string; fileHash: HashHex; title: string; localPath: string }> = [];
  for (const meta of st.shelf) {
    if (meta.kind !== "epub") continue;
    const resolved = resolveComponentInState(meta.id);
    const comp = resolved.component;
    if (!comp || comp.deleted) continue;
    let thumbPath: string | undefined;
    for (const id of [comp.canonicalBookId, ...comp.memberBookIds]) {
      const p = abs(coverThumbRelPath(id));
      if (await st.port.exists(p).catch(() => false)) {
        thumbPath = p;
        break;
      }
    }
    if (!thumbPath) continue;
    for (const fh of comp.fileHashes) {
      out.push({
        canonicalBookId: comp.canonicalBookId,
        fileHash: fh,
        title: meta.title,
        localPath: thumbPath,
      });
    }
  }
  return out;
}

export async function hasLocalCoverForStorage(bookIdOrCanonical: string): Promise<boolean> {
  if (!state) return false;
  const st = requireState();
  const resolved = resolveComponentInState(bookIdOrCanonical);
  const ids = new Set<string>([bookIdOrCanonical]);
  if (resolved.component) {
    ids.add(resolved.component.canonicalBookId);
    for (const m of resolved.component.memberBookIds) ids.add(m);
  }
  for (const id of ids) {
    if (!/^[A-Za-z0-9_.-]+$/.test(id)) continue;
    if (await st.port.exists(abs(coverRelPath(id))).catch(() => false)) return true;
  }
  return false;
}

/** Install a synced cover thumbnail as `state/covers/<canonicalBookId>.cover` only when missing locally. */
export async function installDownloadedCoverFile(canonicalBookId: string, tempPath: string): Promise<boolean> {
  if (!state) await initStorage();
  const st = requireState();
  if (!/^[A-Za-z0-9_.-]+$/.test(canonicalBookId)) return false;
  if (await hasLocalCoverForStorage(canonicalBookId)) {
    await st.port.remove(tempPath).catch(() => {});
    return false;
  }
  let bytes: Uint8Array | undefined;
  try { bytes = await st.port.readBytes?.(tempPath); } catch { bytes = undefined; }
  if (!bytes || !bytes.byteLength) {
    await st.port.remove(tempPath).catch(() => {});
    return false;
  }
  await st.port.writeBytesAtomic?.(abs(coverRelPath(canonicalBookId)), bytes);
  await st.port.remove(tempPath).catch(() => {});
  return true;
}

export async function createPreSyncBackupInStorage(): Promise<{ backupId: string; path: string }> {
  if (!state) await initStorage();
  const st = requireState();
  return createBackup(st.port, "pre-sync", nowMs());
}

export async function restoreSyncBackupAndReload(backupId: string): Promise<void> {
  if (!state) await initStorage();
  const st = requireState();
  await restoreBackup(st.port, backupId);
  const now = nowMs();
  const device = await ensureDevice(st.port, now);
  const localLibrary = await loadLocalLibraryForStartup(st.port, device.deviceId, now);
  st.device = device;
  st.localLibrary = localLibrary;
  pendingProgress.clear();
  await refreshSyncStateAndShelf();
}

/* re-export backup helpers for future sync engine/tests */
export { createBackup, pruneBackups, restoreBackup } from "./sync/backup";
export { mergeReadingStats } from "./sync/stats";
