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

export function joinLogical(root: string, rel: string): string {
  const base = root.replace(/[\\/]+$/, "");
  const tail = rel.replace(/^[\\/]+/, "").replace(/\\/g, "/");
  return tail ? `${base}/${tail}` : base;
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

export function legacyPdfDirRelPath(legacyId: string): string {
  return `${STATE_DIR}/legacy/pdf/${legacyId}`;
}

export function migrationBackupRelPath(backupId: string): string {
  return `${BACKUPS_DIR}/${backupId}`;
}

export function syncBackupRelPath(backupId: string): string {
  return `${BACKUPS_DIR}/${backupId}`;
}
