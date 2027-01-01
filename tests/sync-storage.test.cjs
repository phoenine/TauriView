const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { createLoader } = require("./helpers/load-ts-module.cjs");
const { createNodePort } = require("./helpers/node-port.cjs");

const DEV_B = "dev_22222222-2222-4222-8222-222222222222";
const DEV_C = "dev_33333333-3333-4333-8333-333333333333";

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function loadModules() {
  const loader = createLoader();
  const sync = {
    text: loader.load("src/shared/sync/text.ts"),
    identity: loader.load("src/shared/sync/identity.ts"),
    merge: loader.load("src/shared/sync/merge.ts"),
    schema: loader.load("src/shared/sync/schema.ts"),
    relocate: loader.load("src/shared/sync/relocate.ts"),
  };
  return sync;
}

function loadStorage() {
  const loader = createLoader({ mocks: { "../platform": { isTauri: false, platform: {}, readerHooks: {} } } });
  const sync = {
    text: loader.load("src/shared/sync/text.ts"),
    identity: loader.load("src/shared/sync/identity.ts"),
    merge: loader.load("src/shared/sync/merge.ts"),
    schema: loader.load("src/shared/sync/schema.ts"),
    relocate: loader.load("src/shared/sync/relocate.ts"),
  };
  const storage = loader.load("src/shared/storage.ts");
  return { storage, sync };
}

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tv-store-"));
}

function makeEnv(specs = {}) {
  const root = tempRoot();
  const syncMods = loadModules();
  const port = createNodePort(root);
  const specByName = { ...specs };
  const identityFor = (src) => {
    const bytes = fs.readFileSync(src);
    const fileHash = sha256(bytes);
    const name = path.basename(src);
    const base = name.replace(/\.[^.]+$/, "");
    let spec = specByName[base] ?? specByName[name];
    if (!spec) {
      const text = bytes.toString("utf8");
      const key = /KEY:([^\n]+)/.exec(text)?.[1];
      spec = key ? specByName[key] : undefined;
    }
    if (!spec) spec = { digestKey: base, title: base, author: "Author", strong: true };
    const strong = spec.strong !== false;
    const chapters = strong
      ? [{ index: 0, href: "c1.xhtml", textHash: syncMods.text.sha256HexSync(`tv:chapter-text:v1\n${spec.digestKey}`), charCount: spec.charCount ?? 300 }]
      : [{ index: 0, href: "c1.xhtml", textHash: syncMods.text.sha256HexSync(`tv:chapter-text:v1\n${spec.digestKey}`), charCount: 10 }];
    const content = {
      scheme: "epub-text-v1",
      normalizerVersion: 1,
      spineCount: chapters.length,
      chapters,
      chapterSetDigest: syncMods.text.sha256HexSync(`tv:chapter-set:v1\ndigest:${spec.digestKey}`),
      textDigest: syncMods.text.sha256HexSync(`tv:text:v1\ndigest:${spec.digestKey}`),
      totalChars: chapters.reduce((s, c) => s + c.charCount, 0),
      strong,
      computedAt: 0,
    };
    return {
      bookId: syncMods.identity.bookIdFromIdentity(fileHash, content),
      fileHash,
      size: bytes.length,
      content,
      hints: {
        title: spec.title,
        author: spec.author,
        ...(spec.isbn13 ? { isbn13: spec.isbn13 } : {}),
      },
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
    const sha256hex = sha256(bytes);
    return { ok: sha256hex === expected, size: bytes.length, sha256: sha256hex };
  };
  const incoming = (name, spec) => {
    if (spec) specByName[name.replace(/\.[^.]+$/, "")] = spec;
    const p = path.join(root, "incoming", name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `INCOMING:${name}:${JSON.stringify(spec ?? {})}`);
    return p;
  };
  const { storage, sync } = loadStorage();
  storage.__setStoragePortForTests(port);
  storage.__setStorageClockForTests(() => clockNow);
  return { root, port, storage, sync, incoming, specByName };
}

let clockNow = 1_800_000_000_000;
function advance(ms = 1000) { clockNow += ms; }

function anchorFor(modules, editionHash, opts = {}) {
  const { text, identity } = modules;
  const quote = opts.quote ?? "Hello world";
  const fp = identity.quoteFingerprint(quote);
  const chapterHash = opts.chapterHash ?? text.sha256HexSync(`tv:chapter-text:v1\n${opts.digestKey ?? "same"}`);
  const anchor = {
    quote,
    quoteNorm: fp.quoteNorm,
    quoteHash: fp.quoteHash,
    chapterHash,
    chapterIndexHint: 0,
    chapterHrefHint: "c1.xhtml",
    chapterTitle: "Chapter 1",
    position: { offset: opts.offset ?? 0, occurrence: 0, charLength: opts.charLength ?? [...fp.quoteNorm].length },
    normalizerVersion: 1,
    originFileHash: editionHash,
    originCfi: opts.originCfi ?? "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:11)",
    originPercent: 0.1,
  };
  if (opts.contextBefore !== undefined) anchor.contextBefore = opts.contextBefore;
  if (opts.contextAfter !== undefined) anchor.contextAfter = opts.contextAfter;
  if (opts.noPosition) delete anchor.position;
  return anchor;
}

async function importBook(env, name, spec, originalPath) {
  const src = env.incoming(name, spec);
  const preview = await env.storage.previewEpubImportFromPath(src);
  const result = await env.storage.commitEpubImport(preview, { originalPath: originalPath ?? src });
  return { src, preview, result };
}

/* ================= fresh init + imports ================= */

test("fresh init creates v2 layout and ordinary imports reuse / add editions / confirm-link", async () => {
  const env = makeEnv();
  try {
    const { storage } = env;
    await storage.initStorage();
    assert.deepEqual(storage.listBooks(), []);
    assert.equal(fs.existsSync(path.join(env.root, "device.json")), true);
    assert.equal(fs.existsSync(path.join(env.root, "state/library.v2.json")), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.root, "state/migration.json"), "utf8")).freshInstall, true);
    assert.equal(fs.existsSync(path.join(env.root, "books/files")), true);
    assert.equal(fs.existsSync(path.join(env.root, "books/sync/books")), true);
    assert.equal(fs.existsSync(path.join(env.root, "books/sync/links")), true);
    assert.equal(fs.existsSync(path.join(env.root, "books/sync/stats")), true);
    const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
    assert.ok(fs.existsSync(path.join(env.root, `books/sync/stats/${device.deviceId}.json`)));
    assert.deepEqual((await storage.loadMergedReadingStats()).totalByDate, {});
    assert.deepEqual(await storage.loadOwnReadingStats(), {});

    // First import -> new book
    const a = await importBook(env, "a.epub", { digestKey: "digestA", title: "Book A", author: "Author A" });
    assert.equal(a.preview.classification, "new-book");
    assert.deepEqual(a.preview.strongHintCandidates, []);
    assert.equal(a.result.createdNew, true);
    let books = storage.listBooks();
    assert.equal(books.length, 1);
    const bookA = books[0];
    assert.equal(bookA.id, a.result.canonicalBookId);
    assert.equal(bookA.title, "Book A");
    assert.equal(bookA.author, "Author A");
    assert.equal(bookA.syncable, true);
    assert.equal(bookA.editions.length, 1);
    assert.equal(bookA.activeEditionHash, a.preview.identity.fileHash);
    assert.equal(bookA.editions[0].availability, "local");
    const shardPath = path.join(env.root, `books/sync/books/${bookA.id}/${device.deviceId}.json`);
    const shardA = JSON.parse(fs.readFileSync(shardPath, "utf8"));
    assert.equal(shardA.meta.deleted, undefined);
    assert.equal(shardA.editions.length, 1);
    assert.equal(shardA.annotations.length, 0);
    // no persisted local paths in sync JSON
    const rawShard = fs.readFileSync(shardPath, "utf8");
    assert.ok(!rawShard.includes('"filePath"'));
    assert.ok(!rawShard.includes('"sourcePath"'));
    assert.ok(!rawShard.includes(env.root));

    // Same fileHash re-import -> existing edition hard reuse, no new shard/revision
    const again = await storage.previewEpubImportFromPath(a.src);
    assert.equal(again.classification, "existing-edition");
    const againRes = await storage.commitEpubImport(again, { originalPath: a.src });
    assert.equal(againRes.createdNew, false);
    assert.equal(againRes.ownerBookId, bookA.id);
    assert.equal(storage.listBooks().length, 1);
    const shardAfter = JSON.parse(fs.readFileSync(shardPath, "utf8"));
    assert.equal(shardAfter.editions.length, 1);
    assert.equal(shardAfter.meta.deleted, undefined);

    // Same strong digest, different fileHash -> existing book, second edition in same shard
    const a2 = await importBook(env, "a2.epub", { digestKey: "digestA", title: "Book A v2", author: "Author A" });
    assert.equal(a2.preview.classification, "existing-book");
    assert.equal(a2.result.createdNew, false);
    assert.notEqual(a2.preview.identity.fileHash, a.preview.identity.fileHash);
    assert.equal(a2.result.canonicalBookId, bookA.id);
    books = storage.listBooks();
    assert.equal(books.length, 1);
    assert.equal(books[0].editions.length, 2);
    const shard2 = JSON.parse(fs.readFileSync(shardPath, "utf8"));
    assert.equal(shard2.editions.length, 2);
    assert.equal(shard2.meta.deleted, undefined);
    assert.equal(shard2.annotations.length, 0);

    // Different digest but strong hint (title+author) -> new independent book + candidate
    const b = await importBook(env, "b.epub", { digestKey: "digestB", title: "Book A", author: "Author A" });
    assert.equal(b.preview.classification, "new-book");
    assert.equal(b.preview.strongHintCandidates.length, 1);
    assert.equal(b.preview.strongHintCandidates[0].canonicalBookId, bookA.id);
    assert.ok(b.preview.strongHintCandidates[0].reasons.includes("书名+作者均相同"));
    assert.equal(storage.listBooks().length, 2);
    const bookB = storage.listBooks().find((x) => x.id === b.result.canonicalBookId);
    assert.notEqual(bookB.id, bookA.id);

    // confirmSameWork merges them into one component card (canonical min id)
    await storage.confirmSameWork(bookB.id, bookA.id, "hint-prompt");
    books = storage.listBooks();
    assert.equal(books.length, 1);
    const canonical = [bookA.id, bookB.id].sort()[0];
    assert.equal(books[0].id, canonical);
    assert.equal(books[0].editions.length, 3);
    const comps = storage.getBookComponents();
    assert.equal(comps.length, 1);
    assert.deepEqual(comps[0].memberBookIds, [bookA.id, bookB.id].sort());
    assert.ok(comps[0].reasons.includes("confirmed-link"));
    const linksDir = path.join(env.root, "books/sync/links");
    const linksShard = JSON.parse(fs.readFileSync(path.join(linksDir, `${device.deviceId}.json`), "utf8"));
    assert.equal(linksShard.links.length, 1);
    assert.equal(linksShard.links[0].source, "hint-prompt");
    // annotations isolated before/after link? create annotation on B and ensure visible on component
    await storage.setActiveEdition(bookB.id, b.preview.identity.fileHash);
    const anchorB = anchorFor(env.sync, b.preview.identity.fileHash, {
      quote: "From B", digestKey: "digestB", offset: 0, charLength: 6,
      originCfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:6)",
    });
    const createdB = await storage.createAnnotation(bookB.id, { anchor: anchorB, color: "2", note: "B note" });
    assert.ok(createdB.id.startsWith("ann_"));
    assert.equal(createdB.sync.pending, false);

    // unlink -> two cards again, data preserved on B's home dir
    await storage.unlinkSameWork(bookB.id, bookA.id);
    books = storage.listBooks();
    assert.equal(books.length, 2);
    assert.equal(storage.getBookComponents().length, 2);
    const linksShard2 = JSON.parse(fs.readFileSync(path.join(linksDir, `${device.deviceId}.json`), "utf8"));
    assert.equal(linksShard2.links[0].deleted, true);
    const annsB = await storage.loadAnnotations(bookB.id);
    assert.equal(annsB.length, 1);
    assert.equal(annsB[0].note, "B note");
    const annsA = await storage.loadAnnotations(bookA.id);
    assert.equal(annsA.length, 0);
    // B's shard lives in B bookId directory (home dir from creation)
    assert.ok(fs.existsSync(path.join(env.root, `books/sync/books/${bookB.id}/${device.deviceId}.json`)));
    // no meta.deleted written by ordinary flows (linked components / annotations / imports)
    for (const book of [bookA.id, bookB.id]) {
      const dir = path.join(env.root, "books/sync/books", book);
      for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith("progress."))) {
        const s = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
        assert.equal(s.meta?.deleted, undefined, `${book}/${f}`);
      }
    }
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

/* ================= storage migration integration ================= */

test("initStorage automatically migrates v1 library through StoragePort and exposes compatibility APIs", async () => {
  const env = makeEnv();
  try {
    // Build a small v1 library on disk before initStorage
    const root = env.root;
    const booksDir = path.join(root, "books");
    fs.mkdirSync(booksDir, { recursive: true });
    const u1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const u2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    fs.writeFileSync(path.join(booksDir, `${u1}.epub`), "EPUB-U1");
    fs.writeFileSync(path.join(booksDir, `${u2}.pdf`), "%PDF-U2");
    fs.writeFileSync(path.join(booksDir, `${u1}.annotations.json`), JSON.stringify([
      { id: "legacy-hl", cfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:11)", text: "Legacy text", color: "1", note: "old note", chapter: "Chapter 1", createdAt: 10, percent: 0.1 },
    ]));
    fs.writeFileSync(path.join(booksDir, `${u2}.bookmarks.json`), JSON.stringify([
      { id: "legacy-bm", cfi: "3", percent: 0.3, createdAt: 20 },
    ]));
    fs.writeFileSync(path.join(booksDir, "stats.json"), JSON.stringify({ "2026-11-05": 120, "2026-11-06": 30, "bad": 5 }));
    fs.writeFileSync(path.join(booksDir, "library.json"), JSON.stringify({
      version: 1,
      books: [
        { id: u1, title: "Migrated", author: "Author", kind: "epub", size: 8, addedAt: 10 },
        { id: u2, title: "Legacy PDF", author: "PDF Author", kind: "pdf", size: 8, addedAt: 20 },
      ],
      progress: { [u1]: { loc: "epubcfi(/6/2!/4/2/1:0)", percent: 0.2, at: 15 }, [u2]: { loc: "3", percent: 0.3, at: 25 } },
    }, null, 2));
    env.specByName[u1] = { digestKey: "u1digest", title: "Migrated", author: "Author" };
    const { storage } = env;
    await storage.initStorage();
    const books = storage.listBooks();
    assert.equal(books.length, 2);
    const epub = books.find((b) => b.syncable);
    assert.ok(epub);
    assert.equal(epub.title, "Migrated");
    assert.equal(epub.legacyIds.includes(u1), true);
    const anns = await storage.loadAnnotations(epub.id);
    assert.equal(anns.length, 1);
    assert.equal(anns[0].id, "legacy-hl");
    assert.equal(anns[0].text, "Legacy text");
    assert.equal(anns[0].sync.pending, false);
    assert.equal(anns[0].cfi, "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:11)");
    assert.equal(anns[0].chapter, "Chapter 1");
    const mergedStats = await storage.loadMergedReadingStats();
    assert.deepEqual(mergedStats.totalByDate, { "2026-11-05": 120, "2026-11-06": 30 });
    assert.deepEqual(await storage.loadOwnReadingStats(), { "2026-11-05": 120, "2026-11-06": 30 });
    const pdf = books.find((b) => !b.syncable);
    assert.ok(pdf);
    assert.equal(pdf.kind, "pdf");
    assert.equal(pdf.title, "Legacy PDF");
    assert.equal((await storage.loadBookmarks(pdf.id)).length, 1);
    assert.equal(storage.getProgress(pdf.id).loc, "3");
    assert.equal(storage.progressAt(pdf.id), 25);
    // bytes readable for migrated EPUB and legacy PDF
    const bytes = await storage.getBytes(epub);
    assert.equal(Buffer.from(bytes).toString("utf8"), "EPUB-U1");
    const pdfBytes = await storage.getBytes(pdf);
    assert.equal(Buffer.from(pdfBytes).toString("utf8"), "%PDF-U2");
    // second init does not migrate again or create another backup
    const backupsBefore = fs.readdirSync(path.join(root, "backups")).sort();
    await storage.initStorage();
    assert.deepEqual(fs.readdirSync(path.join(root, "backups")).sort(), backupsBefore);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

/* ================= P2-1 deleted component & restore ================= */

test("deleted component closes growth, rejects confirm/unlink/reimport, and restores for all members", async () => {
  const env = makeEnv();
  try {
    const { storage } = env;
    await storage.initStorage();
    // two linked members (different digests, same title hint) -> component with 2 members
    const a = await importBook(env, "d1.epub", { digestKey: "delA", title: "Deleted Book", author: "Same Author" });
    const b = await importBook(env, "d2.epub", { digestKey: "delB", title: "Deleted Book", author: "Same Author" });
    await storage.confirmSameWork(b.result.canonicalBookId, a.result.canonicalBookId, "explicit-add-edition");
    const canonical = a.result.canonicalBookId;
    const component = storage.getBookComponents().find((c) => c.memberBookIds.includes(canonical));
    assert.equal(component.memberBookIds.length, 2);
    const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
    // create some data that must survive deletion
    const anchor = anchorFor(env.sync, a.preview.identity.fileHash, { quote: "Keep note", digestKey: "delA", charLength: 9, originCfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:9)" });
    const ann = await storage.createAnnotation(a.result.canonicalBookId, { anchor, color: "1", note: "keep me" });
    await storage.setProgressV2(a.result.canonicalBookId, { loc: "epubcfi(/6/2!/4/2/1:0)", percent: 0.4, at: 123, editionFileHash: a.preview.identity.fileHash });
    await storage.saveOwnReadingStats({ "2026-11-05": 99 });
    await storage.flushStorage();

    // third book hint candidate before delete should see active component
    const cPreview = await storage.previewEpubImportFromPath(env.incoming("d3.epub", { digestKey: "delC", title: "Deleted Book", author: "Same Author" }));
    assert.ok(cPreview.strongHintCandidates.some((x) => x.canonicalBookId === component.canonicalBookId));
    await storage.discardEpubImport(cPreview);

    // delete everywhere
    advance(5000);
    await storage.deleteBookEverywhere(component.canonicalBookId);
    assert.equal(storage.listBooks().length, 0);
    const deviceId = device.deviceId;
    for (const member of component.memberBookIds) {
      const shard = JSON.parse(fs.readFileSync(path.join(env.root, `books/sync/books/${member}/${deviceId}.json`), "utf8"));
      assert.equal(shard.meta.deleted.value, true);
    }
    // history remains
    const annsAfterDelete = await storage.loadAnnotations(component.canonicalBookId);
    assert.equal(annsAfterDelete.length, 1);
    assert.equal(annsAfterDelete[0].note, "keep me");
    assert.deepEqual((await storage.loadMergedReadingStats()).totalByDate, { "2026-11-05": 99 });

    // strong hint candidates exclude deleted component
    const cPreview2 = await storage.previewEpubImportFromPath(env.incoming("d3b.epub", { digestKey: "delC2", title: "Deleted Book", author: "Same Author" }));
    assert.deepEqual(cPreview2.strongHintCandidates.filter((x) => x.canonicalBookId === component.canonicalBookId), []);
    await storage.discardEpubImport(cPreview2);

    // confirmSameWork / unlinkSameWork reject on deleted component
    const third = await importBook(env, "d3.epub", { digestKey: "delC", title: "Deleted Book", author: "Same Author" });
    assert.equal(third.preview.strongHintCandidates.some((x) => x.canonicalBookId === component.canonicalBookId), false);
    await assert.rejects(
      storage.confirmSameWork(third.result.canonicalBookId, component.canonicalBookId, "hint-prompt"),
      (err) => err.code === storage.COMPONENT_DELETED_RESTORE_FIRST,
    );
    await assert.rejects(
      storage.unlinkSameWork(component.canonicalBookId, component.canonicalBookId),
      (err) => err.code === storage.COMPONENT_DELETED_RESTORE_FIRST,
    );
    // third book was independent and did not revive component
    assert.equal(storage.listBooks().length, 1);
    assert.equal(storage.listBooks()[0].id, third.result.canonicalBookId);
    const thirdShard = JSON.parse(fs.readFileSync(path.join(env.root, `books/sync/books/${third.result.canonicalBookId}/${deviceId}.json`), "utf8"));
    assert.equal(thirdShard.meta.deleted, undefined);

    // Re-import same fileHash of deleted member -> deleted-component; preview + cancel writes nothing
    const beforeFiles = fs.readdirSync(path.join(env.root, "books/files")).sort();
    const beforeLocal = fs.readFileSync(path.join(env.root, "state/library.v2.json"), "utf8");
    const beforeShards = snapshotDir(path.join(env.root, "books/sync/books"));
    const samePreview = await storage.previewEpubImportFromPath(a.src);
    assert.equal(samePreview.classification, "deleted-component");
    await assert.rejects(storage.commitEpubImport(samePreview), (err) => err.code === storage.COMPONENT_DELETED_RESTORE_FIRST);
    assert.deepEqual(fs.readdirSync(path.join(env.root, "books/files")).sort(), beforeFiles);
    assert.equal(fs.readFileSync(path.join(env.root, "state/library.v2.json"), "utf8"), beforeLocal);
    assert.deepEqual(snapshotDir(path.join(env.root, "books/sync/books")), beforeShards);

    // Re-import same chapterSetDigest different fileHash -> same derived bookId -> deleted-component, not new book
    const digestPreview = await storage.previewEpubImportFromPath(env.incoming("d1-v2.epub", { digestKey: "delA", title: "Deleted Book v2", author: "Same Author" }));
    assert.equal(digestPreview.identity.bookId, a.preview.identity.bookId);
    assert.equal(digestPreview.classification, "deleted-component");
    await assert.rejects(storage.commitEpubImport(digestPreview), (err) => err.code === storage.COMPONENT_DELETED_RESTORE_FIRST);
    assert.deepEqual(snapshotDir(path.join(env.root, "books/sync/books")), beforeShards);

    // restore whole component: all current members get newer deleted=false, hidden cleared, visible again + annotations intact
    advance(5000);
    await storage.restoreBookEverywhere(component.canonicalBookId);
    for (const member of component.memberBookIds) {
      const shard = JSON.parse(fs.readFileSync(path.join(env.root, `books/sync/books/${member}/${deviceId}.json`), "utf8"));
      assert.equal(shard.meta.deleted.value, false);
    }
    const visible = storage.listBooks().find((x) => x.id === component.canonicalBookId || (x.editions ?? []).length >= 2);
    assert.ok(visible);
    const restoredAnns = await storage.loadAnnotations(component.canonicalBookId);
    assert.equal(restoredAnns.length, 1);
    assert.equal(restoredAnns[0].note, "keep me");

    // After restore, same digest different fileHash adds an edition instead of creating a new book
    const countBefore = storage.listBooks().length;
    const appendPreview = await storage.previewEpubImportFromPath(env.incoming("d1-v2b.epub", { digestKey: "delA", title: "Deleted Book v2", author: "Same Author" }));
    assert.equal(appendPreview.classification, "existing-book");
    const appendRes = await storage.commitEpubImport(appendPreview);
    assert.equal(appendRes.createdNew, false);
    assert.equal(storage.listBooks().length, countBefore);
    // Existing fileHash reopens without new shard revisions
    const reopen = await storage.previewEpubImportFromPath(a.src);
    assert.equal(reopen.classification, "existing-edition");
    await storage.commitEpubImport(reopen);
    // New import after restore with different digest stays new/independent unless confirmed
    const fresh = await importBook(env, "d4.epub", { digestKey: "delD", title: "Unrelated", author: "Nobody" });
    assert.equal(fresh.preview.classification, "new-book");
    assert.equal(fresh.preview.strongHintCandidates.some((x) => x.canonicalBookId === component.canonicalBookId), false);
    assert.equal(storage.listBooks().length, countBefore + 1);
    assert.equal(ann.id.startsWith("ann_"), true);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

function snapshotDir(dir) {
  const out = {};
  const walk = (abs, rel) => {
    if (!fs.existsSync(abs)) return;
    for (const name of fs.readdirSync(abs).sort()) {
      const child = path.join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      if (fs.statSync(child).isDirectory()) walk(child, r);
      else out[r] = sha256(fs.readFileSync(child));
    }
  };
  walk(dir, "");
  return out;
}

test("digest match on a deleted component with a different bookId allows an independent active book", async () => {
  const env = makeEnv();
  try {
    const { storage, sync } = env;
    await storage.initStorage();
    const digestKey = "anomalyDigest";
    const content = {
      scheme: "epub-text-v1",
      normalizerVersion: 1,
      spineCount: 1,
      chapters: [{ index: 0, href: "c1.xhtml", textHash: sync.text.sha256HexSync(`tv:chapter-text:v1\n${digestKey}`), charCount: 300 }],
      chapterSetDigest: sync.text.sha256HexSync(`tv:chapter-set:v1\ndigest:${digestKey}`),
      textDigest: sync.text.sha256HexSync(`tv:text:v1\ndigest:${digestKey}`),
      totalChars: 300,
      strong: true,
      computedAt: 0,
    };
    const deletedBookId = "bk_" + "f".repeat(32);
    const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
    await storage.writeOwnBookShard(deletedBookId, (shard) => {
      shard.meta = { deleted: { value: true, hlc: { wall: 5000, counter: 0 }, deviceId: device.deviceId, updatedAt: 5000 } };
      shard.editions = [{
        fileHash: "e".repeat(64), size: 100, content, hints: { title: "Anomaly", author: "A" },
        addedAt: 1, addedBy: device.deviceId,
      }];
      shard.hlc = { wall: 5000, counter: 0 };
    });
    assert.equal(storage.listBooks().length, 0);
    // preview identity with same strong digest derives a different bookId (normal derived id)
    const preview = await storage.previewEpubImportFromPath(env.incoming("anomaly.epub", { digestKey, title: "Anomaly", author: "A" }));
    assert.notEqual(preview.identity.bookId, deletedBookId);
    assert.equal(preview.classification, "new-book");
    assert.equal(preview.digestMatchesDeletedComponent, true);
    const res = await storage.commitEpubImport(preview);
    assert.equal(res.createdNew, true);
    const books = storage.listBooks();
    assert.equal(books.length, 1);
    assert.equal(books[0].id, preview.identity.bookId);
    const comps = storage.getBookComponents();
    assert.equal(comps.length, 2);
    const deletedComp = comps.find((c) => c.memberBookIds.includes(deletedBookId));
    assert.equal(deletedComp.deleted, true);
    const activeComp = comps.find((c) => c.memberBookIds.includes(preview.identity.bookId));
    assert.equal(activeComp.deleted, false);
    const ownShard = JSON.parse(fs.readFileSync(path.join(env.root, `books/sync/books/${preview.identity.bookId}/${device.deviceId}.json`), "utf8"));
    assert.equal(ownShard.meta.deleted, undefined);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

/* ================= R4 local remove / restore / hidden growth ================= */

test("component local remove hides all members/deletes local copies without global tombstones; new linked member stays hidden", async () => {
  const env = makeEnv();
  try {
    const { storage } = env;
    await storage.initStorage();
    const a = await importBook(env, "r1.epub", { digestKey: "rA", title: "Remove Me", author: "A" });
    const b = await importBook(env, "r2.epub", { digestKey: "rB", title: "Remove Me", author: "A" });
    await storage.confirmSameWork(b.result.canonicalBookId, a.result.canonicalBookId, "explicit-add-edition");
    const component = storage.getBookComponents()[0];
    const canonical = component.canonicalBookId;
    const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
    // add annotation and progress which must survive local removal
    await storage.setActiveEdition(a.result.canonicalBookId, a.preview.identity.fileHash);
    const anchor = anchorFor(env.sync, a.preview.identity.fileHash, { quote: "Local keep", digestKey: "rA", charLength: 10, originCfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:10)" });
    await storage.createAnnotation(a.result.canonicalBookId, { anchor, color: "1", note: "survive" });
    await storage.setProgressV2(a.result.canonicalBookId, { loc: "epubcfi(/6/2!/4/2/1:0)", percent: 0.5, at: 100, editionFileHash: a.preview.identity.fileHash });
    await storage.flushStorage();
    const syncBefore = snapshotDir(path.join(env.root, "books/sync"));
    const coverPath = path.join(env.root, "state/covers", `${component.memberBookIds[0]}.cover`);
    const port = env.port;
    await port.writeBytesAtomic(coverPath, new Uint8Array([1, 2, 3]));
    const cover2 = path.join(env.root, "state/covers", `${component.memberBookIds[1]}.cover`);
    await port.writeBytesAtomic(cover2, new Uint8Array([4, 5, 6]));

    await storage.removeLocalBook(canonical);
    assert.equal(storage.listBooks().length, 0);
    assert.deepEqual(snapshotDir(path.join(env.root, "books/sync")), syncBefore);
    const lib = JSON.parse(fs.readFileSync(path.join(env.root, "state/library.v2.json"), "utf8"));
    for (const member of component.memberBookIds) {
      assert.equal(lib.books[member].hiddenOnThisDevice, true);
      assert.equal(lib.books[member].caches, undefined);
    }
    for (const e of [a.preview.identity, b.preview.identity]) {
      assert.equal(fs.existsSync(path.join(env.root, `books/files/${e.fileHash}.epub`)), false);
    }
    assert.equal(fs.existsSync(coverPath), false);
    assert.equal(fs.existsSync(cover2), false);
    for (const file of listFilesRecursive(path.join(env.root, "books/sync"))) {
      if (!file.endsWith(".json")) continue;
      const val = JSON.parse(fs.readFileSync(file, "utf8"));
      if (val.kind === "device-book") assert.equal(val.meta?.deleted, undefined);
    }
    // annotations/bookmarks/progress still there
    const anns = await storage.loadAnnotations(canonical);
    assert.equal(anns.length, 1);
    assert.equal(anns[0].note, "survive");

    // restoreLocalBook clears hidden on every member
    await storage.restoreLocalBook(canonical);
    const lib2 = JSON.parse(fs.readFileSync(path.join(env.root, "state/library.v2.json"), "utf8"));
    for (const member of component.memberBookIds) assert.equal(lib2.books[member].hiddenOnThisDevice, undefined);
    assert.equal(storage.listBooks().length, 1);

    // removeLocalBook again -> all hidden; linking a new book keeps the component hidden
    await storage.removeLocalBook(canonical);
    assert.equal(storage.listBooks().length, 0);
    const c = await importBook(env, "r3.epub", { digestKey: "rC", title: "Remove Me", author: "A" });
    assert.equal(storage.listBooks().length, 1);
    await storage.confirmSameWork(c.result.canonicalBookId, canonical, "explicit-add-edition");
    assert.equal(storage.listBooks().length, 0);
    const lib3 = JSON.parse(fs.readFileSync(path.join(env.root, "state/library.v2.json"), "utf8"));
    const mergedComp = storage.getBookComponents().find((x) => x.memberBookIds.includes(c.result.canonicalBookId));
    assert.equal(mergedComp.memberBookIds.length, 3);
    for (const member of mergedComp.memberBookIds) assert.equal(lib3.books[member].hiddenOnThisDevice, true);

    // re-import same fileHash of hidden component clears hidden for all members and opens (no new book)
    const reimport = await storage.previewEpubImportFromPath(a.src);
    assert.equal(reimport.classification, "existing-edition");
    await storage.commitEpubImport(reimport);
    const lib4 = JSON.parse(fs.readFileSync(path.join(env.root, "state/library.v2.json"), "utf8"));
    for (const member of mergedComp.memberBookIds) assert.equal(lib4.books[member].hiddenOnThisDevice, undefined);
    assert.equal(storage.listBooks().length, 1);
    // sync shards still have no meta.deleted
    for (const file of listFilesRecursive(path.join(env.root, "books/sync"))) {
      if (!file.endsWith(".json")) continue;
      const val = JSON.parse(fs.readFileSync(file, "utf8"));
      if (val.kind === "device-book") assert.equal(val.meta?.deleted, undefined);
    }
    assert.equal(device.deviceId.length > 0, true);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

function listFilesRecursive(dir) {
  const out = [];
  const walk = (abs) => {
    if (!fs.existsSync(abs)) return;
    for (const name of fs.readdirSync(abs)) {
      const child = path.join(abs, name);
      if (fs.statSync(child).isDirectory()) walk(child);
      else out.push(child);
    }
  };
  walk(dir);
  return out;
}

/* ================= annotations: CRUD, conflicts, save rejection, pending, placements ================= */

test("annotation CRUD keeps revisions, sync views, explicit APIs, and legacy diff adapter", async () => {
  const env = makeEnv();
  try {
    const { storage, sync } = env;
    await storage.initStorage();
    const imp = await importBook(env, "ann.epub", { digestKey: "annDigest", title: "Annotated", author: "Au" });
    const bookId = imp.result.canonicalBookId;
    const editionHash = imp.preview.identity.fileHash;
    const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
    const anchor = anchorFor(sync, editionHash, {
      quote: "Hello world", digestKey: "annDigest", charLength: 11,
      originCfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:11)",
    });

    // createAnnotation: deterministic id, originAnchors=[anchor], located exact-cfi, no meta.deleted
    const hl = await storage.createAnnotation(bookId, { anchor, color: "1", note: "first note", fav: false });
    const expectedKey = sync.identity.buildSelectionKey(anchor);
    assert.equal(hl.id, `ann_${expectedKey.slice(0, 32)}`);
    assert.equal(hl.sync.pending, false);
    assert.equal(hl.sync.originAnchors.length, 1);
    assert.deepEqual(hl.sync.originAnchors[0], anchor);
    assert.equal(hl.cfi, anchor.originCfi);
    assert.equal(hl.note, "first note");
    assert.equal(hl.color, "1");
    const shardPath = path.join(env.root, `books/sync/books/${bookId}/${device.deviceId}.json`);
    let shard = JSON.parse(fs.readFileSync(shardPath, "utf8"));
    assert.equal(shard.meta.deleted, undefined);
    assert.equal(shard.annotations.length, 1);
    const rec = shard.annotations[0];
    assert.equal(rec.id, hl.id);
    assert.equal(rec.revisions.length, 1);
    assert.equal(rec.revisions[0].op, "create");
    assert.equal(rec.revisions[0].source, "reader");
    assert.equal(rec.placements[editionHash].status, "located");
    assert.equal(rec.placements[editionHash].method, "exact-cfi");
    assert.ok(rec.placements[editionHash].placedKey);
    const createRevId = rec.revisions[0].revId;

    // editAnnotation snapshots full fields, parents = baseRevIds
    const edited = await storage.editAnnotation(bookId, hl.id, { color: "2", note: "edited note", fav: true }, [createRevId]);
    assert.equal(edited.note, "edited note");
    assert.equal(edited.color, "2");
    assert.equal(edited.fav, true);
    shard = JSON.parse(fs.readFileSync(shardPath, "utf8"));
    assert.equal(shard.annotations[0].revisions.length, 2);
    const editRev = shard.annotations[0].revisions[1];
    assert.equal(editRev.op, "edit");
    assert.deepEqual(editRev.parents, [createRevId]);
    assert.equal(editRev.note, "edited note");
    assert.equal(editRev.color, "2");
    assert.equal(editRev.fav, true);
    const versions = await storage.listNoteVersions(bookId, hl.id);
    assert.equal(versions.length, 1);
    assert.equal(versions[0].note, "edited note");
    assert.equal(versions[0].isHead, true);

    // clear note -> undefined
    const cleared = await storage.editAnnotation(bookId, hl.id, { note: "" }, [editRev.revId]);
    assert.equal(cleared.note, undefined);
    assert.equal(cleared.sync.noteVersions[0].note, undefined);
    // restore note for later assertions
    const noted = await storage.editAnnotation(bookId, hl.id, { note: "final note" }, [cleared.sync.noteVersions[0].revId]);
    assert.equal(noted.note, "final note");

    // legacy saveAnnotations diff adapter: add -> create, modify -> edit, remove -> delete
    const list = await storage.loadAnnotations(bookId);
    assert.equal(list.length, 1);
    const legacyNew = {
      id: "legacy-added-id",
      cfi: "epubcfi(/6/2!/4/2/1:20,/6/2!/4/2/1:30)",
      text: "Legacy added",
      color: "3",
      note: "legacy note",
      chapter: "Chapter 1",
      percent: 0.2,
      createdAt: clockNow + 1,
    };
    await storage.saveAnnotations(bookId, [...list.map((x) => ({ ...x, color: "5" })), legacyNew]);
    let after = await storage.loadAnnotations(bookId);
    assert.equal(after.length, 2);
    const added = after.find((x) => x.text === "Legacy added");
    assert.ok(added);
    assert.equal(added.note, "legacy note");
    assert.equal(added.color, "3");
    assert.equal(after.find((x) => x.id === hl.id).color, "5");
    shard = JSON.parse(fs.readFileSync(shardPath, "utf8"));
    assert.equal(shard.annotations.length, 2);
    const addedRec = shard.annotations.find((r) => r.id === added.id);
    assert.equal(addedRec.revisions[0].op, "create");
    // second save unchanged should be a no-op
    const hashBefore = snapshotDir(path.join(env.root, "books/sync"));
    await storage.saveAnnotations(bookId, after);
    assert.deepEqual(snapshotDir(path.join(env.root, "books/sync")), hashBefore);
    // remove legacy added -> delete revision
    await storage.saveAnnotations(bookId, after.filter((x) => x.id !== added.id));
    after = await storage.loadAnnotations(bookId);
    assert.equal(after.length, 1);
    shard = JSON.parse(fs.readFileSync(shardPath, "utf8"));
    const deletedRec = shard.annotations.find((r) => r.id === added.id);
    assert.ok(deletedRec);
    assert.equal(deletedRec.revisions[deletedRec.revisions.length - 1].op, "delete");
    // explicit deleteAnnotation -> tombstone removed from loadAnnotations
    const headNow = (await storage.listNoteVersions(bookId, hl.id))[0].revId;
    await storage.deleteAnnotation(bookId, hl.id, [headNow]);
    assert.equal((await storage.loadAnnotations(bookId)).length, 0);

    // createAnnotation rejects incomplete anchors
    const incomplete = { ...anchor, position: undefined };
    await assert.rejects(storage.createAnnotation(bookId, { anchor: incomplete, color: "1" }), /锚点必须完整|锚点不完整/);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("conflicting annotations reject legacy saveAnnotations with zero disk writes and resolve via merge/confirm", async () => {
  const env = makeEnv();
  try {
    const { storage, sync } = env;
    await storage.initStorage();
    const imp = await importBook(env, "con.epub", { digestKey: "conDigest", title: "Conflict Book", author: "Au" });
    const bookId = imp.result.canonicalBookId;
    const editionHash = imp.preview.identity.fileHash;
    const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
    const anchor = anchorFor(sync, editionHash, {
      quote: "Conflict sentence", digestKey: "conDigest", charLength: 17,
      originCfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:17)",
    });
    const created = await storage.createAnnotation(bookId, { anchor, color: "1", note: "Device A note" });
    const ourShardPath = path.join(env.root, `books/sync/books/${bookId}/${device.deviceId}.json`);
    const ourShard = JSON.parse(fs.readFileSync(ourShardPath, "utf8"));
    const baseRevId = ourShard.annotations[0].revisions[0].revId;
    const baseHlc = ourShard.annotations[0].revisions[0].hlc;

    // inject concurrent device B create (same selection, different note) -> note-diverged
    const devBShardPath = path.join(env.root, `books/sync/books/${bookId}/${DEV_B}.json`);
    await env.port.writeTextAtomic(devBShardPath, JSON.stringify({
      schemaVersion: 2, kind: "device-book", bookId, deviceId: DEV_B,
      updatedAt: 100, hlc: { wall: baseHlc.wall, counter: baseHlc.counter + 5 },
      meta: {}, editions: [],
      annotations: [{
        id: created.id,
        anchor,
        revisions: [{
          revId: `${DEV_B}:1`, deviceId: DEV_B, hlc: { wall: baseHlc.wall, counter: baseHlc.counter + 5 },
          updatedAt: 101, createdAt: 101, source: "reader", parents: [], op: "create",
          color: "2", note: "Device B note", fav: false,
        }],
        placements: {},
      }],
      bookmarks: [],
    }, null, 2));
    await storage.refreshSyncState();

    const conflicted = await storage.loadAnnotations(bookId);
    assert.equal(conflicted.length, 1);
    assert.equal(conflicted[0].note, undefined);
    assert.equal(conflicted[0].sync.conflict.kind, "note-diverged");
    assert.deepEqual(conflicted[0].sync.conflict.noteVersions, ["Device A note", "Device B note"]);
    assert.equal(conflicted[0].sync.noteVersions.length, 2);
    const versions = await storage.listNoteVersions(bookId, created.id);
    assert.deepEqual(versions.map((v) => v.note).sort(), ["Device A note", "Device B note"]);

    // legacy saveAnnotations with any batch must fail and leave disk byte-identical
    const before = snapshotDir(path.join(env.root, "books/sync"));
    const beforeLocal = fs.readFileSync(path.join(env.root, "state/library.v2.json"), "utf8");
    await assert.rejects(storage.saveAnnotations(bookId, conflicted), (err) => err.name === "ConflictError");
    await assert.rejects(storage.saveAnnotations(bookId, [{ ...conflicted[0], note: "overwrite attempt" }]), (err) => err.name === "ConflictError");
    assert.deepEqual(snapshotDir(path.join(env.root, "books/sync")), before);
    assert.equal(fs.readFileSync(path.join(env.root, "state/library.v2.json"), "utf8"), beforeLocal);

    // mergeAnnotationVersions resolves with one head
    advance(2000);
    const heads = conflicted[0].sync.conflict.heads;
    const merged = await storage.mergeAnnotationVersions(bookId, created.id, { color: "3", note: "Merged note", fav: true }, heads);
    assert.equal(merged.sync.conflict, undefined);
    assert.equal(merged.note, "Merged note");
    assert.equal(merged.color, "3");
    assert.equal(merged.fav, true);
    const versionsAfter = await storage.listNoteVersions(bookId, created.id);
    assert.equal(versionsAfter.length, 1);
    assert.equal(versionsAfter[0].note, "Merged note");
    // legacy save works again after resolution
    await storage.saveAnnotations(bookId, await storage.loadAnnotations(bookId));

    // delete vs edit conflict: B edits, A deletes concurrently -> conflict; keep-edit resolves; then delete succeeds
    const headNow = versionsAfter[0].revId;
    const devBEditPath = path.join(env.root, `books/sync/books/${bookId}/${DEV_B}.json`);
    const dB = JSON.parse(fs.readFileSync(devBEditPath, "utf8"));
    dB.annotations[0].revisions.push({
      revId: `${DEV_B}:2`, deviceId: DEV_B, hlc: { wall: 9000, counter: 0 },
      updatedAt: 9001, source: "reader", parents: [headNow], op: "edit", color: "3", note: "Edited on B", fav: true,
    });
    await env.port.writeTextAtomic(devBEditPath, JSON.stringify(dB, null, 2));
    advance(1000);
    await storage.deleteAnnotation(bookId, created.id, [headNow]);
    let delConflict = await storage.loadAnnotations(bookId);
    assert.equal(delConflict.length, 1);
    assert.equal(delConflict[0].sync.conflict.kind, "delete-vs-edit");
    assert.ok(delConflict[0].sync.conflict.deletionRevIds.length === 1);
    assert.equal(delConflict[0].note, undefined);
    await storage.confirmDeleteConflict(bookId, created.id, "keep-edit");
    let kept = await storage.loadAnnotations(bookId);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].sync.conflict, undefined);
    assert.equal(kept[0].note, "Edited on B");
    const keptHead = (await storage.listNoteVersions(bookId, created.id))[0].revId;
    advance(1000);
    await storage.deleteAnnotation(bookId, created.id, [keptHead]);
    assert.equal((await storage.loadAnnotations(bookId)).length, 0);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("pending annotations, manual placement, placement-only homeBookId rules, and bookmarks", async () => {
  const env = makeEnv();
  try {
    const { storage, sync } = env;
    await storage.initStorage();
    const imp = await importBook(env, "pend.epub", { digestKey: "pendDigest", title: "Pending", author: "Au" });
    const bookId = imp.result.canonicalBookId;
    const editionHash = imp.preview.identity.fileHash;
    const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
    // annotation with complete anchor but no origin CFI -> pending
    const anchor = anchorFor(sync, editionHash, {
      quote: "No cfi here", digestKey: "pendDigest", charLength: 11, originCfi: undefined,
    });
    delete anchor.originCfi;
    const pending = await storage.createAnnotation(bookId, { anchor, color: "1", note: "needs place" });
    assert.equal(pending.sync.pending, true);
    assert.equal(pending.sync.pendingReason, "insufficient-anchor");
    assert.equal(pending.cfi, "");
    const items = await storage.listPendingAnnotations(bookId);
    assert.equal(items.length, 1);
    assert.equal(items[0].annotationId, pending.id);
    assert.equal(items[0].reason, "insufficient-anchor");
    // editing pending note still works
    const pVersion = await storage.listNoteVersions(bookId, pending.id);
    const edited = await storage.editAnnotation(bookId, pending.id, { note: "edited while pending" }, [pVersion[0].revId]);
    assert.equal(edited.note, "edited while pending");
    assert.equal(edited.sync.pending, true);
    // manual placement writes located/manual with placedKey and preserves content
    advance(1000);
    const manual = await storage.setManualPlacement(bookId, pending.id, editionHash, "epubcfi(/6/2!/4/2/1:3)");
    assert.equal(manual.status, "located");
    assert.equal(manual.method, "manual");
    assert.equal(manual.cfi, "epubcfi(/6/2!/4/2/1:3)");
    assert.ok(manual.placedKey);
    const placed = await storage.loadAnnotations(bookId);
    assert.equal(placed.length, 1);
    assert.equal(placed[0].sync.pending, false);
    assert.equal(placed[0].note, "edited while pending");
    assert.equal(placed[0].cfi, "epubcfi(/6/2!/4/2/1:3)");
    assert.equal((await storage.listPendingAnnotations(bookId)).length, 0);
    // a later pending placement must not override successful placement in merge
    const shardOwn = JSON.parse(fs.readFileSync(path.join(env.root, `books/sync/books/${bookId}/${device.deviceId}.json`), "utf8"));
    assert.ok(shardOwn.annotations[0].placements[editionHash].placedKey);

    // bookmarks: add dedupe, remove/re-add, pending/manual/bookmark placement-only
    const bmAnchor = anchorFor(sync, editionHash, {
      quote: "", digestKey: "pendDigest", offset: 3, charLength: 1,
      originCfi: "epubcfi(/6/2!/4/2/1:3)",
      contextBefore: "before ", contextAfter: " after",
    });
    const bm = await storage.addBookmark(bookId, bmAnchor);
    assert.equal(bm.id, sync.identity.buildBookmarkId(bmAnchor));
    assert.equal(bm.sync.pending, false);
    assert.equal(bm.sync.anchor.quote, "");
    assert.equal(bm.sync.bookmarkKey, sync.identity.buildBookmarkKey(bmAnchor));
    assert.equal(bm.cfi, "epubcfi(/6/2!/4/2/1:3)");
    const bmAgain = await storage.addBookmark(bookId, bmAnchor);
    assert.equal(bmAgain.id, bm.id);
    const bmShard = JSON.parse(fs.readFileSync(path.join(env.root, `books/sync/books/${bookId}/${device.deviceId}.json`), "utf8"));
    assert.equal(bmShard.bookmarks.length, 1);
    assert.equal(bmShard.bookmarks[0].revisions.length, 1);
    // remove -> gone, re-add -> active without delete conflict
    const bmHeads = bmShard.bookmarks[0].revisions.map((r) => r.revId);
    await storage.removeBookmark(bookId, bm.id, bmHeads);
    assert.equal((await storage.loadBookmarks(bookId)).length, 0);
    advance(1000);
    const bm2 = await storage.addBookmark(bookId, bmAnchor);
    assert.equal(bm2.id, bm.id);
    assert.equal((await storage.loadBookmarks(bookId)).length, 1);
    assert.equal(bm2.sync.deleteConflict, undefined);
    // concurrent bookmark delete conflict marks deleteConflict and blocks legacy save
    const bmRevId = (await storage.loadBookmarks(bookId))[0];
    const bmShard2 = JSON.parse(fs.readFileSync(path.join(env.root, `books/sync/books/${bookId}/${device.deviceId}.json`), "utf8"));
    const bmHead = bmShard2.bookmarks[0].revisions[bmShard2.bookmarks[0].revisions.length - 1].revId;
    await env.port.writeTextAtomic(path.join(env.root, `books/sync/books/${bookId}/${DEV_B}.json`), JSON.stringify({
      schemaVersion: 2, kind: "device-book", bookId, deviceId: DEV_B, updatedAt: 200,
      hlc: { wall: 6100, counter: 0 }, meta: {}, editions: [], annotations: [],
      bookmarks: [{
        id: bm.id, anchor: bmAnchor, placements: {},
        revisions: [{ revId: `${DEV_B}:1`, deviceId: DEV_B, hlc: { wall: 6100, counter: 0 }, updatedAt: 200, parents: [], op: "delete" }],
      }],
    }, null, 2));
    await storage.refreshSyncState();
    const conflictBm = await storage.loadBookmarks(bookId);
    assert.equal(conflictBm.length, 1);
    assert.equal(conflictBm[0].sync.deleteConflict, true);
    await assert.rejects(storage.saveBookmarks(bookId, conflictBm), (err) => err.name === "ConflictError");
    void bmRevId; void device;

    // placement-only homeBookId rule with a 2-member component
    const env2 = makeEnv();
    try {
      const st2 = env2.storage;
      await st2.initStorage();
      const x = await importBook(env2, "pl1.epub", { digestKey: "plA", title: "Place", author: "Au" });
      const y = await importBook(env2, "pl2.epub", { digestKey: "plB", title: "Place", author: "Au" });
      await st2.confirmSameWork(y.result.canonicalBookId, x.result.canonicalBookId, "explicit-add-edition");
      const comp = st2.getBookComponents()[0];
      const bookX = x.result.canonicalBookId;
      const bookY = y.result.canonicalBookId;
      const dev = JSON.parse(fs.readFileSync(path.join(env2.root, "device.json"), "utf8"));
      const baseAnchor = anchorFor(env2.sync, x.preview.identity.fileHash, {
        quote: "Base only in X dir", digestKey: "plA", charLength: 18,
        originCfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:18)",
      });
      const baseId = env2.sync.identity.buildAnnotationId(baseAnchor);
      // base annotation lives only in DEV_B shard inside X directory (not our own shard)
      await env2.port.writeTextAtomic(path.join(env2.root, `books/sync/books/${bookX}/${DEV_B}.json`), JSON.stringify({
        schemaVersion: 2, kind: "device-book", bookId: bookX, deviceId: DEV_B, updatedAt: 10,
        hlc: { wall: 10, counter: 0 }, meta: {}, editions: [], bookmarks: [],
        annotations: [{
          id: baseId, anchor: baseAnchor, placements: {},
          revisions: [{ revId: `${DEV_B}:1`, deviceId: DEV_B, hlc: { wall: 10, counter: 0 }, updatedAt: 10, createdAt: 10, source: "reader", parents: [], op: "create", color: "1", note: "base" }],
        }],
      }, null, 2));
      await st2.refreshSyncState();
      const compView = await st2.loadBookSyncView(x.result.canonicalBookId);
      assert.equal(compView.annotations.length, 1);
      const targetEdition = y.preview.identity.fileHash;
      const placement = {
        editionFileHash: targetEdition, status: "relocated", method: "cross-chapter-text",
        cfi: "epubcfi(/6/4!/4/2/1:0,/6/4!/4/2/1:18)", chapterHash: baseAnchor.chapterHash,
        chapterIndex: 0, chapterHref: "c1.xhtml", placedKey: env2.sync.identity.buildPlacedKey(targetEdition, baseAnchor.chapterHash, "0:0:18", baseAnchor.quoteHash),
        hlc: { wall: 50, counter: 0 }, deviceId: dev.deviceId, updatedAt: 50,
      };
      // writing placement-only to wrong directory Y must fail (no base record there)
      await assert.rejects(st2.appendPlacementOnly(bookY, baseId, { [targetEdition]: placement }), /基础批注/);
      // correct home dir X: creates placement-only record (revisions: []) in our own shard
      await st2.appendPlacementOnly(bookX, baseId, { [targetEdition]: placement });
      const ownXPath = path.join(env2.root, `books/sync/books/${bookX}/${dev.deviceId}.json`);
      const ownX = JSON.parse(fs.readFileSync(ownXPath, "utf8"));
      const poRec = ownX.annotations.find((r) => r.id === baseId);
      assert.ok(poRec);
      assert.deepEqual(poRec.revisions, []);
      assert.ok(poRec.placements[targetEdition]);
      const mergedAfter = await st2.loadBookSyncView(x.result.canonicalBookId);
      assert.equal(mergedAfter.annotations.length, 1);
      assert.ok(mergedAfter.annotations[0].placements[targetEdition]);
      // unlink: reading Y alone does not materialize X's placement-only record
      await st2.unlinkSameWork(bookY, bookX);
      assert.equal((await st2.loadAnnotations(bookY)).length, 0);
      assert.equal((await st2.loadBookSyncView(bookY)).annotations.length, 0);
      const ownXAfter = JSON.parse(fs.readFileSync(ownXPath, "utf8"));
      assert.equal(ownXAfter.annotations.find((r) => r.id === baseId).revisions.length, 0);
      assert.equal(ownXAfter.meta.deleted, undefined);

      // bookmark placement-only same dir rule
      const bmBaseAnchor = anchorFor(env2.sync, x.preview.identity.fileHash, {
        quote: "", digestKey: "plA", offset: 4, charLength: 1, originCfi: "epubcfi(/6/2!/4/2/1:4)",
      });
      const bmBaseId = env2.sync.identity.buildBookmarkId(bmBaseAnchor);
      await env2.port.writeTextAtomic(path.join(env2.root, `books/sync/books/${bookX}/${DEV_B}.json`), JSON.stringify({
        schemaVersion: 2, kind: "device-book", bookId: bookX, deviceId: DEV_B, updatedAt: 10,
        hlc: { wall: 10, counter: 0 }, meta: {}, editions: [], annotations: [],
        bookmarks: [{
          id: bmBaseId, anchor: bmBaseAnchor, placements: {},
          revisions: [{ revId: `${DEV_B}:2`, deviceId: DEV_B, hlc: { wall: 20, counter: 0 }, updatedAt: 20, parents: [], op: "create" }],
        }],
      }, null, 2));
      await env2.port.writeTextAtomic(ownXPath, JSON.stringify(JSON.parse(fs.readFileSync(ownXPath, "utf8")), null, 2));
      await st2.refreshSyncState();
      await assert.rejects(st2.appendBookmarkPlacementOnly(bookY, bmBaseId, { [targetEdition]: placement }), /基础书签/);
      await st2.appendBookmarkPlacementOnly(bookX, bmBaseId, { [targetEdition]: placement });
      const ownX2 = JSON.parse(fs.readFileSync(ownXPath, "utf8"));
      const bmPo = ownX2.bookmarks.find((r) => r.id === bmBaseId);
      assert.ok(bmPo);
      assert.deepEqual(bmPo.revisions, []);
      assert.ok(bmPo.placements[targetEdition]);
      const viewBm = await st2.loadBookSyncView(bookY);
      // bookY is split; its own directory has no base bookmark record (base was in X)
      assert.equal(viewBm.bookmarks.length, 0);
      void comp; void bookId;
    } finally {
      fs.rmSync(env2.root, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

/* ================= progress / stats / device reset / legacy local ================= */

test("progress compat debounce/flush, multi-device merge, stats own-vs-merged, conflict copies and deviceId reset", async () => {
  const env = makeEnv();
  try {
    const { storage, sync } = env;
    await storage.initStorage();
    const imp = await importBook(env, "prog.epub", { digestKey: "progDigest", title: "Progress", author: "Au" });
    const bookId = imp.result.canonicalBookId;
    const editionHash = imp.preview.identity.fileHash;
    const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
    const oldDeviceId = device.deviceId;

    // debounced compat setProgress updates getProgress immediately and writes after flushStorage
    await storage.setProgress(bookId, "epubcfi(/6/2!/4/2/1:0)", 0.2);
    assert.equal(storage.getProgress(bookId).loc, "epubcfi(/6/2!/4/2/1:0)");
    assert.equal(storage.progressAt(bookId), clockNow);
    await storage.flushStorage();
    const ownProgressPath = path.join(env.root, `books/sync/books/${bookId}/progress.${oldDeviceId}.json`);
    assert.ok(fs.existsSync(ownProgressPath));
    let ownProgress = JSON.parse(fs.readFileSync(ownProgressPath, "utf8"));
    assert.equal(ownProgress.kind, "device-progress");
    assert.equal(ownProgress.progress.deviceId, oldDeviceId);
    assert.equal(ownProgress.progress.percent, 0.2);

    // setProgressV2 writes explicit edition/anchor and does not overwrite other device progress
    advance(2000);
    await storage.setProgressV2(bookId, {
      loc: "epubcfi(/6/2!/4/2/1:4)", percent: 0.4, at: clockNow - 500,
      editionFileHash: editionHash, chapterHash: imp.preview.identity.content.chapters[0].textHash,
    });
    ownProgress = JSON.parse(fs.readFileSync(ownProgressPath, "utf8"));
    assert.equal(ownProgress.progress.percent, 0.4);
    assert.equal(ownProgress.progress.editionFileHash, editionHash);
    const otherProgressPath = path.join(env.root, `books/sync/books/${bookId}/progress.${DEV_B}.json`);
    const remoteWall = clockNow + 1_000_000;
    await env.port.writeTextAtomic(otherProgressPath, JSON.stringify({
      schemaVersion: 2, kind: "device-progress", bookId, deviceId: DEV_B,
      updatedAt: remoteWall, hlc: { wall: remoteWall, counter: 0 },
      progress: {
        deviceId: DEV_B, hlc: { wall: remoteWall, counter: 0 }, at: remoteWall,
        loc: "epubcfi(/6/2!/4/2/1:9)", percent: 0.9, editionFileHash: editionHash, updatedAt: remoteWall,
      },
    }, null, 2));
    const ps = await storage.listProgress(bookId);
    assert.deepEqual(Object.keys(ps.byDevice).sort(), [oldDeviceId, DEV_B].sort());
    assert.equal(ps.latest.deviceId, DEV_B);
    assert.equal(ps.local.deviceId, oldDeviceId);
    assert.equal(ps.byDevice[DEV_B].percent, 0.9);
    // getProgress prefers local device over latest remote
    assert.equal(storage.getProgress(bookId).percent, 0.4);
    assert.equal(storage.progressAt(bookId), clockNow - 500);
    assert.deepEqual(storage.lastRead(), { id: bookId, percent: 0.4, at: clockNow - 500 });
    // other-device progress file untouched by our writes
    assert.equal(JSON.parse(fs.readFileSync(otherProgressPath, "utf8")).progress.percent, 0.9);

    // stats own bucket + merged view with conflict copies
    await storage.saveOwnReadingStats({ "2026-11-05": 100, "2026-11-06": 20, "bad": 30, "2026-11-07": -5 });
    assert.deepEqual(await storage.loadOwnReadingStats(), { "2026-11-05": 100, "2026-11-06": 20 });
    const statsDir = path.join(env.root, "books/sync/stats");
    // conflict copy with same deviceId (non canonical filename) -> max per day
    await env.port.writeTextAtomic(path.join(statsDir, `${oldDeviceId}__drv_conflict.json`), JSON.stringify({
      schemaVersion: 2, kind: "device-stats", deviceId: oldDeviceId, updatedAt: 400, hlc: { wall: 400, counter: 0 },
      days: { "2026-11-05": 150, "2026-11-08": 40 },
    }, null, 2));
    // other device bucket -> sums by date
    await env.port.writeTextAtomic(path.join(statsDir, `${DEV_B}.json`), JSON.stringify({
      schemaVersion: 2, kind: "device-stats", deviceId: DEV_B, updatedAt: 500, hlc: { wall: 500, counter: 0 },
      days: { "2026-11-05": 70, "2026-11-06": 10 },
    }, null, 2));
    const merged = await storage.loadMergedReadingStats();
    assert.deepEqual(merged.byDevice[oldDeviceId], { "2026-11-05": 150, "2026-11-06": 20, "2026-11-08": 40 });
    assert.deepEqual(merged.byDevice[DEV_B], { "2026-11-05": 70, "2026-11-06": 10 });
    assert.deepEqual(merged.totalByDate, { "2026-11-05": 220, "2026-11-06": 30, "2026-11-08": 40 });
    assert.ok(merged.diagnostics.some((d) => d.includes("same-device-conflict")));
    // own ledger remains own only; saveReadingStats only touches own canonical file
    assert.deepEqual(await storage.loadReadingStats(), { "2026-11-05": 100, "2026-11-06": 20 });
    const otherBefore = fs.readFileSync(path.join(statsDir, `${DEV_B}.json`), "utf8");
    await storage.saveReadingStats({ "2026-11-05": 120, "2026-11-06": 20 });
    assert.deepEqual(await storage.loadOwnReadingStats(), { "2026-11-05": 120, "2026-11-06": 20 });
    assert.equal(fs.readFileSync(path.join(statsDir, `${DEV_B}.json`), "utf8"), otherBefore);
    // no old stats files materialized
    assert.equal(fs.existsSync(path.join(env.root, "books/stats.json")), false);
    assert.equal(fs.existsSync(path.join(env.root, "state/stats.json")), false);

    // reset deviceId: old stats/progress buckets kept and still merged; new writes go to new bucket only
    const oldStatsText = fs.readFileSync(path.join(statsDir, `${oldDeviceId}.json`), "utf8");
    const oldProgressText = fs.readFileSync(ownProgressPath, "utf8");
    const newDeviceId = await storage.resetDeviceId();
    assert.notEqual(newDeviceId, oldDeviceId);
    assert.match(newDeviceId, /^dev_[0-9a-f-]{36}$/);
    assert.equal(fs.readFileSync(path.join(statsDir, `${oldDeviceId}.json`), "utf8"), oldStatsText);
    assert.equal(fs.readFileSync(ownProgressPath, "utf8"), oldProgressText);
    const afterResetMerged = await storage.loadMergedReadingStats();
    assert.ok(afterResetMerged.byDevice[oldDeviceId]);
    assert.equal(fs.existsSync(path.join(statsDir, `${newDeviceId}.json`)), false);
    await storage.saveOwnReadingStats({ "2026-11-09": 55 });
    assert.ok(fs.existsSync(path.join(statsDir, `${newDeviceId}.json`)));
    assert.equal(fs.readFileSync(path.join(statsDir, `${oldDeviceId}.json`), "utf8"), oldStatsText);
    const merged2 = await storage.loadMergedReadingStats();
    assert.equal(merged2.byDevice[newDeviceId]["2026-11-09"], 55);
    // conflict copy for the old deviceId still participates (same-device max 150)
    assert.equal(merged2.byDevice[oldDeviceId]["2026-11-05"], 150);
    assert.equal(merged2.totalByDate["2026-11-05"], 150 + 70);
    assert.equal(merged2.totalByDate["2026-11-09"], 55);
    // new progress writes go to new device file; old progress files retained
    advance(2000);
    await storage.setProgressV2(bookId, { loc: "epubcfi(/6/2!/4/2/1:12)", percent: 0.6, at: clockNow, editionFileHash: editionHash });
    assert.ok(fs.existsSync(path.join(env.root, `books/sync/books/${bookId}/progress.${newDeviceId}.json`)));
    assert.equal(fs.readFileSync(ownProgressPath, "utf8"), oldProgressText);
    assert.equal(storage.getProgress(bookId).loc, "epubcfi(/6/2!/4/2/1:12)");
    // components still include old-device shards
    assert.equal(storage.listBooks().length, 1);
    assert.equal(storage.listBooks()[0].id, bookId);
    assert.ok(sync);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("legacy local PDF import/annotations/bookmarks/progress/remove and delete purge annotations", async () => {
  const env = makeEnv();
  try {
    const { storage } = env;
    await storage.initStorage();
    const pdf = await storage.importLegacyLocalBook({ kind: "pdf", title: "My PDF", author: "A", bytes: new TextEncoder().encode("%PDF-data") });
    assert.equal(pdf.kind, "pdf");
    assert.equal(pdf.syncable, false);
    assert.equal(storage.listBooks().length, 1);
    assert.equal((await storage.loadAnnotations(pdf.id)).length, 0);
    await storage.saveAnnotations(pdf.id, [{
      id: "pdf-ann", cfi: "3", text: "PDF text", color: "2", note: "local note", createdAt: 1, percent: 0.1,
    }]);
    const loadedPdfAnns = await storage.loadAnnotations(pdf.id);
    assert.equal(loadedPdfAnns.length, 1);
    assert.equal(loadedPdfAnns[0].note, "local note");
    await storage.saveBookmarks(pdf.id, [{ id: "pdf-bm", cfi: "4", percent: 0.2, createdAt: 2 }]);
    assert.equal((await storage.loadBookmarks(pdf.id)).length, 1);
    await storage.setProgress(pdf.id, "7", 0.7);
    assert.equal(storage.getProgress(pdf.id).loc, "7");
    assert.equal(storage.progressAt(pdf.id), clockNow);
    const pdfBytes = await storage.getBytes(pdf);
    assert.equal(Buffer.from(pdfBytes).toString("utf8"), "%PDF-data");
    // legacy annotations/bookmarks never create sync shards
    assert.equal(fs.existsSync(path.join(env.root, "books/sync/books")), true);
    assert.equal(fs.readdirSync(path.join(env.root, "books/sync/books")).length, 0);
    await storage.removeLocalBook(pdf.id);
    assert.equal(storage.listBooks().length, 0);

    // delete purge annotations
    const imp = await importBook(env, "purge.epub", { digestKey: "purgeDigest", title: "Purge", author: "Au" });
    const bookId = imp.result.canonicalBookId;
    const anchor = anchorFor(env.sync, imp.preview.identity.fileHash, {
      quote: "Purge me", digestKey: "purgeDigest", charLength: 8,
      originCfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:8)",
    });
    await storage.createAnnotation(bookId, { anchor, color: "1", note: "to purge" });
    assert.equal((await storage.loadAnnotations(bookId)).length, 1);
    advance(2000);
    await storage.deleteBookEverywhere(bookId, { purgeAnnotations: true });
    assert.equal(storage.listBooks().length, 0);
    assert.equal((await storage.loadAnnotations(bookId)).length, 0);
    const shardPath = path.join(env.root, `books/sync/books/${bookId}/${JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8")).deviceId}.json`);
    let shard = JSON.parse(fs.readFileSync(shardPath, "utf8"));
    assert.equal(shard.meta.deleted.value, true);
    assert.ok(shard.annotations[0].revisions.some((r) => r.op === "delete"));
    advance(2000);
    await storage.restoreBookEverywhere(bookId);
    assert.equal(storage.listBooks().length, 1);
    shard = JSON.parse(fs.readFileSync(shardPath, "utf8"));
    assert.equal(shard.meta.deleted.value, false);
    assert.equal((await storage.loadAnnotations(bookId)).length, 0);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

/* ================= P2-1 corrupt / unknown-version local writes ================= */

function quarantineFiles(env) {
  const dir = path.join(env.root, "state/quarantine");
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (abs) => {
    for (const name of fs.readdirSync(abs)) {
      const child = path.join(abs, name);
      if (fs.statSync(child).isDirectory()) walk(child);
      else out.push({ path: child, bytes: fs.readFileSync(child) });
    }
  };
  walk(dir);
  return out;
}

test("P2-1: schemaVersion=3 shards or corrupt JSON reject every local mutate and preserve file bytes", async () => {
  // Each case starts from a fresh root so previous mutations/caches cannot mask errors.
  for (const variant of ["version3", "bad-json"]) {
    // ---- book shard: annotation, bookmark and metadata (fav) writes ----
    {
      const env = makeEnv();
      try {
        const { storage } = env;
        await storage.initStorage();
        const imp = await importBook(env, "guard.epub", { digestKey: "guardDigest", title: "Guard", author: "A" });
        const bookId = imp.result.canonicalBookId;
        const editionHash = imp.preview.identity.fileHash;
        const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
        const shardPath = path.join(env.root, `books/sync/books/${bookId}/${device.deviceId}.json`);
        const payload = variant === "version3"
          ? JSON.stringify({ schemaVersion: 3, kind: "device-book", bookId, deviceId: device.deviceId, meta: {}, editions: [], annotations: [], bookmarks: [] })
          : "{ not valid json";
        fs.writeFileSync(shardPath, payload);
        const bytesBefore = fs.readFileSync(shardPath);
        const anchor = anchorFor(env.sync, editionHash, { quote: "Guard quote", digestKey: "guardDigest", charLength: 11 });
        const revision = {
          revId: `${device.deviceId}:900`, deviceId: device.deviceId, hlc: { wall: clockNow, counter: 1 },
          updatedAt: clockNow, createdAt: clockNow, source: "reader", parents: [], op: "create", color: "1",
        };
        await assert.rejects(storage.appendAnnotationRevision(bookId, "ann-guard", revision, anchor),
          (e) => variant === "version3" ? e.code === "SCHEMA_VERSION_UNSUPPORTED" : e.code === "CORRUPT_SHARD");
        assert.deepEqual(fs.readFileSync(shardPath), bytesBefore);
        await assert.rejects(storage.appendBookmarkRevision(bookId, "bm-guard", { ...revision, revId: `${device.deviceId}:901` }, anchor),
          (e) => variant === "version3" ? e.code === "SCHEMA_VERSION_UNSUPPORTED" : e.code === "CORRUPT_SHARD");
        assert.deepEqual(fs.readFileSync(shardPath), bytesBefore);
        const meta = storage.listBooks()[0];
        await assert.rejects(storage.upsertBook({ ...meta, fav: true }),
          (e) => variant === "version3" ? e.code === "SCHEMA_VERSION_UNSUPPORTED" : e.code === "CORRUPT_SHARD");
        assert.deepEqual(fs.readFileSync(shardPath), bytesBefore);
        if (variant === "bad-json") {
          assert.ok(quarantineFiles(env).some((f) => f.bytes.equals(bytesBefore)), "corrupt shard must be quarantined");
        }
      } finally {
        fs.rmSync(env.root, { recursive: true, force: true });
      }
    }

    // ---- progress shard ----
    {
      const env = makeEnv();
      try {
        const { storage } = env;
        await storage.initStorage();
        const imp = await importBook(env, "prog-guard.epub", { digestKey: "progGuard", title: "Prog", author: "A" });
        const bookId = imp.result.canonicalBookId;
        const editionHash = imp.preview.identity.fileHash;
        const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
        const progressPath = path.join(env.root, `books/sync/books/${bookId}/progress.${device.deviceId}.json`);
        const payload = variant === "version3"
          ? JSON.stringify({ schemaVersion: 3, kind: "device-progress", bookId, deviceId: device.deviceId, progress: { loc: "keep", percent: 0.1 } })
          : "{{ broken progress";
        fs.writeFileSync(progressPath, payload);
        const bytesBefore = fs.readFileSync(progressPath);
        await assert.rejects(
          storage.setProgressV2(bookId, { loc: "new-loc", percent: 0.9, at: clockNow, editionFileHash: editionHash }),
          (e) => variant === "version3" ? e.code === "SCHEMA_VERSION_UNSUPPORTED" : e.code === "CORRUPT_SHARD",
        );
        assert.deepEqual(fs.readFileSync(progressPath), bytesBefore);
        if (variant === "bad-json") {
          assert.ok(quarantineFiles(env).some((f) => f.bytes.equals(bytesBefore)), "corrupt progress shard must be quarantined");
        }
      } finally {
        fs.rmSync(env.root, { recursive: true, force: true });
      }
    }

    // ---- stats shard ----
    {
      const env = makeEnv();
      try {
        const { storage } = env;
        await storage.initStorage();
        await importBook(env, "stats-guard.epub", { digestKey: "statsGuard", title: "Stats", author: "A" });
        const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
        const statsPath = path.join(env.root, `books/sync/stats/${device.deviceId}.json`);
        const payload = variant === "version3"
          ? JSON.stringify({ schemaVersion: 3, kind: "device-stats", deviceId: device.deviceId, days: { "2026-11-05": 999 } })
          : "not-json-stats";
        fs.writeFileSync(statsPath, payload);
        const bytesBefore = fs.readFileSync(statsPath);
        await assert.rejects(storage.saveOwnReadingStats({ "2026-11-06": 10 }),
          (e) => variant === "version3" ? e.code === "SCHEMA_VERSION_UNSUPPORTED" : e.code === "CORRUPT_SHARD");
        assert.deepEqual(fs.readFileSync(statsPath), bytesBefore);
        await assert.rejects(storage.loadOwnReadingStats(),
          (e) => variant === "version3" ? e.code === "SCHEMA_VERSION_UNSUPPORTED" : e.code === "CORRUPT_SHARD");
        assert.deepEqual(fs.readFileSync(statsPath), bytesBefore);
        if (variant === "bad-json") {
          assert.ok(quarantineFiles(env).some((f) => f.bytes.equals(bytesBefore)), "corrupt stats shard must be quarantined");
        }
      } finally {
        fs.rmSync(env.root, { recursive: true, force: true });
      }
    }

    // ---- links shard ----
    {
      const env = makeEnv();
      try {
        const { storage } = env;
        await storage.initStorage();
        const a = await importBook(env, "link-a.epub", { digestKey: "linkGuardA", title: "Link A", author: "A" });
        const b = await importBook(env, "link-b.epub", { digestKey: "linkGuardB", title: "Link B", author: "B" });
        const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
        const linksPath = path.join(env.root, `books/sync/links/${device.deviceId}.json`);
        const payload = variant === "version3"
          ? JSON.stringify({ schemaVersion: 3, kind: "device-links", deviceId: device.deviceId, links: [{ id: "keep", kind: "confirmed-same-work" }] })
          : "{broken links";
        fs.writeFileSync(linksPath, payload);
        const bytesBefore = fs.readFileSync(linksPath);
        await assert.rejects(storage.confirmSameWork(b.result.canonicalBookId, a.result.canonicalBookId, "hint-prompt"),
          (e) => variant === "version3" ? e.code === "SCHEMA_VERSION_UNSUPPORTED" : e.code === "CORRUPT_SHARD");
        assert.deepEqual(fs.readFileSync(linksPath), bytesBefore);
        if (variant === "bad-json") {
          assert.ok(quarantineFiles(env).some((f) => f.bytes.equals(bytesBefore)), "corrupt links shard must be quarantined");
        }
      } finally {
        fs.rmSync(env.root, { recursive: true, force: true });
      }
    }
  }
});

test("P3-3: corrupt/newer local library is quarantined, restored from backup or rejected (never silently empty)", async () => {
  // (a) corrupt library with a pre-sync backup restores it instead of falling back to an empty shelf
  {
    const env = makeEnv();
    try {
      const { storage } = env;
      await storage.initStorage();
      const imp = await importBook(env, "lib-backup.epub", { digestKey: "libBackup", title: "Backup Book", author: "A" });
      const backup = await storage.createBackup(env.port, "pre-sync", clockNow);
      assert.ok(fs.existsSync(path.join(env.root, `backups/${backup.backupId}/state/library.v2.json`)));
      const libPath = path.join(env.root, "state/library.v2.json");
      fs.writeFileSync(libPath, "{broken local library");
      const bad = fs.readFileSync(libPath);
      // Local mutation must not overwrite the corrupt library either.
      await assert.rejects(storage.setActiveEdition(imp.result.canonicalBookId, imp.preview.identity.fileHash),
        (e) => e.code === "CORRUPT_SHARD");
      assert.deepEqual(fs.readFileSync(libPath), bad);
      await storage.initStorage();
      assert.equal(storage.listBooks().length, 1);
      assert.equal(storage.listBooks()[0].title, "Backup Book");
      const recovered = JSON.parse(fs.readFileSync(libPath, "utf8"));
      assert.equal(recovered.schemaVersion, 2);
      assert.ok(quarantineFiles(env).some((f) => f.bytes.equals(bad)), "corrupt local library must be quarantined");
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }
  // (b) corrupt library without any backup: reject startup with a clear error, preserve bytes
  {
    const env = makeEnv();
    try {
      const { storage } = env;
      await storage.initStorage();
      const imp = await importBook(env, "lib-no-backup.epub", { digestKey: "libNoBackup", title: "No Backup", author: "A" });
      const libPath = path.join(env.root, "state/library.v2.json");
      fs.writeFileSync(libPath, "not-json-library");
      const bad = fs.readFileSync(libPath);
      const meta = storage.listBooks()[0];
      await assert.rejects(storage.upsertBook({ ...meta, title: "Changed", titleEdited: true }),
        (e) => e.code === "CORRUPT_SHARD");
      assert.deepEqual(fs.readFileSync(libPath), bad);
      await assert.rejects(storage.initStorage(), (e) => e.code === "LOCAL_LIBRARY_CORRUPT");
      assert.deepEqual(fs.readFileSync(libPath), bad);
      assert.ok(quarantineFiles(env).some((f) => f.bytes.equals(bad)), "corrupt local library must be quarantined");
      assert.equal(imp.result.createdNew, true);
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }
  // (c) schemaVersion > 2 local library: reject and never overwrite
  {
    const env = makeEnv();
    try {
      const { storage } = env;
      await storage.initStorage();
      const imp = await importBook(env, "lib-v3.epub", { digestKey: "libV3", title: "V3", author: "A" });
      const libPath = path.join(env.root, "state/library.v2.json");
      const future = JSON.stringify({ schemaVersion: 3, deviceId: "future", updatedAt: 1, books: { future: { bookId: "future", legacyIds: [], editions: {} } } });
      fs.writeFileSync(libPath, future);
      const bytesBefore = fs.readFileSync(libPath);
      await assert.rejects(storage.initStorage(), (e) => e.code === "SCHEMA_VERSION_UNSUPPORTED");
      assert.deepEqual(fs.readFileSync(libPath), bytesBefore);
      // Mutations must reject before overwriting a newer-version local library.
      await assert.rejects(storage.setActiveEdition(imp.result.canonicalBookId, imp.preview.identity.fileHash),
        (e) => e.code === "SCHEMA_VERSION_UNSUPPORTED");
      assert.deepEqual(fs.readFileSync(libPath), bytesBefore);
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }
});

test("P3-1: new import fingerprint failure records LocalBook.fingerprintPending with no sync shard", async () => {
  const env = makeEnv();
  try {
    const { storage } = env;
    await storage.initStorage();
    const realInspect = env.port.inspectEpub.bind(env.port);
    const badSrc = env.incoming("broken-new.epub", { digestKey: "brokenNew" });
    env.port.inspectEpub = async (src) => {
      if (src === badSrc) throw new Error("EPUB ZIP 解析失败：corrupt");
      return await realInspect(src);
    };
    await assert.rejects(storage.previewEpubImportFromPath(badSrc),
      (e) => e.fingerprintPending === true && /已保存为本地待重试书籍/.test(e.message));
    let books = storage.listBooks();
    assert.equal(books.length, 1);
    assert.equal(books[0].syncable, false);
    assert.equal(books[0].kind, "epub");
    assert.equal(books[0].title, "broken-new");
    assert.match(books[0].id, /^bk_local_[0-9a-f]{24}$/);
    const lib = JSON.parse(fs.readFileSync(path.join(env.root, "state/library.v2.json"), "utf8"));
    const pending = lib.books[books[0].id];
    assert.ok(pending.fingerprintPending);
    assert.equal(pending.fingerprintPending.fileHash, sha256(fs.readFileSync(badSrc)));
    assert.match(pending.fingerprintPending.reason, /ZIP 解析失败/);
    assert.ok(pending.fingerprintPending.detectedAt > 0);
    assert.equal(pending.legacyLocal.kind, "epub");
    assert.ok(fs.existsSync(pending.legacyLocal.filePath));
    assert.deepEqual(fs.readFileSync(pending.legacyLocal.filePath), fs.readFileSync(badSrc));
    // no synchronized bookId/shard was published
    assert.equal(fs.readdirSync(path.join(env.root, "books/sync/books")).length, 0);

    // Re-importing the same bad file reuses the pending card instead of duplicating.
    await assert.rejects(storage.previewEpubImportFromPath(badSrc), (e) => e.fingerprintPending === true);
    assert.equal(storage.listBooks().length, 1);

    // Byte import also records pending with the original filename and cleans the temp file.
    const bytes = new TextEncoder().encode("BROKEN-EPUB-BYTES");
    env.port.inspectEpub = async () => { throw new Error("EPUB 缺少 OPF"); };
    await assert.rejects(storage.previewEpubImportFromBytes("named-broken.epub", bytes),
      (e) => e.fingerprintPending === true);
    books = storage.listBooks();
    assert.equal(books.length, 2);
    const named = books.find((b) => b.title === "named-broken");
    assert.ok(named);
    const lib2 = JSON.parse(fs.readFileSync(path.join(env.root, "state/library.v2.json"), "utf8"));
    const pending2 = lib2.books[named.id];
    assert.equal(pending2.fingerprintPending.fileHash, sha256(bytes));
    assert.deepEqual(fs.readFileSync(pending2.legacyLocal.filePath), Buffer.from(bytes));
    const tmpDir = path.join(env.root, "state/import-tmp");
    assert.equal(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).length : 0, 0);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("P3-4: path helpers reject traversal/URL schemes and keep external read paths normalized", () => {
  const layout = createLoader().load("src/shared/sync/layout.ts");
  assert.equal(layout.assertSafeLogicalRel("books\\sync\\a.json"), "books/sync/a.json");
  assert.equal(layout.joinLogical("/root/app", "books/files/./a.json"), "/root/app/books/files/a.json");
  assert.throws(() => layout.assertSafeLogicalRel("books/../evil"), /\.\./);
  assert.throws(() => layout.joinLogical("/root/app", "../evil"), /\.\./);
  assert.throws(() => layout.assertSafeLogicalRel("/absolute"), /绝对/);
  assert.throws(() => layout.assertSafeLogicalRel("file:///etc/passwd"), /协议/);
  const root = "/root/app";
  assert.equal(layout.resolveNativeStoragePath(root, "books/file.json"), "/root/app/books/file.json");
  assert.equal(layout.resolveNativeStoragePath(`${root}/`, "books"), "/root/app/books");
  assert.equal(layout.resolveNativeStoragePath(root, `${root}/books`), "/root/app/books");
  assert.equal(layout.resolveNativeStoragePath(root, "/tmp/source.epub", { allowOutside: true }), "/tmp/source.epub");
  assert.throws(() => layout.resolveNativeStoragePath(root, "books/../../outside"), /\.\./);
  assert.throws(() => layout.resolveNativeStoragePath(root, `${root}/../evil`), /\.\./);
  assert.throws(() => layout.resolveNativeStoragePath(root, "/etc/passwd"), /越出/);
  assert.throws(() => layout.resolveNativeStoragePath(root, "file:///etc/passwd"), /协议/);

  // Windows native roots/relative paths are normalized to canonical '/'-separated paths.
  const winRoot = "C:\\Users\\runner\\AppData\\Roaming\\TauriView";
  const winRootPosix = "C:/Users/runner/AppData/Roaming/TauriView";
  assert.equal(layout.joinLogical(winRoot, "books\\files\\a.json"), `${winRootPosix}/books/files/a.json`);
  assert.equal(layout.joinLogical(`${winRoot}\\`, "books/files/a.json"), `${winRootPosix}/books/files/a.json`);
  assert.equal(layout.joinLogical("C:\\", "books/files/a.json"), "C:/books/files/a.json");
  assert.ok(!layout.joinLogical(winRoot, "books/files/a.json").includes("\\"));
  assert.equal(layout.resolveNativeStoragePath(winRoot, "books\\file.json"), `${winRootPosix}/books/file.json`);
  assert.equal(
    layout.resolveNativeStoragePath(winRoot, "C:\\Users\\runner\\AppData\\Roaming\\TauriView\\books"),
    `${winRootPosix}/books`,
  );
  assert.equal(layout.resolveNativeStoragePath(winRoot, "D:\\Books\\a.epub", { allowOutside: true }), "D:/Books/a.epub");
  assert.throws(() => layout.resolveNativeStoragePath(winRoot, "C:\\Users\\runner\\outside"), /越出/);
  assert.throws(() => layout.resolveNativeStoragePath(winRoot, "books\\..\\..\\outside"), /\.\./);
  assert.throws(() => layout.assertSafeLogicalRel("C:\\Windows\\system32"), /绝对/);
});

/* ================= P3-6 integrated relocation closure ================= */

test("integration case 2: adding a same-digest edition relocates annotations into placement-only and keeps failures pending", async () => {
  const env = makeEnv();
  try {
    const { storage, sync } = env;
    await storage.initStorage();
    const a = await importBook(env, "reloc-a.epub", { digestKey: "relocSame", title: "Reloc", author: "A" });
    const bookId = a.result.canonicalBookId;
    const ed1 = a.preview.identity.fileHash;
    const chapterHash = sync.text.sha256HexSync("tv:chapter-text:v1\nrelocSame");
    const goodAnchor = anchorFor(sync, ed1, {
      quote: "Reloc text alpha", digestKey: "relocSame", offset: 6,
      contextBefore: "intro ", contextAfter: " tail",
      originCfi: "epubcfi(/6/2!/4/2/1:6,/6/2!/4/2/1:22)",
    });
    const badAnchor = anchorFor(sync, ed1, {
      quote: "Missing phrase", digestKey: "relocSame", offset: 0,
      originCfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:14)",
    });
    const annGood = await storage.createAnnotation(bookId, { anchor: goodAnchor, color: "1", note: "good" });
    const annBad = await storage.createAnnotation(bookId, { anchor: badAnchor, color: "2", note: "bad" });
    // Same chapterSetDigest, different fileHash -> second edition in the same book
    const a2 = await importBook(env, "reloc-a2.epub", { digestKey: "relocSame", title: "Reloc", author: "A" });
    assert.equal(a2.result.canonicalBookId, bookId);
    assert.equal(a2.result.createdNew, false);
    const ed2 = a2.preview.identity.fileHash;
    assert.notEqual(ed2, ed1);
    const book = storage.listBooks()[0];
    assert.equal(book.editions.length, 2);
    assert.equal(book.activeEditionHash, ed2);

    const chapters = [{
      chapterIndex: 0, chapterHash, chapterHref: "c1.xhtml", chapterTitle: "Chapter 1",
      index: sync.relocate.makeChapterTextIndex("intro Reloc text alpha tail"),
    }];
    const mkCfi = ({ offset, charLength }) => `epubcfi(/6/2!/4/2/1:${offset},/6/2!/4/2/1:${offset + charLength})`;
    const hlc = { wall: 1, counter: 1 };
    const goodPlacement = sync.relocate.decidePlacement({
      anchor: goodAnchor, targetFileHash: ed2, chapters, allowCrossChapter: true, makeCfi: mkCfi,
      hlc, deviceId: "dev_00000000-0000-4000-8000-00000000000a", updatedAt: 1,
    });
    assert.equal(goodPlacement.status, "relocated");
    assert.equal(goodPlacement.method, "text-context");
    assert.ok(goodPlacement.placedKey);
    const badPlacement = sync.relocate.decidePlacement({
      anchor: badAnchor, targetFileHash: ed2, chapters, allowCrossChapter: true, makeCfi: mkCfi,
      hlc, deviceId: "dev_00000000-0000-4000-8000-00000000000a", updatedAt: 1,
    });
    assert.equal(badPlacement.status, "pending");
    assert.equal(badPlacement.reason, "text-not-found");
    assert.equal(badPlacement.placedKey, undefined);

    // Background relocation writes placement-only into the annotation homeBookId directory.
    await storage.appendPlacementOnly(bookId, annGood.id, { [ed2]: goodPlacement });
    await storage.appendPlacementOnly(bookId, annBad.id, { [ed2]: badPlacement });
    const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
    const shard = JSON.parse(fs.readFileSync(path.join(env.root, `books/sync/books/${bookId}/${device.deviceId}.json`), "utf8"));
    const recGood = shard.annotations.find((r) => r.id === annGood.id);
    const recBad = shard.annotations.find((r) => r.id === annBad.id);
    assert.equal(recGood.placements[ed2].status, "relocated");
    assert.equal(recGood.placements[ed2].placedKey, goodPlacement.placedKey);
    assert.equal(recBad.placements[ed2].status, "pending");
    assert.equal(recBad.placements[ed2].reason, "text-not-found");

    const loaded = await storage.loadAnnotations(bookId);
    assert.equal(loaded.length, 2);
    const good = loaded.find((x) => x.id === annGood.id);
    assert.equal(good.sync.pending, false);
    assert.equal(good.sync.placements[ed2].status, "relocated");
    assert.match(good.cfi, /^epubcfi/);
    assert.equal(good.note, "good");
    const bad = loaded.find((x) => x.id === annBad.id);
    assert.equal(bad.sync.pending, true);
    assert.equal(bad.sync.pendingReason, "text-not-found");
    assert.equal(bad.cfi, "");
    assert.equal(bad.note, "bad");
    const pending = await storage.listPendingAnnotations(bookId);
    assert.deepEqual(pending.map((x) => x.annotationId), [annBad.id]);
    assert.equal(pending[0].reason, "text-not-found");
    assert.equal(pending[0].note, "bad");
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("integration case 4/16: confirm same work + cross-version placedKey merge keeps originAnchors/notes, unlink keeps home data separate", async () => {
  const env = makeEnv();
  try {
    const { storage, sync } = env;
    await storage.initStorage();
    const a = await importBook(env, "work-a.epub", { digestKey: "workA", title: "Work A", author: "A" });
    const b = await importBook(env, "work-b.epub", { digestKey: "workB", title: "Work B", author: "B" });
    const bookA = a.result.canonicalBookId;
    const bookB = b.result.canonicalBookId;
    const hashA = a.preview.identity.fileHash;
    const hashB = b.preview.identity.fileHash;
    const chapterHashA = sync.text.sha256HexSync("tv:chapter-text:v1\nworkA");
    const quote = "Shared quote";
    const anchorA = anchorFor(sync, hashA, {
      quote, digestKey: "workA", offset: 0,
      originCfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:12)",
    });
    const anchorB = anchorFor(sync, hashB, {
      quote, digestKey: "workB", offset: 0,
      originCfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:12)",
    });
    const annA = await storage.createAnnotation(bookA, { anchor: anchorA, color: "1", note: "note A" });
    const annB = await storage.createAnnotation(bookB, { anchor: anchorB, color: "2", note: "note B" });

    await storage.confirmSameWork(bookB, bookA, "hint-prompt");
    assert.equal(storage.listBooks().length, 1);
    const component = storage.getBookComponents()[0];
    assert.equal(component.memberBookIds.length, 2);

    // Relocate B's annotation onto A's edition (cross-chapter fallback because chapter hashes differ).
    const targetChapters = [{
      chapterIndex: 0, chapterHash: chapterHashA, chapterHref: "c1.xhtml", chapterTitle: "Chapter 1",
      index: sync.relocate.makeChapterTextIndex(quote),
    }];
    const placementBOnA = sync.relocate.decidePlacement({
      anchor: anchorB, targetFileHash: hashA, chapters: targetChapters, allowCrossChapter: true,
      makeCfi: () => "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:12)",
      hlc: { wall: 1, counter: 1 }, deviceId: "dev_00000000-0000-4000-8000-00000000000a", updatedAt: 1,
    });
    assert.equal(placementBOnA.status, "relocated");
    assert.equal(placementBOnA.method, "cross-chapter-text");
    assert.ok(placementBOnA.placedKey);
    const preView = await storage.loadBookSyncView(bookA);
    const preA = preView.annotations.find((x) => x.id === annA.id);
    assert.equal(preA.placements[hashA].placedKey, placementBOnA.placedKey);

    // placement-only goes only to B's home book directory
    await storage.appendPlacementOnly(bookB, annB.id, { [hashA]: placementBOnA });
    const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
    const shardB = JSON.parse(fs.readFileSync(path.join(env.root, `books/sync/books/${bookB}/${device.deviceId}.json`), "utf8"));
    const shardA = JSON.parse(fs.readFileSync(path.join(env.root, `books/sync/books/${bookA}/${device.deviceId}.json`), "utf8"));
    assert.ok(shardB.annotations.find((r) => r.id === annB.id).placements[hashA]);
    assert.ok(!shardA.annotations.some((r) => r.id === annB.id));

    const mergedView = await storage.loadBookSyncView(bookA);
    assert.equal(mergedView.annotations.length, 1);
    const merged = mergedView.annotations[0];
    assert.equal(merged.id, [annA.id, annB.id].sort()[0]);
    assert.equal(merged.originAnchors.length, 2);
    assert.deepEqual(merged.originAnchors.map((x) => x.originFileHash).sort(), [hashA, hashB].sort());
    assert.equal(merged.placements[hashA].status, "located");
    assert.equal(merged.placements[hashA].placedKey, placementBOnA.placedKey);
    assert.equal(merged.placements[hashB].status, "located");
    assert.equal(merged.conflict.kind, "note-diverged");
    assert.deepEqual(merged.conflict.noteVersions.slice().sort(), ["note A", "note B"]);

    const loadedMerged = await storage.loadAnnotations(bookA);
    assert.equal(loadedMerged.length, 1);
    assert.equal(loadedMerged[0].sync.originAnchors.length, 2);
    assert.equal(loadedMerged[0].sync.conflict.kind, "note-diverged");
    assert.deepEqual((loadedMerged[0].sync.noteVersions ?? []).map((v) => v.note).sort(), ["note A", "note B"]);

    // Revoking the same-work link splits the component; data stays on each home book.
    await storage.unlinkSameWork(bookA, bookB);
    assert.equal(storage.listBooks().length, 2);
    assert.equal(storage.getBookComponents().length, 2);
    const annsA = await storage.loadAnnotations(bookA);
    const annsB = await storage.loadAnnotations(bookB);
    assert.equal(annsA.length, 1);
    assert.equal(annsA[0].id, annA.id);
    assert.equal(annsA[0].note, "note A");
    assert.equal(annsA[0].sync.conflict, undefined);
    assert.equal(annsB.length, 1);
    assert.equal(annsB[0].id, annB.id);
    assert.equal(annsB[0].note, "note B");
    // B's placement-only record for A remains stored on B's own home shard (not lost, not leaked).
    const shardB2 = JSON.parse(fs.readFileSync(path.join(env.root, `books/sync/books/${bookB}/${device.deviceId}.json`), "utf8"));
    assert.ok(shardB2.annotations.find((r) => r.id === annB.id).placements[hashA]);
    assert.equal(annsA[0].sync.placements[hashB], undefined);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("P3-2: unlinkSameWork revokes only the specified link pair in a 3-member component", async () => {
  const env = makeEnv();
  try {
    const { storage } = env;
    await storage.initStorage();
    const a = await importBook(env, "tri-a.epub", { digestKey: "triA", title: "Tri A", author: "A" });
    const b = await importBook(env, "tri-b.epub", { digestKey: "triB", title: "Tri B", author: "B" });
    const c = await importBook(env, "tri-c.epub", { digestKey: "triC", title: "Tri C", author: "C" });
    const idA = a.result.canonicalBookId;
    const idB = b.result.canonicalBookId;
    const idC = c.result.canonicalBookId;
    await storage.confirmSameWork(idB, idA, "hint-prompt");
    const abComponent = storage.getBookComponents().find((x) => x.memberBookIds.includes(idA));
    assert.equal(abComponent.memberBookIds.length, 2);
    await storage.confirmSameWork(idC, abComponent.canonicalBookId, "hint-prompt");
    const triple = storage.getBookComponents().find((x) => x.memberBookIds.includes(idA));
    assert.equal(triple.memberBookIds.length, 3);
    const allLinks = storage.listWorkLinks(triple.canonicalBookId);
    assert.equal(allLinks.length, 2);
    const abLink = allLinks.find((l) => [l.bookIdA, l.bookIdB].includes(idA) && [l.bookIdA, l.bookIdB].includes(idB));
    const otherLink = allLinks.find((l) => l.id !== abLink.id);
    assert.ok(abLink && otherLink);

    await storage.unlinkSameWork(idA, idB);
    const remaining = storage.listWorkLinks();
    assert.deepEqual(remaining.map((l) => l.id), [otherLink.id]);
    assert.equal(storage.listBooks().length, 2);
    assert.equal(storage.getBookComponents().length, 2);
    const device = JSON.parse(fs.readFileSync(path.join(env.root, "device.json"), "utf8"));
    const linksShard = JSON.parse(fs.readFileSync(path.join(env.root, `books/sync/links/${device.deviceId}.json`), "utf8"));
    assert.equal(linksShard.links.find((l) => l.id === abLink.id).deleted, true);
    assert.equal(linksShard.links.find((l) => l.id === otherLink.id).deleted, undefined);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});
