const assert = require("node:assert/strict");
const { test } = require("node:test");
const crypto = require("node:crypto");
const { createLoader } = require("./helpers/load-ts-module.cjs");

function loadSync() {
  const loader = createLoader();
  const text = loader.load("src/shared/sync/text.ts");
  const clock = loader.load("src/shared/sync/clock.ts");
  const identity = loader.load("src/shared/sync/identity.ts");
  const stats = loader.load("src/shared/sync/stats.ts");
  const schema = loader.load("src/shared/sync/schema.ts");
  let merge;
  try { merge = loader.load("src/shared/sync/merge.ts"); } catch { merge = undefined; }
  return { text, clock, identity, stats, schema, merge };
}

const DEV_A = "dev_00000000-0000-4000-8000-00000000000a";
const DEV_B = "dev_00000000-0000-4000-8000-00000000000b";
const FILE_1 = "1".repeat(64);
const FILE_2 = "2".repeat(64);
const FILE_3 = "3".repeat(64);
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function chapter(index, textHash, charCount, href = `ch${index}.xhtml`) {
  return { index, href, textHash, charCount };
}

function contentOf(chapters, opts = {}) {
  return {
    scheme: "epub-text-v1",
    normalizerVersion: opts.normalizerVersion ?? 1,
    spineCount: chapters.length,
    chapters,
    chapterSetDigest: opts.chapterSetDigest ?? "c".repeat(64),
    textDigest: opts.textDigest ?? "d".repeat(64),
    totalChars: chapters.reduce((s, c) => s + c.charCount, 0),
    strong: opts.strong ?? true,
    computedAt: opts.computedAt ?? 0,
  };
}

function bookShard({ bookId, deviceId = DEV_A, meta = {}, editions = [], annotations = [], bookmarks = [], schemaVersion = 2, updatedAt = 1, hlc = { wall: 1, counter: 0 } }) {
  return {
    schemaVersion, kind: "device-book", bookId, deviceId, updatedAt, hlc,
    meta, editions, annotations, bookmarks,
  };
}

function edition(fileHash, content, hints = {}, extra = {}) {
  return { fileHash, size: 100, content, hints, addedAt: 1, addedBy: DEV_A, ...extra };
}

/* ---------------- Phase 1: text / hashing / clock ---------------- */

test("sha256HexSync matches node crypto for UTF-8 incl. surrogate pairs", () => {
  const { text } = loadSync();
  for (const sample of ["", "abc", "你好，世界", "emoji 😀🎉", "a".repeat(200)]) {
    assert.equal(text.sha256HexSync(sample), crypto.createHash("sha256").update(sample, "utf8").digest("hex"));
  }
  assert.equal(text.sha256HexSync(new Uint8Array([1, 2, 3])), crypto.createHash("sha256").update(Buffer.from([1, 2, 3])).digest("hex"));
  assert.equal(text.sha256HexSync("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("normalizeForMatch and normalizeForChapterHash follow NFKC/Cf/whitespace rules", () => {
  const { text } = loadSync();
  assert.equal(text.normalizeForMatch("  ＡＢＣ\t\u00a0１２３\n"), "ABC 123");
  assert.equal(text.normalizeForMatch("a\u00adb\u200dc"), "abc");
  assert.equal(text.normalizeForMatch("hello   world"), "hello world");
  assert.equal(text.normalizeForMatch("你好\u3000世界"), "你好 世界");
  assert.equal(text.normalizeForChapterHash("a b\tc"), "abc");
  assert.equal(text.normalizeForMatch("😀  x"), "😀 x");
  assert.equal(text.countCodePoints("😀a"), 2);
  assert.equal(text.sliceCodePoints("😀ab", 1, 3), "ab");
  assert.equal(text.sliceCodePoints("😀ab", 0, 1), "😀");
  assert.equal(text.normalizeHint("  《 Sherlock   Holmes 》 "), "《 sherlock holmes 》");
});

test("ISBN normalization validates checksums and converts ISBN-10 to ISBN-13", () => {
  const { text } = loadSync();
  assert.deepEqual(text.normalizeIsbn("0-306-40615-2"), { isbn10: "0306406152", isbn13: "9780306406157" });
  assert.deepEqual(text.normalizeIsbn("978-0-306-40615-7"), { isbn13: "9780306406157" });
  assert.deepEqual(text.normalizeIsbn("9780306406158"), {});
  assert.deepEqual(text.normalizeIsbn("0-306-40615-3"), {});
  const strong = text.strongHintMatch({ title: "Dune", author: "Frank Herbert" }, { title: " dune ", author: "FRANK HERBERT" });
  assert.equal(strong.strong, true);
  assert.equal(text.strongHintMatch({ title: "Dune" }, { title: "Dune", author: "X" }).strong, false);
  assert.equal(text.strongHintMatch({ title: "Dune" }, { title: "Dune", author: "X" }).weak, true);
  assert.equal(text.isValidCalendarDate("2024-02-29"), true);
  assert.equal(text.isValidCalendarDate("2023-02-29"), false);
  assert.equal(text.isValidCalendarDate("2024-13-01"), false);
});

test("clock tick/observe/compare are monotonic and deterministic", () => {
  const { clock } = loadSync();
  const a = clock.tickHlc({ wall: 100, counter: 2 }, 50);
  assert.deepEqual(a, { wall: 100, counter: 3 });
  const b = clock.tickHlc({ wall: 100, counter: 2 }, 200);
  assert.deepEqual(b, { wall: 200, counter: 0 });
  assert.deepEqual(clock.observeHlc({ wall: 100, counter: 1 }, { wall: 120, counter: 5 }), { wall: 120, counter: 1 });
  assert.deepEqual(clock.observeHlc({ wall: 120, counter: 3 }, { wall: 120, counter: 5 }), { wall: 120, counter: 5 });
  assert.equal(clock.compareHlc({ wall: 1, counter: 2 }, { wall: 1, counter: 3 }), -1);
  assert.equal(clock.compareVersion({ hlc: { wall: 1, counter: 0 }, deviceId: "b" }, { hlc: { wall: 1, counter: 0 }, deviceId: "a" }), 1);
  assert.equal(clock.compareVersion({ hlc: { wall: 2, counter: 0 }, deviceId: "a" }, { hlc: { wall: 1, counter: 9 }, deviceId: "z" }), 1);
});

test("bookId derives from chapterSetDigest when strong, fileHash when weak", () => {
  const { text, identity } = loadSync();
  const chapters = [chapter(0, "a".repeat(64), 120), chapter(1, "b".repeat(64), 120)];
  const content = identity.contentFromChapters({ chapters });
  assert.equal(content.strong, true);
  const id = identity.bookIdFromIdentity(FILE_1, content);
  assert.match(id, /^bk_[0-9a-f]{32}$/);
  const expected = `bk_${text.sha256HexSync(`tv:book-id:v1\ntext:${content.chapterSetDigest}`).slice(0, 32)}`;
  assert.equal(id, expected);
  const weak = identity.contentFromChapters({ chapters: [chapter(0, "a".repeat(64), 10)] });
  assert.equal(weak.strong, false);
  assert.equal(
    identity.bookIdFromIdentity(FILE_1, weak),
    `bk_${text.sha256HexSync(`tv:book-id:v1\nfile:${FILE_1}`).slice(0, 32)}`,
  );
});

test("content identity comparator ignores computedAt and is a total deterministic order", () => {
  const { identity } = loadSync();
  const base = contentOf([chapter(0, HASH_A, 100)]);
  const sameContentLater = { ...base, computedAt: 999 };
  assert.equal(identity.compareContentIdentity(base, sameContentLater), 0);
  assert.equal(identity.compareEditionPrimary({ content: base, fileHash: FILE_2 }, { content: base, fileHash: FILE_1 }), -1);
  const v2 = contentOf([chapter(0, HASH_A, 100)], { normalizerVersion: 2 });
  assert.ok(identity.compareContentIdentity(v2, base) > 0);
  const moreChapters = contentOf([chapter(0, HASH_A, 100), chapter(1, HASH_B, 100)]);
  assert.ok(identity.compareContentIdentity(moreChapters, base) > 0);
  const smallerDigest = contentOf([chapter(0, HASH_A, 100)], { chapterSetDigest: "a".repeat(64) });
  assert.ok(identity.compareContentIdentity(smallerDigest, base) > 0);
  assert.ok(identity.compareContentIdentity(undefined, base) < 0);
});

test("selection/bookmark keys and sameSelection rules", () => {
  const { identity } = loadSync();
  const anchor = identity.anchorFromSelection({
    text: "Hello world",
    chapterHash: HASH_A,
    position: { offset: 5, occurrence: 0, charLength: 11 },
    originFileHash: FILE_1,
    originCfi: "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:11)",
  });
  const key = identity.buildSelectionKey(anchor);
  assert.equal(identity.buildAnnotationId(anchor), `ann_${key.slice(0, 32)}`);
  assert.equal(identity.sameSelection(anchor, { ...anchor }), true);
  const differentPos = { ...anchor, position: { offset: 9, occurrence: 0, charLength: 11 } };
  assert.equal(identity.sameSelection(anchor, differentPos), false);
  const noPos = { ...anchor, position: undefined, originFileHash: undefined, originCfi: undefined };
  const noPosSameContext = { ...noPos, contextBefore: "x", contextAfter: "y" };
  assert.equal(identity.sameSelection(noPos, noPosSameContext), false);
  assert.equal(identity.sameSelection(noPos, { ...noPos }), false);
  const legacyCfi = identity.anchorFromSelection({
    text: "Hello world", originFileHash: FILE_1, originCfi: anchor.originCfi,
  });
  const noPosWithCfi = { ...anchor, position: undefined };
  assert.equal(identity.sameSelection(noPosWithCfi, legacyCfi), true);
  const bmKey = identity.buildBookmarkKey(anchor);
  assert.equal(identity.buildBookmarkId(anchor), `bm_${bmKey.slice(0, 32)}`);
});

test("resolveBookComponents merges same fileHash even with conflicting identities", () => {
  const { identity } = loadSync();
  const chapters = [chapter(0, HASH_A, 120), chapter(1, HASH_B, 120)];
  const strongContent = identity.contentFromChapters({ chapters });
  const textBookId = identity.bookIdFromIdentity(FILE_1, strongContent);
  const fileBookId = identity.bookIdFromMaterial({ fileHash: FILE_1, chapterSetDigest: strongContent.chapterSetDigest, strong: false });
  assert.notEqual(textBookId, fileBookId);
  const shards = [
    bookShard({ bookId: textBookId, deviceId: DEV_A, editions: [edition(FILE_1, strongContent)] }),
    bookShard({ bookId: fileBookId, deviceId: DEV_B, editions: [edition(FILE_1, { ...strongContent, strong: false })] }),
  ];
  const comps = identity.resolveBookComponents(shards, []);
  assert.equal(comps.length, 1);
  assert.deepEqual(comps[0].memberBookIds, [textBookId, fileBookId].sort());
  assert.equal(comps[0].canonicalBookId, [textBookId, fileBookId].sort()[0]);
  assert.ok(comps[0].reasons.includes("file-hash"));
  // input order / duplicate shards do not change output
  const comps2 = identity.resolveBookComponents([shards[1], shards[0], shards[1]], []);
  assert.deepEqual(comps2, comps);
});

test("resolveBookComponents respects sticky deleted state and text-digest edges", () => {
  const { identity, clock } = loadSync();
  const chaptersA = [chapter(0, HASH_A, 120), chapter(1, HASH_B, 120)];
  const contentA = identity.contentFromChapters({ chapters: chaptersA });
  const idA = identity.bookIdFromIdentity(FILE_1, contentA);
  const idB = `bk_${"f".repeat(32)}`;
  const delStamp = { value: true, hlc: { wall: 100, counter: 0 }, deviceId: DEV_A, updatedAt: 100 };
  const shards = [
    bookShard({ bookId: idA, deviceId: DEV_A, meta: { deleted: delStamp }, editions: [edition(FILE_1, contentA)] }),
    bookShard({ bookId: idB, deviceId: DEV_B, editions: [edition(FILE_2, contentA)] }),
  ];
  const comps = identity.resolveBookComponents(shards, []);
  assert.equal(comps.length, 2);
  const compA = comps.find((c) => c.memberBookIds.includes(idA));
  assert.equal(compA.deleted, true);
  const compB = comps.find((c) => c.memberBookIds.includes(idB));
  assert.equal(compB.deleted, false);
  // active new member joining deleted component via link does not revive it
  const link = {
    kind: "confirmed-same-work", id: identity.buildWorkLinkId(idA, idB),
    bookIdA: idA, bookIdB: idB, hlc: { wall: 200, counter: 0 }, deviceId: DEV_B, updatedAt: 200,
  };
  const merged = identity.resolveBookComponents(shards, [link]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].deleted, true);
  assert.equal(merged[0].canonicalBookId, idA < idB ? idA : idB);
  // older false stamp does not revive
  const oldFalse = { value: false, hlc: { wall: 50, counter: 0 }, deviceId: DEV_A, updatedAt: 50 };
  shards[1] = bookShard({ bookId: idB, deviceId: DEV_B, meta: { deleted: oldFalse }, editions: [edition(FILE_2, contentA)] });
  assert.equal(identity.resolveBookComponents(shards, [link])[0].deleted, true);
  // newer false stamp revives
  shards[1].meta.deleted = { value: false, hlc: { wall: 300, counter: 0 }, deviceId: DEV_B, updatedAt: 300 };
  assert.equal(identity.resolveBookComponents(shards, [link])[0].deleted, false);
  void clock;
});

test("strongHintMatch and normalizeIsbn edge cases", () => {
  const { text } = loadSync();
  assert.equal(text.strongHintMatch({ isbn13: "9780306406157" }, { isbn10: "0306406152" }).strong, true);
  assert.equal(text.strongHintMatch({ isbn13: "9780306406157" }, { isbn13: "9780306406158" }).strong, false);
  assert.equal(text.strongHintMatch({ title: "A", author: "B" }, { title: "A" }).weak, true);
  assert.equal(text.strongHintMatch({ publisher: "X" }, { publisher: "X" }).weak, false);
});

/* ---------------- reading stats merge ---------------- */

test("mergeReadingStats sums across devices, maxes same-device conflicts, sanitizes bad data", () => {
  const { stats } = loadSync();
  const shard = (deviceId, days, extra = {}) => ({
    schemaVersion: 2, kind: "device-stats", deviceId, updatedAt: 1,
    hlc: { wall: 1, counter: 0 }, days, ...extra,
  });
  const a1 = shard(DEV_A, { "2026-11-05": 100, "2026-11-06": 200 });
  const a2 = shard(DEV_A, { "2026-11-05": 150, "2026-11-07": 50 });
  const b = shard(DEV_B, { "2026-11-05": 70, "2026-11-06": 10 });
  const bad = shard(DEV_B, { "2026-02-30": 99, "2026-11-08": -5, "2026-11-09": "NaN" });
  const merged = stats.mergeReadingStats([a1, a2, b, bad]);
  assert.deepEqual(merged.byDevice[DEV_A], { "2026-11-05": 150, "2026-11-06": 200, "2026-11-07": 50 });
  assert.deepEqual(merged.byDevice[DEV_B], { "2026-11-05": 70, "2026-11-06": 10 });
  assert.deepEqual(merged.totalByDate, {
    "2026-11-05": 220, "2026-11-06": 210, "2026-11-07": 50,
  });
  assert.ok(merged.diagnostics.some((d) => d.includes("same-device-conflict")));
  assert.ok(merged.diagnostics.some((d) => d.includes("stats-invalid-date:2026-02-30")));
  // order / duplicate independence and idempotency
  const merged2 = stats.mergeReadingStats([bad, b, a2, a1, a1]);
  assert.deepEqual(merged2, merged);
  assert.deepEqual(stats.mergeReadingStats([a1, a2, b, bad, a1, bad]), merged);
  // invalid shards do not crash
  const invalid = stats.mergeReadingStats([{ kind: "device-book", schemaVersion: 2, deviceId: DEV_A }, shard("bad", { "2026-11-05": 1 })]);
  assert.deepEqual(invalid.totalByDate, {});
  assert.ok(invalid.diagnostics.length >= 2);
  assert.equal(stats.statsTotalForDate(merged, "2026-11-05"), 220);
  assert.equal(stats.statsTotalForDate(merged, "2026-01-01"), 0);
});

/* ---------------- Phase 2: pure merge helpers ---------------- */

function testHelpers() {
  const { text, identity } = loadSync();
  const mkAnchor = (opts = {}) => {
    const quote = opts.quote ?? "Hello world";
    const fp = identity.quoteFingerprint(quote);
    const charLength = opts.charLength ?? text.countCodePoints(fp.quoteNorm);
    const anchor = {
      quote,
      quoteNorm: fp.quoteNorm,
      quoteHash: fp.quoteHash,
      chapterHash: opts.chapterHash ?? HASH_A,
      chapterIndexHint: opts.chapterIndexHint ?? 0,
      chapterHrefHint: opts.chapterHrefHint ?? "ch0.xhtml",
      chapterTitle: opts.chapterTitle ?? "Chapter 1",
      normalizerVersion: 1,
      originFileHash: opts.originFileHash ?? FILE_1,
      originCfi: opts.originCfi ?? "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:11)",
      originPercent: opts.originPercent ?? 0.1,
    };
    if (opts.noPosition !== true) {
      anchor.position = {
        offset: opts.offset ?? 0,
        occurrence: opts.occurrence ?? 0,
        charLength,
      };
    }
    if (opts.contextBefore !== undefined) anchor.contextBefore = opts.contextBefore;
    if (opts.contextAfter !== undefined) anchor.contextAfter = opts.contextAfter;
    for (const key of Object.keys(anchor)) if (anchor[key] === undefined) delete anchor[key];
    return anchor;
  };
  const mkRev = (opts = {}) => {
    const rev = {
      revId: opts.revId ?? `${opts.deviceId ?? DEV_A}:1`,
      deviceId: opts.deviceId ?? DEV_A,
      hlc: opts.hlc ?? { wall: 100, counter: 0 },
      updatedAt: opts.updatedAt ?? opts.createdAt ?? 100,
      source: opts.source ?? "reader",
      parents: opts.parents ?? [],
      op: opts.op ?? "create",
      color: opts.color ?? "1",
    };
    if (opts.createdAt !== undefined || rev.op === "create") rev.createdAt = opts.createdAt ?? 100;
    if (opts.note !== undefined) rev.note = opts.note;
    if (opts.fav !== undefined) rev.fav = opts.fav;
    if (opts.dictionary !== undefined) rev.dictionary = opts.dictionary;
    if (opts.op === "delete") {
      delete rev.color;
      delete rev.createdAt;
    }
    return rev;
  };
  const mkPlacement = (opts = {}) => {
    const edition = opts.editionFileHash ?? FILE_1;
    const chapterHash = opts.chapterHash ?? HASH_A;
    const quoteHash = opts.quoteHash ?? mkAnchor().quoteHash;
    const positionKey = opts.positionKey ?? "0:0:11";
    const placedKey = opts.placedKey ?? identity.buildPlacedKey(edition, chapterHash, positionKey, quoteHash);
    const p = {
      editionFileHash: edition,
      status: opts.status ?? "located",
      method: opts.method ?? "exact-cfi",
      cfi: opts.cfi ?? "epubcfi(/6/2!/4/2/1:0,/6/2!/4/2/1:11)",
      chapterHash,
      chapterIndex: opts.chapterIndex ?? 0,
      percent: opts.percent ?? 0.1,
      placedKey,
      hlc: opts.hlc ?? { wall: 100, counter: 0 },
      deviceId: opts.deviceId ?? DEV_A,
      updatedAt: opts.updatedAt ?? 100,
    };
    if (p.status === "pending") {
      delete p.cfi;
      delete p.method;
      p.reason = opts.reason ?? "text-not-found";
    }
    if (opts.reason !== undefined) p.reason = opts.reason;
    return p;
  };
  const annRecord = (id, anchor, revisions, placements = {}, aliases) => {
    const rec = { id, anchor, revisions, placements };
    if (aliases) rec.aliases = aliases;
    return rec;
  };
  const bmRevs = (opts = {}) => [{
    revId: opts.revId ?? `${opts.deviceId ?? DEV_A}:1`,
    deviceId: opts.deviceId ?? DEV_A,
    hlc: opts.hlc ?? { wall: 100, counter: 0 },
    updatedAt: opts.updatedAt ?? 100,
    parents: opts.parents ?? [],
    op: opts.op ?? "create",
  }];
  const progressShard = (bookId, deviceId, opts = {}) => ({
    schemaVersion: 2, kind: "device-progress", bookId, deviceId,
    updatedAt: opts.updatedAt ?? 100,
    hlc: opts.hlc ?? { wall: 100, counter: 0 },
    progress: {
      deviceId,
      hlc: opts.hlc ?? { wall: 100, counter: 0 },
      at: opts.at ?? 100,
      loc: opts.loc ?? "epubcfi(/6/2)",
      percent: opts.percent ?? 0.25,
      editionFileHash: opts.editionFileHash ?? FILE_1,
      updatedAt: opts.updatedAt ?? 100,
    },
  });
  return { text, identity, mkAnchor, mkRev, mkPlacement, annRecord, bmRevs, progressShard };
}

function mergeOf(shards, opts = {}) {
  const { merge, identity } = loadSync();
  const bookId = opts.bookId ?? shards[0].bookId;
  return merge.mergeBook({
    bookId,
    shards,
    progressShards: opts.progressShards ?? [],
    localDeviceId: opts.localDeviceId ?? DEV_A,
  });
}

function workMerge(component, shards, opts = {}) {
  const { merge } = loadSync();
  return merge.mergeWorkGroup({
    component,
    shards,
    progressShards: opts.progressShards ?? [],
    workLinks: opts.workLinks ?? [],
    localDeviceId: opts.localDeviceId ?? DEV_A,
  });
}

function componentOf(memberBookIds, fileHashes = []) {
  const sorted = [...memberBookIds].sort();
  const aliasBookIds = {};
  for (const id of sorted) aliasBookIds[id] = sorted[0];
  return {
    canonicalBookId: sorted[0],
    memberBookIds: sorted,
    aliasBookIds,
    fileHashes: [...new Set(fileHashes)].sort(),
    reasons: [],
    deleted: false,
  };
}

test("mergeBook preserves distinct annotations, merges same selection, and keeps note divergence", () => {
  const { identity, mkAnchor, mkRev, annRecord } = testHelpers();
  const anchorA = mkAnchor({ quote: "Alpha", chapterHash: HASH_A, offset: 0 });
  const anchorB = mkAnchor({ quote: "Beta", chapterHash: HASH_B, offset: 3 });
  const shardA = bookShard({
    bookId: "bk_" + "1".repeat(32), deviceId: DEV_A,
    annotations: [annRecord(identity.buildAnnotationId(anchorA), anchorA, [mkRev({ revId: `${DEV_A}:1`, note: "A note" })])],
  });
  const shardB = bookShard({
    bookId: shardA.bookId, deviceId: DEV_B,
    annotations: [annRecord(identity.buildAnnotationId(anchorB), anchorB, [mkRev({ revId: `${DEV_B}:1`, deviceId: DEV_B, note: "B note" })])],
  });
  const out = mergeOf([shardA, shardB]);
  assert.equal(out.annotations.length, 2);
  assert.deepEqual(out.annotations.map((a) => a.anchor.quote).sort(), ["Alpha", "Beta"]);

  // same selection with different notes -> one logical entity, two note versions
  const sameAnchorB = mkAnchor({ quote: "Alpha", chapterHash: HASH_A, offset: 0 });
  const shardB2 = bookShard({
    bookId: shardA.bookId, deviceId: DEV_B,
    annotations: [annRecord(identity.buildAnnotationId(sameAnchorB), sameAnchorB, [
      mkRev({ revId: `${DEV_B}:2`, deviceId: DEV_B, note: "B note", createdAt: 110, updatedAt: 110 }),
    ])],
  });
  const merged = mergeOf([shardA, shardB2]);
  assert.equal(merged.annotations.length, 1);
  const ann = merged.annotations[0];
  assert.equal(ann.revisions.length, 2);
  assert.equal(ann.conflict.kind, "note-diverged");
  assert.deepEqual(ann.conflict.noteVersions, ["A note", "B note"]);
  assert.ok(ann.conflict.heads.length === 2);
  assert.deepEqual(ann.originAnchors.map((a) => a.quote), ["Alpha"]);
});

test("same selection with same note resolves field LWW but keeps revision history", () => {
  const { identity, mkAnchor, mkRev, annRecord } = testHelpers();
  const anchor = mkAnchor({ quote: "Alpha", chapterHash: HASH_A, offset: 0 });
  const id = identity.buildAnnotationId(anchor);
  const sA = bookShard({ bookId: "bk_" + "1".repeat(32), deviceId: DEV_A, annotations: [
    annRecord(id, anchor, [mkRev({ revId: `${DEV_A}:1`, color: "1", note: "same", fav: false })]),
  ] });
  const sB = bookShard({ bookId: sA.bookId, deviceId: DEV_B, annotations: [
    annRecord(id, anchor, [mkRev({ revId: `${DEV_B}:1`, deviceId: DEV_B, color: "3", note: "same", fav: true, hlc: { wall: 200, counter: 0 } })]),
  ] });
  const out = mergeOf([sA, sB]);
  assert.equal(out.annotations.length, 1);
  assert.equal(out.annotations[0].conflict, undefined);
  assert.equal(out.annotations[0].revisions.length, 2);
  // effective fields are derived in storage materialization; merge keeps both heads
  const heads = loadSync().merge.resolveAnnotationHeads(out.annotations[0].revisions).activeHeads;
  assert.equal(heads.length, 2);
  assert.ok(heads.some((h) => h.color === "3" && h.fav === true));
});

test("same quote at different positions / missing position context are never merged", () => {
  const { identity, mkAnchor, mkRev, annRecord } = testHelpers();
  const a1 = mkAnchor({ quote: "Repeat", offset: 0, originCfi: "cfi-1" });
  const a2 = mkAnchor({ quote: "Repeat", offset: 50, originCfi: "cfi-2" });
  const bookId = "bk_" + "1".repeat(32);
  const sA = bookShard({ bookId, deviceId: DEV_A, annotations: [annRecord("ann_one", a1, [mkRev({ revId: `${DEV_A}:1` })])] });
  const sB = bookShard({ bookId, deviceId: DEV_B, annotations: [annRecord("ann_one", a2, [mkRev({ revId: `${DEV_B}:1`, deviceId: DEV_B })])] });
  const out = mergeOf([sA, sB]);
  assert.equal(out.annotations.length, 2);
  assert.ok(out.diagnostics.some((d) => d.includes("annotation-split")));
  assert.ok(out.aliasMap["ann_one"]);

  // no position + no CFI: context equality does not merge
  const p1 = mkAnchor({ quote: "Repeat", noPosition: true, originCfi: "cfi-legacy-a", contextBefore: "same", contextAfter: "tail" });
  const p2 = mkAnchor({ quote: "Repeat", noPosition: true, originCfi: "cfi-legacy-b", contextBefore: "same", contextAfter: "tail" });
  const sC = bookShard({ bookId, deviceId: DEV_A, annotations: [annRecord("ann_legacy_a", p1, [mkRev({ revId: `${DEV_A}:2` })])] });
  const sD = bookShard({ bookId, deviceId: DEV_B, annotations: [annRecord("ann_legacy_b", p2, [mkRev({ revId: `${DEV_B}:2`, deviceId: DEV_B })])] });
  const out2 = mergeOf([sC, sD]);
  assert.equal(out2.annotations.length, 2);
  void identity;
});

test("delete vs edit conflict keeps active content and resolves after merge revision", () => {
  const { mkAnchor, mkRev, annRecord } = testHelpers();
  const anchor = mkAnchor({ quote: "Conflict", chapterHash: HASH_B, offset: 1 });
  const id = "ann_conflict";
  const bookId = "bk_" + "2".repeat(32);
  const create = mkRev({ revId: `${DEV_A}:1`, note: "original" });
  const edit = mkRev({ revId: `${DEV_B}:1`, deviceId: DEV_B, op: "edit", parents: [`${DEV_A}:1`], note: "edited by B", hlc: { wall: 200, counter: 0 } });
  const del = mkRev({ revId: `${DEV_A}:2`, deviceId: DEV_A, op: "delete", parents: [`${DEV_A}:1`], hlc: { wall: 300, counter: 0 } });
  const sA = bookShard({ bookId, deviceId: DEV_A, annotations: [annRecord(id, anchor, [create, del])] });
  const sB = bookShard({ bookId, deviceId: DEV_B, annotations: [annRecord(id, anchor, [edit])] });
  const out = mergeOf([sA, sB]);
  assert.equal(out.annotations.length, 1);
  assert.equal(out.annotations[0].conflict.kind, "delete-vs-edit");
  assert.deepEqual(out.annotations[0].conflict.deletionRevIds, [`${DEV_A}:2`]);
  assert.ok(out.annotations[0].revisions.some((r) => r.note === "edited by B"));

  // keep-edit merge revision covering all heads
  const keep = mkRev({ revId: `${DEV_B}:2`, deviceId: DEV_B, op: "merge", parents: [`${DEV_B}:1`, `${DEV_A}:2`], note: "edited by B", hlc: { wall: 400, counter: 0 } });
  const sB2 = bookShard({ bookId, deviceId: DEV_B, annotations: [annRecord(id, anchor, [edit, keep])] });
  const out2 = mergeOf([sA, sB2]);
  assert.equal(out2.annotations[0].conflict, undefined);
  assert.equal(loadSync().merge.resolveAnnotationHeads(out2.annotations[0].revisions).heads.length, 1);

  // confirmed delete
  const del2 = mkRev({ revId: `${DEV_B}:3`, deviceId: DEV_B, op: "delete", parents: [`${DEV_B}:1`, `${DEV_A}:2`], hlc: { wall: 500, counter: 0 } });
  const sB3 = bookShard({ bookId, deviceId: DEV_B, annotations: [annRecord(id, anchor, [edit, del2])] });
  const out3 = mergeOf([sA, sB3]);
  assert.equal(out3.annotations.length, 0);
});

test("sequential edit then delete deletes the annotation", () => {
  const { mkAnchor, mkRev, annRecord } = testHelpers();
  const anchor = mkAnchor({ quote: "Delete me", offset: 2 });
  const id = "ann_del";
  const bookId = "bk_" + "3".repeat(32);
  const revs = [
    mkRev({ revId: `${DEV_A}:1`, note: "v1" }),
    mkRev({ revId: `${DEV_B}:1`, deviceId: DEV_B, op: "edit", parents: [`${DEV_A}:1`], note: "v2" }),
    mkRev({ revId: `${DEV_B}:2`, deviceId: DEV_B, op: "delete", parents: [`${DEV_B}:1`], hlc: { wall: 300, counter: 0 } }),
  ];
  const shard = bookShard({ bookId, deviceId: DEV_B, annotations: [annRecord(id, anchor, revs)] });
  const out = mergeOf([shard]);
  assert.equal(out.annotations.length, 0);
});

test("same device duplicate shards preserve all revisions including colliding revIds with different payloads", () => {
  const { mkAnchor, mkRev, annRecord } = testHelpers();
  const anchor = mkAnchor({ quote: "Dup shard", offset: 0 });
  const id = "ann_dup";
  const bookId = "bk_" + "4".repeat(32);
  const r1 = mkRev({ revId: `${DEV_A}:1`, note: "from shard 1" });
  const r2 = mkRev({ revId: `${DEV_A}:1`, note: "from shard 2 different payload" });
  const r3 = mkRev({ revId: `${DEV_A}:2`, op: "edit", parents: [`${DEV_A}:1`], note: "child" });
  const s1 = bookShard({ bookId, deviceId: DEV_A, annotations: [annRecord(id, anchor, [r1])] });
  const s2 = bookShard({ bookId, deviceId: DEV_A, annotations: [annRecord(id, anchor, [r2, r3])] });
  const out = mergeOf([s1, s2]);
  assert.equal(out.annotations.length, 1);
  const notes = out.annotations[0].revisions.map((r) => r.note);
  assert.ok(notes.includes("from shard 1"));
  assert.ok(notes.includes("from shard 2 different payload"));
  assert.ok(out.annotations[0].revisions.some((r) => r.revId.includes("#")));
  assert.ok(out.diagnostics.some((d) => d.includes("revision-id-collision")));
  const child = out.annotations[0].revisions.find((r) => r.note === "child");
  assert.equal(child.parents.length, 2);
});

test("placement merge prefers success over later pending and orders methods/hlc", () => {
  const { merge } = loadSync();
  const { mkPlacement } = testHelpers();
  const success = mkPlacement({ status: "located", method: "text-context", hlc: { wall: 100, counter: 0 } });
  const laterPending = mkPlacement({ status: "pending", reason: "edition-missing", hlc: { wall: 999, counter: 0 }, deviceId: DEV_B, placedKey: undefined });
  const diags = [];
  const merged = merge.mergePlacement(success, laterPending, diags);
  assert.equal(merged.status, "located");
  assert.ok(diags.some((d) => d.includes("pending-suppressed")));

  const manual = mkPlacement({ status: "relocated", method: "manual", hlc: { wall: 10, counter: 0 } });
  assert.equal(merge.mergePlacement(success, manual).method, "manual");
  const exact = mkPlacement({ status: "located", method: "exact-cfi", hlc: { wall: 50, counter: 0 } });
  const context = mkPlacement({ status: "relocated", method: "text-context", hlc: { wall: 100, counter: 0 } });
  assert.equal(merge.mergePlacement(context, exact).method, "exact-cfi");
  const legacy = mkPlacement({ status: "located", method: "legacy-cfi", hlc: { wall: 1, counter: 0 } });
  assert.equal(merge.mergePlacement(success, legacy).method, "legacy-cfi");
  const unique = mkPlacement({ status: "relocated", method: "text-unique", hlc: { wall: 999, counter: 0 } });
  assert.equal(merge.mergePlacement(success, unique).method, "text-context");
  const newerPending = mkPlacement({ status: "pending", reason: "ambiguous-context", hlc: { wall: 500, counter: 0 }, deviceId: DEV_B });
  const olderPending = mkPlacement({ status: "pending", reason: "text-not-found", hlc: { wall: 400, counter: 0 }, deviceId: DEV_A });
  assert.equal(merge.mergePlacement(olderPending, newerPending).reason, "ambiguous-context");
});

test("plazas: progress keeps per-device records, excludes local projection from shared convergence", () => {
  const { merge } = loadSync();
  const { progressShard } = testHelpers();
  const bookId = "bk_" + "5".repeat(32);
  const shards = [bookShard({ bookId, deviceId: DEV_A })];
  const ps = [
    progressShard(bookId, DEV_A, { at: 100, loc: "a", percent: 0.2, hlc: { wall: 100, counter: 0 } }),
    progressShard(bookId, DEV_B, { at: 200, loc: "b", percent: 0.5, hlc: { wall: 200, counter: 0 } }),
  ];
  const outA = mergeOf(shards, { progressShards: ps, localDeviceId: DEV_A });
  const outB = mergeOf(shards, { progressShards: ps, localDeviceId: DEV_B });
  assert.equal(outA.progress.latest.deviceId, DEV_B);
  assert.equal(outA.progress.local.deviceId, DEV_A);
  assert.equal(outA.progress.local.loc, "a");
  assert.equal(outB.progress.local.deviceId, DEV_B);
  const strip = (o) => ({ ...o, progress: { byDevice: o.progress.byDevice, latest: o.progress.latest } });
  assert.equal(loadSync().text.canonicalJson(strip(outA)), loadSync().text.canonicalJson(strip(outB)));

  // same device multiple progress shards -> comparator max + diagnostic
  const ps2 = [
    progressShard(bookId, DEV_A, { at: 100, loc: "old", hlc: { wall: 100, counter: 0 } }),
    progressShard(bookId, DEV_A, { at: 110, loc: "new", hlc: { wall: 110, counter: 0 } }),
  ];
  const out = merge.mergeProgress(ps2, DEV_A, []);
  const diags = [];
  const merged = merge.mergeProgress(ps2, DEV_A, diags);
  assert.equal(merged.byDevice[DEV_A].loc, "new");
  assert.ok(diags.some((d) => d.includes("progress-multi-candidates")));
  void out;
});

test("meta LWW handles title/fav/folder overrides, reset and sticky deleted", () => {
  const { mkAnchor, annRecord, mkRev, identity } = testHelpers();
  const bookId = "bk_" + "6".repeat(32);
  const content = contentOf([chapter(0, HASH_A, 120)]);
  const sA = bookShard({ bookId, deviceId: DEV_A, editions: [edition(FILE_1, content, { title: "Base", author: "Author" })], meta: {
    titleOverride: { value: { title: "Mine", originalTitle: "Base" }, hlc: { wall: 100, counter: 0 }, deviceId: DEV_A, updatedAt: 100 },
    fav: { value: true, hlc: { wall: 100, counter: 0 }, deviceId: DEV_A, updatedAt: 100 },
    folder: { value: "Fav", hlc: { wall: 100, counter: 0 }, deviceId: DEV_A, updatedAt: 100 },
  } });
  const sB = bookShard({ bookId, deviceId: DEV_B, editions: [edition(FILE_1, content, { title: "Base", author: "Author" })], meta: {
    titleOverride: { value: null, hlc: { wall: 200, counter: 0 }, deviceId: DEV_B, updatedAt: 200 },
    fav: { value: false, hlc: { wall: 200, counter: 0 }, deviceId: DEV_B, updatedAt: 200 },
    folder: { value: null, hlc: { wall: 200, counter: 0 }, deviceId: DEV_B, updatedAt: 200 },
  } });
  const out = mergeOf([sA, sB]);
  assert.equal(out.book.baseTitle, "Base");
  assert.equal(out.book.baseAuthor, "Author");
  assert.equal(out.book.titleOverride.value, null);
  assert.equal(out.book.fav, false);
  assert.equal(out.book.folder, undefined);
  // deleted sticky true until newer false stamp
  const deleted = { value: true, hlc: { wall: 300, counter: 0 }, deviceId: DEV_A, updatedAt: 300 };
  const sA2 = bookShard({ bookId, deviceId: DEV_A, editions: [edition(FILE_1, content)], meta: { deleted } });
  const sB2 = bookShard({ bookId, deviceId: DEV_B, editions: [edition(FILE_1, content)], meta: {} });
  const delOut = mergeOf([sA2, sB2]);
  assert.equal(delOut.book.deleted, true);
  assert.ok(delOut.diagnostics.some((d) => d.includes("deleted-stamp-mismatch")));
  const restored = { value: false, hlc: { wall: 400, counter: 0 }, deviceId: DEV_B, updatedAt: 400 };
  const sB3 = bookShard({ bookId, deviceId: DEV_B, editions: [edition(FILE_1, content)], meta: { deleted: restored } });
  assert.equal(mergeOf([sA2, sB3]).book.deleted, false);
  void identity; void mkAnchor; void annRecord; void mkRev;
});

test("editions resolve conflicting content identity deterministically and pick primary edition", () => {
  const bookId = "bk_" + "7".repeat(32);
  const c1 = contentOf([chapter(0, HASH_A, 120)], { normalizerVersion: 1, chapterSetDigest: "c".repeat(64) });
  const c2 = contentOf([chapter(0, HASH_A, 120)], { normalizerVersion: 2, chapterSetDigest: "d".repeat(64) });
  const e1 = edition(FILE_1, c1, { title: "One" }, { addedAt: 900 });
  const e2 = edition(FILE_1, c2, { title: "Two" }, { addedAt: 100, addedBy: DEV_B });
  const e3 = edition(FILE_2, c1, { title: "Other" }, { addedAt: 50 });
  const sA = bookShard({ bookId, deviceId: DEV_A, editions: [e1, e3] });
  const sB = bookShard({ bookId, deviceId: DEV_B, editions: [e2] });
  const out = mergeOf([sA, sB]);
  const out2 = mergeOf([sB, sA]);
  assert.deepEqual(out, out2);
  const edition1 = out.editions.find((e) => e.fileHash === FILE_1);
  assert.equal(edition1.content.normalizerVersion, 2);
  assert.equal(edition1.homeBookId, bookId);
  assert.ok(out.diagnostics.some((d) => d.includes("content-identity-conflict")));
  // primary chosen by normalizerVersion -> FILE_1 edition hint "Two", not addedAt
  assert.equal(out.book.baseTitle, "Two");
  assert.deepEqual(out.editions.map((e) => e.fileHash), [FILE_1, FILE_2].sort());
});

test("placedKey cross-version grouping merges anchors, transitive closure, and is stable", () => {
  const { identity, mkAnchor, mkRev, mkPlacement, annRecord, text } = testHelpers();
  const bookA = "bk_" + "a".repeat(32);
  const bookB = "bk_" + "b".repeat(32);
  const bookC = "bk_" + "c".repeat(32);
  const anchorA = mkAnchor({ quote: "Cross version", chapterHash: HASH_A, originFileHash: FILE_1, originCfi: "cfi-A", offset: 0 });
  const anchorB = mkAnchor({ quote: "Cross version", chapterHash: HASH_B, originFileHash: FILE_2, originCfi: "cfi-B", offset: 5 });
  const anchorC = mkAnchor({ quote: "Cross version", chapterHash: HASH_A, originFileHash: FILE_3, originCfi: "cfi-C", offset: 9 });
  const idA = "ann_old_a"; const idB = "ann_old_b"; const idC = "ann_old_c";
  const placeA = mkPlacement({ editionFileHash: FILE_1, placedKey: identity.buildPlacedKey(FILE_1, HASH_A, "0:0:13", anchorA.quoteHash) });
  const placeAB1 = mkPlacement({ editionFileHash: FILE_1, placedKey: placeA.placedKey });
  const placeAB2 = mkPlacement({ editionFileHash: FILE_2, placedKey: identity.buildPlacedKey(FILE_2, HASH_B, "5:0:13", anchorB.quoteHash) });
  const placeBC2 = mkPlacement({ editionFileHash: FILE_2, placedKey: placeAB2.placedKey });
  const placeBC3 = mkPlacement({ editionFileHash: FILE_3, placedKey: identity.buildPlacedKey(FILE_3, HASH_A, "9:0:13", anchorC.quoteHash) });
  const placeC3 = mkPlacement({ editionFileHash: FILE_3, placedKey: placeBC3.placedKey });
  const shardA = bookShard({ bookId: bookA, deviceId: DEV_A, editions: [edition(FILE_1, contentOf([chapter(0, HASH_A, 120)]))], annotations: [
    annRecord(idA, anchorA, [mkRev({ revId: `${DEV_A}:1`, note: "A" })], { [FILE_1]: placeA }),
  ] });
  const shardB = bookShard({ bookId: bookB, deviceId: DEV_B, editions: [edition(FILE_2, contentOf([chapter(0, HASH_B, 120)]))], annotations: [
    annRecord(idB, anchorB, [mkRev({ revId: `${DEV_B}:1`, deviceId: DEV_B, note: "B" })], { [FILE_1]: placeAB1, [FILE_2]: placeAB2 }),
  ] });
  const shardC = bookShard({ bookId: bookC, deviceId: DEV_A, editions: [edition(FILE_3, contentOf([chapter(0, HASH_A, 120)]))], annotations: [
    annRecord(idC, anchorC, [mkRev({ revId: `${DEV_A}:2`, note: "C" })], { [FILE_2]: placeBC2, [FILE_3]: placeBC3 }),
  ] });
  // Make B's placement on FILE_2 equal C's placement on FILE_2 for closure; adjust C marker to share B's key
  shardC.annotations[0].placements[FILE_2] = mkPlacement({ editionFileHash: FILE_2, placedKey: placeBC2.placedKey });
  shardC.annotations[0].placements[FILE_3] = placeC3;
  const comp = componentOf([bookA, bookB, bookC], [FILE_1, FILE_2, FILE_3]);
  const out = workMerge(comp, [shardA, shardB, shardC]);
  assert.equal(out.annotations.length, 1);
  const ann = out.annotations[0];
  assert.equal(ann.id, [idA, idB, idC].sort()[0]);
  assert.deepEqual(ann.originAnchors.map((a) => a.originFileHash).sort(), [FILE_1, FILE_2, FILE_3].sort());
  assert.ok(ann.placements[FILE_1] && ann.placements[FILE_2] && ann.placements[FILE_3]);
  assert.equal(ann.homeBookId, bookA);
  assert.equal(ann.conflict.kind, "note-diverged");
  assert.deepEqual(ann.conflict.noteVersions, ["A", "B", "C"]);
  // repeated merge stable
  const comp2 = loadSync().identity.resolveBookComponents([shardA, shardB, shardC], []);
  const out2 = workMerge(comp2[0], [shardC, shardA, shardB]);
  assert.equal(out2.annotations.length, 1);
  assert.equal(out2.annotations[0].id, ann.id);
  assert.equal(text.canonicalJson(out2.annotations[0].originAnchors), text.canonicalJson(ann.originAnchors));
  assert.equal(text.canonicalJson(out2.annotations[0].placements), text.canonicalJson(ann.placements));
});

test("placedKey incomplete (no common edition key) keeps annotations separate", () => {
  const { identity, mkAnchor, mkRev, mkPlacement, annRecord } = testHelpers();
  const bookA = "bk_" + "d".repeat(32);
  const bookB = "bk_" + "e".repeat(32);
  const anchorA = mkAnchor({ quote: "Same text", chapterHash: HASH_A, originFileHash: FILE_1, originCfi: "cfi-a" });
  const anchorB = mkAnchor({ quote: "Same text", chapterHash: HASH_B, originFileHash: FILE_2, originCfi: "cfi-b" });
  const shardA = bookShard({ bookId: bookA, deviceId: DEV_A, editions: [edition(FILE_1, contentOf([chapter(0, HASH_A, 120)]))], annotations: [
    annRecord("ann_a", anchorA, [mkRev({ revId: `${DEV_A}:1` })], { [FILE_1]: mkPlacement({ editionFileHash: FILE_1 }) }),
  ] });
  const shardB = bookShard({ bookId: bookB, deviceId: DEV_B, editions: [edition(FILE_2, contentOf([chapter(0, HASH_B, 120)]))], annotations: [
    annRecord("ann_b", anchorB, [mkRev({ revId: `${DEV_B}:1`, deviceId: DEV_B })], { [FILE_2]: mkPlacement({ editionFileHash: FILE_2, placedKey: identity.buildPlacedKey(FILE_2, HASH_B, "0:0:13", anchorB.quoteHash) }) }),
  ] });
  const comp = componentOf([bookA, bookB], [FILE_1, FILE_2]);
  const out = workMerge(comp, [shardA, shardB]);
  assert.equal(out.annotations.length, 2);
});

test("placement-only annotation and bookmark records attach only in their homeBookId directory", () => {
  const { identity, mkAnchor, mkRev, mkPlacement, annRecord, bmRevs } = testHelpers();
  const bookA = "bk_" + "f".repeat(32);
  const bookB = "bk_" + "0".repeat(32);
  const anchor = mkAnchor({ quote: "Placement only", chapterHash: HASH_A, offset: 0 });
  const baseId = identity.buildAnnotationId(anchor);
  const base = annRecord(baseId, anchor, [mkRev({ revId: `${DEV_A}:1` })]);
  const poGood = { id: baseId, revisions: [], placements: { [FILE_2]: mkPlacement({ editionFileHash: FILE_2, status: "relocated" }) } };
  const poWrongDir = { id: baseId, revisions: [], placements: { [FILE_2]: mkPlacement({ editionFileHash: FILE_2, status: "relocated" }) } };
  const shardA = bookShard({ bookId: bookA, deviceId: DEV_A, editions: [edition(FILE_1, contentOf([chapter(0, HASH_A, 120)]))], annotations: [base, poGood] });
  const shardB = bookShard({ bookId: bookB, deviceId: DEV_A, editions: [edition(FILE_2, contentOf([chapter(0, HASH_A, 120)]))], annotations: [poWrongDir] });
  const comp = componentOf([bookA, bookB], [FILE_1, FILE_2]);
  const out = workMerge(comp, [shardA, shardB]);
  assert.equal(out.annotations.length, 1);
  assert.ok(out.annotations[0].placements[FILE_2]);
  assert.ok(out.diagnostics.some((d) => d.includes("annotation-placement-only-orphan")));
  assert.ok(out.diagnostics.some((d) => d.includes(`annotation-placement-only-orphan:${bookB}:${baseId}`)));

  // after unlink, work group only has bookB's shards -> orphan placement-only does not materialize
  const compB = componentOf([bookB], [FILE_2]);
  const outB = workMerge(compB, [shardB]);
  assert.equal(outB.annotations.length, 0);

  // bookmark placement-only in home dir attaches; wrong dir ignored
  const bmAnchor = mkAnchor({ quote: "", chapterHash: HASH_A, offset: 0, charLength: 0 });
  const bmId = identity.buildBookmarkId(bmAnchor);
  const bmBase = { id: bmId, anchor: bmAnchor, revisions: bmRevs({ revId: `${DEV_A}:1` }), placements: {} };
  const bmPoGood = { id: bmId, revisions: [], placements: { [FILE_2]: mkPlacement({ editionFileHash: FILE_2, status: "relocated" }) } };
  const bmPoWrong = { id: bmId, revisions: [], placements: { [FILE_2]: mkPlacement({ editionFileHash: FILE_2, status: "relocated" }) } };
  const sa2 = bookShard({ bookId: bookA, deviceId: DEV_A, editions: [edition(FILE_1, contentOf([chapter(0, HASH_A, 120)]))], annotations: [], bookmarks: [bmBase, bmPoGood] });
  const sb2 = bookShard({ bookId: bookB, deviceId: DEV_A, editions: [edition(FILE_2, contentOf([chapter(0, HASH_A, 120)]))], annotations: [], bookmarks: [bmPoWrong] });
  const outBm = workMerge(comp, [sa2, sb2]);
  assert.equal(outBm.bookmarks.length, 1);
  assert.ok(outBm.bookmarks[0].placements[FILE_2]);
  assert.ok(outBm.diagnostics.some((d) => d.includes("bookmark-placement-only-orphan")));
  const outBmB = workMerge(componentOf([bookB], [FILE_2]), [sb2]);
  assert.equal(outBmB.bookmarks.length, 0);
});

test("work group sticky deleted, bookmark delete conflict, and work links", () => {
  const { identity, mkAnchor, mkRev, mkPlacement, annRecord, bmRevs } = testHelpers();
  const bookA = "bk_" + "1".repeat(32);
  const bookB = "bk_" + "2".repeat(32);
  const bookC = "bk_" + "3".repeat(32);
  const delStamp = { value: true, hlc: { wall: 500, counter: 0 }, deviceId: DEV_A, updatedAt: 500 };
  const link = {
    kind: "confirmed-same-work", source: "hint-prompt", id: identity.buildWorkLinkId(bookA, bookC),
    bookIdA: bookA, bookIdB: bookC, hlc: { wall: 600, counter: 0 }, deviceId: DEV_A, updatedAt: 600,
  };
  const shardA = bookShard({ bookId: bookA, deviceId: DEV_A, meta: { deleted: delStamp }, editions: [edition(FILE_1, contentOf([chapter(0, HASH_A, 120)]))] });
  const shardC = bookShard({ bookId: bookC, deviceId: DEV_B, editions: [edition(FILE_2, contentOf([chapter(0, HASH_B, 120)]))] });
  const shards = [shardA, shardC];
  const comps = identity.resolveBookComponents(shards, [link]);
  assert.equal(comps.length, 1);
  assert.equal(comps[0].deleted, true);
  const out = workMerge(comps[0], shards, { workLinks: [link] });
  assert.equal(out.component.deleted, true);
  assert.equal(out.book.deleted, true);
  assert.ok(out.diagnostics.some((d) => d.includes("deleted-stamp-mismatch")));
  assert.equal(out.workLinks.length, 1);
  // deleted link version hides it
  const unlinked = { ...link, deleted: true, hlc: { wall: 700, counter: 0 }, updatedAt: 700 };
  const out2 = workMerge(comps[0], shards, { workLinks: [link, unlinked] });
  assert.equal(out2.workLinks.length, 0);

  // bookmark delete conflict keeps bookmark and marks deleteConflict
  const anchor = mkAnchor({ quote: "", chapterHash: HASH_A, offset: 3, charLength: 0 });
  const bmId = identity.buildBookmarkId(anchor);
  const createRev = bmRevs({ revId: `${DEV_A}:1` })[0];
  const delRev = bmRevs({ revId: `${DEV_B}:1`, deviceId: DEV_B, op: "delete", parents: [], hlc: { wall: 300, counter: 0 } })[0];
  const bmShard = bookShard({ bookId: bookB, deviceId: DEV_B, editions: [edition(FILE_1, contentOf([chapter(0, HASH_A, 120)]))], bookmarks: [
    { id: bmId, anchor, revisions: [delRev], placements: {} },
    { id: bmId, anchor, revisions: [createRev], placements: { [FILE_1]: mkPlacement({ editionFileHash: FILE_1 }) } },
  ] });
  const outBm = workMerge(componentOf([bookB], [FILE_1]), [bmShard]);
  assert.equal(outBm.bookmarks.length, 1);
  assert.equal(outBm.bookmarks[0].deleteConflict, true);
  assert.equal(outBm.bookmarks[0].homeBookId, bookB);
  void mkRev; void annRecord;
});

test("merge is order/duplicate independent, idempotent, and preserves all notes", () => {
  const { identity, mkAnchor, mkRev, mkPlacement, annRecord, text } = testHelpers();
  const bookId = "bk_" + "9".repeat(32);
  const a1 = mkAnchor({ quote: "One", chapterHash: HASH_A, offset: 0 });
  const a2 = mkAnchor({ quote: "Two", chapterHash: HASH_B, offset: 2 });
  const id1 = identity.buildAnnotationId(a1);
  const id2 = identity.buildAnnotationId(a2);
  const sA = bookShard({ bookId, deviceId: DEV_A, editions: [edition(FILE_1, contentOf([chapter(0, HASH_A, 120)]))], annotations: [
    annRecord(id1, a1, [mkRev({ revId: `${DEV_A}:1`, note: "note-A" })], { [FILE_1]: mkPlacement({ editionFileHash: FILE_1 }) }),
  ] });
  const sB = bookShard({ bookId, deviceId: DEV_B, editions: [edition(FILE_1, contentOf([chapter(0, HASH_A, 120)]))], annotations: [
    annRecord(id1, a1, [mkRev({ revId: `${DEV_B}:1`, deviceId: DEV_B, note: "note-B", hlc: { wall: 200, counter: 0 } })], { [FILE_1]: mkPlacement({ editionFileHash: FILE_1, status: "pending", reason: "text-not-found", hlc: { wall: 300, counter: 0 }, deviceId: DEV_B }) }),
    annRecord(id2, a2, [mkRev({ revId: `${DEV_B}:2`, deviceId: DEV_B, note: "note-two", hlc: { wall: 250, counter: 0 } })]),
  ] });
  const base = JSON.parse(JSON.stringify(mergeOf([sA, sB])));
  const permutations = [
    [sB, sA], [sA, sB, sA], [sA, sB, sB], [sB, sA, sB, sA],
  ];
  for (const perm of permutations) {
    const out = mergeOf(perm);
    assert.equal(text.canonicalJson(out), text.canonicalJson(base));
  }
  // all note strings preserved
  const allNotes = new Set();
  for (const a of base.annotations) for (const r of a.revisions) if (r.note) allNotes.add(r.note);
  for (const n of ["note-A", "note-B", "note-two"]) assert.ok(allNotes.has(n));
  // success placement not overwritten by pending
  const ann1 = base.annotations.find((a) => a.anchor.quote === "One");
  assert.equal(ann1.placements[FILE_1].status, "located");
  assert.ok(base.diagnostics.some((d) => d.includes("pending-suppressed")));
});

test("merge handles schemaVersion > 2 shards as diagnostics and empty inputs", () => {
  const bookId = "bk_" + "8".repeat(32);
  const future = bookShard({ bookId, deviceId: DEV_A, schemaVersion: 3 });
  const out = mergeOf([future]);
  assert.deepEqual(out.annotations, []);
  assert.ok(out.diagnostics.some((d) => d.includes("unsupported-shard-schema")));
  const empty = mergeOf([bookShard({ bookId, deviceId: DEV_A })]);
  assert.equal(empty.book.bookId, bookId);
  assert.equal(empty.book.deleted, false);
});

test("mergeProgress rejects invalid device ids gracefully", () => {
  const { merge } = loadSync();
  const bookId = "bk_" + "8".repeat(32);
  const diags = [];
  const out = merge.mergeProgress([
    { schemaVersion: 2, kind: "device-progress", bookId, deviceId: "bad", updatedAt: 1, hlc: { wall: 1, counter: 0 }, progress: { deviceId: "bad", hlc: { wall: 1, counter: 0 }, at: 1, loc: "x", percent: 1, updatedAt: 1 } },
  ], DEV_A, diags);
  assert.deepEqual(out.byDevice, {});
  assert.ok(diags.some((d) => d.includes("progress-invalid-device")));
});

test("TS normalization and hashes match the shared cross-language golden fixture", () => {
  const { text } = loadSync();
  const golden = JSON.parse(require("node:fs").readFileSync(require("node:path").join(__dirname, "fixtures/sync-golden.json"), "utf8"));
  for (const c of golden.normalize) {
    assert.equal(text.normalizeForMatch(c.input), c.match, `match ${JSON.stringify(c.input)}`);
    assert.equal(text.normalizeForChapterHash(c.input), c.chapter, `chapter ${JSON.stringify(c.input)}`);
  }
  for (const c of golden.sha256) assert.equal(text.sha256HexSync(c.input), c.hash);
  for (const c of golden.chapterHash) {
    const norm = text.normalizeForChapterHash(c.input);
    assert.equal(text.sha256HexSync(`tv:chapter-text:v1\n${norm}`), c.hash);
    assert.equal([...norm].length, c.count);
  }
});
