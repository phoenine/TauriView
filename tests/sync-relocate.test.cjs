const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createLoader } = require("./helpers/load-ts-module.cjs");

function loadSync() {
  const loader = createLoader();
  return {
    text: loader.load("src/shared/sync/text.ts"),
    identity: loader.load("src/shared/sync/identity.ts"),
    relocate: loader.load("src/shared/sync/relocate.ts"),
  };
}

const FILE_1 = "1".repeat(64);
const FILE_2 = "2".repeat(64);
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HLC = { wall: 100, counter: 0 };
const DEV = "dev_00000000-0000-4000-8000-00000000000a";

function makeAnchor(modules, opts = {}) {
  const quote = opts.quote ?? "The quick brown fox";
  const fp = modules.identity.quoteFingerprint(quote);
  const anchor = {
    quote,
    quoteNorm: opts.quoteNorm !== undefined ? opts.quoteNorm : fp.quoteNorm,
    quoteHash: fp.quoteHash,
    chapterHash: opts.chapterHash,
    chapterIndexHint: opts.chapterIndexHint,
    chapterHrefHint: opts.chapterHrefHint,
    chapterTitle: opts.chapterTitle,
    position: opts.position,
    contextBefore: opts.contextBefore,
    contextAfter: opts.contextAfter,
    originFileHash: opts.originFileHash,
    originCfi: opts.originCfi,
    originPercent: opts.originPercent,
    normalizerVersion: 1,
  };
  for (const k of Object.keys(anchor)) if (anchor[k] === undefined) delete anchor[k];
  return anchor;
}

function chapter(modules, index, chapterHash, text, href = `c${index}.xhtml`, title = `Chapter ${index + 1}`) {
  return {
    chapterIndex: index,
    chapterHash,
    chapterHref: href,
    chapterTitle: title,
    index: modules.relocate.makeChapterTextIndex(modules.text.normalizeForMatch(text)),
  };
}

const cfiFactory = (match) => `epubcfi(/6/${(match.chapterIndex + 1) * 2}!/4/2/1:${match.offset},/6/${(match.chapterIndex + 1) * 2}!/4/2/1:${match.offset + match.charLength})`;

test("same-edition CFI fast path accepts valid CFI + matching text and computes placedKey", () => {
  const modules = loadSync();
  const anchor = makeAnchor(modules, {
    quote: "quick brown", chapterHash: HASH_A, position: { offset: 4, occurrence: 0, charLength: 11 },
    originFileHash: FILE_1, originCfi: "epubcfi(/6/2!/4/2/1:4,/6/2!/4/2/1:15)", originPercent: 0.2,
  });
  const chapters = [chapter(modules, 0, HASH_A, "The quick brown fox jumps", "c1.xhtml", "Title")];
  const placement = modules.relocate.decidePlacement({
    anchor, targetFileHash: FILE_1, chapters,
    sameEditionCfi: { valid: true, spineIndex: 0, chapterHash: HASH_A, chapterHref: "c1.xhtml", chapterTitle: "Title", cfi: anchor.originCfi, textMatches: true },
    makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 100,
  });
  assert.equal(placement.status, "located");
  assert.equal(placement.method, "exact-cfi");
  assert.equal(placement.cfi, anchor.originCfi);
  assert.equal(placement.chapterHash, HASH_A);
  assert.equal(placement.chapterIndex, 0);
  assert.equal(placement.placedKey, modules.identity.buildPlacedKey(FILE_1, HASH_A, "4:0:11", anchor.quoteHash));
  assert.equal(placement.reason, undefined);
});

test("cross-version chapter reorder locates by chapterHash + context; unique without context; placedKey stable", () => {
  const modules = loadSync();
  // anchor in version 1, target has different chapter index/href for same hash
  const text = "Intro sentence. The quick brown fox jumps over the lazy dog. Outro sentence.";
  const anchor = makeAnchor(modules, {
    quote: "quick brown", chapterHash: HASH_A,
    originFileHash: FILE_1,
    contextBefore: "Intro sentence. The ",
    contextAfter: " fox jumps over the lazy dog.",
  });
  const target = [chapter(modules, 2, HASH_A, text, "renamed.xhtml", "Renamed Chapter")];
  const placement = modules.relocate.decidePlacement({
    anchor, targetFileHash: FILE_2, chapters: target, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 50,
  });
  assert.equal(placement.status, "relocated");
  assert.equal(placement.method, "text-context");
  assert.equal(placement.chapterIndex, 2);
  assert.equal(placement.chapterHash, HASH_A);
  assert.equal(placement.chapterHref, "renamed.xhtml");
  assert.equal(placement.chapterTitle, "Renamed Chapter");
  const occ = modules.relocate.findRelocationCandidates(anchor, target[0].index)[0];
  assert.equal(occ.offset, 20);
  assert.equal(placement.placedKey, modules.identity.buildPlacedKey(FILE_2, HASH_A, `${occ.offset}:${occ.occurrence}:${occ.charLength}`, anchor.quoteHash));
  assert.equal(placement.editionFileHash, FILE_2);
  // same input yields identical placedKey
  const again = modules.relocate.decidePlacement({
    anchor, targetFileHash: FILE_2, chapters: target, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 50,
  });
  assert.equal(again.placedKey, placement.placedKey);

  // no context, quote appears once -> text-unique
  const noCtx = makeAnchor(modules, { quote: "quick brown", chapterHash: HASH_A, originFileHash: FILE_1 });
  const unique = modules.relocate.decidePlacement({
    anchor: noCtx, targetFileHash: FILE_2, chapters: target, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 60,
  });
  assert.equal(unique.status, "relocated");
  assert.equal(unique.method, "text-unique");
});

test("cross-chapter fallback requires same component; ambiguities and failures map to pending reasons", () => {
  const modules = loadSync();
  const chapters = [
    chapter(modules, 0, HASH_B, "Prelude. Cross chapter sentence appears right here with enough words for context matching. Ending.", "a.xhtml"),
    chapter(modules, 1, HASH_B, "Repeated quote in another chapter and another repeated quote here.", "b.xhtml"),
  ];
  // chapterHash HASH_A missing in target, but anchor says same component -> cross chapter
  const anchor = makeAnchor(modules, {
    quote: "Cross chapter sentence", chapterHash: HASH_A, originFileHash: FILE_1,
    contextBefore: "Prelude. ", contextAfter: " appears right here",
  });
  const cross = modules.relocate.decidePlacement({
    anchor, targetFileHash: FILE_2, chapters, allowCrossChapter: true, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(cross.status, "relocated");
  assert.equal(cross.method, "cross-chapter-text");
  assert.equal(cross.chapterIndex, 0);
  assert.equal(cross.chapterHash, HASH_B);

  // not same component -> chapter-missing
  const notSame = modules.relocate.decidePlacement({
    anchor, targetFileHash: FILE_2, chapters, allowCrossChapter: false, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(notSame.status, "pending");
  assert.equal(notSame.reason, "chapter-missing");

  // context full appears in two chapters -> ambiguous-context
  const duplicate = makeAnchor(modules, {
    quote: "Cross chapter sentence", chapterHash: HASH_A, originFileHash: FILE_1,
    contextBefore: "Prelude. ", contextAfter: " appears right here",
  });
  const twoChapters = [
    chapter(modules, 0, HASH_B, "Prelude. Cross chapter sentence appears right here.", "a.xhtml"),
    chapter(modules, 1, HASH_B, "Prelude. Cross chapter sentence appears right here.", "b.xhtml"),
  ];
  const amb = modules.relocate.decidePlacement({
    anchor: duplicate, targetFileHash: FILE_2, chapters: twoChapters, allowCrossChapter: true, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(amb.status, "pending");
  assert.equal(amb.reason, "ambiguous-context");

  // only weak context for cross chapter -> ambiguous-context
  const weakAnchor = makeAnchor(modules, {
    quote: "Cross chapter sentence", chapterHash: HASH_A, originFileHash: FILE_1,
    contextBefore: "Wrong prefix that barely shares", contextAfter: " completely wrong suffix",
  });
  const weak = modules.relocate.decidePlacement({
    anchor: weakAnchor, targetFileHash: FILE_2, chapters: [chapters[0]], allowCrossChapter: true, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(weak.status, "pending");
  assert.equal(weak.reason, "ambiguous-context");

  // absent -> text-not-found
  const absentAnchor = makeAnchor(modules, { quote: "totally absent phrase", chapterHash: HASH_A, originFileHash: FILE_1 });
  const absent = modules.relocate.decidePlacement({
    anchor: absentAnchor, targetFileHash: FILE_2, chapters: [chapters[0]], allowCrossChapter: true, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(absent.status, "pending");
  assert.equal(absent.reason, "text-not-found");

  // empty chapters -> chapter-unreadable
  const unreadable = modules.relocate.decidePlacement({
    anchor: absentAnchor, targetFileHash: FILE_2, chapters: [chapter(modules, 0, HASH_B, "", "empty.xhtml")], allowCrossChapter: true, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(unreadable.status, "pending");
  assert.equal(unreadable.reason, "chapter-unreadable");

  // old anchor with no chapterHash and allowCrossChapter false can still cross search? no chapterHash means no
  // chapter known, step 2 allows fallback (or condition anchor lacks chapterHash) even without flag
  const noHashAnchor = makeAnchor(modules, { quote: "Cross chapter sentence", contextBefore: "Prelude. ", contextAfter: " appears right here" });
  const noHash = modules.relocate.decidePlacement({
    anchor: noHashAnchor, targetFileHash: FILE_2, chapters, allowCrossChapter: false, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(noHash.status, "relocated");
  assert.equal(noHash.method, "cross-chapter-text");
});

test("same-chapter matching handles position, duplicate occurrences, case-insensitive unique retry, and ambiguous failures", () => {
  const modules = loadSync();
  const text = "Start. Repeat me here. Middle. Repeat me here. End.";
  const chapters = [chapter(modules, 0, HASH_A, text, "c1.xhtml")];
  // position match wins -> text-context/text-unique
  const allOcc = modules.relocate.findRelocationCandidates(
    makeAnchor(modules, { quote: "Repeat me", chapterHash: HASH_A }),
    chapters[0].index,
  );
  assert.equal(allOcc.length, 2);
  const second = allOcc[1];
  const positioned = makeAnchor(modules, {
    quote: "Repeat me", chapterHash: HASH_A,
    position: { offset: second.offset, occurrence: second.occurrence, charLength: second.charLength },
    originFileHash: FILE_1,
  });
  const posPlacement = modules.relocate.decidePlacement({
    anchor: positioned, targetFileHash: FILE_2, chapters, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(posPlacement.status, "relocated");
  assert.equal(posPlacement.placedKey, modules.identity.buildPlacedKey(FILE_2, HASH_A, `${second.offset}:${second.occurrence}:${second.charLength}`, positioned.quoteHash));
  assert.equal(posPlacement.method, "text-unique");
  // no context, repeated quote -> ambiguous-context
  const repeated = makeAnchor(modules, { quote: "Repeat me", chapterHash: HASH_A, originFileHash: FILE_1 });
  const rep = modules.relocate.decidePlacement({
    anchor: repeated, targetFileHash: FILE_2, chapters, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(rep.status, "pending");
  assert.equal(rep.reason, "ambiguous-context");
  // context disambiguates one occurrence -> text-context
  const ctx = makeAnchor(modules, {
    quote: "Repeat me", chapterHash: HASH_A, originFileHash: FILE_1,
    contextBefore: "Middle. ", contextAfter: " here. End.",
  });
  const ctxPlacement = modules.relocate.decidePlacement({
    anchor: ctx, targetFileHash: FILE_2, chapters, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(ctxPlacement.status, "relocated");
  assert.equal(ctxPlacement.method, "text-context");
  assert.equal(ctxPlacement.placedKey, modules.identity.buildPlacedKey(FILE_2, HASH_A, `${second.offset}:${second.occurrence}:${second.charLength}`, ctx.quoteHash));

  // case-insensitive unique retry
  const ciAnchor = makeAnchor(modules, {
    quote: "repeat me here", chapterHash: HASH_A, originFileHash: FILE_1,
    quoteNorm: "repeat me here", contextBefore: "Start. ", contextAfter: " Middle.",
  });
  const ci = modules.relocate.decidePlacement({
    anchor: ciAnchor, targetFileHash: FILE_2,
    chapters: [chapter(modules, 0, HASH_A, "Start. REPEAT ME HERE Middle. End.")],
    makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(ci.status, "relocated");
  assert.equal(ci.method, "text-context");

  // same hash duplicated chapters with same position -> ambiguous-occurrence
  const dupChapters = [
    chapter(modules, 0, HASH_A, text, "c1.xhtml"),
    chapter(modules, 1, HASH_A, text, "c2.xhtml"),
  ];
  const dupPos = modules.relocate.decidePlacement({
    anchor: positioned, targetFileHash: FILE_2, chapters: dupChapters, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(dupPos.status, "pending");
  assert.equal(dupPos.reason, "ambiguous-occurrence");

  // makeCfi failure -> invalid-cfi
  const noCfi = modules.relocate.decidePlacement({
    anchor: ctx, targetFileHash: FILE_2, chapters, makeCfi: () => undefined, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(noCfi.status, "pending");
  assert.equal(noCfi.reason, "invalid-cfi");

  // invalid same-edition CFI + relocation failure -> invalid-cfi; but if text locates, succeeds
  const badCfiAnchor = makeAnchor(modules, {
    quote: "Repeat me", chapterHash: HASH_A, originFileHash: FILE_1,
    originCfi: "epubcfi(/6/2!/4/2/1:1,/6/2!/4/2/1:4)",
    contextBefore: "Middle. ", contextAfter: " here. End.",
  });
  const recovered = modules.relocate.decidePlacement({
    anchor: badCfiAnchor, targetFileHash: FILE_1, chapters,
    sameEditionCfi: { valid: false, textMatches: false },
    makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(recovered.status, "relocated");
  const failedCfiAnchor = makeAnchor(modules, {
    quote: "not in chapter", chapterHash: HASH_A, originFileHash: FILE_1,
    originCfi: "epubcfi(/6/2!/4/2/1:1,/6/2!/4/2/1:4)",
  });
  const failed = modules.relocate.decidePlacement({
    anchor: failedCfiAnchor, targetFileHash: FILE_1, chapters,
    sameEditionCfi: { valid: false, textMatches: false },
    makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(failed.status, "pending");
  assert.equal(failed.reason, "invalid-cfi");
});

test("empty quote point bookmarks never search empty text; only CFI/position/unique context are accepted", () => {
  const modules = loadSync();
  const bmAnchor = makeAnchor(modules, {
    quote: "", quoteNorm: "", chapterHash: HASH_A, position: { offset: 5, occurrence: 0, charLength: 0 },
    originFileHash: FILE_1, originCfi: "epubcfi(/6/2!/4/2/1:5)",
    contextBefore: "Start", contextAfter: " here",
  });
  // candidate search for empty quote returns nothing
  assert.deepEqual(modules.relocate.findRelocationCandidates(bmAnchor, modules.relocate.makeChapterTextIndex("Start here and here")), []);
  assert.deepEqual(modules.relocate.findRelocationCandidatesAcrossChapters(bmAnchor, [{ chapterIndex: 0, chapterHash: HASH_A, index: modules.relocate.makeChapterTextIndex("anything") }]), []);

  // same edition CFI -> located exact-cfi
  const located = modules.relocate.decidePlacement({
    anchor: bmAnchor, targetFileHash: FILE_1,
    chapters: [chapter(modules, 0, HASH_A, "Start here and here")],
    sameEditionCfi: { valid: true, spineIndex: 0, chapterHash: HASH_A, cfi: bmAnchor.originCfi, textMatches: true },
    makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(located.status, "located");
  assert.equal(located.method, "exact-cfi");

  // target edition: matching chapter hash + valid position/context -> relocated (text-context)
  const relocated = modules.relocate.decidePlacement({
    anchor: bmAnchor, targetFileHash: FILE_2,
    chapters: [chapter(modules, 3, HASH_A, "Start here and here")],
    makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(relocated.status, "relocated");
  assert.equal(relocated.method, "text-context");
  assert.equal(relocated.chapterIndex, 3);
  assert.equal(relocated.placedKey, modules.identity.buildPlacedKey(FILE_2, HASH_A, "5:0:0", bmAnchor.quoteHash));

  // no position, no context -> pending insufficient-anchor (no empty string match across chapters even if text has no meaning)
  const bare = makeAnchor(modules, { quote: "", quoteNorm: "", originFileHash: FILE_1 });
  const barePlacement = modules.relocate.decidePlacement({
    anchor: bare, targetFileHash: FILE_2,
    chapters: [chapter(modules, 0, HASH_A, "some text"), chapter(modules, 1, HASH_B, "more text")],
    allowCrossChapter: true, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(barePlacement.status, "pending");
  assert.equal(barePlacement.reason, "insufficient-anchor");

  // context only one side with allowCrossChapter and no chapter match -> insufficient-anchor
  const oneSide = makeAnchor(modules, { quote: "", quoteNorm: "", originFileHash: FILE_1, contextBefore: "Start" });
  const oneSidePlacement = modules.relocate.decidePlacement({
    anchor: oneSide, targetFileHash: FILE_2,
    chapters: [chapter(modules, 0, HASH_B, "Start here")],
    allowCrossChapter: true, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(oneSidePlacement.status, "pending");
  assert.equal(oneSidePlacement.reason, "insufficient-anchor");

  // cross chapter with both contexts unique -> relocated cross-chapter-text
  const bothCtx = makeAnchor(modules, {
    quote: "", quoteNorm: "", originFileHash: FILE_1,
    contextBefore: "Start", contextAfter: " here", chapterHash: HASH_A,
  });
  const cross = modules.relocate.decidePlacement({
    anchor: bothCtx, targetFileHash: FILE_2,
    chapters: [chapter(modules, 0, HASH_B, "Start here and more"), chapter(modules, 1, HASH_B, "Unrelated")],
    allowCrossChapter: true, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(cross.status, "relocated");
  assert.equal(cross.method, "cross-chapter-text");
  assert.equal(cross.chapterIndex, 0);
  // duplicate context matches -> ambiguous-context
  const amb = modules.relocate.decidePlacement({
    anchor: bothCtx, targetFileHash: FILE_2,
    chapters: [chapter(modules, 0, HASH_B, "Start here"), chapter(modules, 1, HASH_B, "Start here")],
    allowCrossChapter: true, makeCfi: cfiFactory, hlc: HLC, deviceId: DEV, updatedAt: 1,
  });
  assert.equal(amb.status, "pending");
  assert.equal(amb.reason, "ambiguous-context");
});

test("anchorContextScore and context limits use Unicode scalar counts", () => {
  const modules = loadSync();
  const before = "😀".repeat(48);
  const after = "你".repeat(48);
  assert.equal(modules.relocate.anchorContextScore({ contextBefore: before, contextAfter: after }, before, after), "full");
  assert.equal(modules.relocate.anchorContextScore({ contextBefore: "prefix " + "😀".repeat(30), contextAfter: "tail" }, "something" + "😀".repeat(30), "tail-extra"), "strong");
  assert.equal(modules.relocate.anchorContextScore({ contextBefore: "12345678", contextAfter: "abcdefgh" }, "xx12345678", "abcdefghyy"), "full");
  assert.equal(modules.relocate.anchorContextScore({ contextBefore: "12345678", contextAfter: "abcdefgh" }, "xx12345678", "abcxxxxx"), "weak");
  assert.equal(modules.relocate.anchorContextScore({ contextBefore: "12345678" }, "xxxxxxxx", "zzz"), "none");
  assert.equal(modules.relocate.anchorContextScore({}, "x", "y"), "none");
  // findRelocationCandidates before/after max 48 scalars and utf-16 safe offsets
  const text = "😀".repeat(60) + "寻找这里" + "🎉".repeat(60);
  const anchor = makeAnchor(modules, { quote: "寻找这里" });
  const cands = modules.relocate.findRelocationCandidates(anchor, modules.relocate.makeChapterTextIndex(text));
  assert.equal(cands.length, 1);
  assert.equal(cands[0].offset, 60);
  assert.equal([...cands[0].before].length, 48);
  assert.equal([...cands[0].after].length, 48);
});
