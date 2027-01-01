const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { createLoader } = require("./helpers/load-ts-module.cjs");
const { createNodePort } = require("./helpers/node-port.cjs");

function loadSync() {
  const loader = createLoader();
  const text = loader.load("src/shared/sync/text.ts");
  const identity = loader.load("src/shared/sync/identity.ts");
  const schema = loader.load("src/shared/sync/schema.ts");
  const merge = loader.load("src/shared/sync/merge.ts");
  const migrate = loader.load("src/shared/sync/migrate.ts");
  const backup = loader.load("src/shared/sync/backup.ts");
  return { text, identity, schema, merge, migrate, backup };
}

function tempRoot(prefix = "tv-mig-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Canonical storage paths always use '/', including when rooted at a Windows native path. */
function toPosix(p) {
  return p.replace(/\\/g, "/");
}

function rmTree(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

function makeIdentity(filePath, info, modules) {
  const bytes = fs.readFileSync(filePath);
  const fileHash = crypto.createHash("sha256").update(bytes).digest("hex");
  const { identity } = modules;
  const digest = modules.text.sha256HexSync(`tv:chapter-set:v1\ntest:${info.digestKey}`);
  const chapters = [{ index: 0, href: "c1.xhtml", textHash: modules.text.sha256HexSync(`tv:chapter-text:v1\n${info.digestKey}`), charCount: 300 }];
  const content = {
    scheme: "epub-text-v1",
    normalizerVersion: 1,
    spineCount: 1,
    chapters,
    chapterSetDigest: digest,
    textDigest: modules.text.sha256HexSync(`tv:text:v1\n${info.digestKey}`),
    totalChars: 300,
    strong: true,
    computedAt: 0,
  };
  return {
    bookId: identity.bookIdFromIdentity(fileHash, content),
    fileHash,
    size: bytes.length,
    content,
    hints: { title: info.title, author: info.author, ...(info.isbn13 ? { isbn13: info.isbn13 } : {}) },
  };
}

function makeFakeInstall(root, spec, modules) {
  const port = createNodePort(root);
  const closure = async (src, destBooksRoot) => {
    const base = path.basename(src).replace(/\.epub$/i, "");
    let info = spec[base];
    if (!info) {
      // fallback by content marker
      const text = fs.readFileSync(src, "utf8");
      const key = /KEY:([^\n]+)/.exec(text)?.[1];
      info = key ? spec[key] : undefined;
    }
    if (!info || info.fail) throw new Error(info?.fail ?? `无法解析 EPUB: ${base}`);
    const identity = makeIdentity(src, info, modules);
    const target = path.join(destBooksRoot, "files", `${identity.fileHash}.epub`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (!fs.existsSync(target) || !fs.readFileSync(target).equals(fs.readFileSync(src))) {
      fs.copyFileSync(src, target);
    }
    return identity;
  };
  return { installEpub: closure, inspectEpub: closure, verifyEdition: async () => ({ ok: true, size: 0, sha256: "" }), port };
}

/** Real fs adapter matching the @tauri-apps/plugin-fs surface used by NativeStoragePort. */
function createNativeFs() {
  return {
    exists: async (p) => { try { await fsp.access(p); return true; } catch { return false; } },
    readTextFile: async (p) => await fsp.readFile(p, "utf8"),
    writeTextFile: async (p, text) => { await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, text, "utf8"); },
    readFile: async (p) => new Uint8Array(await fsp.readFile(p)),
    writeFile: async (p, bytes) => { await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, bytes); },
    rename: async (from, to) => { await fsp.mkdir(path.dirname(to), { recursive: true }); await fsp.rename(from, to); },
    remove: async (p, opts = {}) => { await fsp.rm(p, { recursive: Boolean(opts.recursive), force: true }); },
    readDir: async (p) => (await fsp.readdir(p, { withFileTypes: true })).map((entry) => ({ name: entry.name })),
    mkdir: async (p, opts = {}) => { await fsp.mkdir(p, { recursive: Boolean(opts.recursive) }); },
    copyFile: async (src, dest) => { await fsp.mkdir(path.dirname(dest), { recursive: true }); await fsp.copyFile(src, dest); },
    stat: async (p) => {
      const st = await fsp.stat(p);
      return { size: st.size, isFile: st.isFile(), isDirectory: st.isDirectory() };
    },
  };
}

function makeCommandInvoke(root, spec, modules) {
  const fake = makeFakeInstall(root, spec, modules);
  return async (cmd, args) => {
    if (cmd === "sync_hash_file") {
      const bytes = await fsp.readFile(args.path);
      return { sha256: crypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
    }
    if (cmd === "sync_inspect_epub") return makeIdentity(args.path, resolveFakeSpec(args.path, spec), modules);
    if (cmd === "sync_install_epub") return await fake.installEpub(args.src, args.destBooksRoot);
    if (cmd === "sync_verify_edition") {
      const bytes = await fsp.readFile(args.path);
      const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      return { ok: sha256 === args.expectedHash, size: bytes.length, sha256 };
    }
    throw new Error(`unexpected command: ${cmd}`);
  };
}

function resolveFakeSpec(src, spec) {
  const base = path.basename(src).replace(/\.epub$/i, "");
  let info = spec[base];
  if (!info) {
    const text = fs.readFileSync(src, "utf8");
    const key = /KEY:([^\n]+)/.exec(text)?.[1];
    info = key ? spec[key] : undefined;
  }
  if (!info || info.fail) throw new Error(info?.fail ?? `无法解析 EPUB: ${base}`);
  return info;
}

/**
 * Port whose EPUB methods live on the prototype and depend on `this.invoke`, mirroring
 * the production NativeStoragePort failure mode when methods are passed unbound.
 */
function createPrototypeInvokePort(root, spec, modules, options = {}) {
  const base = createNodePort(root);
  const fake = makeFakeInstall(root, spec, modules);
  class PrototypeInvokePort {
    constructor() {
      this.root = root;
      for (const name of [
        "readText", "writeTextAtomic", "readBytes", "writeBytesAtomic", "exists", "stat",
        "move", "copy", "remove", "list", "mkdir",
      ]) {
        this[name] = base[name];
      }
    }
    async invoke(cmd, args) {
      if (cmd === "sync_install_epub" && options.failInstall) throw new Error(options.failInstall);
      if (cmd === "sync_inspect_epub" && options.failInspect) throw new Error(options.failInspect);
      if (cmd === "sync_hash_file") {
        const bytes = await fsp.readFile(args.path);
        return { sha256: crypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
      }
      if (cmd === "sync_inspect_epub") return makeIdentity(args.path, resolveFakeSpec(args.path, spec), modules);
      if (cmd === "sync_install_epub") return await fake.installEpub(args.src, args.destBooksRoot);
      if (cmd === "sync_verify_edition") {
        const bytes = await fsp.readFile(args.path);
        const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
        return { ok: sha256 === args.expectedHash, size: bytes.length, sha256 };
      }
      throw new Error(`unexpected command: ${cmd}`);
    }
    async hashFile(p) { return await this.invoke("sync_hash_file", { path: p }); }
    async inspectEpub(p) { return await this.invoke("sync_inspect_epub", { path: p }); }
    async installEpub(src, destBooksRoot) { return await this.invoke("sync_install_epub", { src, destBooksRoot }); }
    async verifyEdition(p, expectedHash) { return await this.invoke("sync_verify_edition", { path: p, expectedHash }); }
  }
  return new PrototypeInvokePort();
}

function writeV1Fixture(root, modules) {
  const booksDir = path.join(root, "books");
  fs.mkdirSync(booksDir, { recursive: true });
  const write = (name, data) => {
    const p = path.join(booksDir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, data);
  };
  const uuid1 = "11111111-1111-4111-8111-111111111111";
  const uuid2 = "22222222-2222-4222-8222-222222222222";
  const uuid3 = "33333333-3333-4333-8333-333333333333";
  const uuid4 = "44444444-4444-4444-8444-444444444444";
  const uuid5 = "55555555-5555-4555-8555-555555555555";
  write(`${uuid1}.epub`, "EPUB-CONTENT-ONE-KEY:same\n");
  write(`${uuid2}.epub`, "EPUB-CONTENT-TWO-DIFFERENT-BYTES-KEY:same\n");
  write(`${uuid3}.pdf`, "%PDF-1.4 fake pdf");
  write(`${uuid5}.epub`, "CORRUPT");
  write(`${uuid1}.cover`, "cover-one");
  write(`${uuid2}.cover`, "cover-two");
  write(`${uuid3}.cover`, "cover-pdf");
  const ann = (id, text, cfi = "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:11)", note = "note") => ({
    id, cfi, text, color: "1", note, fav: true, createdAt: 50, updatedAt: 60, chapter: "Chapter 1", percent: 0.1,
  });
  write(`${uuid1}.annotations.json`, JSON.stringify([ann("hl-legacy-1", "Hello world")]));
  write(`${uuid1}.bookmarks.json`, JSON.stringify([{ id: "bm-legacy-1", cfi: "epubcfi(/6/2!/4/2/1:0)", chapter: "Chapter 1", percent: 0.1, createdAt: 40 }]));
  write(`${uuid2}.annotations.json`, JSON.stringify([ann("hl-legacy-2", "Bad cfi", "not-a-cfi", "bad")]));
  write(`${uuid2}.bookmarks.json`, JSON.stringify([{ id: "bm-legacy-2", cfi: "epubcfi(/6/2!/4/2/1:0)", percent: 0.2, createdAt: 45 }]));
  write(`${uuid3}.annotations.json`, JSON.stringify([av1PdfAnnotation()]));
  write(`${uuid3}.bookmarks.json`, JSON.stringify([{ id: "bm-pdf-1", cfi: "12", chapter: "Page 12", percent: 0.3, createdAt: 70 }]));
  write("stats.json", JSON.stringify({ "2026-11-05": 120, "2026-11-06": 30, "2026-02-30": 99, "2026-11-07": -5 }));
  write("orphan.epub", "ORPHAN-EPUB");
  write("orphan.annotations.json", "[]");
  write("empty-dir/.keep", "");
  const library = {
    version: 1,
    books: [
      {
        id: uuid1, title: "Book One", author: "Author One", kind: "epub", size: 20, addedAt: 100,
        sourcePath: "/Users/someone/Book One.epub", titleEdited: true, originalTitle: "Orig One",
        fav: true, folder: "Folder", pagination: { signature: "sig", perSpine: [3, 4] },
        pageMap: { sig: "pm", paths: ["a"] }, tocMap: { "ch1.xhtml": "Chapter 1" },
      },
      { id: uuid2, title: "Book Two", author: "Author Two", kind: "epub", size: 30, addedAt: 200 },
      { id: uuid3, title: "PDF One", author: "PDF Author", kind: "pdf", size: 20, addedAt: 300, filePath: "/Users/someone/PDF One.pdf" },
      { id: uuid4, title: "Missing EPUB", author: "Nobody", kind: "epub", size: 10, addedAt: 400 },
      { id: uuid5, title: "Corrupt EPUB", author: "Broken", kind: "epub", size: 7, addedAt: 500 },
    ],
    progress: {
      [uuid1]: { loc: "epubcfi(/6/2!/4/2/1:0)", percent: 0.25, at: 150 },
      [uuid2]: { loc: "epubcfi(/6/2!/4/2/1:0)", percent: 0.55, at: 250 },
      [uuid3]: { loc: "12", percent: 0.4, at: 350 },
    },
  };
  write("library.json", JSON.stringify(library, null, 2));
  const spec = {
    [uuid1]: { digestKey: "same", title: "Book One", author: "Author One" },
    [uuid2]: { digestKey: "same", title: "Book Two", author: "Author Two" },
    [uuid5]: { fail: "corrupt EPUB" },
    orphan: { digestKey: "orphan", title: "Orphan", author: "None" },
  };
  return { booksDir, uuid1, uuid2, uuid3, uuid4, uuid5, library, spec };
}

function av1PdfAnnotation() {
  return { id: "pdf-hl-1", cfi: "5", text: "PDF highlighted", color: "2", note: "pdf note", chapter: "Page 5", percent: 0.2, createdAt: 80 };
}

function writeTwoBookV1Fixture(root) {
  const booksDir = path.join(root, "books");
  fs.mkdirSync(booksDir, { recursive: true });
  const u1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const u2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const write = (name, data) => {
    const p = path.join(booksDir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, data);
  };
  write(`${u1}.epub`, "EPUB-TWO-A-KEY:smallA\n");
  write(`${u2}.epub`, "EPUB-TWO-B-KEY:smallB\n");
  write(`${u1}.cover`, "cover-a");
  write(`${u2}.cover`, "cover-b");
  const ann = (id, text) => ({
    id, cfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:11)", text, color: "1", note: "note",
    createdAt: 50, updatedAt: 60, chapter: "Chapter 1", percent: 0.1,
  });
  write(`${u1}.annotations.json`, JSON.stringify([ann("hl-a", "Quote A")]));
  write(`${u2}.annotations.json`, JSON.stringify([ann("hl-b", "Quote B")]));
  write(`${u1}.bookmarks.json`, JSON.stringify([{ id: "bm-a", cfi: "epubcfi(/6/2!/4/2/1:0)", chapter: "Chapter 1", percent: 0.1, createdAt: 40 }]));
  write(`${u2}.bookmarks.json`, JSON.stringify([{ id: "bm-b", cfi: "epubcfi(/6/2!/4/2/1:0)", percent: 0.2, createdAt: 45 }]));
  const library = {
    version: 1,
    books: [
      { id: u1, title: "Book A", author: "Author A", kind: "epub", size: 22, addedAt: 100 },
      { id: u2, title: "Book B", author: "Author B", kind: "epub", size: 22, addedAt: 200 },
    ],
    progress: { [u1]: { loc: "epubcfi(/6/2!/4/2/1:0)", percent: 0.25, at: 150 } },
  };
  write("library.json", JSON.stringify(library, null, 2));
  const spec = {
    [u1]: { digestKey: "smallA", title: "Book A", author: "Author A" },
    [u2]: { digestKey: "smallB", title: "Book B", author: "Author B" },
  };
  return { u1, u2, library, spec };
}

/**
 * Build a directory tree matching the real broken local install after the old
 * all-skipped migration: done manifest with full v1 source, v2 books/ lacking
 * files/ and book shards, degenerate marker/library, stale covers, no lock.
 */
async function writeDegenerateDoneState(root, modules, fixture, options = {}) {
  const now = options.now ?? Date.UTC(2027, 0, 1, 13, 0, 11);
  const backupId = "v1-20270101T130011Z";
  const deviceId = "dev_c723bd20-5805-4313-b095-b356e5955e8b";
  const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");
  const io = createNodePort(root);
  const booksAbs = path.join(root, "books");
  const plan = await modules.backup.buildBooksPlan(io, booksAbs);
  const backupDir = path.join(root, "backups", backupId);
  const sourceDir = path.join(backupDir, "source");
  fs.mkdirSync(sourceDir, { recursive: true });
  for (const entry of plan.entries) {
    if (entry.type !== "file") continue;
    const src = path.join(booksAbs, entry.relPath);
    const dest = path.join(sourceDir, entry.relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(src, dest);
  }
  fs.rmSync(booksAbs, { recursive: true, force: true });
  fs.mkdirSync(path.join(booksAbs, "sync/books"), { recursive: true });
  fs.mkdirSync(path.join(booksAbs, "sync/links"), { recursive: true });
  fs.mkdirSync(path.join(booksAbs, "sync/stats"), { recursive: true });
  // Current stats shard differs from the old recorded stage verification hash (as in real life).
  const statsRel = `sync/stats/${deviceId}.json`;
  fs.writeFileSync(path.join(booksAbs, statsRel), JSON.stringify({
    schemaVersion: 2, kind: "device-stats", deviceId, updatedAt: now + 1,
    hlc: { wall: now + 1, counter: 0 }, days: { "2027-01-01": 42 },
  }, null, 2));

  const summary = {
    books: 2, epub: 0, pdfLegacy: 0, missing: 0, skipped: 2, mergedDuplicateBooks: 0,
  };
  const manifest = {
    schemaVersion: 1,
    kind: "migration-v1-backup",
    backupId,
    createdAt: now,
    deviceId,
    appDataDir: root,
    status: "done",
    plan,
    movedEntries: plan.entries.filter((entry) => entry.type === "file").map((entry) => entry.relPath),
    stageDir: `books.stage.${backupId}`,
    stageVerification: {
      v2Files: [{
        relPath: statsRel,
        size: Buffer.byteLength("old-stats-content"),
        sha256: sha("old-stats-content"),
      }],
      libraryV2Sha256: sha("old-library-content"),
    },
  };
  if (options.manifestSummary !== "missing") manifest.migrationSummary = summary;
  fs.writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2));

  const stateDir = path.join(root, "state");
  const coversDir = path.join(stateDir, "covers");
  fs.mkdirSync(coversDir, { recursive: true });
  const degradedBooks = {};
  for (const id of [fixture.u1, fixture.u2]) {
    const bookId = modules.migrate.localLegacyBookId(id);
    const epubBytes = fs.readFileSync(path.join(sourceDir, `${id}.epub`));
    degradedBooks[bookId] = {
      bookId,
      legacyIds: [id],
      editions: {},
      fingerprintPending: {
        fileHash: sha(epubBytes),
        reason: "undefined is not an object (evaluating 'this.invoke')",
        detectedAt: now,
      },
      legacyLocal: {
        kind: "epub", legacyId: id, title: "", author: "", annotations: [], bookmarks: [],
        filePath: path.join(sourceDir, `${id}.epub`),
      },
    };
    fs.writeFileSync(path.join(coversDir, `${bookId}.cover`), "stale-cover");
  }
  fs.writeFileSync(path.join(stateDir, "library.v2.json"), JSON.stringify({
    schemaVersion: 2, deviceId, updatedAt: now, books: degradedBooks,
  }, null, 2));
  if (options.marker !== "missing") {
    const counts = options.marker === "normal"
      ? { books: 2, epub: 2, pdfLegacy: 0, missing: 0, skipped: 0, mergedDuplicateBooks: 0 }
      : summary;
    fs.writeFileSync(path.join(stateDir, "migration.json"), JSON.stringify({
      schemaVersion: 2,
      migratedAt: now,
      backupId,
      counts,
      diagnostics: options.marker === "normal"
        ? []
        : [
            `epub-skipped:${fixture.u1}:undefined is not an object (evaluating 'this.invoke')`,
            `epub-skipped:${fixture.u2}:undefined is not an object (evaluating 'this.invoke')`,
          ],
    }, null, 2));
  }
  fs.writeFileSync(path.join(root, "device.json"), JSON.stringify({
    schemaVersion: 2, kind: "device", deviceId, createdAt: now,
    hlc: { wall: now, counter: 0 }, nextSeq: 1,
  }, null, 2));
  return { backupId, summary, deviceId };
}

function snapshotBooks(root) {
  const dir = path.join(root, "books");
  const out = new Map();
  const walk = (abs, rel) => {
    if (!fs.existsSync(abs)) return;
    for (const name of fs.readdirSync(abs).sort()) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const st = fs.statSync(childAbs);
      if (st.isDirectory()) walk(childAbs, childRel);
      else out.set(childRel, crypto.createHash("sha256").update(fs.readFileSync(childAbs)).digest("hex"));
    }
  };
  walk(dir, "");
  return out;
}

test("migration happy path converts v1 books, annotations, bookmarks, stats, legacy PDF and backups", async () => {
  const modules = loadSync();
  const root = tempRoot();
  try {
    const fixture = writeV1Fixture(root, modules);
    const fake = makeFakeInstall(root, fixture.spec, modules);
    const port = fake.port;
    const now = Date.UTC(2026, 10, 5, 9, 15, 0);
    const result = await modules.migrate.runMigrationV1ToV2(port, { now, installEpub: fake.installEpub, inspectEpub: fake.inspectEpub });
    assert.equal(result.state, "migrated");
    assert.equal(result.backupId, "v1-20261105T091500Z");
    assert.equal(result.counts.books, 5);
    assert.equal(result.counts.pdfLegacy, 1);
    assert.equal(result.counts.missing, 1);
    assert.equal(result.counts.skipped, 1);
    assert.equal(result.counts.mergedDuplicateBooks, 1);

    // device / state / marker
    const device = JSON.parse(fs.readFileSync(path.join(root, "device.json"), "utf8"));
    assert.equal(device.schemaVersion, 2);
    assert.match(device.deviceId, /^dev_[0-9a-f-]{36}$/);
    assert.ok(device.nextSeq > 1);
    const marker = JSON.parse(fs.readFileSync(path.join(root, "state/migration.json"), "utf8"));
    assert.equal(marker.schemaVersion, 2);
    assert.equal(marker.backupId, result.backupId);
    assert.equal(marker.freshInstall, undefined);
    assert.equal(fs.existsSync(path.join(root, "state/migrate.lock")), false);
    const library = JSON.parse(fs.readFileSync(path.join(root, "state/library.v2.json"), "utf8"));
    assert.equal(library.schemaVersion, 2);
    assert.equal(library.deviceId, device.deviceId);

    // backup has plan, source, done status
    const manifest = JSON.parse(fs.readFileSync(path.join(root, `backups/${result.backupId}/manifest.json`), "utf8"));
    assert.equal(manifest.status, "done");
    assert.ok(manifest.plan.entries.every((e) => e.type === "dir" || (typeof e.size === "number" && /^[0-9a-f]{64}$/.test(e.sha256))));
    assert.ok(manifest.plan.entries.some((e) => e.relPath === "library.json" && e.type === "file"));
    assert.ok(manifest.plan.entries.some((e) => e.relPath === "orphan.epub"));
    assert.ok(manifest.plan.entries.some((e) => e.relPath === "empty-dir" && e.type === "dir"));
    assert.ok(manifest.orphans.includes("orphan.epub"));
    assert.ok(fs.existsSync(path.join(root, `backups/${result.backupId}/source/orphan.epub`)));
    assert.ok(fs.existsSync(path.join(root, `backups/${result.backupId}/source/library.json`)));
    assert.ok(manifest.stageVerification.v2Files.length > 0);
    assert.match(manifest.stageVerification.libraryV2Sha256, /^[0-9a-f]{64}$/);

    // books/ is v2 only
    assert.equal(fs.existsSync(path.join(root, "books/library.json")), false);
    assert.equal(fs.existsSync(path.join(root, `books/${fixture.uuid1}.epub`)), false);
    assert.ok(fs.existsSync(path.join(root, "books/files")));
    assert.ok(fs.existsSync(path.join(root, "books/sync/links")));

    // sync shards validation + no absolute paths in sync JSON
    const syncRoot = path.join(root, "books/sync");
    const syncJsons = [];
    const walk = (abs) => {
      for (const name of fs.readdirSync(abs)) {
        const child = path.join(abs, name);
        const st = fs.statSync(child);
        if (st.isDirectory()) walk(child);
        else if (name.endsWith(".json")) syncJsons.push(child);
      }
    };
    walk(syncRoot);
    assert.ok(syncJsons.length > 0);
    for (const file of syncJsons) {
      const raw = fs.readFileSync(file, "utf8");
      assert.ok(!raw.includes('"filePath"'), file);
      assert.ok(!raw.includes('"sourcePath"'), file);
      assert.ok(!raw.includes("/Users/"), file);
      assert.ok(!raw.includes(root), file);
      assert.ok(!raw.includes(toPosix(root)), file);
      assert.ok(!/(^|[^A-Za-z0-9])[A-Za-z]:[\\/]/.test(raw), file);
      const parsed = JSON.parse(raw);
      assert.equal(parsed.schemaVersion, 2);
    }

    // find same-digest bookId shard with both editions
    const bookDirRoot = path.join(root, "books/sync/books");
    const shardFiles = [];
    for (const bookId of fs.readdirSync(bookDirRoot)) {
      const dir = path.join(bookDirRoot, bookId);
      for (const name of fs.readdirSync(dir)) {
        if (name.endsWith(".json") && !name.startsWith("progress.")) shardFiles.push({ bookId, file: path.join(dir, name) });
      }
    }
    const shards = shardFiles.map(({ bookId, file }) => ({ bookId, shard: JSON.parse(fs.readFileSync(file, "utf8")) }));
    const mergedShard = shards.find((s) => s.shard.editions.length === 2);
    assert.ok(mergedShard, "two editions should share one bookId shard");
    const shard = mergedShard.shard;
    assert.equal(shard.bookId, mergedShard.bookId);
    assert.equal(shard.kind, "device-book");
    assert.equal(shard.deviceId, device.deviceId);
    assert.deepEqual([...shard.editions.map((e) => e.fileHash)].sort(), shard.editions.map((e) => e.fileHash).sort());
    assert.equal(shard.meta.deleted, undefined);
    assert.equal(shard.meta.titleOverride.value.title, "Book One");
    assert.equal(shard.meta.titleOverride.value.originalTitle, "Orig One");
    assert.equal(shard.meta.fav.value, true);
    assert.equal(shard.meta.folder.value, "Folder");
    assert.equal(shard.annotations.length, 2);
    const rec1 = shard.annotations.find((r) => r.id === "hl-legacy-1");
    assert.ok(rec1);
    assert.equal(rec1.anchor.quote, "Hello world");
    assert.equal(rec1.anchor.normalizerVersion, 1);
    assert.equal(rec1.anchor.originFileHash != null, true);
    assert.equal(rec1.revisions[0].source, "migration-v1");
    assert.equal(rec1.revisions[0].op, "create");
    assert.equal(rec1.revisions[0].note, "note");
    assert.equal(rec1.revisions[0].fav, true);
    assert.equal(rec1.revisions[0].createdAt, 50);
    assert.equal(rec1.placements[rec1.anchor.originFileHash].status, "located");
    assert.equal(rec1.placements[rec1.anchor.originFileHash].method, "legacy-cfi");
    assert.equal(rec1.placements[rec1.anchor.originFileHash].chapterTitle, "Chapter 1");
    assert.equal(rec1.anchor.chapterTitle, "Chapter 1");
    const rec2 = shard.annotations.find((r) => r.id === "hl-legacy-2");
    assert.ok(rec2);
    assert.equal(Object.values(rec2.placements)[0].status, "pending");
    assert.equal(Object.values(rec2.placements)[0].reason, "invalid-cfi");
    assert.equal(Object.values(rec2.placements)[0].chapterTitle, "Chapter 1");
    assert.equal(shard.bookmarks.length, 2);
    assert.ok(shard.bookmarks.some((b) => b.id === "bm-legacy-1"));

    // local library: merged book legacyIds + caches; PDF legacy; pending/missing books
    const mergedLocal = Object.values(library.books).find((b) => b.legacyIds.includes(fixture.uuid1));
    assert.ok(mergedLocal);
    assert.deepEqual(mergedLocal.legacyIds.slice().sort(), [fixture.uuid1, fixture.uuid2].sort());
    assert.equal(mergedLocal.hiddenOnThisDevice, undefined);
    assert.equal(Object.keys(mergedLocal.editions).length, 2);
    assert.ok(mergedLocal.caches.pagination.editionFileHash in mergedLocal.editions);
    assert.equal(mergedLocal.caches.tocMap["ch1.xhtml"], "Chapter 1");
    assert.equal(mergedLocal.editions[mergedLocal.activeEditionHash].availability, "local");
    const mergedLocalPath = mergedLocal.editions[mergedLocal.activeEditionHash].localPath;
    assert.equal(mergedLocalPath, toPosix(path.join(root, `books/files/${mergedLocal.activeEditionHash}.epub`)));
    assert.ok(!mergedLocalPath.includes("\\"), "generated absolute paths must not mix separators");
    assert.ok(fs.existsSync(mergedLocalPath));
    const localFiles = fs.readdirSync(path.join(root, "books/files"));
    assert.equal(localFiles.filter((f) => f.endsWith(".epub")).length, 2);

    const pdfLocal = Object.values(library.books).find((b) => b.legacyLocal?.legacyId === fixture.uuid3);
    assert.ok(pdfLocal);
    assert.equal(pdfLocal.legacyLocal.kind, "pdf");
    assert.equal(pdfLocal.legacyLocal.annotations.length, 1);
    assert.equal(pdfLocal.legacyLocal.annotations[0].text, "PDF highlighted");
    assert.equal(pdfLocal.legacyLocal.bookmarks.length, 1);
    assert.equal(pdfLocal.legacyLocal.progress.at, 350);
    const pdfPath = pdfLocal.legacyLocal.filePath;
    assert.equal(pdfPath, toPosix(path.join(root, `state/legacy/pdf/${fixture.uuid3}/${fixture.uuid3}.pdf`)));
    assert.ok(!pdfPath.includes("\\"), "generated absolute paths must not mix separators");
    assert.ok(fs.existsSync(pdfPath));
    assert.ok(fs.existsSync(path.join(root, `state/legacy/pdf/${fixture.uuid3}/${fixture.uuid3}.annotations.json`)));
    assert.ok(fs.existsSync(path.join(root, `state/legacy/pdf/${fixture.uuid3}/${fixture.uuid3}.bookmarks.json`)));

    const missingLocal = Object.values(library.books).find((b) => b.legacyIds.includes(fixture.uuid4));
    assert.ok(missingLocal);
    assert.equal(missingLocal.legacyLocal.kind, "epub");
    const corruptLocal = Object.values(library.books).find((b) => b.legacyIds.includes(fixture.uuid5));
    assert.ok(corruptLocal);
    assert.ok(corruptLocal.fingerprintPending);
    assert.equal(corruptLocal.fingerprintPending.fileHash.length, 64);
    const corruptLegacyPath = library.books[corruptLocal.bookId].legacyLocal.filePath;
    assert.equal(corruptLegacyPath, toPosix(path.join(root, `backups/${result.backupId}/source/${fixture.uuid5}.epub`)));
    assert.ok(!corruptLegacyPath.includes("\\"), "recorded legacy path must use canonical '/' separators");
    assert.ok(fs.existsSync(corruptLegacyPath));

    // progress: max at for merged bookId; no progress for missing/corrupt
    const progressFiles = fs.readdirSync(path.join(bookDirRoot, mergedShard.bookId)).filter((f) => f.startsWith("progress."));
    assert.equal(progressFiles.length, 1);
    const progress = JSON.parse(fs.readFileSync(path.join(bookDirRoot, mergedShard.bookId, progressFiles[0]), "utf8"));
    assert.equal(progress.kind, "device-progress");
    assert.equal(progress.progress.at, 250);
    assert.equal(progress.progress.percent, 0.55);
    assert.equal(fs.existsSync(path.join(bookDirRoot, pdfLocal.bookId)), false);

    // stats shard cleaned
    const statsFile = path.join(root, `books/sync/stats/${device.deviceId}.json`);
    const statsShard = JSON.parse(fs.readFileSync(statsFile, "utf8"));
    assert.equal(statsShard.kind, "device-stats");
    assert.deepEqual(statsShard.days, { "2026-11-05": 120, "2026-11-06": 30 });
    assert.equal(fs.existsSync(path.join(root, "books/stats.json")), false);
    assert.equal(fs.existsSync(path.join(root, "state/stats.json")), false);

    // covers copied; first for same bookId wins; PDF cover mapped
    const coverFiles = fs.readdirSync(path.join(root, "state/covers")).sort();
    assert.ok(coverFiles.includes(`${mergedShard.bookId}.cover`));
    assert.ok(coverFiles.includes(`${pdfLocal.bookId}.cover`));
    assert.equal(fs.readFileSync(path.join(root, `state/covers/${mergedShard.bookId}.cover`), "utf8"), "cover-one");

    // idempotency: prepareV2Storage on migrated root does not create a new backup or rewrite v2 files
    const backupBefore = fs.readdirSync(path.join(root, "backups")).sort();
    const libraryBefore = fs.readFileSync(path.join(root, "state/library.v2.json"), "utf8");
    const markerBefore = fs.readFileSync(path.join(root, "state/migration.json"), "utf8");
    const prep = await modules.migrate.prepareV2Storage(port, { now: now + 5000, installEpub: fake.installEpub });
    assert.equal(prep.state, "v2");
    assert.deepEqual(fs.readdirSync(path.join(root, "backups")).sort(), backupBefore);
    assert.equal(fs.readFileSync(path.join(root, "state/library.v2.json"), "utf8"), libraryBefore);
    assert.equal(fs.readFileSync(path.join(root, "state/migration.json"), "utf8"), markerBefore);

    // reimported v1 library.json gets quarantined, not overwriting v2
    fs.writeFileSync(path.join(root, "books/library.json"), JSON.stringify({ version: 1, books: [], progress: {} }));
    const prep2 = await modules.migrate.prepareV2Storage(port, { now: now + 6000, installEpub: fake.installEpub });
    assert.equal(prep2.state, "v2");
    assert.equal(fs.existsSync(path.join(root, "books/library.json")), false);
    assert.ok(fs.readdirSync(path.join(root, "backups")).some((n) => n.startsWith("v1-reimport-")));
  } finally {
    rmTree(root);
  }
});

test("migration binds port EPUB methods from a prototype class relying on this.invoke", async () => {
  const modules = loadSync();
  const root = tempRoot();
  try {
    const fixture = writeV1Fixture(root, modules);
    const port = createPrototypeInvokePort(root, fixture.spec, modules);
    const now = Date.UTC(2026, 10, 5, 9, 15, 0);
    // No inspectEpub/installEpub overrides: runMigrationV1ToV2 must bind port methods.
    const result = await modules.migrate.runMigrationV1ToV2(port, { now });
    assert.equal(result.state, "migrated");
    assert.equal(result.counts.epub, 2);
    assert.equal(result.counts.skipped, 1);
    assert.equal(fs.existsSync(path.join(root, "state/migration.json")), true);
    assert.ok(fs.existsSync(path.join(root, "books/files")));
  } finally {
    rmTree(root);
  }
});

test("NativeStoragePort keeps this.invoke binding for migration, inspectEpub and import paths", async () => {
  const modules = loadSync();
  const root = tempRoot();
  let storage;
  try {
    const fixture = writeV1Fixture(root, modules);
    fixture.spec.newbook = { digestKey: "newbook", title: "New Book", author: "New Author" };
    const invoke = makeCommandInvoke(root, fixture.spec, modules);
    const loader = createLoader({ mocks: { "../platform": { isTauri: false, platform: {}, readerHooks: {} } } });
    storage = loader.load("src/shared/storage.ts");
    assert.equal(typeof storage.NativeStoragePort, "function");
    const port = new storage.NativeStoragePort(root, createNativeFs(), invoke);
    // Even detached references keep `this`, so `this.invoke` is never undefined.
    const inspect = port.inspectEpub;
    const identity = await inspect(path.join(root, "books", `${fixture.uuid1}.epub`));
    assert.match(identity.fileHash, /^[0-9a-f]{64}$/);
    const hash = port.hashFile;
    const digest = await hash(path.join(root, "books", `${fixture.uuid1}.epub`));
    assert.equal(digest.sha256, identity.fileHash);
    const install = port.installEpub;
    const installed = await install(
      path.join(root, "books", `${fixture.uuid1}.epub`),
      path.join(root, "manual-install"),
    );
    assert.equal(installed.fileHash, identity.fileHash);

    const events = [];
    storage.__setStoragePortForTests(port);
    await storage.initStorage({ onProgress: (info) => events.push(info) });
    assert.ok(storage.listBooks().some((b) => b.title === "Book One"));
    assert.ok(events.some((e) => e.phase === "upgrade" && e.total > 0 && e.legacyId));
    assert.ok(events.some((e) => e.phase === "commit"));

    const incoming = path.join(root, "new-book.epub");
    fs.writeFileSync(incoming, "EPUB-CONTENT-NEW-KEY:newbook\n");
    const preview = await storage.previewEpubImportFromPath(incoming);
    const result = await storage.commitEpubImport(preview, { originalPath: incoming });
    assert.equal(result.createdNew, true);
    assert.ok(storage.listBooks().some((b) => b.title === "New Book"));
  } finally {
    if (storage) {
      storage.__setStoragePortForTests(null);
      storage.__setStorageClockForTests(null);
    }
    rmTree(root);
  }
});

test("NativeStoragePort binds all fs-backed methods for detached invocation on the plugin-fs surface", async () => {
  const root = tempRoot();
  let storage;
  try {
    const loader = createLoader({ mocks: { "../platform": { isTauri: false, platform: {}, readerHooks: {} } } });
    storage = loader.load("src/shared/storage.ts");
    const port = new storage.NativeStoragePort(root, createNativeFs(), async () => {
      throw new Error("invoke should not be needed for fs-backed methods");
    });
    const writeTextAtomic = port.writeTextAtomic;
    await writeTextAtomic("state/detached.txt", "hello");
    const exists = port.exists;
    assert.equal(await exists("state/detached.txt"), true);
    const readText = port.readText;
    assert.equal(await readText("state/detached.txt"), "hello");
    const stat = port.stat;
    const st = await stat("state/detached.txt");
    assert.equal(st.isFile, true);
    assert.equal(st.size, 5);
    const writeBytesAtomic = port.writeBytesAtomic;
    await writeBytesAtomic("state/detached.bin", new Uint8Array([1, 2, 3]));
    const readBytes = port.readBytes;
    assert.deepEqual([...await readBytes("state/detached.bin")], [1, 2, 3]);
    const mkdir = port.mkdir;
    await mkdir("state/nested");
    const copy = port.copy;
    await copy("state/detached.txt", "state/nested/copied.txt");
    const list = port.list;
    assert.deepEqual(await list("state/nested"), ["copied.txt"]);
    const move = port.move;
    await move("state/nested/copied.txt", "state/nested/moved.txt");
    assert.deepEqual(await list("state/nested"), ["moved.txt"]);
    const remove = port.remove;
    await remove("state/nested");
    assert.equal(await exists("state/nested"), false);
  } finally {
    if (storage) {
      storage.__setStoragePortForTests(null);
      storage.__setStorageClockForTests(null);
    }
    rmTree(root);
  }
});

test("v1 migration rolls back when every EPUB fails at runtime instead of committing empty v2", async () => {
  const modules = loadSync();
  const root = tempRoot();
  try {
    const booksDir = path.join(root, "books");
    fs.mkdirSync(booksDir, { recursive: true });
    const uuids = [
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ];
    for (const id of uuids) fs.writeFileSync(path.join(booksDir, `${id}.epub`), `EPUB-${id}`);
    fs.writeFileSync(path.join(booksDir, "library.json"), JSON.stringify({
      version: 1,
      books: uuids.map((id, index) => ({
        id, title: `Book ${index + 1}`, author: "Author", kind: "epub", size: 10, addedAt: index + 1,
      })),
      progress: {},
    }, null, 2));
    const baseline = snapshotBooks(root);
    const runtimeMessage = "undefined is not an object (evaluating 'this.invoke')";
    const port = createPrototypeInvokePort(root, {}, modules, { failInstall: runtimeMessage });
    const now = Date.UTC(2026, 10, 5, 9, 15, 0);
    await assert.rejects(
      modules.migrate.runMigrationV1ToV2(port, { now }),
      (error) => /迁移中止/.test(error.message)
        && /系统性运行时\/接口错误/.test(error.message)
        && /已安全回滚/.test(error.message)
        && error.message.includes("this.invoke"),
    );
    assert.deepEqual(snapshotBooks(root), baseline, "books/ must be restored byte-identically");
    assert.equal(fs.existsSync(path.join(root, "state/migration.json")), false);
    assert.equal(fs.existsSync(path.join(root, "state/library.v2.json")), false);
    assert.equal(fs.existsSync(path.join(root, "books/files")), false);
    assert.equal(fs.existsSync(path.join(root, "books/sync")), false);
    assert.equal(fs.existsSync(path.join(root, "state/migrate.lock")), false);
    const backups = fs.readdirSync(path.join(root, "backups"));
    assert.equal(backups.length, 1);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "backups", backups[0], "manifest.json"), "utf8"));
    assert.equal(manifest.status, "rolled-back");
    assert.ok(fs.existsSync(path.join(root, "backups", backups[0], "source", `${uuids[0]}.epub`)));
  } finally {
    rmTree(root);
  }
});

test("migration progress reports backup/upgrade/commit stages and per-book upgrade updates", async () => {
  const modules = loadSync();
  const root = tempRoot();
  try {
    const fixture = writeV1Fixture(root, modules);
    const port = createPrototypeInvokePort(root, fixture.spec, modules);
    const events = [];
    const now = Date.UTC(2026, 10, 5, 9, 15, 0);
    const result = await modules.migrate.runMigrationV1ToV2(port, {
      now,
      onProgress: (info) => events.push(info),
    });
    assert.equal(result.state, "migrated");
    assert.ok(events.every((e) => typeof e.phase === "string" && Number.isFinite(e.done) && Number.isFinite(e.total)));
    const backupEvents = events.filter((e) => e.phase === "backup");
    assert.ok(backupEvents.some((e) => e.total > 0 && e.done === e.total), "backup reports file progress");
    const upgradeEvents = events.filter((e) => e.phase === "upgrade");
    assert.equal(upgradeEvents[0].done, 0);
    assert.equal(upgradeEvents[0].total, fixture.library.books.length);
    const perBook = upgradeEvents.filter((e) => e.legacyId);
    assert.deepEqual(perBook.map((e) => e.legacyId), fixture.library.books.map((b) => b.id));
    assert.deepEqual(perBook.map((e) => e.done), fixture.library.books.map((_, index) => index + 1));
    assert.ok(perBook.every((e) => e.total === fixture.library.books.length));
    const commitEvents = events.filter((e) => e.phase === "commit");
    assert.ok(commitEvents.some((e) => e.done === 0 && e.total === 1));
    assert.ok(commitEvents.some((e) => e.done === 1 && e.total === 1));
    assert.ok(!events.some((e) => e.phase === "rollback"));
  } finally {
    rmTree(root);
  }
});

test("startup recovers an old all-skipped done migration from its intact v1 backup", async () => {
  const modules = loadSync();
  const root = tempRoot();
  try {
    const fixture = writeV1Fixture(root, modules);
    const fake = makeFakeInstall(root, fixture.spec, modules);
    const now = Date.UTC(2026, 10, 5, 9, 15, 0);
    const original = await modules.migrate.runMigrationV1ToV2(fake.port, {
      now, installEpub: fake.installEpub, inspectEpub: fake.inspectEpub,
    });
    assert.equal(original.state, "migrated");
    // Reproduce the old buggy output: all EPUBs skipped yet migration marked done.
    const manifestPath = path.join(root, `backups/${original.backupId}/manifest.json`);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.status = "done";
    manifest.migrationSummary = { books: 5, epub: 0, pdfLegacy: 1, missing: 1, skipped: 1, mergedDuplicateBooks: 0 };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const markerPath = path.join(root, "state/migration.json");
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    marker.counts = manifest.migrationSummary;
    fs.writeFileSync(markerPath, JSON.stringify(marker, null, 2));
    fs.rmSync(path.join(root, "books/files"), { recursive: true, force: true });

    const events = [];
    const fake2 = makeFakeInstall(root, fixture.spec, modules);
    const prep = await modules.migrate.prepareV2Storage(fake2.port, {
      now: now + 5000,
      installEpub: fake2.installEpub,
      inspectEpub: fake2.inspectEpub,
      onProgress: (info) => events.push(info),
    });
    assert.equal(prep.state, "migrated");
    assert.equal(prep.counts.epub, 2);
    assert.equal(prep.counts.skipped, 1);
    assert.ok(events.some((e) => e.phase === "recover"));
    assert.ok(fs.existsSync(path.join(root, "books/files")));
    assert.equal(JSON.parse(fs.readFileSync(manifestPath, "utf8")).status, "rolled-back");
    const markerAfter = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    assert.equal(markerAfter.counts.epub, 2);
    assert.equal(markerAfter.counts.skipped, 1);
  } finally {
    rmTree(root);
  }
});

test("initStorage recovers the exact real degenerate done layout and migrates every EPUB with annotations", async () => {
  const cases = [
    { name: "exact real state", marker: "degenerate", manifestSummary: "present" },
    { name: "v2 marker file missing", marker: "missing", manifestSummary: "present" },
    { name: "manifest summary missing", marker: "degenerate", manifestSummary: "missing" },
    { name: "marker counts normal but library degenerate", marker: "normal", manifestSummary: "missing" },
  ];
  for (const c of cases) {
    const modules = loadSync();
    const root = tempRoot();
    let storage;
    try {
      const fixture = writeTwoBookV1Fixture(root);
      const now = Date.UTC(2027, 0, 1, 13, 0, 11);
      const degraded = await writeDegenerateDoneState(root, modules, fixture, {
        now, marker: c.marker, manifestSummary: c.manifestSummary,
      });
      // Confirm the fixture matches the real broken layout before startup.
      assert.equal(fs.existsSync(path.join(root, "books/files")), false, c.name);
      assert.deepEqual(
        fs.readdirSync(path.join(root, "books")).sort(),
        ["sync"],
        c.name,
      );
      assert.deepEqual(
        fs.readdirSync(path.join(root, "books/sync")).sort(),
        ["books", "links", "stats"],
        c.name,
      );
      if (c.marker === "missing") {
        assert.equal(fs.existsSync(path.join(root, "state/migration.json")), false, c.name);
      } else {
        const markerBefore = JSON.parse(fs.readFileSync(path.join(root, "state/migration.json"), "utf8"));
        assert.equal(markerBefore.backupId, degraded.backupId, c.name);
      }
      const libBefore = JSON.parse(fs.readFileSync(path.join(root, "state/library.v2.json"), "utf8"));
      assert.ok(Object.values(libBefore.books).every((b) => Object.keys(b.editions).length === 0 && b.fingerprintPending), c.name);

      const port = createPrototypeInvokePort(root, fixture.spec, modules);
      const loader = createLoader({ mocks: { "../platform": { isTauri: false, platform: {}, readerHooks: {} } } });
      storage = loader.load("src/shared/storage.ts");
      storage.__setStoragePortForTests(port);
      storage.__setStorageClockForTests(() => now + 60000);
      const events = [];
      await storage.initStorage({ onProgress: (info) => events.push(info) });

      const books = storage.listBooks();
      assert.equal(books.length, 2, c.name);
      assert.ok(books.every((b) => b.syncable && b.editions?.length === 1 && b.editions[0].availability === "local"), c.name);
      const annotationTexts = new Set();
      for (const book of books) {
        const anns = await storage.loadAnnotations(book.id);
        assert.equal(anns.length, 1, c.name);
        annotationTexts.add(anns[0].text);
        assert.equal(anns[0].sync.pending, false, c.name);
        assert.equal((await storage.loadBookmarks(book.id)).length, 1, c.name);
      }
      assert.deepEqual([...annotationTexts].sort(), ["Quote A", "Quote B"], c.name);
      assert.equal(fs.readdirSync(path.join(root, "books/files")).filter((f) => f.endsWith(".epub")).length, 2, c.name);
      assert.equal(fs.readdirSync(path.join(root, "state/covers")).length, 2, c.name);
      const markerAfter = JSON.parse(fs.readFileSync(path.join(root, "state/migration.json"), "utf8"));
      assert.equal(markerAfter.counts.books, 2, c.name);
      assert.equal(markerAfter.counts.epub, 2, c.name);
      assert.equal(markerAfter.counts.skipped, 0, c.name);
      const libAfter = JSON.parse(fs.readFileSync(path.join(root, "state/library.v2.json"), "utf8"));
      const booksAfter = Object.values(libAfter.books);
      assert.equal(booksAfter.length, 2, c.name);
      assert.ok(booksAfter.every((b) => Object.keys(b.editions).length === 1 && !b.fingerprintPending), c.name);
      const oldManifest = JSON.parse(fs.readFileSync(path.join(root, "backups/v1-20270101T130011Z/manifest.json"), "utf8"));
      assert.equal(oldManifest.status, "rolled-back", c.name);
      const newBackups = fs.readdirSync(path.join(root, "backups")).filter((n) => n.startsWith("v1-") && n !== "v1-20270101T130011Z");
      assert.equal(newBackups.length, 1, c.name);
      const newManifest = JSON.parse(fs.readFileSync(path.join(root, "backups", newBackups[0], "manifest.json"), "utf8"));
      assert.equal(newManifest.status, "done", c.name);
      const phases = new Set(events.map((e) => e.phase));
      for (const phase of ["recover", "backup", "upgrade", "commit"]) assert.ok(phases.has(phase), `${c.name}: missing ${phase}`);
      const perBook = events.filter((e) => e.phase === "upgrade" && e.legacyId);
      assert.equal(perBook.length, 2, c.name);
      assert.equal(perBook[perBook.length - 1].done, 2, c.name);
      assert.equal(perBook[perBook.length - 1].total, 2, c.name);
    } finally {
      if (storage) {
        storage.__setStoragePortForTests(null);
        storage.__setStorageClockForTests(null);
      }
      rmTree(root);
    }
  }
});

test("Windows native appDataDir roots produce canonical '/'-separated storage paths", () => {
  const modules = loadSync();
  const layout = createLoader().load("src/shared/sync/layout.ts");
  const winRoot = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\tv-mig-XQ5zCc";
  const winRootPosix = "C:/Users/RUNNER~1/AppData/Local/Temp/tv-mig-XQ5zCc";
  const backupId = "v1-20261105T091500Z";
  const uuidEpub = "55555555-5555-4555-8555-555555555555";
  const uuidPdf = "33333333-3333-4333-8333-333333333333";
  const deviceId = "dev_22222222-2222-4222-8222-222222222222";

  // Helpers normalize native Windows roots + backslash relative paths to '/'.
  assert.equal(layout.joinLogical(winRoot, "books\\files\\a.json"), `${winRootPosix}/books/files/a.json`);
  assert.equal(layout.joinLogical(`${winRoot}\\`, "books/files/a.json"), `${winRootPosix}/books/files/a.json`);
  assert.equal(layout.resolveNativeStoragePath(winRoot, "books\\file.json"), `${winRootPosix}/books/file.json`);
  assert.deepEqual(
    modules.backup.joinAbs(winRoot, "backups\\v1\\source"),
    `${winRootPosix}/backups/v1/source`,
  );
  assert.throws(() => layout.resolveNativeStoragePath(winRoot, "C:\\Users\\RUNNER~1\\outside.json"), /越出/);

  const corruptSourceAbs = modules.backup.joinAbs(
    modules.backup.joinAbs(`${winRoot}\\backups\\${backupId}`, "source"),
    `${uuidEpub}.epub`,
  );
  assert.equal(corruptSourceAbs, `${winRootPosix}/backups/${backupId}/source/${uuidEpub}.epub`);
  assert.ok(!corruptSourceAbs.includes("\\"), "joinAbs must not mix separators");
  // Same path semantics as the original Windows CI failure (path.win32.join expectation),
  // compared after normalizing separators so the assertion is cross-platform.
  assert.equal(
    toPosix(path.win32.join(winRoot, `backups/${backupId}/source/${uuidEpub}.epub`)),
    corruptSourceAbs,
  );

  const converted = modules.migrate.convertV1ToV2({
    root: winRoot,
    library: { version: 1, books: [], progress: {} },
    books: [
      {
        meta: { id: uuidEpub, title: "Corrupt", author: "A", kind: "epub" },
        filePresent: true, fingerprintError: "corrupt EPUB", computedFileHash: "a".repeat(64),
        sourceAbsPath: corruptSourceAbs, annotations: [], bookmarks: [],
      },
      {
        meta: { id: uuidPdf, title: "PDF", author: "A", kind: "pdf" },
        filePresent: true, annotations: [], bookmarks: [],
      },
    ],
    statsLog: {},
    device: { schemaVersion: 2, kind: "device", deviceId, createdAt: 0, hlc: { wall: 0, counter: 0 }, nextSeq: 1 },
    now: 1000,
  });
  const corruptLocal = converted.localLibrary.books[modules.migrate.localLegacyBookId(uuidEpub)];
  assert.equal(corruptLocal.legacyLocal.filePath, `${winRootPosix}/backups/${backupId}/source/${uuidEpub}.epub`);
  assert.ok(!corruptLocal.legacyLocal.filePath.includes("\\"));
  assert.equal(corruptLocal.fingerprintPending.fileHash, "a".repeat(64));
  const pdfLocal = converted.localLibrary.books[modules.migrate.localLegacyBookId(uuidPdf)];
  assert.equal(pdfLocal.legacyLocal.filePath, `${winRootPosix}/state/legacy/pdf/${uuidPdf}/${uuidPdf}.pdf`);
  assert.ok(!pdfLocal.legacyLocal.filePath.includes("\\"));
});

test("migration failures roll back to byte-identical v1 at plan/move/stage/commit phases", async () => {
  const modules = loadSync();
  const now = Date.UTC(2026, 10, 5, 10, 0, 0);
  const cases = [
    { name: "manifest-write", fail: (port, root) => wrapWrite(port, (p) => toPosix(p).endsWith("/manifest.json"), root) },
    { name: "move-second-file", fail: (port) => wrapMove(port, 2) },
    { name: "stage-json-write", fail: (port) => wrapWrite(port, (p) => toPosix(p).includes("books.stage.") && p.endsWith(".json")) },
    { name: "commit-marker-write", fail: (port) => wrapWrite(port, (p) => toPosix(p).endsWith("/state/migration.json")) },
  ];
  for (const c of cases) {
    const root = tempRoot();
    try {
      const fixture = writeV1Fixture(root, modules);
      const baseline = snapshotBooks(root);
      const fake = makeFakeInstall(root, fixture.spec, modules);
      const port = c.fail(fake.port, root);
      await assert.rejects(
        modules.migrate.runMigrationV1ToV2(port, { now, installEpub: fake.installEpub, inspectEpub: fake.inspectEpub }),
        undefined,
        c.name,
      );
      assert.deepEqual(snapshotBooks(root), baseline, `${c.name}: books must be byte-identical`);
      assert.equal(fs.existsSync(path.join(root, "state/migrate.lock")), false, `${c.name}: lock released`);
      assert.equal(fs.existsSync(path.join(root, "state/migration.json")), false, `${c.name}: no v2 marker`);
      assert.equal(fs.existsSync(path.join(root, "state/library.v2.json")), false, `${c.name}: no library.v2`);
      assert.equal(fs.existsSync(path.join(root, "state/covers")), false, `${c.name}: covers cleaned`);
      assert.equal(fs.existsSync(path.join(root, "state/legacy")), false, `${c.name}: legacy cleaned`);
      const staging = fs.readdirSync(root).filter((n) => n.startsWith("books.stage."));
      assert.deepEqual(staging, [], `${c.name}: staging cleaned`);
      const backups = fs.readdirSync(path.join(root, "backups"));
      if (c.name === "manifest-write") {
        assert.equal(backups.length, 0, `${c.name}: empty backup cleaned before any move`);
      } else {
        assert.equal(backups.length, 1, `${c.name}: backup retained`);
        const manifest = JSON.parse(fs.readFileSync(path.join(root, "backups", backups[0], "manifest.json"), "utf8"));
        assert.equal(manifest.status, "rolled-back", `${c.name}: rolled-back status`);
      }
      // 回滚完成后再次启动仍能识别为 v1 并重新迁移成功
      const retry = await modules.migrate.prepareV2Storage(fake.port, { now: now + 1000, installEpub: fake.installEpub, inspectEpub: fake.inspectEpub });
      assert.equal(retry.state, "migrated", `${c.name}: retry migrates`);
      assert.equal(fs.existsSync(path.join(root, "state/migration.json")), true);
      const manifest2 = JSON.parse(fs.readFileSync(path.join(root, `backups/${retry.backupId}/manifest.json`), "utf8"));
      assert.equal(manifest2.status, "done");
    } finally {
      rmTree(root);
    }
  }
});

function wrapWrite(port, predicate, root) {
  let failed = false;
  return {
    ...port,
    async writeTextAtomic(p, text) {
      if (!failed && predicate(p, text, root)) { failed = true; throw new Error("injected disk full"); }
      return port.writeTextAtomic(p, text);
    },
  };
}

function wrapMove(port, failOnNth) {
  let count = 0;
  let copyFailed = false;
  return {
    ...port,
    async move(src, dest) {
      count++;
      if (count === failOnNth) throw new Error("injected rename failure");
      return port.move(src, dest);
    },
    async copy(src, dest) {
      // fail the backup fallback copy for the injected move once; rollback copies must succeed
      if (!copyFailed && toPosix(dest).includes("/source/")) {
        copyFailed = true;
        throw new Error("injected copy failure");
      }
      return port.copy(src, dest);
    },
  };
}

test("crash recovery: mid-move planned/backup-moving restores v1 from plan + real scan", async () => {
  const modules = loadSync();
  const root = tempRoot();
  try {
    const fixture = writeV1Fixture(root, modules);
    const baseline = snapshotBooks(root);
    const port = createNodePort(root);
    // build plan and manifest as if crashed mid-move with movedEntries empty
    const now = Date.UTC(2026, 10, 6, 8, 0, 0);
    const plan = await modules.backup.buildBooksPlan(port, path.join(root, "books"));
    const backupId = "v1-20261106T080000Z";
    const backupDir = path.join(root, "backups", backupId);
    fs.mkdirSync(path.join(backupDir, "source"), { recursive: true });
    const manifest = {
      schemaVersion: 1, kind: "migration-v1-backup", backupId, createdAt: now, deviceId: "", appDataDir: root,
      status: "backup-moving", plan, movedEntries: [],
    };
    fs.writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2));
    fs.mkdirSync(path.join(root, "state"), { recursive: true });
    fs.writeFileSync(path.join(root, "state/migrate.lock"), JSON.stringify({ backupId, startedAt: now }));
    // move first 3 files manually to backup/source (manifest not updated)
    const files = plan.entries.filter((e) => e.type === "file").slice(0, 3);
    for (const entry of files) {
      const src = path.join(root, "books", entry.relPath);
      const dest = path.join(backupDir, "source", entry.relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(src, dest);
    }
    const recoverEvents = [];
    const recovered = await modules.migrate.recoverMigration(port, {
      now: now + 100,
      onProgress: (info) => recoverEvents.push(info),
    });
    assert.equal(recovered.state, "v1");
    assert.deepEqual(recoverEvents.map((e) => e.phase), ["recover", "recover"]);
    assert.equal(recoverEvents[0].done, 0);
    assert.equal(recoverEvents[1].done, 1);
    assert.deepEqual(snapshotBooks(root), baseline);
    assert.equal(fs.existsSync(path.join(root, "state/migrate.lock")), false);
    const m = JSON.parse(fs.readFileSync(path.join(backupDir, "manifest.json"), "utf8"));
    assert.equal(m.status, "rolled-back");
    // startup then migrates normally
    const fake = makeFakeInstall(root, fixture.spec, modules);
    const prep = await modules.migrate.prepareV2Storage(fake.port, { now: now + 200, installEpub: fake.installEpub });
    assert.equal(prep.state, "migrated");
  } finally {
    rmTree(root);
  }
});

test("crash recovery: orphan lock or empty backup dir does not block normal startup", async () => {
  const modules = loadSync();
  const root = tempRoot();
  try {
    fs.mkdirSync(path.join(root, "books"), { recursive: true });
    fs.mkdirSync(path.join(root, "state"), { recursive: true });
    fs.writeFileSync(path.join(root, "state/migrate.lock"), JSON.stringify({ backupId: "v1-20261106T080000Z", startedAt: 1 }));
    fs.mkdirSync(path.join(root, "backups/v1-20261106T080000Z"), { recursive: true });
    const port = createNodePort(root);
    const recovered = await modules.migrate.recoverMigration(port, { now: 100 });
    assert.equal(recovered.state, "v1");
    assert.equal(fs.existsSync(path.join(root, "state/migrate.lock")), false);
    assert.equal(fs.existsSync(path.join(root, "backups/v1-20261106T080000Z")), false);
    const prep = await modules.migrate.prepareV2Storage(port, { now: 200 });
    assert.equal(prep.state, "fresh");
    assert.equal(fs.existsSync(path.join(root, "state/migration.json")), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "state/migration.json"), "utf8")).freshInstall, true);
    // fresh install empty books dirs and empty stats bucket created
    assert.ok(fs.existsSync(path.join(root, "books/files")));
    assert.ok(fs.existsSync(path.join(root, "books/sync/books")));
    const device = JSON.parse(fs.readFileSync(path.join(root, "device.json"), "utf8"));
    assert.ok(fs.existsSync(path.join(root, `books/sync/stats/${device.deviceId}.json`)));
    assert.equal(fs.existsSync(path.join(root, "backups/v1-20261106T100000Z")), false);
  } finally {
    rmTree(root);
  }
});

test("crash recovery: committing/committed roll forward; missing marker repaired; stale staged rolls back", async () => {
  const modules = loadSync();
  const now = Date.UTC(2026, 10, 7, 9, 0, 0);
  // First produce a valid v2 root via normal migration
  async function migratedRoot() {
    const root = tempRoot();
    const fixture = writeV1Fixture(root, modules);
    const fake = makeFakeInstall(root, fixture.spec, modules);
    const result = await modules.migrate.runMigrationV1ToV2(fake.port, { now, installEpub: fake.installEpub, inspectEpub: fake.inspectEpub });
    return { root, fixture, fake, result };
  }

  // A) committed, books renamed, marker missing -> roll forward
  {
    const { root, fake, result, fixture } = await migratedRoot();
    try {
      fs.rmSync(path.join(root, "state/migration.json"));
      const manifestPath = path.join(root, `backups/${result.backupId}/manifest.json`);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      manifest.status = "committed";
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      fs.writeFileSync(path.join(root, "state/migrate.lock"), JSON.stringify({ backupId: result.backupId }));
      const rec = await modules.migrate.recoverMigration(fake.port, { now: now + 500 });
      assert.equal(rec.state, "v2");
      assert.equal(JSON.parse(fs.readFileSync(path.join(root, "state/migration.json"), "utf8")).schemaVersion, 2);
      assert.equal(JSON.parse(fs.readFileSync(manifestPath, "utf8")).status, "done");
      assert.equal(fs.existsSync(path.join(root, "state/migrate.lock")), false);
      assert.ok(fs.existsSync(path.join(root, "books/files")));
      const fake2 = makeFakeInstall(root, fixture.spec, modules);
      const prep = await modules.migrate.prepareV2Storage(fake2.port, { now: now + 600, installEpub: fake2.installEpub });
      assert.equal(prep.state, "v2");
    } finally { rmTree(root); }
  }

  // B) committing, books not yet renamed, stage dir complete + library.v2 present -> roll forward via rename
  {
    const { root, fake, result, fixture } = await migratedRoot();
    try {
      fs.rmSync(path.join(root, "state/migration.json"));
      fs.renameSync(path.join(root, "books"), path.join(root, `books.stage.${result.backupId}`));
      const manifestPath = path.join(root, `backups/${result.backupId}/manifest.json`);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      manifest.status = "committing";
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      fs.writeFileSync(path.join(root, "state/migrate.lock"), JSON.stringify({ backupId: result.backupId }));
      const rec = await modules.migrate.recoverMigration(fake.port, { now: now + 500 });
      assert.equal(rec.state, "v2");
      assert.equal(rec.action, "rolled-forward-renamed");
      assert.ok(fs.existsSync(path.join(root, "books/files")));
      assert.equal(fs.existsSync(path.join(root, `books.stage.${result.backupId}`)), false);
      assert.equal(JSON.parse(fs.readFileSync(manifestPath, "utf8")).status, "done");
      assert.equal(fs.existsSync(path.join(root, "state/migration.json")), true);
      assert.equal(fs.existsSync(path.join(root, "state/migrate.lock")), false);
      void fixture;
    } finally { rmTree(root); }
  }

  // C) done but marker missing -> repair marker only if v2 verified
  {
    const { root, fake, result } = await migratedRoot();
    try {
      fs.rmSync(path.join(root, "state/migration.json"));
      const rec = await modules.migrate.recoverMigration(fake.port, { now: now + 500 });
      assert.equal(rec.state, "v2");
      assert.equal(rec.action, "repaired-marker");
      assert.equal(JSON.parse(fs.readFileSync(path.join(root, "state/migration.json"), "utf8")).backupId, result.backupId);
    } finally { rmTree(root); }
  }

  // D) staged crash -> roll back to v1
  {
    const root = tempRoot();
    try {
      const fixture = writeV1Fixture(root, modules);
      const baseline = snapshotBooks(root);
      const port = createNodePort(root);
      const plan = await modules.backup.buildBooksPlan(port, path.join(root, "books"));
      const backupId = "v1-20261107T090000Z";
      const backupDir = path.join(root, "backups", backupId);
      fs.mkdirSync(path.join(backupDir, "source"), { recursive: true });
      for (const entry of plan.entries) {
        if (entry.type !== "file") continue;
        const src = path.join(root, "books", entry.relPath);
        const dest = path.join(backupDir, "source", entry.relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(src, dest);
      }
      fs.rmSync(path.join(root, "books"), { recursive: true, force: true });
      fs.mkdirSync(path.join(root, "state"), { recursive: true });
      fs.mkdirSync(path.join(root, `books.stage.${backupId}`), { recursive: true });
      fs.writeFileSync(path.join(root, "state/library.v2.json"), "{}");
      fs.writeFileSync(path.join(root, "state/migrate.lock"), JSON.stringify({ backupId }));
      fs.writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify({
        schemaVersion: 1, kind: "migration-v1-backup", backupId, createdAt: now, deviceId: "", appDataDir: root,
        status: "staged", plan, stageDir: `books.stage.${backupId}`,
      }, null, 2));
      const rec = await modules.migrate.recoverMigration(port, { now: now + 100 });
      assert.equal(rec.state, "v1");
      assert.deepEqual(snapshotBooks(root), baseline);
      assert.equal(fs.existsSync(path.join(root, "state/library.v2.json")), false);
      assert.equal(fs.existsSync(path.join(root, `books.stage.${backupId}`)), false);
      assert.equal(fs.existsSync(path.join(root, "state/migrate.lock")), false);
      assert.equal(JSON.parse(fs.readFileSync(path.join(backupDir, "manifest.json"), "utf8")).status, "rolled-back");
      void fixture;
    } finally { rmTree(root); }
  }
});

test("fresh install vs interrupted migration and partial residue are distinguished", async () => {
  const modules = loadSync();
  // partial v2 residue with no backup/lock/v1: must NOT initialize empty v2
  {
    const root = tempRoot();
    try {
      fs.mkdirSync(path.join(root, "books/files"), { recursive: true });
      fs.writeFileSync(path.join(root, "books/files/residue.txt"), "x");
      const port = createNodePort(root);
      await assert.rejects(modules.migrate.prepareV2Storage(port, { now: 100 }), /不完整|拒绝/);
      assert.equal(fs.existsSync(path.join(root, "state/library.v2.json")), false);
      assert.equal(fs.existsSync(path.join(root, "state/migration.json")), false);
    } finally { rmTree(root); }
  }
  // empty books + non-terminal backup -> recover rolls back but is not fresh install
  {
    const root = tempRoot();
    try {
      fs.mkdirSync(path.join(root, "books"), { recursive: true });
      const plan = { entries: [], totalFiles: 0, totalBytes: 0 };
      const backupId = "v1-20261108T000000Z";
      fs.mkdirSync(path.join(root, "backups", backupId), { recursive: true });
      fs.writeFileSync(path.join(root, "backups", backupId, "manifest.json"), JSON.stringify({
        schemaVersion: 1, kind: "migration-v1-backup", backupId, createdAt: 1, deviceId: "", appDataDir: root,
        status: "backup-moving", plan,
      }, null, 2));
      const port = createNodePort(root);
      await assert.rejects(modules.migrate.prepareV2Storage(port, { now: 100 }), /不完整|拒绝/);
      assert.equal(fs.existsSync(path.join(root, "state/library.v2.json")), false);
      assert.equal(fs.existsSync(path.join(root, "state/migration.json")), false);
    } finally { rmTree(root); }
  }
  // clean empty root -> fresh install
  {
    const root = tempRoot();
    try {
      const port = createNodePort(root);
      const prep = await modules.migrate.prepareV2Storage(port, { now: 100 });
      assert.equal(prep.state, "fresh");
      assert.equal(fs.existsSync(path.join(root, "state/library.v2.json")), true);
      assert.equal(fs.existsSync(path.join(root, "backups")), true);
      assert.equal(fs.readdirSync(path.join(root, "backups")).length, 0);
    } finally { rmTree(root); }
  }
});

test("backup retention: keep 3 v1 (newest never pruned, non-terminal kept) and 5/30d sync", async () => {
  const modules = loadSync();
  const root = tempRoot();
  try {
    const port = createNodePort(root);
    fs.mkdirSync(path.join(root, "backups"), { recursive: true });
    const day = 86400000;
    const base = Date.UTC(2026, 10, 1, 0, 0, 0);
    const writeManifest = (id, createdAt, status) => {
      const dir = path.join(root, "backups", id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({
        schemaVersion: 1, kind: "migration-v1-backup", backupId: id, createdAt, deviceId: "", appDataDir: root,
        status, plan: { entries: [], totalFiles: 0, totalBytes: 0 },
      }));
    };
    for (let i = 0; i < 5; i++) {
      writeManifest(`v1-2026110${i + 1}T000000Z`, base + i * day, i === 4 ? "done" : i === 1 ? "rolling-back" : "done");
    }
    const writeSync = (id, createdAt) => {
      const dir = path.join(root, "backups", id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({
        schemaVersion: 1, kind: "pre-sync", backupId: id, createdAt, appDataDir: root, files: [], syncFiles: [],
      }));
    };
    for (let i = 0; i < 8; i++) {
      writeSync(`sync-2026100${i + 1}T000000Z`, base + i * day);
    }
    const now = base + 20 * day;
    const result = await modules.backup.pruneBackups(port, now);
    const remaining = fs.readdirSync(path.join(root, "backups")).sort();
    // v1: newest done kept, rolling-back kept, plus 1 more done = at least 3; oldest done removed
    assert.ok(remaining.includes("v1-20261105T000000Z"));
    assert.ok(remaining.includes("v1-20261102T000000Z")); // rolling-back never pruned
    assert.ok(!remaining.includes("v1-20261101T000000Z"));
    // sync: newest kept; older than 30d pruned; recent within 5 kept
    assert.ok(remaining.includes("sync-20261008T000000Z"));
    assert.ok(!remaining.includes("sync-20261001T000000Z"));
    const recent = remaining.filter((n) => n.startsWith("sync-"));
    assert.ok(recent.length <= 5);
    assert.ok(result.deleted.length > 0);
  } finally {
    rmTree(root);
  }
});

function makeFakeIndexedDb(initialEntries = []) {
  const records = new Map();
  for (const { key, value } of initialEntries) records.set(JSON.stringify(key), { key, value });
  const objectStoreNames = { contains: (name) => name === "terms" };
  const makeTx = () => {
    let scheduled = false;
    const scheduleComplete = () => {
      if (scheduled) return;
      scheduled = true;
      setImmediate(() => { try { tx.oncomplete?.(); } catch { /* ignore */ } });
    };
    const tx = {
      error: null,
      oncomplete: null,
      onabort: null,
      objectStore(name) {
        assert.equal(name, "terms");
        return {
          clear() { records.clear(); scheduleComplete(); },
          put(value, key) { records.set(JSON.stringify(key), { key, value }); scheduleComplete(); },
          delete() { scheduleComplete(); },
        };
      },
    };
    return tx;
  };
  const indexedDB = {
    open() {
      const req = { result: null, onsuccess: null, onerror: null, onupgradeneeded: null, transaction: null };
      setImmediate(() => {
        const db = {
          objectStoreNames,
          createObjectStore() { return {}; },
          deleteObjectStore() {},
          close() {},
          transaction() { const tx = makeTx(); req.transaction = tx; return tx; },
        };
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    },
  };
  const IDBKeyRange = { bound(lower, upper) { return { lower, upper }; } };
  return { indexedDB, IDBKeyRange, records };
}

test("initStorage migration clears old UUID reading index and rebuilds under the new bookId", async () => {
  // Runtime migration + real initStorage path (result.state === "migrated" triggers cleanup).
  const modules = loadSync();
  const root = tempRoot();
  const prevIndexedDB = globalThis.indexedDB;
  const prevKeyRange = globalThis.IDBKeyRange;
  try {
    const fixture = writeV1Fixture(root, modules);
    const fake = makeFakeInstall(root, fixture.spec, modules);
    fake.port.inspectEpub = fake.inspectEpub;
    fake.port.installEpub = fake.installEpub;
    fake.port.verifyEdition = fake.verifyEdition;
    const storageLoader = createLoader({ mocks: { "../platform": { isTauri: false, platform: {}, readerHooks: {} } } });
    const storage = storageLoader.load("src/shared/storage.ts");
    storage.__setStoragePortForTests(fake.port);
    const oldEntry = { section: 0, signature: "old-sig", filter: new Uint32Array([1, 2]), listCounts: [1] };
    const idb = makeFakeIndexedDb([
      { key: [fixture.uuid1, 0], value: oldEntry },
      { key: [fixture.uuid2, 0], value: oldEntry },
    ]);
    globalThis.indexedDB = idb.indexedDB;
    globalThis.IDBKeyRange = idb.IDBKeyRange;
    await storage.initStorage();
    assert.equal(idb.records.size, 0, "migrated initStorage must clear old UUID reading-index terms");
    const migratedBook = storage.listBooks().find((b) => b.syncable);
    assert.ok(migratedBook);
    await storage.saveReadingIndexSection(migratedBook.id, {
      section: 0, signature: "new-sig", filter: new Uint32Array([3]), listCounts: [2],
    });
    assert.ok(idb.records.has(JSON.stringify([migratedBook.id, 0])), "first post-migration index write uses the new bookId");
    assert.ok(!idb.records.has(JSON.stringify([fixture.uuid1, 0])));
    globalThis.indexedDB = prevIndexedDB;
    globalThis.IDBKeyRange = prevKeyRange;

    // Migration output remains accepted by the merge engine.
    const shards = [];
    const progress = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const child = path.join(dir, name);
        if (fs.statSync(child).isDirectory()) walk(child);
        else if (name.endsWith(".json")) {
          const val = JSON.parse(fs.readFileSync(child, "utf8"));
          if (val.kind === "device-book") shards.push(val);
          if (val.kind === "device-progress") progress.push(val);
        }
      }
    };
    walk(path.join(root, "books/sync/books"));
    const comps = modules.identity.resolveBookComponents(shards, []);
    assert.ok(comps.length > 0);
    for (const comp of comps) {
      const memberSet = new Set(comp.memberBookIds);
      const out = modules.merge.mergeWorkGroup({
        component: comp,
        shards: shards.filter((s) => memberSet.has(s.bookId)),
        progressShards: progress.filter((p) => memberSet.has(p.bookId)),
        workLinks: [],
        localDeviceId: JSON.parse(fs.readFileSync(path.join(root, "device.json"), "utf8")).deviceId,
      });
      assert.equal(out.component.deleted, false);
      assert.equal(out.editions.length >= 1, true);
      for (const ann of out.annotations) {
        assert.ok(ann.originAnchors.length >= 1);
        assert.ok(ann.selectionKey);
      }
      for (const bm of out.bookmarks) {
        assert.ok(bm.bookmarkKey);
        assert.ok(bm.homeBookId);
      }
    }
  } finally {
    globalThis.indexedDB = prevIndexedDB;
    globalThis.IDBKeyRange = prevKeyRange;
    rmTree(root);
  }
});

test("restoreBackup rejects malicious backupId, syncFiles and plan path traversal", async () => {
  const modules = loadSync();
  const root = tempRoot();
  try {
    const port = createNodePort(root);
    // pre-sync backup with traversal in syncFiles
    const syncDir = path.join(root, "backups", "sync-evil");
    fs.mkdirSync(syncDir, { recursive: true });
    fs.writeFileSync(path.join(syncDir, "manifest.json"), JSON.stringify({
      schemaVersion: 1, kind: "pre-sync", backupId: "sync-evil", createdAt: 1, appDataDir: root,
      files: [], syncFiles: ["../../outside.json"], deviceFile: "device.json", libraryFile: "state/library.v2.json",
    }));
    await assert.rejects(modules.backup.restoreBackup(port, "sync-evil"), /非法逻辑路径|\.\./);
    assert.equal(fs.existsSync(path.join(root, "outside.json")), false);
    assert.equal(fs.existsSync(path.join(root, "books/outside.json")), false);
    // invalid backup id
    await assert.rejects(modules.backup.restoreBackup(port, "../evil"), /非法备份 ID/);
    // migration backup plan traversal
    const migDir = path.join(root, "backups", "v1-evil");
    fs.mkdirSync(path.join(migDir, "source"), { recursive: true });
    fs.writeFileSync(path.join(migDir, "manifest.json"), JSON.stringify({
      schemaVersion: 1, kind: "migration-v1-backup", backupId: "v1-evil", createdAt: 1,
      deviceId: "dev_22222222-2222-4222-8222-222222222222", appDataDir: root, status: "done",
      plan: { entries: [{ relPath: "../../escape.txt", type: "file" }], totalFiles: 1, totalBytes: 0 },
    }));
    await assert.rejects(modules.backup.restoreBackup(port, "v1-evil"), /非法逻辑路径|\.\./);
    assert.equal(fs.existsSync(path.join(root, "escape.txt")), false);
  } finally {
    rmTree(root);
  }
});
