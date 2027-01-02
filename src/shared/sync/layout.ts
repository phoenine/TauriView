/**
 * Logical relative paths inside appDataDir (always '/'); no platform absolute paths.
 */
export const BOOKS_DIR = "books";
export const STATE_DIR = "state";
export const BACKUPS_DIR = "backups";
export const DEVICE_FILE = "device.json";
export const LOCAL_LIBRARY_FILE = "state/library.v2.json";
export const MIGRATION_MARKER_FILE = "state/migration.json";
export const MIGRATION_LOCK_FILE = "state/migrate.lock";

/**
 * Validate a logical relative path inside a root: no absolute paths, no URL schemes,
 * no `..` traversal. Returns a normalized '/'-separated relative path.
 */
export function assertSafeLogicalRel(rel: string): string {
  if (typeof rel !== "string" || rel.length === 0) throw new Error(`非法逻辑路径：${String(rel)}`);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rel)) throw new Error(`逻辑路径不支持 URL 协议：${rel}`);
  const raw = rel.replace(/\\/g, "/");
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) throw new Error(`逻辑路径不能是绝对路径：${rel}`);
  const out: string[] = [];
  for (const segment of raw.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") throw new Error(`非法逻辑路径（包含 ..）：${rel}`);
    out.push(segment);
  }
  if (!out.length) throw new Error(`非法逻辑路径：${rel}`);
  return out.join("/");
}

/**
 * Canonicalize filesystem path separators to '/'.
 * Generated storage paths always use '/' (even when rooted at a native Windows
 * appDataDir such as `C:\Users\...`), so Node/Tauri/Rust file APIs and
 * string-based path checks see one separator style on every platform.
 */
export function normalizePathSeparators(value: string): string {
  return value.replace(/\\/g, "/");
}

export function joinLogical(root: string, rel: string): string {
  const base = normalizePathSeparators(root).replace(/\/+$/, "");
  const safe = assertSafeLogicalRel(rel);
  return `${base}/${safe}`;
}

/**
 * Resolve a platform filesystem path against the app data root.
 * - Rejects URL schemes and any `..` traversal.
 * - Relative paths resolve under root.
 * - Absolute paths outside root are rejected unless `allowOutside` (read-only/source paths).
 * - Non-`allowOutside` paths must stay inside root after normalization.
 */
export function resolveNativeStoragePath(
  root: string,
  input: string,
  options: { allowOutside?: boolean } = {},
): string {
  if (typeof input !== "string" || input.length === 0) throw new Error("存储路径为空");
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(input)) throw new Error(`不支持的存储路径协议：${input}`);
  const normalize = (value: string): string => {
    const raw = normalizePathSeparators(value);
    if (/(^|\/)\.\.(\/|$)/.test(raw)) throw new Error(`非法路径（包含 ..）：${input}`);
    const drive = /^[A-Za-z]:/.exec(raw)?.[0] ?? "";
    const rest = raw.slice(drive.length);
    const absolute = rest.startsWith("/");
    const out: string[] = [];
    for (const segment of rest.split("/")) {
      if (!segment || segment === ".") continue;
      out.push(segment);
    }
    const joined = out.join("/");
    if (drive) return `${drive}/${joined}`;
    return absolute ? `/${joined}` : joined;
  };
  const normalizedRoot = normalize(root);
  const normalizedInput = normalize(input);
  const inputIsAbs = normalizedInput.startsWith("/") || /^[A-Za-z]:\//.test(normalizedInput);
  const resolved = inputIsAbs
    ? normalizedInput
    : normalize(`${normalizedRoot}/${normalizedInput}`);
  if (!options.allowOutside) {
    const inside = resolved === normalizedRoot || resolved.startsWith(`${normalizedRoot}/`);
    if (!inside) throw new Error(`路径越出应用数据目录：${input}`);
  }
  return resolved;
}

export function bookFileRelPath(fileHash: string): string {
  return `${BOOKS_DIR}/files/${fileHash}.epub`;
}

export function booksFilesRelPath(fileHash: string): string {
  return `files/${fileHash}.epub`;
}

export function syncBookDirRelPath(bookId: string): string {
  return `${BOOKS_DIR}/sync/books/${bookId}`;
}

export function shardRelPath(bookId: string, deviceId: string): string {
  return `${BOOKS_DIR}/sync/books/${bookId}/${deviceId}.json`;
}

export function progressShardRelPath(bookId: string, deviceId: string): string {
  return `${BOOKS_DIR}/sync/books/${bookId}/progress.${deviceId}.json`;
}

export function linksShardRelPath(deviceId: string): string {
  return `${BOOKS_DIR}/sync/links/${deviceId}.json`;
}

export function statsShardRelPath(deviceId: string): string {
  return `${BOOKS_DIR}/sync/stats/${deviceId}.json`;
}

export function coverRelPath(bookId: string): string {
  return `${STATE_DIR}/covers/${bookId}.cover`;
}

/** Lightweight WebP cover thumbnail synced to Drive `TauriView/data/covers/`. */
export function coverThumbRelPath(bookId: string): string {
  return `${STATE_DIR}/covers/${bookId}.thumb.webp`;
}

export function legacyPdfDirRelPath(legacyId: string): string {
  return `${STATE_DIR}/legacy/pdf/${legacyId}`;
}

export function migrationBackupRelPath(backupId: string): string {
  return `${BACKUPS_DIR}/${backupId}`;
}

export function syncBackupRelPath(backupId: string): string {
  return `${BACKUPS_DIR}/${backupId}`;
}
