/**
 * StoragePort abstraction + backup manifest/retention helpers.
 * All filesystem access is injected; sync modules never import Tauri/fs directly.
 */
import type { DeviceFile, EpubIdentity, HashHex } from "./schema";
import { validateHashHex } from "./schema";
import { BACKUP_KEEP_MIGRATION, BACKUP_KEEP_SYNC, BACKUP_SYNC_MAX_AGE_DAYS } from "./schema";
import {
  BACKUPS_DIR, DEVICE_FILE, LOCAL_LIBRARY_FILE, assertSafeLogicalRel, joinLogical,
} from "./layout";

export type MigrationStatus =
  | "planned"
  | "backup-moving"
  | "staged"
  | "committing"
  | "committed"
  | "done"
  | "rolling-back"
  | "rolled-back";

export interface PlanEntry {
  relPath: string;
  type: "file" | "dir";
  size?: number;
  sha256?: string;
}

export interface V1BackupManifest {
  schemaVersion: 1;
  kind: "migration-v1-backup";
  backupId: string;
  createdAt: number;
  deviceId: string;
  appDataDir: string;
  status: MigrationStatus;
  stageDir?: string;
  plan: {
    entries: PlanEntry[];
    totalFiles: number;
    totalBytes: number;
  };
  movedEntries?: string[];
  orphans?: string[];
  stageVerification?: {
    v2Files: Array<{ relPath: string; size: number; sha256: string }>;
    libraryV2Sha256: string;
  };
  migrationSummary?: MigrationSummary;
  error?: string;
}

export interface MigrationSummary {
  books: number;
  epub: number;
  pdfLegacy: number;
  missing: number;
  skipped: number;
  mergedDuplicateBooks: number;
}

export interface MigrationMarker {
  schemaVersion: 2;
  migratedAt: number;
  freshInstall?: boolean;
  backupId?: string;
  counts: MigrationSummary;
  prunedBackups?: string[];
  diagnostics?: string[];
}

export interface SyncBackupManifest {
  schemaVersion: 1;
  kind: "pre-sync";
  backupId: string;
  createdAt: number;
  appDataDir: string;
  files: Array<{ fileHash: HashHex; size: number }>;
  syncFiles: string[];
}

export interface PortStat {
  size: number;
  isFile: boolean;
  isDir: boolean;
}

export interface StoragePort {
  root: string;
  readText(path: string): Promise<string | undefined>;
  writeTextAtomic(path: string, text: string): Promise<void>;
  readBytes?(path: string): Promise<Uint8Array | undefined>;
  writeBytesAtomic?(path: string, bytes: Uint8Array): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat?(path: string): Promise<PortStat | undefined>;
  move(src: string, dest: string): Promise<void>;
  copy(src: string, dest: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Immediate child names (not full paths). */
  list(dir: string): Promise<string[]>;
  mkdir(dir: string): Promise<void>;
  hashFile(path: string): Promise<{ sha256: string; size: number }>;
  inspectEpub?(path: string): Promise<EpubIdentity>;
  installEpub?(src: string, destBooksRoot: string): Promise<EpubIdentity>;
  verifyEdition?(path: string, expectedHash: string): Promise<{ ok: boolean; size: number; sha256: string }>;
}

export function joinAbs(dir: string, name: string): string {
  const safe = assertSafeLogicalRel(name);
  return `${dir.replace(/[\\/]+$/, "")}/${safe}`;
}

export type BackupKind = "migration-v1" | "pre-sync";

const pad = (n: number): string => String(n).padStart(2, "0");

export function backupTimestamp(now: number): string {
  const d = new Date(now);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

export function migrationBackupName(now: number): string {
  return `v1-${backupTimestamp(now)}`;
}

export function syncBackupName(now: number): string {
  return `sync-${backupTimestamp(now)}`;
}

export async function uniqueBackupId(port: StoragePort, base: string): Promise<string> {
  let id = base;
  let n = 1;
  while (await port.exists(joinLogical(port.root, `${BACKUPS_DIR}/${id}`))) {
    id = `${base}-${n++}`;
  }
  return id;
}

export interface TreeEntry {
  abs: string;
  rel: string;
  type: "file" | "dir";
  size?: number;
}

export async function walkTree(port: StoragePort, absDir: string, relBase = ""): Promise<TreeEntry[]> {
  if (!(await port.exists(absDir))) return [];
  const names = (await port.list(absDir)).slice().sort();
  const out: TreeEntry[] = [];
  for (const name of names) {
    const abs = joinAbs(absDir, name);
    const rel = relBase ? `${relBase}/${name}` : name;
    let stat: PortStat | undefined;
    if (port.stat) {
      try { stat = await port.stat(abs); } catch { stat = undefined; }
    }
    if (!stat) {
      // best-effort: try listing as directory
      try {
        const sub = await port.list(abs);
        stat = { size: 0, isFile: false, isDir: true };
        void sub;
      } catch {
        stat = { size: 0, isFile: true, isDir: false };
      }
    }
    if (stat.isDir) {
      out.push({ abs, rel, type: "dir" });
      out.push(...await walkTree(port, abs, rel));
    } else {
      out.push({ abs, rel, type: "file", size: stat.size });
    }
  }
  return out;
}

export async function buildBooksPlan(port: StoragePort, booksAbs: string): Promise<{
  entries: PlanEntry[];
  totalFiles: number;
  totalBytes: number;
}> {
  const tree = await walkTree(port, booksAbs);
  const entries: PlanEntry[] = [];
  let totalFiles = 0;
  let totalBytes = 0;
  for (const entry of tree) {
    if (entry.type === "dir") {
      entries.push({ relPath: entry.rel, type: "dir" });
    } else {
      const digest = await port.hashFile(entry.abs);
      entries.push({ relPath: entry.rel, type: "file", size: digest.size, sha256: digest.sha256 });
      totalFiles++;
      totalBytes += digest.size;
    }
  }
  entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return { entries, totalFiles, totalBytes };
}

export async function readBackupManifest(port: StoragePort, backupId: string): Promise<V1BackupManifest | undefined> {
  try {
    const text = await port.readText(joinLogical(port.root, `${BACKUPS_DIR}/${backupId}/manifest.json`));
    if (!text) return undefined;
    const parsed = JSON.parse(text) as V1BackupManifest;
    if (parsed?.schemaVersion !== 1 || parsed.kind !== "migration-v1-backup") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export async function writeBackupManifest(port: StoragePort, manifest: V1BackupManifest): Promise<void> {
  await port.writeTextAtomic(
    joinLogical(port.root, `${BACKUPS_DIR}/${manifest.backupId}/manifest.json`),
    JSON.stringify(manifest, null, 2),
  );
}

export async function createBackup(
  port: StoragePort,
  kind: BackupKind,
  now: number,
): Promise<{ backupId: string; path: string }> {
  if (kind === "pre-sync") {
    const backupId = await uniqueBackupId(port, syncBackupName(now));
    const backupAbs = joinLogical(port.root, `${BACKUPS_DIR}/${backupId}`);
    await port.mkdir(backupAbs);
    // device.json + state/library.v2.json copies
    for (const rel of [DEVICE_FILE, LOCAL_LIBRARY_FILE]) {
      const src = joinLogical(port.root, rel);
      if (!(await port.exists(src))) continue;
      const dest = joinAbs(backupAbs, rel);
      const parent = dest.slice(0, dest.lastIndexOf("/"));
      await port.mkdir(parent);
      await port.copy(src, dest);
    }
    // sync JSON shards snapshot (no .epub binaries)
    const syncAbs = joinLogical(port.root, "books/sync");
    const tree = await walkTree(port, syncAbs);
    const syncFiles: string[] = [];
    for (const entry of tree) {
      if (entry.type !== "file" || !entry.rel.endsWith(".json")) continue;
      const dest = joinAbs(backupAbs, `sync/${entry.rel}`);
      await port.mkdir(dest.slice(0, dest.lastIndexOf("/")));
      await port.copy(entry.abs, dest);
      syncFiles.push(entry.rel);
    }
    syncFiles.sort();
    // content-addressed files: record hash/size references only
    const filesAbs = joinLogical(port.root, "books/files");
    const files: Array<{ fileHash: HashHex; size: number }> = [];
    if (await port.exists(filesAbs)) {
      for (const name of (await port.list(filesAbs)).sort()) {
        if (!name.endsWith(".epub")) continue;
        const abs = joinAbs(filesAbs, name);
        let size = 0;
        if (port.stat) {
          const st = await port.stat(abs);
          size = st?.size ?? 0;
        }
        files.push({ fileHash: name.slice(0, -".epub".length), size });
      }
    }
    const manifest: SyncBackupManifest = {
      schemaVersion: 1,
      kind: "pre-sync",
      backupId,
      createdAt: now,
      appDataDir: port.root,
      files,
      syncFiles,
    };
    await port.writeTextAtomic(joinAbs(backupAbs, "manifest.json"), JSON.stringify(manifest, null, 2));
    return { backupId, path: backupAbs };
  }

  // migration-v1 backup skeleton: full plan written before moving anything (migrate.ts drives moves)
  const backupId = await uniqueBackupId(port, migrationBackupName(now));
  const backupAbs = joinLogical(port.root, `${BACKUPS_DIR}/${backupId}`);
  await port.mkdir(backupAbs);
  const plan = await buildBooksPlan(port, joinLogical(port.root, "books"));
  const deviceText = await port.readText(joinLogical(port.root, DEVICE_FILE));
  const device = deviceText ? JSON.parse(deviceText) as Partial<DeviceFile> : undefined;
  const manifest: V1BackupManifest = {
    schemaVersion: 1,
    kind: "migration-v1-backup",
    backupId,
    createdAt: now,
    deviceId: device?.deviceId ?? "",
    appDataDir: port.root,
    status: "planned",
    plan,
  };
  await writeBackupManifest(port, manifest);
  return { backupId, path: backupAbs };
}

function assertSafeBackupId(backupId: string): string {
  if (typeof backupId !== "string" || !backupId || backupId === "." || backupId === ".."
    || backupId.includes("/") || backupId.includes("\\") || backupId.includes("\0")) {
    throw new Error(`非法备份 ID：${String(backupId)}`);
  }
  return backupId;
}

export async function restoreBackup(port: StoragePort, backupId: string): Promise<void> {
  const safeBackupId = assertSafeBackupId(backupId);
  const backupAbs = joinLogical(port.root, `${BACKUPS_DIR}/${safeBackupId}`);
  const manifestText = await port.readText(joinAbs(backupAbs, "manifest.json"));
  if (!manifestText) throw new Error(`备份不存在或缺少 manifest：${backupId}`);
  const manifest = JSON.parse(manifestText) as V1BackupManifest | SyncBackupManifest;
  if (manifest.kind === "pre-sync") {
    if (!Array.isArray(manifest.syncFiles) || !Array.isArray(manifest.files)) {
      throw new Error("pre-sync 备份 manifest 缺少 syncFiles/files");
    }
    const fixedRels = [DEVICE_FILE, LOCAL_LIBRARY_FILE].map((rel) => assertSafeLogicalRel(rel));
    const syncRels = manifest.syncFiles.map((rel) => assertSafeLogicalRel(rel));
    const fileHashes = manifest.files.map((ref) => {
      if (!ref || typeof ref.fileHash !== "string" || !validateHashHex(ref.fileHash)) {
        throw new Error(`pre-sync 备份包含非法 fileHash：${String(ref?.fileHash)}`);
      }
      return ref.fileHash;
    });
    for (const rel of fixedRels) {
      const src = joinAbs(backupAbs, rel);
      if (await port.exists(src)) {
        const dest = joinLogical(port.root, rel);
        await port.mkdir(dest.slice(0, dest.lastIndexOf("/")));
        await port.copy(src, dest);
      }
    }
    for (const rel of syncRels) {
      const src = joinAbs(backupAbs, `sync/${rel}`);
      if (!(await port.exists(src))) continue;
      const dest = joinLogical(port.root, `books/sync/${rel}`);
      await port.mkdir(dest.slice(0, dest.lastIndexOf("/")));
      await port.copy(src, dest);
    }
    const missing: string[] = [];
    for (const fileHash of fileHashes) {
      const target = joinLogical(port.root, `books/files/${fileHash}.epub`);
      if (!(await port.exists(target))) missing.push(fileHash);
    }
    if (missing.length) {
      throw new Error(`恢复后缺少 ${missing.length} 个 edition 文件：${missing.join(", ")}`);
    }
    return;
  }
  if (manifest.kind !== "migration-v1-backup" || !manifest.plan || !Array.isArray(manifest.plan.entries)) {
    throw new Error("无法识别的备份 manifest");
  }
  // Validate every planned relative path before copying anything.
  const plannedFiles: Array<{ rel: string; src: string; dest: string }> = [];
  for (const entry of manifest.plan.entries) {
    if (!entry || entry.type !== "file") continue;
    const safeRel = assertSafeLogicalRel(entry.relPath);
    plannedFiles.push({
      rel: safeRel,
      src: joinAbs(backupAbs, `source/${safeRel}`),
      dest: joinLogical(port.root, `books/${safeRel}`),
    });
  }
  for (const item of plannedFiles) {
    if (!(await port.exists(item.src))) throw new Error(`备份缺少 ${item.rel}`);
  }
  for (const item of plannedFiles) {
    await port.mkdir(item.dest.slice(0, item.dest.lastIndexOf("/")));
    await port.copy(item.src, item.dest);
  }
}

function parseBackupTimestamp(name: string): number {
  const m = /-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(name);
  if (!m) return 0;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

export async function pruneBackups(port: StoragePort, now: number): Promise<{ deleted: string[] }> {
  const backupsAbs = joinLogical(port.root, BACKUPS_DIR);
  if (!(await port.exists(backupsAbs))) return { deleted: [] };
  const names = (await port.list(backupsAbs)).sort();
  const deleted: string[] = [];
  const terminal = new Set(["done", "rolled-back"]);

  async function pruneGroup(group: string[], keep: number, maxAgeDays: number | undefined, isMigration: boolean) {
    const infos: Array<{ name: string; createdAt: number; status: string }> = [];
    for (const name of group) {
      let parsed: any;
      try {
        const text = await port.readText(joinLogical(port.root, `${BACKUPS_DIR}/${name}/manifest.json`));
        parsed = text ? JSON.parse(text) : undefined;
      } catch { parsed = undefined; }
      if (!parsed) continue;
      infos.push({
        name,
        createdAt: Number(parsed.createdAt) || parseBackupTimestamp(name),
        status: typeof parsed.status === "string" ? parsed.status : "done",
      });
    }
    infos.sort((a, b) => a.createdAt - b.createdAt || (a.name < b.name ? -1 : 1));
    const newest = infos[infos.length - 1]?.name;
    for (let i = 0; i < infos.length; i++) {
      const info = infos[i];
      if (info.name === newest) continue;
      if (isMigration && !terminal.has(info.status)) continue; // non-terminal / rolling-back never deleted
      const olderCount = infos.length - i - 1;
      const tooOld = maxAgeDays !== undefined && now - info.createdAt > maxAgeDays * 86400000;
      if (olderCount >= keep || tooOld) {
        await port.remove(joinLogical(port.root, `${BACKUPS_DIR}/${info.name}`));
        deleted.push(info.name);
      }
    }
  }

  const v1 = names.filter((n) => /^v1-\d{8}T\d{6}Z(-\d+)?$/.test(n));
  const sync = names.filter((n) => /^sync-\d{8}T\d{6}Z(-\d+)?$/.test(n));
  await pruneGroup(v1, BACKUP_KEEP_MIGRATION, undefined, true);
  await pruneGroup(sync, BACKUP_KEEP_SYNC, BACKUP_SYNC_MAX_AGE_DAYS, false);
  return { deleted: deleted.sort() };
}
