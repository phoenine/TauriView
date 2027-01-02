const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { createLoader } = require("./helpers/load-ts-module.cjs");
const { createNodePort } = require("./helpers/node-port.cjs");

const loader = createLoader({
  mocks: {
    "../platform": { isTauri: false, platform: {}, readerHooks: {} },
    "../../platform": { isTauri: false, platform: {}, readerHooks: {} },
  },
});

const { DriveSyncEngine, classifyRemoteEntry, formatRemoteEpubFileName } = loader.load("src/shared/drive-sync/engine.ts");
const { createPortFoundationAdapter } = loader.load("src/shared/drive-sync/foundation-adapter.ts");
const { DriveSyncError, parseDriveIpcError } = loader.load("src/shared/drive-sync/types.ts");
const { ensureDevice } = loader.load("src/shared/sync/device.ts");

const DAY = 86_400_000;
const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * In-memory Mock Google Drive v3 Server supporting:
 * - Fixed 7-folder layout + startPageToken + changes.list delta log
 * - JSON upsert/read, EPUB resumable upload/download with SHA-256 verification
 * - Soft trash / untrash & external manual delete simulation
 * - Call counters and fault injection (auth_expired / quota_exceeded / disk_full)
 */
class MockDriveServer {
  constructor(clock) {
    this.clock = clock || { now: () => T0 };
    this.nextId = 1;
    this.nextChangeSeq = 1;
    this.files = new Map(); // id -> { meta, jsonText?, bytes? }
    this.changes = []; // [{ seq, fileId, removed, file }]
    this.layout = null;
    this.stats = {
      getStartPageTokenCalls: 0,
      listFilesCalls: 0,
      listChangesCalls: 0,
      upsertJsonCalls: 0,
      uploadEpubCalls: 0,
      downloadEpubCalls: 0,
      trashCalls: 0,
      untrashCalls: 0,
    };
    this.orderLog = [];
    this.faultNext = null; // { code, message }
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

  createOrUpdateFile({ fileId, name, parentId, appProperties, jsonText, bytes, sizeOverride, modifiedTimeOverride }) {
    const nowIso = modifiedTimeOverride || new Date(this.clock.now() + this.nextChangeSeq).toISOString();
    let rec = fileId ? this.files.get(fileId) : undefined;
    if (!rec) {
      const id = `file_${String(this.nextId++).padStart(4, "0")}`;
      const size = sizeOverride !== undefined ? sizeOverride : (bytes ? bytes.length : Buffer.byteLength(jsonText || "", "utf8"));
      const meta = {
        id,
        name,
        mimeType: bytes ? "application/epub+zip" : "application/json",
        parents: [parentId],
        trashed: false,
        version: "1",
        createdTime: nowIso,
        modifiedTime: nowIso,
        size: String(size),
        ...(bytes ? { sha256Checksum: sha256Hex(bytes) } : {}),
        appProperties: { ...(appProperties || {}) },
      };
      rec = { meta, jsonText, bytes };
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
      rec.bytes = bytes;
      rec.meta.size = String(sizeOverride !== undefined ? sizeOverride : bytes.length);
      rec.meta.sha256Checksum = sha256Hex(bytes);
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

  createTransport(accountId = "acct_mock_1", email = "reader@example.com") {
    let connected = false;
    const server = this;

    const checkFault = () => {
      if (server.faultNext) {
        const f = server.faultNext;
        server.faultNext = null;
        if (f.rawIpcError !== undefined) {
          // Simulates real Tauri `invoke()` rejection routed through `parseDriveIpcError`
          throw parseDriveIpcError(f.rawIpcError);
        }
        throw new DriveSyncError(f.code, f.message);
      }
    };

    return {
      async builtinClientInfo() {
        return { configured: true, defaultDeviceName: "Mock Desktop" };
      },
      async authStart() {
        connected = true;
        return { connected: true, accountId, email, displayName: "Mock Reader", quotaUsageBytes: 1024, quotaLimitBytes: 15e9 };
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
          throw new DriveSyncError("not_found", `mock file ${fileId} not found`);
        }
        return rec.jsonText;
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
        if (!rec) throw new DriveSyncError("not_found", "file not found");
        rec.meta.trashed = true;
        rec.meta.version = String(Number(rec.meta.version || "1") + 1);
        server.recordChange(fileId, false, rec.meta);
        return JSON.parse(JSON.stringify(rec.meta));
      },
      async untrashFile(fileId) {
        checkFault();
        server.stats.untrashCalls++;
        const rec = server.files.get(fileId);
        if (!rec) throw new DriveSyncError("not_found", "file not found");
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
        assert.equal(actualHash, fileHash, "upload SHA-256 mismatch");
        onProgress?.({ direction: "upload", fileHash, loadedBytes: bytes.length, totalBytes: bytes.length, sessionUri: `mock://upload/${fileHash}` });
        const meta = server.createOrUpdateFile({
          name: fileName,
          parentId: booksFolderId,
          // Strictly matches Rust transfer.rs & docs/google-drive-sync.md §3.2 (`tv_file_hash`)
          appProperties: { tv_type: "epub", tv_file_hash: fileHash, tv_schema: "2" },
          bytes,
        });
        return { file: meta, sha256: actualHash, size: bytes.length, remoteChecksumVerified: true };
      },
      async downloadEpub({ fileHash, driveFileId, tempPartPath, onProgress }) {
        checkFault();
        server.stats.downloadEpubCalls++;
        const rec = server.files.get(driveFileId);
        if (!rec || !rec.bytes) throw new DriveSyncError("not_found", "epub not found on mock drive");
        const actualHash = sha256Hex(rec.bytes);
        if (actualHash !== fileHash) throw new DriveSyncError("checksum_mismatch", "sha256 mismatch");
        fs.mkdirSync(path.dirname(tempPartPath), { recursive: true });
        fs.writeFileSync(tempPartPath, rec.bytes);
        onProgress?.({ direction: "download", fileHash, loadedBytes: rec.bytes.length, totalBytes: rec.bytes.length });
        return { tempPath: tempPartPath, sha256: actualHash, size: rec.bytes.length };
      },
      async cancelTransfers() {},
    };
  }
}

async function createMockDevice(server, clock, label) {
  const root = makeTempDir(`tv-drive-${label}-`);
  const port = createNodePort(root);
  const dev = await ensureDevice(port, clock.now());
  const adapter = createPortFoundationAdapter(port, { nowFn: () => clock.now() });
  const transport = server.createTransport();
  const engine = new DriveSyncEngine({
    port,
    adapter,
    transport,
    nowFn: () => clock.now(),
    disableTimers: true,
  });
  await engine.start();

  const writeOwnBook = async (bookId, epubBytes, opts = {}) => {
    const fileHash = sha256Hex(epubBytes);
    const epubAbs = path.join(root, "books", "files", `${fileHash}.epub`);
    fs.mkdirSync(path.dirname(epubAbs), { recursive: true });
    fs.writeFileSync(epubAbs, epubBytes);

    const shardPath = path.join(root, "books", "sync", "books", bookId, `${dev.deviceId}.json`);
    fs.mkdirSync(path.dirname(shardPath), { recursive: true });
    const now = clock.now();
    const shard = {
      schemaVersion: 2,
      kind: "device-book",
      bookId,
      deviceId: dev.deviceId,
      updatedAt: now,
      hlc: { wall: now, counter: opts.counter || 1 },
      meta: opts.meta || {},
      editions: [
        {
          fileHash,
          size: opts.sizeOverride || epubBytes.length,
          content: {
            scheme: "epub-text-v1",
            normalizerVersion: 1,
            spineCount: 1,
            chapters: [{ index: 0, href: "ch1.xhtml", textHash: opts.chapterHash || fileHash, charCount: 400 }],
            chapterSetDigest: opts.chapterSetDigest || fileHash,
            textDigest: opts.textDigest || fileHash,
            totalChars: 400,
            strong: true,
            computedAt: now,
          },
          hints: { title: opts.title || "Test Book", author: opts.author || "Author" },
          addedAt: now,
          addedBy: dev.deviceId,
        },
      ],
      annotations: opts.annotations || [],
      bookmarks: opts.bookmarks || [],
    };
    fs.writeFileSync(shardPath, JSON.stringify(shard, null, 2));
    adapter.notifyOwnMutation({ type: "authored_shard_written", ref: { kind: "book_shard", bookId, deviceId: dev.deviceId } });
    adapter.notifyOwnMutation({ type: "epub_installed", fileHash, bookId });
    return { fileHash, shardPath };
  };

  const writeOwnMetaDelete = async (bookId, deleted, counter = 5) => {
    const shardPath = path.join(root, "books", "sync", "books", bookId, `${dev.deviceId}.json`);
    fs.mkdirSync(path.dirname(shardPath), { recursive: true });
    const existing = fs.existsSync(shardPath)
      ? JSON.parse(fs.readFileSync(shardPath, "utf8"))
      : {
          schemaVersion: 2,
          kind: "device-book",
          bookId,
          deviceId: dev.deviceId,
          updatedAt: clock.now(),
          hlc: { wall: clock.now(), counter },
          meta: {},
          editions: [],
          annotations: [],
          bookmarks: [],
        };
    const now = clock.now();
    existing.updatedAt = now;
    existing.hlc = { wall: now, counter };
    existing.meta = existing.meta || {};
    existing.meta.deleted = { value: deleted, hlc: { wall: now, counter }, deviceId: dev.deviceId, updatedAt: now };
    fs.writeFileSync(shardPath, JSON.stringify(existing, null, 2));
    adapter.notifyOwnMutation({ type: "authored_shard_written", ref: { kind: "book_shard", bookId, deviceId: dev.deviceId } });
  };

  const writeOwnStats = async (days, counter = 2) => {
    const shardPath = path.join(root, "books", "sync", "stats", `${dev.deviceId}.json`);
    fs.mkdirSync(path.dirname(shardPath), { recursive: true });
    const now = clock.now();
    const shard = {
      schemaVersion: 2,
      kind: "device-stats",
      deviceId: dev.deviceId,
      updatedAt: now,
      hlc: { wall: now, counter },
      days,
    };
    fs.writeFileSync(shardPath, JSON.stringify(shard, null, 2));
    adapter.notifyOwnMutation({ type: "authored_shard_written", ref: { kind: "stats_shard", deviceId: dev.deviceId } });
  };

  const writeOwnLinks = async (links, counter = 3) => {
    const shardPath = path.join(root, "books", "sync", "links", `${dev.deviceId}.json`);
    fs.mkdirSync(path.dirname(shardPath), { recursive: true });
    const now = clock.now();
    const shard = {
      schemaVersion: 2,
      kind: "device-links",
      deviceId: dev.deviceId,
      updatedAt: now,
      hlc: { wall: now, counter },
      links,
    };
    fs.writeFileSync(shardPath, JSON.stringify(shard, null, 2));
    adapter.notifyOwnMutation({ type: "authored_shard_written", ref: { kind: "links_shard", deviceId: dev.deviceId } });
  };

  return { root, port, deviceId: dev.deviceId, adapter, engine, writeOwnBook, writeOwnMetaDelete, writeOwnStats, writeOwnLinks };
}

test("E2E: bootstrap order, bidirectional EPUB + stats sync, anti-loop no-writeback, and zero state/stats.json", async () => {
  const clock = { t: T0, now() { return this.t; } };
  const server = new MockDriveServer(clock);
  const devA = await createMockDevice(server, clock, "devA");
  const devB = await createMockDevice(server, clock, "devB");

  const bookId = "bk_" + "1".repeat(32);
  const epubBytes = Buffer.from("EPUB-CONTENT-BOOK-1-" + "x".repeat(4096));
  const { fileHash } = await devA.writeOwnBook(bookId, epubBytes, { title: "Sapiens" });
  await devA.writeOwnStats({ "2027-01-01": 600 });

  await devA.engine.connectGoogleDrive();

  // Verify bootstrap called getStartPageToken BEFORE listFiles
  const firstTokenIdx = server.orderLog.indexOf("getStartPageToken");
  const firstListIdx = server.orderLog.indexOf("listFiles");
  assert.ok(firstTokenIdx !== -1 && firstListIdx !== -1 && firstTokenIdx < firstListIdx);

  // Verify pre-sync backup was created before bootstrap merge
  const backupsA = await devA.engine.listPreSyncBackups();
  assert.equal(backupsA.length, 1);

  // Device B connects & bootstraps -> pulls A's shard & auto-downloads <=50MB EPUB
  await devB.engine.connectGoogleDrive();

  const bEpubPath = path.join(devB.root, "books", "files", `${fileHash}.epub`);
  assert.equal(fs.existsSync(bEpubPath), true);
  assert.deepEqual(fs.readFileSync(bEpubPath), epubBytes);

  // Verify B never wrote merged data back into B's own authored book shard
  const bOwnBookShard = path.join(devB.root, "books", "sync", "books", bookId, `${devB.deviceId}.json`);
  assert.equal(fs.existsSync(bOwnBookShard), false);

  // Anti-loop check: second sync on B must not perform any upsertJson or uploadEpub
  const upsertsBefore = server.stats.upsertJsonCalls;
  const uploadsBefore = server.stats.uploadEpubCalls;
  await devB.engine.syncNow({ reason: "anti_loop_check" });
  assert.equal(server.stats.upsertJsonCalls, upsertsBefore);
  assert.equal(server.stats.uploadEpubCalls, uploadsBefore);

  // Per-device bucketed reading stats merge without double counting or state/stats.json
  await devB.writeOwnStats({ "2027-01-01": 300, "2027-01-02": 120 });
  await devB.engine.syncNow({ reason: "push_b_stats" });
  await devA.engine.syncNow({ reason: "pull_b_stats" });

  const matA = await devA.adapter.rematerializeLocalLibrary();
  const matB = await devB.adapter.rematerializeLocalLibrary();
  assert.equal(matA.mergedStats.totalByDate["2027-01-01"], 900);
  assert.equal(matA.mergedStats.totalByDate["2027-01-02"], 120);
  assert.equal(matA.mergedStats.byDevice[devA.deviceId]["2027-01-01"], 600);
  assert.equal(matA.mergedStats.byDevice[devB.deviceId]["2027-01-01"], 300);
  assert.deepEqual(matB.mergedStats.totalByDate, matA.mergedStats.totalByDate);

  // Strictly forbid Drive creating state/stats.json
  assert.equal(fs.existsSync(path.join(devA.root, "state", "stats.json")), false);
  assert.equal(fs.existsSync(path.join(devB.root, "state", "stats.json")), false);
});

test("E2E: same bookId multi-edition + ManualWorkLink component sync + >50MB on-demand priority download", async () => {
  const clock = { t: T0, now() { return this.t; } };
  const server = new MockDriveServer(clock);
  const devA = await createMockDevice(server, clock, "multiA");
  const devB = await createMockDevice(server, clock, "multiB");

  // Same bookId, two different EPUB editions on A and B
  const book1 = "bk_" + "2".repeat(32);
  const book2 = "bk_" + "3".repeat(32);
  const digest1 = "d".repeat(64);
  const edA = Buffer.from("EDITION-A-CONTENT-" + "a".repeat(2048));
  const edB = Buffer.from("EDITION-B-CONTENT-" + "b".repeat(2048));
  const largeEpub = Buffer.from("LARGE-BOOK-CONTENT-" + "z".repeat(2048));

  const { fileHash: hashA } = await devA.writeOwnBook(book1, edA, { title: "Work One", chapterSetDigest: digest1, textDigest: digest1 });
  const { fileHash: hashB } = await devB.writeOwnBook(book1, edB, { title: "Work One", chapterSetDigest: digest1, textDigest: digest1 });
  // Large book (>50MB declared size) on A
  const { fileHash: hashLarge } = await devA.writeOwnBook(book2, largeEpub, {
    title: "Huge Atlas",
    sizeOverride: 60 * 1024 * 1024,
  });

  await devA.engine.connectGoogleDrive();
  // Patch mock file size for largeEpub to simulate 60 MB on Drive
  for (const rec of server.files.values()) {
    if (rec.meta.appProperties?.tv_file_hash === hashLarge) rec.meta.size = String(60 * 1024 * 1024);
  }

  await devB.engine.connectGoogleDrive();

  // 1. Multi-edition under same book1: B already has edB locally, so edA defaults to cloud_only (not auto-downloaded)
  const snapB = devB.engine.getSnapshot();
  assert.equal(snapB.editionStatuses[hashB], "synced");
  assert.equal(snapB.editionStatuses[hashA], "cloud_only");
  assert.equal(fs.existsSync(path.join(devB.root, "books", "files", `${hashA}.epub`)), false);

  // 2. Large book2 (>50MB): defaults to cloud_only, NOT auto-downloaded
  assert.equal(snapB.bookStatuses[book2], "cloud_only");
  assert.equal(fs.existsSync(path.join(devB.root, "books", "files", `${hashLarge}.epub`)), false);

  // 3. Priority click download fetches the >50MB book immediately
  await devB.engine.requestPriorityDownload(book2);
  assert.equal(fs.existsSync(path.join(devB.root, "books", "files", `${hashLarge}.epub`)), true);
  assert.equal(devB.engine.getSnapshot().bookStatuses[book2], "synced");

  // 4. ManualWorkLink sync merges book1 and book2 into one 2-member component on B
  await devA.writeOwnLinks([
    {
      kind: "confirmed-same-work",
      source: "hint-prompt",
      id: `link:${book1}:${book2}`,
      bookIdA: book1,
      bookIdB: book2,
      hlc: { wall: clock.now() + 1000, counter: 1 },
      deviceId: devA.deviceId,
      updatedAt: clock.now() + 1000,
    },
  ]);
  await devA.engine.syncNow({ reason: "push_links" });
  await devB.engine.syncNow({ reason: "pull_links" });

  const matB = await devB.adapter.rematerializeLocalLibrary();
  assert.equal(matB.components.length, 1);
  assert.deepEqual(matB.components[0].memberBookIds.sort(), [book1, book2].sort());
});

test("E2E: component-level 30d GC blocks unconfirmed device & in-flight restore stamp, then trashes EPUB only & supports untrash recovery", async () => {
  const clock = { t: T0, now() { return this.t; } };
  const server = new MockDriveServer(clock);
  const devA = await createMockDevice(server, clock, "gcA");
  const devB = await createMockDevice(server, clock, "gcB");

  const bookId = "bk_" + "4".repeat(32);
  const epubBytes = Buffer.from("GC-TEST-BOOK-" + "g".repeat(2048));
  const { fileHash } = await devA.writeOwnBook(bookId, epubBytes, { title: "Ephemeral" });

  await devA.engine.connectGoogleDrive();
  await devB.engine.connectGoogleDrive();

  const findEpubRec = () => [...server.files.values()].find((r) => r.meta.appProperties?.tv_file_hash === fileHash);
  assert.equal(findEpubRec().meta.trashed, false);

  // Device A globally deletes the book
  clock.t += 10_000;
  await devA.writeOwnMetaDelete(bookId, true, 10);
  await devA.engine.syncNow({ reason: "push_delete" });

  // Advance 31 days while Device B has NOT observed deletion yet; even if B writes stats (advancing B's HLC),
  // A must NOT trash because B has no exact observedDeletions confirmation.
  clock.t += 31 * DAY;
  await devB.writeOwnStats({ "2027-02-01": 100 }, 20);
  await devA.engine.syncNow({ reason: "gc_attempt_while_b_unconfirmed" });
  assert.equal(devA.engine.getSnapshot().state, "idle");
  assert.equal(findEpubRec().meta.trashed, false, "must NOT trash while Device B has not confirmed deletion");
  assert.equal(server.stats.trashCalls, 0);

  // Reset clock to day 29 so B observes & confirms deletion before the 30d grace window completes.
  clock.t = T0 + 29 * DAY;
  await devB.engine.syncNow({ reason: "b_observes_delete_at_day_29" });
  assert.equal(devB.engine.getSnapshot().state, "idle");
  assert.equal(server.stats.trashCalls, 0, "must NOT trash before 30d grace elapsed");

  // Advance past 30d AND simulate an IN-FLIGHT restore stamp landing on Drive AFTER A's listChanges pull,
  // right before A's Pre-Trash Fresh Remote Verification Gate queries Drive!
  clock.t = T0 + 31 * DAY + 10_000;
  const restoreWall = clock.now() + 5000;
  let injectedInFlightRestore = false;
  const origListFiles = server.files;
  void origListFiles;
  const origCreateOrUpdate = server.createOrUpdateFile.bind(server);
  const origListChangesA = devA.engine.transport.listChanges.bind(devA.engine.transport);
  devA.engine.transport.listChanges = async (pageToken) => {
    const res = await origListChangesA(pageToken);
    if (!injectedInFlightRestore) {
      injectedInFlightRestore = true;
      // Inject restore stamp AFTER listChanges returns, simulating an in-flight restore from B!
      origCreateOrUpdate({
        name: `${bookId}.${devB.deviceId}.json`,
        parentId: server.layout.bookShardsFolderId,
        appProperties: { tv_type: "book_shard", tv_book_id: bookId, tv_device: devB.deviceId, tv_schema: "2" },
        jsonText: JSON.stringify({
          schemaVersion: 2,
          kind: "device-book",
          bookId,
          deviceId: devB.deviceId,
          updatedAt: restoreWall,
          hlc: { wall: restoreWall, counter: 1 },
          meta: {
            deleted: {
              value: false,
              hlc: { wall: restoreWall, counter: 1 },
              deviceId: devB.deviceId,
              updatedAt: restoreWall,
            },
          },
          editions: [],
          annotations: [],
          bookmarks: [],
        }),
      });
    }
    return res;
  };
  await devA.engine.syncNow({ reason: "gc_blocked_by_inflight_restore_in_fresh_gate" });
  devA.engine.transport.listChanges = origListChangesA;
  assert.equal(devA.engine.getSnapshot().state, "idle");
  assert.equal(injectedInFlightRestore, true);
  assert.equal(findEpubRec().meta.trashed, false, "Pre-Trash Fresh Gate must catch in-flight restore stamp");
  assert.equal(server.stats.trashCalls, 0);
  // P2-4: verify the in-flight restore shard was actually persisted to books/sync/ during the Pre-Trash gate!
  const persistedRestoreOnA = path.join(devA.root, "books", "sync", "books", bookId, `${devB.deviceId}.json`);
  assert.equal(fs.existsSync(persistedRestoreOnA), true, "Pre-Trash gate must write fresh remote shard to disk before rematerializing");

  // Pull the restore stamp normally, then A deletes again cleanly with a newer HLC (> restoreWall).
  await devA.engine.syncNow({ reason: "a_pulls_restore" });
  clock.t = restoreWall + 60_000;
  await devA.writeOwnMetaDelete(bookId, true, 30);
  await devA.engine.syncNow({ reason: "push_clean_delete" });
  assert.equal(devA.engine.getSnapshot().state, "idle");
  await devB.engine.syncNow({ reason: "b_confirms_clean_delete" });
  assert.equal(devB.engine.getSnapshot().state, "idle");
  assert.equal(server.stats.trashCalls, 0);

  // P2-3: simulate remote Drive modifiedTime being 10 days later than local stamp -> at day 31 (only 21d since remoteDeletedAt), GC must still block!
  const remoteDeleteRec = [...server.files.values()].find(
    (r) => r.meta.appProperties?.tv_type === "book_shard" && r.meta.appProperties?.tv_device === devA.deviceId,
  );
  assert.ok(remoteDeleteRec);
  remoteDeleteRec.meta.modifiedTime = new Date(clock.now() + 10 * DAY).toISOString();

  clock.t += 31 * DAY;
  await devA.engine.syncNow({ reason: "gc_blocked_by_remote_deleted_at" });
  assert.equal(devA.engine.getSnapshot().state, "idle");
  assert.equal(findEpubRec().meta.trashed, false, "P2-3: remoteDeletedAt > deletedAt must extend 30d grace window");
  assert.equal(server.stats.trashCalls, 0);

  // Advance another 10 days (now 31d past remoteDeletedAt) -> GC trashes EPUB only!
  clock.t += 10 * DAY;
  await devA.engine.syncNow({ reason: "gc_should_trash_epub_only" });
  assert.equal(devA.engine.getSnapshot().state, "idle");
  assert.equal(findEpubRec().meta.trashed, true, "EPUB should be soft-trashed after 30d + all devices confirmed");
  assert.equal(server.stats.trashCalls, 1);

  // Verify ALL JSON shards (book_shard, stats_shard, etc.) remain untrashed!
  for (const rec of server.files.values()) {
    if (rec.meta.appProperties?.tv_type !== "epub") {
      assert.equal(rec.meta.trashed, false, `JSON shard ${rec.meta.name} must never be trashed`);
    }
  }

  // Reversible recovery: A restores component -> engine automatically calls untrashFile on EPUB!
  clock.t += 5000;
  await devA.writeOwnMetaDelete(bookId, false, 40);
  await devA.engine.syncNow({ reason: "restore_untrash_epub" });
  assert.equal(devA.engine.getSnapshot().state, "idle");
  assert.equal(findEpubRec().meta.trashed, false, "restoring component should untrash remote EPUB");
  assert.equal(server.stats.untrashCalls, 1);
});

test("E2E: external Drive delete protection, __drv_ conflict copy, schema_too_new, auth_expired, and backup rollback to paused_manual", async () => {
  const clock = { t: T0, now() { return this.t; } };
  const server = new MockDriveServer(clock);
  const devA = await createMockDevice(server, clock, "protA");

  const bookId = "bk_" + "5".repeat(32);
  const epubBytes = Buffer.from("PROTECTED-BOOK-" + "p".repeat(2048));
  const { fileHash, shardPath } = await devA.writeOwnBook(bookId, epubBytes, { title: "Protected" });

  await devA.engine.connectGoogleDrive();
  const epubRec = [...server.files.values()].find((r) => r.meta.appProperties?.tv_file_hash === fileHash);
  assert.ok(epubRec);

  // 1. External manual deletion on Google Drive must NOT delete local book or write local tombstone
  server.externalDeleteFile(epubRec.meta.id);
  await devA.engine.syncNow({ reason: "detect_external_delete" });

  const localShardAfter = JSON.parse(fs.readFileSync(shardPath, "utf8"));
  assert.equal(localShardAfter.meta?.deleted, undefined);
  assert.equal(fs.existsSync(path.join(devA.root, "books", "files", `${fileHash}.epub`)), true);
  assert.ok(devA.engine.getSnapshot().notices.some((n) => n.kind === "cloud_file_missing" && n.fileHash === fileHash));

  // Manual re-upload restores cloud file cleanly
  await devA.engine.reuploadMissingCloudEpub(fileHash);
  const reuploaded = [...server.files.values()].find((r) => r.meta.appProperties?.tv_file_hash === fileHash && !r.meta.trashed);
  assert.ok(reuploaded);

  // 2. Duplicate/external remote shard for our OWN deviceId writes __drv_<fileId8>.json without overwriting local authored shard
  const ownBefore = fs.readFileSync(shardPath, "utf8");
  const conflictRemote = server.createOrUpdateFile({
    name: `${bookId}.${devA.deviceId}.json`,
    parentId: server.layout.bookShardsFolderId,
    appProperties: { tv_type: "book_shard", tv_book_id: bookId, tv_device: devA.deviceId, tv_schema: "2" },
    jsonText: JSON.stringify({
      schemaVersion: 2,
      kind: "device-book",
      bookId,
      deviceId: devA.deviceId,
      updatedAt: clock.now() + 9999,
      hlc: { wall: clock.now() + 9999, counter: 1 },
      meta: {},
      editions: [],
      annotations: [],
      bookmarks: [],
    }),
  });
  await devA.engine.syncNow({ reason: "pull_own_conflict_copy" });
  assert.equal(fs.readFileSync(shardPath, "utf8"), ownBefore, "own authored shard must not be overwritten");
  const conflictLocalPath = path.join(
    devA.root,
    "books",
    "sync",
    "books",
    bookId,
    `${devA.deviceId}__drv_${conflictRemote.id.slice(0, 8)}.json`,
  );
  assert.equal(fs.existsSync(conflictLocalPath), true);

  // 3. schemaVersion > 2 triggers schema_too_new without corrupting local state
  const futureDev = "dev_99999999-9999-4999-8999-999999999999";
  server.createOrUpdateFile({
    name: `${futureDev}.json`,
    parentId: server.layout.statsFolderId,
    appProperties: { tv_type: "stats_shard", tv_device: futureDev, tv_schema: "3" },
    jsonText: JSON.stringify({ schemaVersion: 3, kind: "device-stats", deviceId: futureDev, updatedAt: clock.now(), hlc: { wall: clock.now(), counter: 1 }, days: {} }),
  });
  await devA.engine.syncNow({ reason: "pull_future_schema" });
  assert.equal(devA.engine.getSnapshot().state, "error");
  assert.ok(devA.engine.getSnapshot().notices.some((n) => n.kind === "schema_too_new"));

  // 4. auth_expired via real Rust IPC JSON string transitions cleanly without touching local files
  server.faultNext = {
    rawIpcError: JSON.stringify({ code: "auth_expired", message: "Invalid Credentials", status: 401, reason: null }),
  };
  await devA.engine.syncNow({ reason: "auth_expired_fault" });
  assert.equal(devA.engine.getSnapshot().state, "auth_expired");
  assert.equal(devA.engine.getSnapshot().lastError?.code, "auth_expired");
  assert.equal(fs.existsSync(path.join(devA.root, "books", "files", `${fileHash}.epub`)), true);

  // 5. Rollback to pre-sync backup switches sync to paused_manual
  const backups = await devA.engine.listPreSyncBackups();
  assert.ok(backups.length >= 1);
  await devA.engine.rollbackToBackup(backups[0].backupId);
  assert.equal(devA.engine.getSnapshot().state, "paused_manual");
  assert.equal(devA.engine.getConfig().pausedManual, true);
});

test("IPC error contract: parseDriveIpcError decodes Rust to_ipc_string() JSON & drives P2-5/auth/quota/disk states", async () => {
  // 1. Direct contract assertions on exact Rust `DriveApiError::to_ipc_string()` JSON payloads
  const cursorParsed = parseDriveIpcError(
    '{"code":"invalid_page_token","message":"Invalid Value","status":400,"reason":"invalid"}',
  );
  assert.equal(cursorParsed.code, "invalid_page_token");
  assert.equal(cursorParsed.message, "Invalid Value");
  assert.equal(cursorParsed.status, 400);
  assert.equal(cursorParsed.reason, "invalid");

  const wrappedError = parseDriveIpcError(
    new Error('Error: {"code":"quota_exceeded","message":"Storage quota exceeded","status":403,"reason":"storageQuotaExceeded"}'),
  );
  assert.equal(wrappedError.code, "quota_exceeded");
  assert.equal(wrappedError.message, "Storage quota exceeded");
  assert.equal(wrappedError.status, 403);
  assert.equal(wrappedError.reason, "storageQuotaExceeded");

  const rateLimited = parseDriveIpcError({
    code: "rate_limited",
    message: "Too many requests",
    status: 429,
    retryAfterSec: 45,
  });
  assert.equal(rateLimited.code, "rate_limited");
  assert.equal(rateLimited.retryAfterSec, 45);

  const legacyPrefix = parseDriveIpcError("disk_full:本机空间不足");
  assert.equal(legacyPrefix.code, "disk_full");
  assert.equal(legacyPrefix.message, "本机空间不足");

  const unknownErr = parseDriveIpcError("plain unstructured failure");
  assert.equal(unknownErr.code, "unknown_error");

  // 2. End-to-end state transitions driven by raw Rust JSON strings via parseDriveIpcError
  const clock = { t: T0, now() { return this.t; } };
  const server = new MockDriveServer(clock);
  const devA = await createMockDevice(server, clock, "ipcA");
  await devA.engine.connectGoogleDrive();

  // quota_exceeded via Rust JSON
  server.faultNext = {
    rawIpcError: '{"code":"quota_exceeded","message":"Storage quota exceeded","status":403,"reason":"storageQuotaExceeded"}',
  };
  await devA.engine.syncNow({ reason: "ipc_quota_exceeded" });
  assert.equal(devA.engine.getSnapshot().state, "quota_exceeded");
  assert.equal(devA.engine.getSnapshot().lastError?.code, "quota_exceeded");

  // disk_full via Rust JSON
  server.faultNext = {
    rawIpcError: '{"code":"disk_full","message":"本机磁盘剩余空间不足","status":null,"reason":null}',
  };
  await devA.engine.syncNow({ reason: "ipc_disk_full" });
  assert.equal(devA.engine.getSnapshot().state, "disk_full");
  assert.equal(devA.engine.getSnapshot().lastError?.code, "disk_full");

  // auth_expired via Rust JSON
  server.faultNext = {
    rawIpcError: '{"code":"auth_expired","message":"Invalid Credentials","status":401,"reason":null}',
  };
  await devA.engine.syncNow({ reason: "ipc_auth_expired" });
  assert.equal(devA.engine.getSnapshot().state, "auth_expired");
  assert.equal(devA.engine.getSnapshot().lastError?.code, "auth_expired");
});

test("P0-1 contract + P2-5 real JSON IPC cursor rebuild + P3-4 duplicate EPUB trash + P3-5 unchanged shard skip", async () => {
  const clock = { t: T0, now() { return this.t; } };
  const server = new MockDriveServer(clock);
  const layout = server.ensureLayout();

  // P0-1 contract check: exact Rust transfer.rs appProperties (`tv_file_hash`) + 12-char filename
  const hash64 = "f".repeat(64);
  const rustLikeEpub = {
    fileId: "file_rust_1",
    name: formatRemoteEpubFileName("Dune", hash64),
    parentId: layout.booksFolderId,
    appProperties: { tv_type: "epub", tv_file_hash: hash64, tv_schema: "2" },
  };
  assert.ok(rustLikeEpub.name.endsWith(`__${hash64.slice(0, 12)}.epub`));
  assert.deepEqual(classifyRemoteEntry(rustLikeEpub, layout), { kind: "epub", fileHash: hash64 });
  // Without tv_file_hash, 12-char filename alone must NOT be misclassified
  assert.equal(
    classifyRemoteEntry({ fileId: "file_no_prop", name: rustLikeEpub.name, parentId: layout.booksFolderId, appProperties: { tv_type: "epub" } }, layout),
    null,
  );

  // Full E2E: P2-5 corrupt changes.list cursor triggers automatic full index rebuild & pulls missed remote data
  const devA = await createMockDevice(server, clock, "curA");
  const devB = await createMockDevice(server, clock, "curB");
  const bookId = "bk_" + "8".repeat(32);
  const epubBytes = Buffer.from("REBUILD-EPUB-" + "r".repeat(2048));
  const { fileHash } = await devA.writeOwnBook(bookId, epubBytes, { title: "Rebuild Book" });

  await devA.engine.connectGoogleDrive();
  await devB.engine.connectGoogleDrive();

  // P3-4: create a duplicate non-primary EPUB with the same tv_file_hash on Drive -> next sync trashes duplicate only
  const dupMeta = server.createOrUpdateFile({
    name: formatRemoteEpubFileName("Rebuild Book", fileHash),
    parentId: layout.booksFolderId,
    appProperties: { tv_type: "epub", tv_file_hash: fileHash, tv_schema: "2" },
    bytes: epubBytes,
  });

  // Also add a new stats shard from A that B must still recover after cursor corruption!
  await devA.writeOwnStats({ "2027-03-01": 450 }, 15);
  await devA.engine.syncNow({ reason: "a_pushes_stats_before_b_cursor_corrupt" });

  // Inject exact Rust `to_ipc_string()` JSON for invalid_page_token with "Invalid Value" (NO "pageToken" substring!)
  // and verify `fullIndexValid` drops to false during rebuild before returning to true.
  const tokenCallsBefore = server.stats.getStartPageTokenCalls;
  const listFilesBefore = server.stats.listFilesCalls;
  let observedFullIndexFalseDuringRebuild = false;
  const origGetStartTokenB = devB.engine.transport.getStartPageToken.bind(devB.engine.transport);
  devB.engine.transport.getStartPageToken = async () => {
    const persisted = JSON.parse(fs.readFileSync(path.join(devB.root, "state", "drive-sync", "state.json"), "utf8"));
    if (persisted.fullIndexValid === false) observedFullIndexFalseDuringRebuild = true;
    return origGetStartTokenB();
  };
  server.faultNext = {
    rawIpcError: '{"code":"invalid_page_token","message":"Invalid Value","status":400,"reason":"invalid"}',
  };
  await devB.engine.syncNow({ reason: "b_recovers_corrupt_cursor" });
  devB.engine.transport.getStartPageToken = origGetStartTokenB;

  assert.equal(devB.engine.getSnapshot().state, "idle");
  assert.equal(observedFullIndexFalseDuringRebuild, true, "P2-5: fullIndexValid must be persisted false before rebuilding");
  assert.ok(server.stats.getStartPageTokenCalls > tokenCallsBefore, "P2-5: must fetch fresh startPageToken");
  assert.ok(server.stats.listFilesCalls > listFilesBefore, "P2-5: must rebuild index via full files.list");
  const finalStateB = JSON.parse(fs.readFileSync(path.join(devB.root, "state", "drive-sync", "state.json"), "utf8"));
  assert.equal(finalStateB.fullIndexValid, true, "P2-5: fullIndexValid returns to true after rebuild");
  // Verify B recovered A's stats during full rebuild
  const matB = await devB.adapter.rematerializeLocalLibrary();
  assert.equal(matB.mergedStats.totalByDate["2027-03-01"], 450);
  // Verify P3-4 trashed the duplicate EPUB while preserving the primary copy
  assert.equal(server.files.get(dupMeta.id).meta.trashed, true);
  const activeEpubs = [...server.files.values()].filter((r) => r.meta.appProperties?.tv_file_hash === fileHash && !r.meta.trashed);
  assert.equal(activeEpubs.length, 1);

  // Verify state persisted at canonical path state/drive-sync/state.json (P3-2)
  assert.equal(fs.existsSync(path.join(devB.root, "state", "drive-sync", "state.json")), true);

  // P3-5: re-enqueuing an unchanged authored shard skips redundant upsertJson
  const upsertsBeforeSkip = server.stats.upsertJsonCalls;
  devA.adapter.notifyOwnMutation({ type: "authored_shard_written", ref: { kind: "stats_shard", deviceId: devA.deviceId } });
  await devA.engine.syncNow({ reason: "unchanged_shard_should_skip" });
  assert.equal(server.stats.upsertJsonCalls, upsertsBeforeSkip, "P3-5: unchanged shard SHA-256 must skip upsertJson");
});
