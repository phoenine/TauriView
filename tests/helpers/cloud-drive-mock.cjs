/**
 * In-memory mock Google Drive v3 server for cloud on-demand / eviction / cover sync tests.
 * Supports fixed layout (incl. data/covers), JSON/EPUB/cover transfers, live getFile,
 * faults, soft trash, and abortable slow downloads.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

let driveErrorCtor = null;
let parseIpcErrorFn = null;
function setMockDriveErrors(types = {}) {
  driveErrorCtor = types.DriveSyncError || null;
  parseIpcErrorFn = types.parseDriveIpcError || null;
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

class MockCloudDriveServer {
  constructor(clock) {
    this.clock = clock || { now: () => 1_800_000_000_000 };
    this.nextId = 1;
    this.nextChangeSeq = 1;
    this.files = new Map();
    this.changes = [];
    this.layout = null;
    this.stats = {
      getStartPageTokenCalls: 0,
      listFilesCalls: 0,
      listChangesCalls: 0,
      upsertJsonCalls: 0,
      uploadEpubCalls: 0,
      downloadEpubCalls: 0,
      uploadCoverCalls: 0,
      downloadCoverCalls: 0,
      getFileCalls: 0,
      trashCalls: 0,
      untrashCalls: 0,
    };
    this.orderLog = [];
    this.faultNext = null;
    this.downloadFaultNext = null;
    this.slowDownload = null;
    this.metered = false;
    this.beforeTrashHook = null;
  }

  ensureLayout() {
    if (!this.layout) {
      this.layout = {
        rootFolderId: "fld_root",
        booksFolderId: "fld_books",
        dataFolderId: "fld_data",
        devicesFolderId: "fld_devices",
        linksFolderId: "fld_links",
        statsFolderId: "fld_stats",
        bookShardsFolderId: "fld_book_shards",
        coversFolderId: "fld_covers",
      };
    }
    return { ...this.layout };
  }

  recordChange(fileId, removed, meta) {
    const seq = this.nextChangeSeq++;
    this.changes.push({
      seq,
      fileId,
      removed,
      file: meta ? JSON.parse(JSON.stringify(meta)) : undefined,
    });
  }

  createOrUpdateFile({
    fileId,
    name,
    parentId,
    appProperties,
    jsonText,
    bytes,
    mimeType,
    sizeOverride,
    modifiedTimeOverride,
  }) {
    const nowIso = modifiedTimeOverride || new Date(this.clock.now() + this.nextChangeSeq).toISOString();
    const effectiveMime = mimeType || (bytes ? "application/epub+zip" : "application/json");
    let rec = fileId ? this.files.get(fileId) : undefined;
    if (!rec) {
      const id = `file_${String(this.nextId++).padStart(4, "0")}`;
      const size = sizeOverride !== undefined
        ? sizeOverride
        : bytes
          ? bytes.length
          : Buffer.byteLength(jsonText || "", "utf8");
      const meta = {
        id,
        name,
        mimeType: effectiveMime,
        parents: [parentId],
        trashed: false,
        version: "1",
        createdTime: nowIso,
        modifiedTime: nowIso,
        size: String(size),
        ...(bytes ? { sha256Checksum: sha256Hex(bytes) } : {}),
        appProperties: { ...(appProperties || {}) },
      };
      rec = { meta, jsonText, bytes: bytes ? Buffer.from(bytes) : undefined };
      this.files.set(id, rec);
      this.recordChange(id, false, meta);
      return JSON.parse(JSON.stringify(meta));
    }
    const nextVer = String(Number(rec.meta.version || "1") + 1);
    rec.meta.version = nextVer;
    rec.meta.modifiedTime = nowIso;
    if (jsonText !== undefined) {
      rec.jsonText = jsonText;
      rec.meta.size = String(Buffer.byteLength(jsonText, "utf8"));
    }
    if (bytes !== undefined) {
      rec.bytes = Buffer.from(bytes);
      rec.meta.size = String(sizeOverride !== undefined ? sizeOverride : bytes.length);
      rec.meta.sha256Checksum = sha256Hex(bytes);
      rec.meta.mimeType = effectiveMime;
    }
    this.recordChange(rec.meta.id, false, rec.meta);
    return JSON.parse(JSON.stringify(rec.meta));
  }

  externalDeleteFile(fileId) {
    const rec = this.files.get(fileId);
    if (!rec) return;
    rec.meta.trashed = true;
    rec.meta.version = String(Number(rec.meta.version || "1") + 1);
    this.recordChange(fileId, true, undefined);
    this.files.delete(fileId);
  }

  findFile(predicate) {
    for (const rec of this.files.values()) {
      if (predicate(rec)) return rec;
    }
    return undefined;
  }

  createTransport(accountId = "acct_mock_1", email = "reader@example.com") {
    let connected = false;
    const server = this;
    const checkFault = () => {
      if (server.faultNext) {
        const f = server.faultNext;
        server.faultNext = null;
        if (f.rawIpcError !== undefined) {
          if (parseIpcErrorFn) throw parseIpcErrorFn(f.rawIpcError);
          throw new Error(f.rawIpcError);
        }
        throw wrapError(f.code, f.message);
      }
    };
    const wrapError = (code, message) => {
      if (driveErrorCtor) return new driveErrorCtor(code, message);
      const err = new Error(message);
      err.code = code;
      return err;
    };
    return {
      async builtinClientInfo() {
        return { configured: true, defaultDeviceName: "Mock Desktop" };
      },
      async authStart() {
        connected = true;
        return {
          connected: true,
          accountId,
          email,
          displayName: "Mock Reader",
          quotaUsageBytes: 1024,
          quotaLimitBytes: 15e9,
        };
      },
      async authCancel() {},
      async authStatus() {
        checkFault();
        return connected
          ? { connected: true, accountId, email, displayName: "Mock Reader" }
          : { connected: false };
      },
      async authSignOut() {
        connected = false;
      },
      async ensureLayout() {
        checkFault();
        return server.ensureLayout();
      },
      async getStartPageToken() {
        checkFault();
        server.stats.getStartPageTokenCalls++;
        server.orderLog.push("getStartPageToken");
        return String(server.nextChangeSeq);
      },
      async listChanges(pageToken) {
        checkFault();
        server.stats.listChangesCalls++;
        const fromSeq = Number(pageToken) || 1;
        const slice = server.changes.filter((c) => c.seq >= fromSeq);
        return {
          changes: slice.map((c) => ({ fileId: c.fileId, removed: c.removed, file: c.file })),
          newStartPageToken: String(server.nextChangeSeq),
        };
      },
      async listFiles(query) {
        checkFault();
        server.stats.listFilesCalls++;
        server.orderLog.push("listFiles");
        const m = /'([^']+)' in parents/.exec(query);
        const parentId = m ? m[1] : null;
        const wantUntrashed = query.includes("trashed = false");
        const out = [];
        for (const rec of server.files.values()) {
          if (parentId && !(rec.meta.parents || []).includes(parentId)) continue;
          if (wantUntrashed && rec.meta.trashed) continue;
          out.push(JSON.parse(JSON.stringify(rec.meta)));
        }
        return out;
      },
      async readJson(fileId) {
        checkFault();
        const rec = server.files.get(fileId);
        if (!rec || rec.jsonText === undefined) {
          throw wrapError("not_found", `mock file ${fileId} not found`);
        }
        return rec.jsonText;
      },
      async getFile(fileId) {
        checkFault();
        server.stats.getFileCalls++;
        const rec = server.files.get(fileId);
        if (!rec) throw wrapError("not_found", `mock file ${fileId} not found`);
        return JSON.parse(JSON.stringify(rec.meta));
      },
      async upsertJson({ fileId, name, parentId, appProperties, jsonText }) {
        checkFault();
        server.stats.upsertJsonCalls++;
        return server.createOrUpdateFile({ fileId, name, parentId, appProperties, jsonText });
      },
      async trashFile(fileId) {
        checkFault();
        if (server.beforeTrashHook) await server.beforeTrashHook(fileId);
        server.stats.trashCalls++;
        const rec = server.files.get(fileId);
        if (!rec) throw wrapError("not_found", "file not found");
        rec.meta.trashed = true;
        rec.meta.version = String(Number(rec.meta.version || "1") + 1);
        server.recordChange(fileId, false, rec.meta);
        return JSON.parse(JSON.stringify(rec.meta));
      },
      async untrashFile(fileId) {
        checkFault();
        server.stats.untrashCalls++;
        const rec = server.files.get(fileId);
        if (!rec) throw wrapError("not_found", "file not found");
        rec.meta.trashed = false;
        rec.meta.version = String(Number(rec.meta.version || "1") + 1);
        server.recordChange(fileId, false, rec.meta);
        return JSON.parse(JSON.stringify(rec.meta));
      },
      async uploadEpub({ fileHash, localPath, fileName, booksFolderId, onProgress }) {
        checkFault();
        server.stats.uploadEpubCalls++;
        const bytes = fs.readFileSync(localPath);
        const actualHash = sha256Hex(bytes);
        if (actualHash !== fileHash) throw wrapError("checksum_mismatch", "upload SHA-256 mismatch");
        onProgress?.({
          direction: "upload",
          fileHash,
          loadedBytes: bytes.length,
          totalBytes: bytes.length,
          sessionUri: `mock://upload/${fileHash}`,
        });
        const meta = server.createOrUpdateFile({
          name: fileName,
          parentId: booksFolderId,
          appProperties: { tv_type: "epub", tv_file_hash: fileHash, tv_schema: "2" },
          bytes,
          mimeType: "application/epub+zip",
        });
        return { file: meta, sha256: actualHash, size: bytes.length, remoteChecksumVerified: true };
      },
      async downloadEpub({ fileHash, driveFileId, tempPartPath, onProgress }) {
        checkFault();
        server.stats.downloadEpubCalls++;
        if (server.downloadFaultNext) {
          const fault = server.downloadFaultNext;
          server.downloadFaultNext = null;
          fs.mkdirSync(path.dirname(tempPartPath), { recursive: true });
          if (fault.writePart !== false) fs.writeFileSync(tempPartPath, Buffer.from("PARTIAL"));
          throw wrapError(fault.code || "checksum_mismatch", fault.message || "download failed");
        }
        if (server.slowDownload) {
          const slow = server.slowDownload;
          onProgress?.({ direction: "download", fileHash, loadedBytes: 10, totalBytes: 100 });
          if (slow.started) slow.started.resolve();
          await slow.promise;
          if (slow.cancelled) throw wrapError("cancelled", "已取消下载");
        }
        const rec = server.files.get(driveFileId);
        if (!rec || !rec.bytes) throw wrapError("not_found", "epub not found on mock drive");
        const actualHash = sha256Hex(rec.bytes);
        if (actualHash !== fileHash) throw wrapError("checksum_mismatch", "sha256 mismatch");
        fs.mkdirSync(path.dirname(tempPartPath), { recursive: true });
        fs.writeFileSync(tempPartPath, rec.bytes);
        onProgress?.({
          direction: "download",
          fileHash,
          loadedBytes: rec.bytes.length,
          totalBytes: rec.bytes.length,
        });
        return { tempPath: tempPartPath, sha256: actualHash, size: rec.bytes.length };
      },
      async uploadCover({ fileHash, localPath, fileName, coversFolderId }) {
        checkFault();
        server.stats.uploadCoverCalls++;
        const bytes = fs.readFileSync(localPath);
        const meta = server.createOrUpdateFile({
          name: fileName,
          parentId: coversFolderId,
          appProperties: { tv_type: "cover", tv_file_hash: fileHash, tv_schema: "2" },
          bytes,
          mimeType: "image/webp",
        });
        return meta;
      },
      async downloadCover({ fileHash, driveFileId, tempPath }) {
        checkFault();
        server.stats.downloadCoverCalls++;
        const rec = server.files.get(driveFileId);
        if (!rec || !rec.bytes) throw wrapError("not_found", "cover not found on mock drive");
        if (rec.meta.appProperties?.tv_file_hash !== fileHash) {
          throw wrapError("checksum_mismatch", "cover hash mismatch");
        }
        fs.mkdirSync(path.dirname(tempPath), { recursive: true });
        fs.writeFileSync(tempPath, rec.bytes);
        return { tempPath, size: rec.bytes.length };
      },
      async isMeteredNetwork() {
        return server.metered;
      },
      async cancelTransfers() {
        if (server.slowDownload) {
          server.slowDownload.cancelled = true;
          server.slowDownload.resolve();
        }
      },
    };
  }
}

module.exports = { MockCloudDriveServer, setMockDriveErrors, sha256Hex };
