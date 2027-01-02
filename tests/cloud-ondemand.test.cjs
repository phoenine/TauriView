const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { createLoader } = require("./helpers/load-ts-module.cjs");
const { createNodePort } = require("./helpers/node-port.cjs");
const { MockCloudDriveServer, setMockDriveErrors, sha256Hex } = require("./helpers/cloud-drive-mock.cjs");

const loader = createLoader({
  mocks: {
    "../platform": { isTauri: false, platform: {}, readerHooks: {} },
    "../../platform": { isTauri: false, platform: {}, readerHooks: {} },
  },
});

const eviction = loader.load("src/shared/drive-sync/eviction.ts");
const { DriveSyncEngine } = loader.load("src/shared/drive-sync/engine.ts");
const { createPortFoundationAdapter } = loader.load("src/shared/drive-sync/foundation-adapter.ts");
const types = loader.load("src/shared/drive-sync/types.ts");
const { ensureDevice } = loader.load("src/shared/sync/device.ts");
setMockDriveErrors({ DriveSyncError: types.DriveSyncError, parseDriveIpcError: types.parseDriveIpcError });

const DAY = 86_400_000;
const HOUR = 3_600_000;
const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}
function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const policyOn = {
  autoOffloadEnabled: true,
  keepReadingDays: 14,
  keepReadingCount: 3,
  donePolicy: "after_sync",
  unstartedPolicy: "after_24h",
};
const baseBook = (overrides = {}) => ({
  bookId: "bk_" + "1".repeat(32),
  canonicalBookId: "bk_" + "1".repeat(32),
  title: "Test Book",
  kind: "epub",
  syncable: true,
  availability: "local",
  isLocal: true,
  fileHash: "a".repeat(64),
  size: 1000,
  pinnedLocal: false,
  addedAt: T0 - 5 * DAY,
  percent: 0,
  ...overrides,
});
const validSync = {
  connected: true,
  enabled: true,
  pausedManual: false,
  globalState: "idle",
  fullIndexValid: true,
  cloudMissing: false,
  outboxPending: false,
  remoteEntry: {
    fileId: "file_1",
    trashed: false,
    sha256Checksum: "a".repeat(64),
    size: 1000,
  },
};
function evalCtx(overrides = {}) {
  return {
    now: T0,
    settings: { ...policyOn, autoOffloadEnabled: false },
    heroBookId: undefined,
    topRecentReadingIds: [],
    openReaderBookId: undefined,
    ...overrides,
  };
}

/* ================= Pure safety gate & retention policy ================= */

test("safety gates hard-block PDF/unsynced/sync-unhealthy/outbox/cloud-missing/checksum/size/reader-open", () => {
  const book = baseBook({ percent: 0.5, addedAt: T0 - 5 * DAY });
  // PDF / non-syncable hard lock (never evicted)
  let ev = eviction.evaluateEvictionEligibility(baseBook({ kind: "pdf", syncable: false, percent: 1 }), validSync, evalCtx());
  assert.equal(ev.manualEligible, false);
  assert.equal(ev.autoEligible, false);
  assert.equal(ev.reasonCode, "pdf_hard_lock");
  ev = eviction.evaluateEvictionEligibility(baseBook({ syncable: false }), validSync, evalCtx());
  assert.equal(ev.reasonCode, "not_syncable");
  // Sync health gates
  for (const [patch, code] of [
    [{ connected: false }, "not_connected"],
    [{ enabled: false }, "sync_disabled"],
    [{ pausedManual: true }, "sync_paused"],
    [{ globalState: "auth_expired" }, "sync_auth_expired"],
    [{ globalState: "paused_offline" }, "sync_offline"],
    [{ globalState: "syncing" }, "sync_in_progress"],
    [{ globalState: "error" }, "sync_error"],
    [{ globalState: "quota_exceeded" }, "sync_error"],
    [{ globalState: "disk_full" }, "sync_error"],
    [{ fullIndexValid: false }, "full_index_invalid"],
    [{ outboxPending: true }, "outbox_pending"],
    [{ cloudMissing: true }, "cloud_missing"],
    [{ remoteEntry: undefined }, "remote_missing"],
    [{ remoteEntry: { ...validSync.remoteEntry, trashed: true } }, "remote_missing"],
    [{ remoteEntry: { ...validSync.remoteEntry, sha256Checksum: "b".repeat(64) } }, "remote_hash_mismatch"],
    [{ remoteEntry: { ...validSync.remoteEntry, sha256Checksum: undefined } }, "remote_checksum_unavailable"],
    [{ remoteEntry: { ...validSync.remoteEntry, size: 2000 } }, "remote_size_mismatch"],
  ]) {
    ev = eviction.evaluateEvictionEligibility(book, { ...validSync, ...patch }, evalCtx());
    assert.equal(ev.manualEligible, false, `${code}: manual must be false`);
    assert.equal(ev.autoEligible, false, `${code}: auto must be false`);
    assert.equal(ev.reasonCode, code);
  }
  // Missing cached checksum can still attempt live verification manually but never auto.
  ev = eviction.evaluateEvictionEligibility(
    book,
    { ...validSync, remoteEntry: { ...validSync.remoteEntry, sha256Checksum: undefined } },
    evalCtx(),
  );
  assert.equal(ev.canAttemptLiveManual, true);
  // Reader-open book requires closing first
  ev = eviction.evaluateEvictionEligibility(book, validSync, evalCtx({ openReaderBookId: book.bookId }));
  assert.equal(ev.manualEligible, false);
  assert.equal(ev.reasonCode, "reader_open");
  // Retention eligibility is independent of the auto-offload switch (manual cleanup works with auto off)
  ev = eviction.evaluateEvictionEligibility(book, validSync, evalCtx({ topRecentReadingIds: [book.bookId] }));
  assert.equal(ev.manualEligible, true);
  assert.equal(ev.autoEligible, false);
  assert.equal(ev.reasonCode, "recent_keep_count");
  ev = eviction.evaluateEvictionEligibility(book, validSync, evalCtx());
  assert.equal(ev.manualEligible, true);
  assert.equal(ev.autoEligible, true);
  assert.equal(ev.reasonCode, "eligible");
});

test("retention policy protects pinned/hero/recent/top-N/cooldown/policies and auto-evicts eligible books", () => {
  const ctxOn = (overrides = {}) => evalCtx({ settings: policyOn, ...overrides });
  const book = baseBook({ percent: 1, addedAt: T0 - 5 * DAY, downloadedAt: T0 - 5 * DAY });
  // Done book eligible after cooldown
  let ev = eviction.evaluateEvictionEligibility(book, validSync, ctxOn());
  assert.equal(ev.autoEligible, true);
  assert.equal(ev.manualEligible, true);
  // Done keep_local / 7d grace
  ev = eviction.evaluateEvictionEligibility(book, validSync, ctxOn({ settings: { ...policyOn, donePolicy: "keep_local" } }));
  assert.equal(ev.autoEligible, false);
  assert.equal(ev.reasonCode, "done_keep_local");
  ev = eviction.evaluateEvictionEligibility(
    baseBook({ percent: 1, addedAt: T0 - 30 * DAY, lastReadAt: T0 - 2 * DAY }),
    validSync,
    ctxOn({ settings: { ...policyOn, donePolicy: "after_7d" } }),
  );
  assert.equal(ev.autoEligible, false);
  assert.equal(ev.reasonCode, "done_grace");
  // Pinned local / hero book protected automatically but manual allowed
  ev = eviction.evaluateEvictionEligibility(baseBook({ percent: 1, addedAt: T0 - 5 * DAY, pinnedLocal: true }), validSync, ctxOn());
  assert.equal(ev.autoEligible, false);
  assert.equal(ev.reasonCode, "pinned_local");
  assert.equal(ev.manualEligible, true);
  ev = eviction.evaluateEvictionEligibility(book, validSync, ctxOn({ heroBookId: book.bookId }));
  assert.equal(ev.autoEligible, false);
  assert.equal(ev.reasonCode, "hero_book");
  assert.equal(ev.manualEligible, true);
  // 24h cooldown after import/download
  ev = eviction.evaluateEvictionEligibility(baseBook({ percent: 1, addedAt: T0 - 3 * HOUR }), validSync, ctxOn());
  assert.equal(ev.autoEligible, false);
  assert.equal(ev.reasonCode, "cooldown_24h");
  ev = eviction.evaluateEvictionEligibility(
    baseBook({ percent: 1, addedAt: T0 - 30 * DAY, downloadedAt: T0 - 2 * HOUR }),
    validSync,
    ctxOn(),
  );
  assert.equal(ev.reasonCode, "cooldown_24h");
  // Active reading within keepReadingDays protected
  ev = eviction.evaluateEvictionEligibility(
    baseBook({ percent: 0.4, addedAt: T0 - 30 * DAY, lastReadAt: T0 - 3 * DAY }),
    validSync,
    ctxOn(),
  );
  assert.equal(ev.autoEligible, false);
  assert.equal(ev.reasonCode, "recent_reading");
  // Old reading outside keepDays but within top-N protected
  const oldReading = baseBook({ bookId: "bk_old", canonicalBookId: "bk_old", percent: 0.4, addedAt: T0 - 60 * DAY, lastReadAt: T0 - 20 * DAY });
  ev = eviction.evaluateEvictionEligibility(oldReading, validSync, ctxOn({ topRecentReadingIds: ["bk_old"] }));
  assert.equal(ev.autoEligible, false);
  assert.equal(ev.reasonCode, "recent_keep_count");
  // Old reading outside keepDays and outside top-N auto-eligible
  ev = eviction.evaluateEvictionEligibility(oldReading, validSync, ctxOn({ topRecentReadingIds: ["bk_other"] }));
  assert.equal(ev.autoEligible, true);
  // Unstarted policies
  const unstarted = baseBook({ percent: 0, addedAt: T0 - 30 * DAY });
  ev = eviction.evaluateEvictionEligibility(unstarted, validSync, ctxOn());
  assert.equal(ev.autoEligible, true);
  ev = eviction.evaluateEvictionEligibility(unstarted, validSync, ctxOn({ settings: { ...policyOn, unstartedPolicy: "keep_local" } }));
  assert.equal(ev.autoEligible, false);
  assert.equal(ev.reasonCode, "unstarted_keep_local");
  ev = eviction.evaluateEvictionEligibility(
    baseBook({ percent: 0, addedAt: T0 - 2 * DAY }),
    validSync,
    ctxOn({ settings: { ...policyOn, unstartedPolicy: "after_7d" } }),
  );
  assert.equal(ev.reasonCode, "unstarted_grace");
  ev = eviction.evaluateEvictionEligibility(baseBook({ percent: 0, addedAt: T0 - 30 * DAY }), validSync, ctxOn({ settings: { ...policyOn, unstartedPolicy: "after_7d" } }));
  assert.equal(ev.autoEligible, true);
  // top-N helper only considers reading books sorted by lastReadAt
  const books = [
    baseBook({ bookId: "r1", canonicalBookId: "r1", percent: 0.5, lastReadAt: T0 - 100 }),
    baseBook({ bookId: "r2", canonicalBookId: "r2", percent: 0.5, lastReadAt: T0 - 50 }),
    baseBook({ bookId: "r3", canonicalBookId: "r3", percent: 0.5, lastReadAt: T0 - 10 }),
    baseBook({ bookId: "d1", canonicalBookId: "d1", percent: 1, lastReadAt: T0 }),
  ];
  assert.deepEqual(eviction.computeTopRecentReadingIds(books, 2), ["r3", "r2"]);
  assert.equal(eviction.computeHeroBookId(books), "r3");
  assert.equal(eviction.computeHeroBookId([baseBook({ percent: 1, lastReadAt: T0 })]), undefined);
  // Space summary still exposes manually evictable books while auto optimization is OFF (default).
  const summaryOff = eviction.summarizeSpaceOptimization({
    books: [baseBook({ percent: 1, addedAt: T0 - 5 * DAY })],
    syncForBook: () => validSync,
    context: evalCtx({ settings: { ...policyOn, autoOffloadEnabled: false } }),
  });
  assert.equal(summaryOff.evictable.length, 1);
  assert.equal(summaryOff.evictableBytes, 1000);
});

test("auto-download policy mapping and first-connect guide visibility helper", () => {
  assert.deepEqual(eviction.applyAutoDownloadPolicy("on_demand"), { autoDownloadPolicy: "on_demand", autoDownloadMaxMb: 0 });
  assert.equal(eviction.applyAutoDownloadPolicy("up_to_50mb").autoDownloadMaxMb, 50);
  assert.equal(eviction.applyAutoDownloadPolicy("all").autoDownloadMaxMb, 2048);
  const snap = {
    state: "idle",
    auth: { connected: true },
    lastSyncedAt: T0,
    pendingOutboxCount: 0,
    bookStatuses: {},
    editionStatuses: {},
    notices: [],
  };
  const cfg = { enabled: true, pausedManual: false, autoOffloadEnabled: false, autoOffloadGuideDismissed: false };
  assert.equal(eviction.shouldShowAutoOffloadGuide(snap, cfg), true);
  assert.equal(eviction.shouldShowAutoOffloadGuide(snap, { ...cfg, autoOffloadGuideDismissed: true }), false);
  assert.equal(eviction.shouldShowAutoOffloadGuide(snap, { ...cfg, autoOffloadEnabled: true }), false);
  assert.equal(eviction.shouldShowAutoOffloadGuide({ ...snap, lastSyncedAt: undefined }, cfg), false);
  assert.equal(eviction.shouldShowAutoOffloadGuide({ ...snap, auth: { connected: false } }, cfg), false);
  assert.equal(eviction.formatBytesCompact(1024 * 1024), "1.0 MB");
});

/* ================= Storage eviction (app storage.ts) ================= */

function makeStorageEnv() {
  const root = tempDir("tv-evict-store-");
  const loaderS = createLoader({ mocks: { "../platform": { isTauri: false, platform: {}, readerHooks: {} } } });
  const syncText = loaderS.load("src/shared/sync/text.ts");
  const syncIdentity = loaderS.load("src/shared/sync/identity.ts");
  const storage = loaderS.load("src/shared/storage.ts");
  const port = createNodePort(root);
  let clock = 1_800_000_000_000;
  let titleCounter = 0;
  const identityFor = (src) => {
    const bytes = fs.readFileSync(src);
    const fileHash = sha256(bytes);
    const idx = ++titleCounter;
    const textKey = `tv:chapter-text:v1\ncloud-${idx}`;
    const chapters = [{ index: 0, href: "c1.xhtml", textHash: syncText.sha256HexSync(textKey), charCount: 400 }];
    const content = {
      scheme: "epub-text-v1",
      normalizerVersion: 1,
      spineCount: 1,
      chapters,
      chapterSetDigest: syncText.sha256HexSync(`tv:chapter-set:v1\ncloud-${idx}`),
      textDigest: syncText.sha256HexSync(`tv:text:v1\ncloud-${idx}`),
      totalChars: 400,
      strong: true,
      computedAt: 0,
    };
    return {
      bookId: syncIdentity.bookIdFromIdentity(fileHash, content),
      fileHash,
      size: bytes.length,
      content,
      hints: { title: `Cloud Book ${idx}`, author: "Author" },
    };
  };
  port.inspectEpub = async (src) => identityFor(src);
  port.installEpub = async (src, destBooksRoot) => {
    const identity = identityFor(src);
    const target = path.join(destBooksRoot, "files", `${identity.fileHash}.epub`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (!fs.existsSync(target)) fs.copyFileSync(src, target);
    return identity;
  };
  port.verifyEdition = async (p, expected) => {
    if (!fs.existsSync(p)) return { ok: false, size: 0, sha256: "" };
    const bytes = fs.readFileSync(p);
    const h = sha256(bytes);
    return { ok: h === expected, size: bytes.length, sha256: h };
  };
  storage.__setStoragePortForTests(port);
  storage.__setStorageClockForTests(() => clock);
  const importBook = async (name = "cloud.epub") => {
    const src = path.join(root, "incoming", name);
    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.writeFileSync(src, `INCOMING:${name}:${clock++}`);
    const preview = await storage.previewEpubImportFromPath(src);
    const result = await storage.commitEpubImport(preview, { originalPath: src });
    return { src, preview, result };
  };
  const syncSnapshot = () => {
    const base = path.join(root, "books", "sync");
    const out = {};
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir).sort()) {
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        if (st.isDirectory()) walk(p);
        else out[path.relative(base, p)] = fs.readFileSync(p).toString("base64");
      }
    };
    walk(base);
    return out;
  };
  return { root, port, storage, importBook, syncSnapshot, advance: (ms) => { clock += ms; } };
}

test("storage eviction deletes only the EPUB body and preserves cover/cache/sync shards/annotations/bookmarks/progress/stats", async () => {
  const env = makeStorageEnv();
  try {
    const { storage, root, port } = env;
    await storage.initStorage();
    const { result, preview } = await env.importBook("preserve.epub");
    const bookId = result.canonicalBookId;
    const meta = storage.listBooks()[0];
    const fileHash = meta.activeEditionHash;
    const coverBytes = new Uint8Array([1, 2, 3, 4, 5]);
    await storage.putCover(bookId, coverBytes);
    await storage.setProgress(bookId, "epubcfi(/6/2!/4/2/1:0)", 0.42);
    await storage.saveOwnReadingStats({ "2027-01-05": 300 });
    const chapter = meta.content.chapters[0];
    const anchor = {
      quote: "Hello world",
      quoteNorm: "hello world",
      quoteHash: previewFileHash(preview.identity.fileHash, chapter.textHash),
      chapterHash: chapter.textHash,
      chapterIndexHint: 0,
      chapterHrefHint: "c1.xhtml",
      chapterTitle: "Chapter 1",
      position: { offset: 0, occurrence: 0, charLength: 11 },
      normalizerVersion: 1,
      originFileHash: fileHash,
      originCfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:11)",
      originPercent: 0.42,
    };
    // Use the sync anchor helper's quoteHash (fallback to any valid hash is not allowed by storage validation)
    const syncIdentity = createLoader().load("src/shared/sync/identity.ts");
    anchor.quoteHash = syncIdentity.quoteFingerprint(anchor.quote).quoteHash;
    anchor.quoteNorm = syncIdentity.quoteFingerprint(anchor.quote).quoteNorm;
    const ann = await storage.createAnnotation(bookId, { anchor, color: "1", note: "keep this note" });
    const bm = await storage.addBookmark(bookId, anchor);
    assert.equal((await storage.loadAnnotations(bookId)).length, 1);
    assert.equal((await storage.loadBookmarks(bookId)).length, 1);

    const shardBefore = env.syncSnapshot();
    const statsBefore = await storage.loadReadingStats();
    const progressBefore = storage.getProgress(bookId);
    const coverPath = path.join(root, "state", "covers", `${bookId}.cover`);
    assert.deepEqual(new Uint8Array(fs.readFileSync(coverPath)), coverBytes);
    const epubPath = path.join(root, "books", "files", `${fileHash}.epub`);
    assert.equal(fs.existsSync(epubPath), true);

    const res = await storage.evictLocalEditionFile({
      bookId,
      evictedBy: "manual",
      verifiedRemote: { sha256: fileHash, size: meta.size, verifiedAt: 123456, fileId: "file_x" },
    });
    assert.equal(res.fileHash, fileHash);
    assert.ok(res.freedBytes > 0);
    assert.equal(fs.existsSync(epubPath), false, "only the EPUB body file must be removed");
    assert.deepEqual(new Uint8Array(fs.readFileSync(coverPath)), coverBytes, "cover bytes must be unchanged");
    assert.deepEqual(env.syncSnapshot(), shardBefore, "books/sync/** must remain byte-for-byte unchanged");
    assert.equal(storage.listBooks().length, 1, "shelf card must remain visible");
    const afterMeta = storage.listBooks()[0];
    assert.equal(afterMeta.localAvailability, "cloud-only");
    assert.equal(afterMeta.evictedBy, "manual");
    assert.ok(afterMeta.evictedAt > 0);
    const lib = JSON.parse(fs.readFileSync(path.join(root, "state", "library.v2.json"), "utf8"));
    const lb = lib.books[bookId];
    assert.equal(lb.hiddenOnThisDevice, undefined, "eviction must not hide the book");
    assert.equal(lb.editions[fileHash].availability, "evicted");
    assert.equal(lb.editions[fileHash].evictedBy, "manual");
    assert.equal(lb.editions[fileHash].localPath, undefined);
    assert.equal(lb.editions[fileHash].remote.verifiedSha256, fileHash);
    assert.equal(lb.editions[fileHash].remote.verifiedSize, meta.size);
    assert.deepEqual(await storage.loadAnnotations(bookId).then((l) => l.map((x) => x.note)), ["keep this note"]);
    assert.equal((await storage.loadBookmarks(bookId)).length, 1);
    assert.deepEqual(storage.getProgress(bookId), progressBefore);
    assert.deepEqual(await storage.loadReadingStats(), statsBefore);
    assert.ok(await port.exists(coverPath));
    // Pinned local is cleared on manual eviction
    const id2 = (await env.importBook("pinned.epub")).result.canonicalBookId;
    await storage.putCover(id2, coverBytes);
    await storage.setEditionPinnedLocal(id2, true);
    assert.equal(storage.listBooks().find((b) => b.id === id2).pinnedLocal, true);
    await storage.evictLocalEditionFile({ bookId: id2, evictedBy: "manual" });
    assert.equal(storage.listBooks().find((b) => b.id === id2).pinnedLocal, false);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

function previewFileHash() {
  return "0".repeat(64);
}

test("storage eviction extracts cover first if missing, refuses without cover, rolls back on delete failure, PDF hard lock", async () => {
  const env = makeStorageEnv();
  try {
    const { storage, root, port } = env;
    await storage.initStorage();
    // Missing cover -> extractor creates cover before delete
    const a = await env.importBook("cover-a.epub");
    const metaA = storage.listBooks().find((b) => b.id === a.result.canonicalBookId);
    const coverBytes = new Uint8Array([7, 7, 7, 7]);
    storage.registerCoverExtractor(async (bytes) => {
      assert.ok(bytes.byteLength > 0);
      return coverBytes;
    });
    await storage.evictLocalEditionFile({ bookId: a.result.canonicalBookId, evictedBy: "auto" });
    const savedCover = path.join(root, "state", "covers", `${metaA.id}.cover`);
    assert.deepEqual(new Uint8Array(fs.readFileSync(savedCover)), coverBytes);
    assert.equal(fs.existsSync(path.join(root, "books", "files", `${metaA.activeEditionHash}.epub`)), false);

    // Missing cover + extractor returns nothing -> refuse and keep EPUB
    const b = await env.importBook("cover-b.epub");
    const metaB = storage.listBooks().find((x) => x.id === b.result.canonicalBookId);
    storage.registerCoverExtractor(async () => undefined);
    await assert.rejects(
      storage.evictLocalEditionFile({ bookId: metaB.id, evictedBy: "manual" }),
      (err) => err.code === "cover_missing",
    );
    const epubB = path.join(root, "books", "files", `${metaB.activeEditionHash}.epub`);
    assert.equal(fs.existsSync(epubB), true);
    assert.equal(storage.listBooks().find((x) => x.id === metaB.id).localAvailability, "local");
    storage.registerCoverExtractor(null);

    // Delete failure -> rollback local state, never report success
    await storage.putCover(metaB.id, coverBytes);
    const origRemove = port.remove.bind(port);
    port.remove = async (p) => {
      if (String(p).includes("/books/files/")) throw new Error("file locked by another process");
      return origRemove(p);
    };
    await assert.rejects(
      storage.evictLocalEditionFile({ bookId: metaB.id, evictedBy: "manual" }),
      (err) => err.code === "delete_failed",
    );
    port.remove = origRemove;
    assert.equal(fs.existsSync(epubB), true);
    const afterB = storage.listBooks().find((x) => x.id === metaB.id);
    assert.equal(afterB.localAvailability, "local");
    const lib = JSON.parse(fs.readFileSync(path.join(root, "state", "library.v2.json"), "utf8"));
    assert.equal(lib.books[metaB.id].editions[metaB.activeEditionHash].availability, "local");

    // PDF hard lock (never evicted, manual or auto)
    const pdfMeta = await storage.importLegacyLocalBook({
      kind: "pdf",
      title: "My PDF",
      author: "A",
      bytes: new TextEncoder().encode("%PDF-1.4 data"),
    });
    await assert.rejects(
      storage.evictLocalEditionFile({ bookId: pdfMeta.id, evictedBy: "manual" }),
      (err) => err.code === "pdf_hard_lock",
    );
    const pdfInfo = (await storage.listEvictionBooks()).find((x) => x.bookId === pdfMeta.id);
    assert.equal(pdfInfo.kind, "pdf");
    assert.equal(pdfInfo.syncable, false);
    assert.equal(storage.listBooks().find((x) => x.id === pdfMeta.id).localAvailability, "local");
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

/* ================= Engine E2E sync/eviction/cover tests ================= */

async function createCloudDevice(server, clock, label) {
  const root = tempDir(`tv-cloud-${label}-`);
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
    const fileHash = sha256(epubBytes);
    const epubAbs = path.join(root, "books", "files", `${fileHash}.epub`);
    fs.mkdirSync(path.dirname(epubAbs), { recursive: true });
    fs.writeFileSync(epubAbs, epubBytes);
    const now = clock.now();
    const shardPath = path.join(root, "books", "sync", "books", bookId, `${dev.deviceId}.json`);
    fs.mkdirSync(path.dirname(shardPath), { recursive: true });
    const chapters = [{ index: 0, href: "c1.xhtml", textHash: opts.chapterHash || fileHash, charCount: 400 }];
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
            chapters,
            chapterSetDigest: opts.chapterSetDigest || fileHash,
            textDigest: opts.textDigest || fileHash,
            totalChars: 400,
            strong: true,
            computedAt: now,
          },
          hints: { title: opts.title || "Test Book", author: opts.author || "Author" },
          addedAt: opts.addedAt ?? now,
          addedBy: dev.deviceId,
        },
      ],
      annotations: opts.annotations || [],
      bookmarks: opts.bookmarks || [],
    };
    fs.writeFileSync(shardPath, JSON.stringify(shard, null, 2));
    adapter.notifyOwnMutation({ type: "authored_shard_written", ref: { kind: "book_shard", bookId, deviceId: dev.deviceId } });
    adapter.notifyOwnMutation({ type: "epub_installed", fileHash, bookId });
    await new Promise((r) => setTimeout(r, 4));
    return { fileHash, epubAbs, shardPath };
  };

  const writeProgress = async (bookId, percent, opts = {}) => {
    const now = clock.now();
    const dir = path.join(root, "books", "sync", "books", bookId);
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, `progress.${dev.deviceId}.json`);
    const shard = {
      schemaVersion: 2,
      kind: "device-progress",
      bookId,
      deviceId: dev.deviceId,
      updatedAt: now,
      hlc: { wall: now, counter: opts.counter || 2 },
      progress: {
        deviceId: dev.deviceId,
        hlc: { wall: now, counter: opts.counter || 2 },
        at: opts.at ?? now,
        loc: opts.loc || "epubcfi(/6/2!/4/2/1:0)",
        percent,
        editionFileHash: opts.fileHash,
        updatedAt: now,
      },
    };
    fs.writeFileSync(p, JSON.stringify(shard, null, 2));
    adapter.notifyOwnMutation({ type: "authored_shard_written", ref: { kind: "progress_shard", bookId, deviceId: dev.deviceId } });
    await new Promise((r) => setTimeout(r, 4));
  };

  const writeCover = async (bookId, bytes) => {
    const dir = path.join(root, "state", "covers");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${bookId}.cover`), bytes);
    fs.writeFileSync(path.join(dir, `${bookId}.thumb.webp`), bytes);
  };

  const readLocalLibrary = () =>
    JSON.parse(fs.readFileSync(path.join(root, "state", "library.v2.json"), "utf8"));
  const syncSnapshot = () => {
    const base = path.join(root, "books", "sync");
    const out = {};
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir).sort()) {
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        if (st.isDirectory()) walk(p);
        else out[path.relative(base, p)] = fs.readFileSync(p).toString("base64");
      }
    };
    walk(base);
    return out;
  };
  return {
    root,
    port,
    deviceId: dev.deviceId,
    adapter,
    engine,
    transport,
    writeOwnBook,
    writeProgress,
    writeCover,
    readLocalLibrary,
    syncSnapshot,
  };
}

test("E2E manual eviction: live remote SHA-256 gate blocks missing/mismatched/trashed remote and preserves data on success", async () => {
  const clock = { t: T0, now() { return this.t; } };
  const server = new MockCloudDriveServer(clock);
  const makeReadyBook = async (label, title) => {
    const dev = await createCloudDevice(server, clock, label);
    const bookId = "bk_" + crypto.createHash("md5").update(label).digest("hex");
    const bytes = Buffer.from(`EPUB-BODY-${label}-` + "x".repeat(2048));
    const book = await dev.writeOwnBook(bookId, bytes, { title });
    const cover = Buffer.from(`WEBP-${label}`);
    await dev.writeCover(bookId, cover);
    await dev.writeProgress(bookId, 1, { fileHash: book.fileHash });
    await dev.engine.connectGoogleDrive();
    return { dev, bookId, book, cover };
  };

  // 1. Success path: sync shards/outbox untouched, cover retained, book stays visible
  const success = await makeReadyBook("ok", "Preserve Me");
  const epubRec = server.findFile((r) => r.meta.appProperties?.tv_file_hash === success.book.fileHash && r.meta.appProperties?.tv_type === "epub");
  assert.ok(epubRec, "EPUB uploaded to Drive");
  const coverRec = server.findFile((r) => r.meta.appProperties?.tv_file_hash === success.book.fileHash && r.meta.appProperties?.tv_type === "cover");
  assert.ok(coverRec, "WebP cover uploaded to Drive data/covers");
  assert.equal(coverRec.meta.parents[0], server.layout.coversFolderId);
  assert.deepEqual(coverRec.bytes, success.cover);

  const sharsBefore = success.dev.syncSnapshot();
  const outboxPath = path.join(success.dev.root, "state", "drive-sync", "outbox.json");
  const outboxBefore = fs.existsSync(outboxPath) ? fs.readFileSync(outboxPath, "utf8") : "";
  const res = await success.dev.engine.evictLocalEdition(success.bookId);
  assert.equal(res.ok, true, res.reason || "");
  assert.equal(fs.existsSync(success.book.epubAbs), false);
  assert.deepEqual(success.dev.syncSnapshot(), sharsBefore, "sync shards zero-byte diff");
  const outboxAfter = fs.existsSync(outboxPath) ? fs.readFileSync(outboxPath, "utf8") : "";
  assert.equal(outboxAfter, outboxBefore, "eviction must not enqueue outbox items");
  assert.equal(success.dev.readLocalLibrary().books[success.bookId].hiddenOnThisDevice, undefined);
  const coverPath = path.join(success.dev.root, "state", "covers", `${success.bookId}.cover`);
  assert.deepEqual(fs.readFileSync(coverPath), success.cover);
  const snap = success.dev.engine.getSnapshot();
  assert.equal(snap.bookStatuses[success.bookId], "cloud_only");
  assert.equal(snap.editionStatuses[success.book.fileHash], "cloud_only");
  assert.equal(snap.lastEviction.source, "manual");
  assert.equal(snap.lastEviction.count, 1);
  assert.equal(snap.lastEviction.freedBytes > 0, true);
  assert.ok(server.stats.getFileCalls >= 1, "must live-verify via files.get before deleting");
  assert.equal(success.dev.readLocalLibrary().books[success.bookId].editions[success.book.fileHash].evictedBy, "manual");

  // 2. Remote trashed after cache (external delete) -> live recheck blocks & records cloud_missing
  const missing = await makeReadyBook("missing", "Missing Cloud");
  const missingEpub = server.findFile((r) => r.meta.appProperties?.tv_file_hash === missing.book.fileHash && r.meta.appProperties?.tv_type === "epub");
  server.externalDeleteFile(missingEpub.meta.id);
  const rMissing = await missing.dev.engine.evictLocalEdition(missing.bookId);
  assert.equal(rMissing.ok, false);
  assert.equal(rMissing.reasonCode, "cloud_missing");
  assert.equal(fs.existsSync(missing.book.epubAbs), true);
  assert.ok(missing.dev.engine.getSnapshot().notices.some((n) => n.kind === "cloud_file_missing" && n.fileHash === missing.book.fileHash));
  assert.equal(missing.dev.readLocalLibrary().books[missing.bookId].editions[missing.book.fileHash].availability, "local");

  // 3. Remote trashed=true (present in index but trashed) -> block
  const trashed = await makeReadyBook("trashed", "Trashed Cloud");
  const trashedEpub = server.findFile((r) => r.meta.appProperties?.tv_file_hash === trashed.book.fileHash && r.meta.appProperties?.tv_type === "epub");
  trashedEpub.meta.trashed = true;
  const rTrashed = await trashed.dev.engine.evictLocalEdition(trashed.bookId);
  assert.equal(rTrashed.ok, false);
  assert.equal(rTrashed.reasonCode, "cloud_missing");
  assert.equal(fs.existsSync(trashed.book.epubAbs), true);

  // 4. SHA-256 mismatch on Drive -> block
  const hashBad = await makeReadyBook("hashbad", "Hash Mismatch");
  const hashBadEpub = server.findFile((r) => r.meta.appProperties?.tv_file_hash === hashBad.book.fileHash && r.meta.appProperties?.tv_type === "epub");
  hashBadEpub.meta.sha256Checksum = "0".repeat(64);
  const rHash = await hashBad.dev.engine.evictLocalEdition(hashBad.bookId);
  assert.equal(rHash.ok, false);
  assert.equal(rHash.reasonCode, "remote_hash_mismatch");
  assert.equal(fs.existsSync(hashBad.book.epubAbs), true);

  // 5. Remote checksum missing -> block (hard gate)
  const noSum = await makeReadyBook("nosum", "No Checksum");
  const noSumEpub = server.findFile((r) => r.meta.appProperties?.tv_file_hash === noSum.book.fileHash && r.meta.appProperties?.tv_type === "epub");
  delete noSumEpub.meta.sha256Checksum;
  const rNoSum = await noSum.dev.engine.evictLocalEdition(noSum.bookId);
  assert.equal(rNoSum.ok, false);
  assert.equal(rNoSum.reasonCode, "remote_checksum_unavailable");
  assert.equal(fs.existsSync(noSum.book.epubAbs), true);

  // 6. Remote size mismatch -> block
  const sizeBad = await makeReadyBook("sizebad", "Size Mismatch");
  const sizeBadEpub = server.findFile((r) => r.meta.appProperties?.tv_file_hash === sizeBad.book.fileHash && r.meta.appProperties?.tv_type === "epub");
  sizeBadEpub.meta.size = String(Number(sizeBadEpub.meta.size) + 99);
  const rSize = await sizeBad.dev.engine.evictLocalEdition(sizeBad.bookId);
  assert.equal(rSize.ok, false);
  assert.equal(rSize.reasonCode, "remote_size_mismatch");
  assert.equal(fs.existsSync(sizeBad.book.epubAbs), true);
});

test("E2E auto eviction: cooldown, anti-ping-pong across 3 syncs, manual eviction never auto-redownloaded, on-demand download clears eviction", async () => {
  const clock = { t: T0, now() { return this.t; } };
  const server = new MockCloudDriveServer(clock);
  const dev = await createCloudDevice(server, clock, "auto");
  const bookId = "bk_" + "a".repeat(32);
  const epubBytes = Buffer.from("AUTO-EVICT-BOOK-" + "x".repeat(1200));
  const book = await dev.writeOwnBook(bookId, epubBytes, { title: "Auto Book" });
  const cover = Buffer.from("AUTO-COVER");
  await dev.writeCover(bookId, cover);
  await dev.writeProgress(bookId, 1, { fileHash: book.fileHash });
  await dev.engine.connectGoogleDrive();
  await dev.engine.updateConfig({
    autoOffloadEnabled: true,
    autoDownloadPolicy: "up_to_50mb",
    autoDownloadMaxMb: 50,
    keepReadingDays: 14,
    keepReadingCount: 3,
    donePolicy: "after_sync",
    unstartedPolicy: "after_24h",
  });

  // Within 24h cooldown -> auto eviction must NOT release.
  clock.t += 12 * HOUR;
  await dev.engine.syncNow({ reason: "cooldown_check" });
  assert.equal(fs.existsSync(book.epubAbs), true, "24h cooldown must protect newly imported/downloaded books");

  // Past 24h cooldown, done book auto-evicted during sync pass.
  clock.t += 13 * HOUR;
  await dev.engine.syncNow({ reason: "auto_evict" });
  assert.equal(fs.existsSync(book.epubAbs), false, "done synced book should auto-evict after cooldown");
  let snap = dev.engine.getSnapshot();
  assert.equal(snap.lastEviction.source, "auto");
  assert.equal(snap.lastEviction.count, 1);
  assert.equal(snap.bookStatuses[bookId], "cloud_only");

  // Anti-ping-pong: even with 50MB auto-download policy, evicted book stays cloud_only across 3 syncs.
  const downloadsBefore = server.stats.downloadEpubCalls;
  for (let i = 0; i < 3; i++) {
    await dev.engine.syncNow({ reason: `anti_ping_pong_${i}` });
  }
  assert.equal(server.stats.downloadEpubCalls, downloadsBefore, "evicted edition must never be auto-downloaded again");
  assert.equal(fs.existsSync(book.epubAbs), false);
  assert.equal(dev.engine.getSnapshot().bookStatuses[bookId], "cloud_only");

  // Explicit on-demand download restores local file and clears eviction markers.
  await dev.engine.requestPriorityDownload(bookId);
  assert.equal(fs.existsSync(book.epubAbs), true);
  const libAfterDownload = dev.readLocalLibrary();
  const edAfterDownload = libAfterDownload.books[bookId].editions[book.fileHash];
  assert.equal(edAfterDownload.availability, "local");
  assert.equal(edAfterDownload.evictedAt, undefined);
  assert.equal(edAfterDownload.evictedBy, undefined);
  assert.ok(edAfterDownload.downloadedAt > 0);
  // 24h cooldown after download prevents immediate auto re-eviction.
  clock.t += 1 * HOUR;
  await dev.engine.syncNow({ reason: "post_download_cooldown" });
  assert.equal(fs.existsSync(book.epubAbs), true);

  // Manual eviction with auto optimization OFF + 50MB auto-download must also never ping-pong.
  const dev2 = await createCloudDevice(server, clock, "manualping");
  const book2 = "bk_" + "b".repeat(32);
  const bytes2 = Buffer.from("MANUAL-PING-" + "y".repeat(1200));
  const b2 = await dev2.writeOwnBook(book2, bytes2, { title: "Manual Ping" });
  await dev2.writeCover(book2, Buffer.from("MANUAL-COVER"));
  await dev2.engine.connectGoogleDrive();
  await dev2.engine.updateConfig({ autoOffloadEnabled: false, autoDownloadPolicy: "up_to_50mb", autoDownloadMaxMb: 50 });
  const evRes = await dev2.engine.evictLocalEdition(book2);
  assert.equal(evRes.ok, true, evRes.reason || "");
  assert.equal(fs.existsSync(b2.epubAbs), false);
  const dlBefore2 = server.stats.downloadEpubCalls;
  for (let i = 0; i < 3; i++) await dev2.engine.syncNow({ reason: `manual_ping_${i}` });
  assert.equal(server.stats.downloadEpubCalls, dlBefore2, "manual eviction must not be auto-downloaded again");
  assert.equal(fs.existsSync(b2.epubAbs), false);
  assert.equal(dev2.engine.getSnapshot().bookStatuses[book2], "cloud_only");
});

test("E2E auto eviction never releases the book currently open in the reader", async () => {
  const clock = { t: T0, now() { return this.t; } };
  const server = new MockCloudDriveServer(clock);
  const dev = await createCloudDevice(server, clock, "readeropen");
  const bookId = "bk_" + "d".repeat(32);
  const bytes = Buffer.from("OPEN-READER-BOOK-" + "r".repeat(1200));
  const book = await dev.writeOwnBook(bookId, bytes, { title: "Currently Open" });
  await dev.writeCover(bookId, Buffer.from("OPEN-COVER"));
  await dev.writeProgress(bookId, 1, { fileHash: book.fileHash });
  await dev.engine.connectGoogleDrive();
  await dev.engine.updateConfig({
    autoOffloadEnabled: true,
    autoDownloadPolicy: "on_demand",
    autoDownloadMaxMb: 0,
    donePolicy: "after_sync",
  });
  clock.t += 25 * HOUR;
  dev.engine.setOpenReaderBookId(bookId);
  await dev.engine.syncNow({ reason: "open_reader_protected" });
  assert.equal(fs.existsSync(book.epubAbs), true, "open reader book must be protected from auto eviction");
  const manualBlocked = await dev.engine.evictLocalEdition(bookId);
  assert.equal(manualBlocked.ok, false);
  assert.equal(manualBlocked.reasonCode, "reader_open");
  assert.equal(fs.existsSync(book.epubAbs), true);
  // Closing the book makes it eligible again.
  dev.engine.setOpenReaderBookId(null);
  const manualOk = await dev.engine.evictLocalEdition(bookId);
  assert.equal(manualOk.ok, true, manualOk.reason || "");
  assert.equal(fs.existsSync(book.epubAbs), false);
});

test("E2E cover sync, on-demand download failure retry/cancel, and metered-network auto-download preference", async () => {
  const clock = { t: T0, now() { return this.t; } };
  const server = new MockCloudDriveServer(clock);
  const devA = await createCloudDevice(server, clock, "coverA");
  const bookId = "bk_" + "c".repeat(32);
  const epubBytes = Buffer.from("COVER-SYNC-BOOK-" + "z".repeat(1200));
  const book = await devA.writeOwnBook(bookId, epubBytes, {
    title: "Cover Sync",
    annotations: [
      {
        id: "ann-1",
        anchor: {
          quote: "Offline quote",
          quoteNorm: "offline quote",
          quoteHash: "1".repeat(64),
          chapterHash: bookChapterHash(epubBytes),
          position: { offset: 0, occurrence: 0, charLength: 13 },
          normalizerVersion: 1,
        },
        revisions: [
          {
            revId: "rev-1",
            deviceId: devA.deviceId,
            hlc: { wall: clock.now(), counter: 1 },
            updatedAt: clock.now(),
            source: "reader",
            parents: [],
            op: "create",
            color: "1",
            note: "offline note",
          },
        ],
      },
    ],
  });
  const thumb = Buffer.from("RIFF-WEBP-THUMBNAIL-BYTES");
  await devA.writeCover(bookId, thumb);
  await devA.engine.connectGoogleDrive();

  const coverRec = server.findFile((r) => r.meta.appProperties?.tv_type === "cover" && r.meta.appProperties?.tv_file_hash === book.fileHash);
  assert.ok(coverRec);
  assert.equal(coverRec.meta.parents[0], server.layout.coversFolderId);
  assert.deepEqual(coverRec.bytes, thumb);

  // Device B configured on-demand: pulls metadata + cover, not body.
  const devB = await createCloudDevice(server, clock, "coverB");
  await devB.engine.updateConfig({ autoDownloadPolicy: "on_demand", autoDownloadMaxMb: 0 });
  await devB.engine.connectGoogleDrive();
  const bBody = path.join(devB.root, "books", "files", `${book.fileHash}.epub`);
  assert.equal(fs.existsSync(bBody), false, "on-demand device must not auto-download body");
  const bCover = path.join(devB.root, "state", "covers", `${bookId}.cover`);
  assert.equal(fs.existsSync(bCover), true, "cloud-only device must receive synced cover");
  assert.deepEqual(fs.readFileSync(bCover), thumb);
  assert.equal(devB.engine.getSnapshot().bookStatuses[bookId], "cloud_only");
  // Annotation shard pulled to B and preserved offline
  const bRemoteShard = path.join(devB.root, "books", "sync", "books", bookId, `${devA.deviceId}.json`);
  assert.equal(fs.existsSync(bRemoteShard), true);
  assert.match(fs.readFileSync(bRemoteShard, "utf8"), /offline note/);

  // 1. Checksum mismatch download failure: deletes .part, records error, stays cloud_only
  server.downloadFaultNext = { code: "checksum_mismatch", message: "文件校验失败，请重试", writePart: true };
  await assert.rejects(devB.engine.requestPriorityDownload(bookId), /校验失败/);
  assert.equal(fs.existsSync(bBody), false);
  assert.equal(fs.existsSync(path.join(devB.root, "state", "drive-sync", "tmp", `${book.fileHash}.epub.part`)), false);
  let snapB = devB.engine.getSnapshot();
  assert.equal(snapB.downloadErrors[book.fileHash].code, "checksum_mismatch");
  assert.equal(snapB.bookStatuses[bookId], "cloud_only");
  assert.equal(fs.existsSync(bRemoteShard), true, "failed download must keep offline annotations intact");

  // Retry succeeds after clearing fault
  await devB.engine.requestPriorityDownload(bookId);
  assert.equal(fs.existsSync(bBody), true);
  snapB = devB.engine.getSnapshot();
  assert.equal(snapB.downloadErrors[book.fileHash], undefined);
  assert.equal(snapB.bookStatuses[bookId], "synced");
  assert.equal(devB.readLocalLibrary().books[bookId].editions[book.fileHash].downloadedAt > 0, true);

  // Evict again then test network failure + cancel + final retry
  const ev = await devB.engine.evictLocalEdition(bookId);
  assert.equal(ev.ok, true, ev.reason || "");
  assert.equal(fs.existsSync(bBody), false);
  server.downloadFaultNext = { code: "network_error", message: "连接 Google Drive 超时", writePart: true };
  await assert.rejects(devB.engine.requestPriorityDownload(bookId), /超时/);
  assert.equal(devB.engine.getSnapshot().state, "paused_offline");
  assert.equal(fs.existsSync(bBody), false);
  assert.equal(fs.existsSync(bRemoteShard), true);
  // Recover online; cancel in-flight slow download -> clean cloud_only state, no .part leftover
  await devB.engine.syncNow({ reason: "recover_online" });
  const started = deferred();
  const slow = { promise: null, resolve: null, cancelled: false, started };
  slow.promise = new Promise((resolve) => { slow.resolve = resolve; });
  server.slowDownload = slow;
  const pendingDownload = devB.engine.requestPriorityDownload(bookId);
  await started.promise;
  await devB.engine.cancelDownload(bookId);
  await pendingDownload;
  server.slowDownload = null;
  assert.equal(fs.existsSync(bBody), false);
  assert.equal(fs.existsSync(path.join(devB.root, "state", "drive-sync", "tmp", `${book.fileHash}.epub.part`)), false);
  snapB = devB.engine.getSnapshot();
  assert.equal(snapB.downloadErrors[book.fileHash], undefined);
  assert.equal(snapB.bookStatuses[bookId], "cloud_only");
  // Final retry works
  await devB.engine.requestPriorityDownload(bookId);
  assert.equal(fs.existsSync(bBody), true);

  // 2. Metered network pauses auto-download but never blocks explicit priority download
  const devC = await createCloudDevice(server, clock, "meteredC");
  await devC.engine.updateConfig({ autoDownloadPolicy: "up_to_50mb", autoDownloadMaxMb: 50, wifiOnlyAutoDownload: true });
  server.metered = true;
  await devC.engine.connectGoogleDrive();
  const cBody = path.join(devC.root, "books", "files", `${book.fileHash}.epub`);
  assert.equal(fs.existsSync(cBody), false, "metered network must pause background auto-download");
  assert.equal(devC.engine.getSnapshot().bookStatuses[bookId], "cloud_only");
  await devC.engine.requestPriorityDownload(bookId);
  assert.equal(fs.existsSync(cBody), true, "user-initiated download must still work on metered network");
  server.metered = false;
});

function bookChapterHash(bytes) {
  // Mock writeOwnBook uses fileHash as chapterHash; compute matching value.
  return sha256Hex(bytes);
}
