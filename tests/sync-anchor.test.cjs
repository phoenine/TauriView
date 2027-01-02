const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createLoader } = require("./helpers/load-ts-module.cjs");

const FILE = "a".repeat(64);
const HASH = "b".repeat(64);

/* ---------- minimal fake DOM ---------- */
function makeDoc() {
  function el(tag, attrs = {}, children = []) {
    const node = {
      nodeType: 1,
      localName: tag,
      tagName: tag.toUpperCase(),
      attrs: new Map(Object.entries(attrs)),
      childNodes: [],
      ownerDocument: null,
      getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; },
      hasAttribute(name) { return this.attrs.has(name); },
      contains(other) {
        if (other === this) return true;
        for (const c of this.childNodes) {
          if (c === other) return true;
          if (c.nodeType === 1 && c.contains(other)) return true;
        }
        return false;
      },
      textContent: "",
    };
    for (const child of children) {
      child.parentNode = node;
      node.childNodes.push(child);
    }
    return node;
  }
  function text(data) {
    return { nodeType: 3, data, textContent: data, parentNode: null, ownerDocument: null };
  }
  const body = el("body");
  const doc = {
    nodeType: 9,
    body,
    documentElement: body,
    createRange() {
      return {
        startContainer: null, startOffset: 0, endContainer: null, endOffset: 0,
        collapsed: true,
        toString() {
          if (this.startContainer === this.endContainer && this.startContainer?.nodeType === 3) {
            return this.startContainer.data.slice(this.startOffset, this.endOffset);
          }
          return "";
        },
      };
    },
  };
  const bind = (node) => {
    node.ownerDocument = doc;
    if (node.childNodes) for (const c of node.childNodes) { c.parentNode = node; bind(c); }
  };
  return { doc, el, text, bind };
}

function buildFixture() {
  const { doc, el, text, bind } = makeDoc();
  const p1 = el("p", {}, [text("Alpha  beta")]);
  const p2 = el("p", {}, [text(" gamma")]);
  const p3 = el("p", {}, [text("x\u00ADy"), el("span", {}, [text("ﬁ")])]);
  const nav = el("nav", {}, [text("secret")]);
  const script = el("script", {}, [text("hidden()")]);
  const hidden = el("p", { hidden: "" }, [text("hidden text")]);
  const rt = el("rt", {}, [text("ruby")]);
  const body = doc.body;
  for (const child of [p1, p2, p3, nav, script, hidden, rt]) {
    child.parentNode = body;
    body.childNodes.push(child);
  }
  bind(body);
  const range = (node, startOffset, endOffset = startOffset) => {
    const r = doc.createRange();
    r.startContainer = node;
    r.startOffset = startOffset;
    r.endContainer = node;
    r.endOffset = endOffset;
    r.collapsed = startOffset === endOffset;
    return r;
  };
  return { doc, p1Text: p1.childNodes[0], p2Text: p2.childNodes[0], range };
}

test("buildChapterTextIndex normalizes NFKC/Cf/whitespace and maps DOM offsets", () => {
  const loader = createLoader();
  const anchor = loader.load("src/shared/reader/anchor.ts");
  const { doc, p1Text, p2Text } = buildFixture();
  const index = anchor.buildChapterTextIndex(doc);
  assert.equal(index.searchText, "Alpha beta gamma xyfi");
  assert.equal(index.codePointCount, 21);
  // offset inside/at end of the first text node
  assert.equal(index.map.offsetForDomPoint(p1Text, 0), 0);
  assert.equal(index.map.offsetForDomPoint(p1Text, 7), 6); // "beta" starts after whitespace collapse
  assert.equal(index.map.offsetForDomPoint(p1Text, 11), 10);
  // block separator before p2's text maps to the space
  assert.equal(index.map.offsetForDomPoint(p2Text, 1), 11);
  // hidden / skipped elements contribute nothing
  assert.equal(index.searchText.includes("secret"), false);
  assert.equal(index.searchText.includes("hidden"), false);
  assert.equal(index.searchText.includes("ruby"), false);
});

test("captureAnchorFromRange computes position/context and is stable under re-capture", () => {
  const loader = createLoader();
  const anchorMod = loader.load("src/shared/reader/anchor.ts");
  const identity = loader.load("src/shared/sync/identity.ts");
  const { doc, p1Text, range } = buildFixture();
  const index = anchorMod.buildChapterTextIndex(doc);
  const r = range(p1Text, 7, 11);
  const captured = anchorMod.captureAnchorFromRange({
    doc, range: r, fileHash: FILE, chapterHash: HASH, chapterIndex: 0,
    chapterHref: "c1.xhtml", chapterTitle: "Ch 1", cfi: "epubcfi(/6/2!/4/2/1:7,/6/2!/4/2/1:11)",
    percent: 0.25, index,
  });
  assert.ok(captured);
  assert.equal(captured.quote, "beta");
  assert.equal(captured.quoteNorm, "beta");
  assert.equal(captured.quoteHash, identity.quoteFingerprint("beta").quoteHash);
  assert.equal(captured.chapterHash, HASH);
  assert.deepEqual(captured.position, { offset: 6, occurrence: 0, charLength: 4 });
  assert.equal(captured.contextBefore, "Alpha ");
  assert.equal(captured.contextAfter, " gamma xyfi");
  assert.ok(captured.contextBeforeKey);
  assert.ok(captured.contextAfterKey);
  assert.equal(captured.originFileHash, FILE);
  assert.equal(captured.originCfi, "epubcfi(/6/2!/4/2/1:7,/6/2!/4/2/1:11)");
  assert.equal(captured.normalizerVersion, 1);

  const again = anchorMod.captureAnchorFromRange({
    doc, range: range(p1Text, 7, 11), fileHash: FILE, chapterHash: HASH, chapterIndex: 0,
    chapterHref: "c1.xhtml", chapterTitle: "Ch 1", index,
  });
  assert.deepEqual(
    { ...again, originCfi: undefined, originPercent: undefined },
    { ...captured, originCfi: undefined, originPercent: undefined },
  );
  // whitespace-only selection has no quoteNorm -> undefined
  assert.equal(anchorMod.captureAnchorFromRange({ doc, range: range(p1Text, 5, 7), fileHash: FILE, index }), undefined);
  // non-matching range text cannot be located in normalized text
  const bogus = anchorMod.captureAnchorFromRange({ doc, range: range(p1Text, 0, 5), fileHash: FILE, index });
  assert.equal(bogus.quote, "Alpha");
  assert.deepEqual(bogus.position, { offset: 0, occurrence: 0, charLength: 5 });
});

test("captureAnchorFromRange spans adjacent block paragraphs without source whitespace", () => {
  const loader = createLoader();
  const anchorMod = loader.load("src/shared/reader/anchor.ts");
  const { doc, p1Text, p2Text } = buildFixture();
  p2Text.data = "gamma";
  p2Text.textContent = "gamma";
  const index = anchorMod.buildChapterTextIndex(doc);
  assert.equal(index.searchText, "Alpha beta gamma xyfi");
  const cross = doc.createRange();
  cross.startContainer = p1Text;
  cross.startOffset = 7;
  cross.endContainer = p2Text;
  cross.endOffset = 5;
  const captured = anchorMod.captureAnchorFromRange({
    doc, range: cross, fileHash: FILE, chapterHash: HASH, chapterIndex: 0,
    chapterHref: "c1.xhtml", chapterTitle: "Ch 1", cfi: "epubcfi(/6/2!/4/2/1:7,/6/2!/4/4/1:5)",
    percent: 0.25, index,
  });
  assert.ok(captured, "cross-paragraph selection must produce a complete anchor");
  assert.equal(captured.quote, "beta gamma");
  assert.equal(captured.quoteNorm, "beta gamma");
  assert.deepEqual(captured.position, { offset: 6, occurrence: 0, charLength: 10 });
  assert.equal(captured.contextBefore, "Alpha ");
  assert.equal(captured.contextAfter, " xyfi");
  assert.equal(captured.originCfi, "epubcfi(/6/2!/4/2/1:7,/6/2!/4/4/1:5)");
});

test("capturePointAnchor builds empty-quote point anchors with context and placedKey", () => {
  const loader = createLoader();
  const anchorMod = loader.load("src/shared/reader/anchor.ts");
  const identity = loader.load("src/shared/sync/identity.ts");
  const { doc, p2Text, range } = buildFixture();
  const anchor = anchorMod.capturePointAnchor({
    doc, range: range(p2Text, 1, 1), fileHash: FILE, chapterHash: HASH,
    chapterIndex: 0, cfi: "epubcfi(/6/2!/4/4/1:0)", percent: 0.5,
  });
  assert.ok(anchor);
  assert.equal(anchor.quote, "");
  assert.equal(anchor.quoteNorm, "");
  assert.equal(anchor.quoteHash, identity.quoteFingerprint("").quoteHash);
  assert.deepEqual(anchor.position, { offset: 11, occurrence: 0, charLength: 1 });
  assert.equal(anchor.contextBefore, "Alpha beta ");
  assert.equal(anchor.contextAfter, "gamma xyfi");
  assert.equal(anchor.originCfi, "epubcfi(/6/2!/4/4/1:0)");
  const key = anchorMod.anchorPlacedKey(anchor, FILE);
  const expected = identity.buildPlacedKey(FILE, HASH, "11:0:1", anchor.quoteHash);
  assert.equal(key, expected);
  // out of range offset is rejected rather than clamped into an unrelated point
  assert.equal(anchorMod.capturePointAnchor({ doc, offset: 999, fileHash: FILE, chapterHash: HASH }), undefined);
});

test("enrichLegacyAnchor fills missing position/context without overwriting existing anchors", () => {
  const loader = createLoader();
  const anchorMod = loader.load("src/shared/reader/anchor.ts");
  const { doc, p1Text, range } = buildFixture();
  const legacy = {
    quote: "beta",
    quoteNorm: "beta",
    quoteHash: "c".repeat(64),
    originFileHash: FILE,
    normalizerVersion: 1,
  };
  const enriched = anchorMod.enrichLegacyAnchor({
    anchor: legacy, range: range(p1Text, 7, 11), doc, chapterHash: HASH,
    chapterHref: "c1.xhtml", chapterIndex: 0, cfi: "epubcfi(/6/2!/4/2/1:7)",
  });
  assert.ok(enriched);
  assert.deepEqual(enriched.position, { offset: 6, occurrence: 0, charLength: 4 });
  assert.equal(enriched.contextBefore, "Alpha ");
  assert.equal(enriched.contextAfter, " gamma xyfi");
  assert.equal(enriched.chapterHash, HASH);
  assert.equal(enriched.chapterHrefHint, "c1.xhtml");
  assert.equal(enriched.originCfi, "epubcfi(/6/2!/4/2/1:7)");
  // already complete anchor returns unchanged copy
  const complete = anchorMod.enrichLegacyAnchor({ anchor: enriched, range: range(p1Text, 0, 5), doc });
  assert.deepEqual(complete, enriched);
  // mismatched legacy quoteNorm is not enriched with a bogus position
  const mismatched = anchorMod.enrichLegacyAnchor({
    anchor: { ...legacy, quote: "other", quoteNorm: "other" }, range: range(p1Text, 7, 11), doc,
  });
  assert.equal(mismatched, undefined);
});
