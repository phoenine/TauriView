const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createLoader } = require("./helpers/load-ts-module.cjs");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

class FakeNode {
  constructor(tag = "div") {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.id = "";
    this.hidden = false;
    this.disabled = false;
    this.className = "";
    this.title = "";
    this.parent = null;
    this.children = [];
    this.attrs = new Map();
    this.handlers = new Map();
    this.style = { setProperty() {} };
    this._text = "";
  }
  get textContent() { return this._text; }
  set textContent(value) {
    this._text = String(value);
    if (value === "") this.children = [];
  }
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  replaceChildren(...children) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    for (const child of children) this.appendChild(child);
  }
  contains(node) {
    if (!node) return false;
    for (let current = node; current; current = current.parent) if (current === this) return true;
    return false;
  }
  closest(selector) {
    const parts = selector.split(",").map((part) => part.trim()).filter(Boolean);
    for (let current = this; current; current = current.parent) {
      for (const part of parts) {
        if (part.startsWith("#") && current.id === part.slice(1)) return current;
        if (part.startsWith(".") && current.className.split(/\s+/).includes(part.slice(1))) return current;
        if (/^[a-z]+$/i.test(part) && current.tagName === part.toUpperCase()) return current;
      }
    }
    return null;
  }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  addEventListener(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(fn);
  }
  focus() {}
  click() {}
}

function createDocument(ids) {
  const nodes = new Map();
  const listeners = new Map();
  for (const id of ids) {
    const node = new FakeNode();
    node.id = id;
    nodes.set(id, node);
  }
  const document = {
    nodes,
    getElementById: (id) => nodes.get(id) ?? null,
    querySelector: (selector) => selector.startsWith("#") ? nodes.get(selector.slice(1)) ?? null : null,
    createElement: (tag) => new FakeNode(tag),
    addEventListener(type, fn, capture = false) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, capture: Boolean(capture) });
    },
    removeEventListener(type, fn, capture = false) {
      const list = listeners.get(type) ?? [];
      const index = list.findIndex((entry) => entry.fn === fn && entry.capture === Boolean(capture));
      if (index >= 0) list.splice(index, 1);
    },
    listenerCount(type) { return (listeners.get(type) ?? []).length; },
    listeners(type) { return listeners.get(type) ?? []; },
    dispatch(type, target, init = {}) {
      const event = {
        type,
        target,
        defaultPrevented: false,
        immediateStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
        stopImmediatePropagation() { this.immediateStopped = true; },
        ...init,
      };
      for (const entry of [...(listeners.get(type) ?? [])]) {
        entry.fn(event);
        if (event.immediateStopped) break;
      }
      return event;
    },
  };
  return { document, nodes };
}

async function withDocument(document, fn) {
  const previous = globalThis.document;
  globalThis.document = document;
  try { return await fn(); } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
}

test("shared overlay dismissal listens in capture phase, honors inside/ignore, and closes on Escape only", async () => {
  const { document, nodes } = createDocument(["inside", "child", "ignored", "outside"]);
  const inside = nodes.get("inside"), child = nodes.get("child"), ignored = nodes.get("ignored"), outside = nodes.get("outside");
  inside.appendChild(child);
  ignored.id = "opener";
  const loader = createLoader();
  const { bindOutsideDismiss, bindEscapeDismiss, closestTarget } = loader.load("src/shared/reader/overlay-dismiss.ts");

  await withDocument(document, () => {
    let open = true, closes = 0;
    const dispose = bindOutsideDismiss({
      isOpen: () => open,
      contains: (target) => inside.contains(target),
      ignore: (target) => Boolean(closestTarget(target, "#opener")),
      close: () => { closes++; open = false; },
    });
    for (const type of ["pointerdown", "mousedown"]) {
      assert.equal(document.listeners(type).length, 1);
      assert.equal(document.listeners(type)[0].capture, true, `${type} must be captured`);
    }
    document.dispatch("pointerdown", child);
    document.dispatch("mousedown", child);
    assert.equal(closes, 0, "clicks inside the overlay must not close it");
    document.dispatch("pointerdown", ignored);
    assert.equal(closes, 0, "opener controls must not dismiss on press");
    document.dispatch("pointerdown", outside);
    assert.equal(closes, 1);
    assert.equal(open, false);
    document.dispatch("mousedown", outside);
    assert.equal(closes, 1, "closed overlay ignores later events");
    dispose();
    assert.equal(document.listenerCount("pointerdown"), 0);
    assert.equal(document.listenerCount("mousedown"), 0);

    let escapeOpen = true, escapes = 0;
    const disposeEscape = bindEscapeDismiss(() => escapeOpen, () => { escapes++; escapeOpen = false; });
    assert.equal(document.listeners("keydown")[0].capture, true);
    const other = document.dispatch("keydown", outside, { key: "Enter" });
    assert.equal(escapes, 0);
    assert.equal(other.defaultPrevented, false);
    const escape = document.dispatch("keydown", outside, { key: "Escape" });
    assert.equal(escapes, 1);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(escape.immediateStopped, true);
    document.dispatch("keydown", outside, { key: "Escape" });
    assert.equal(escapes, 1);
    disposeEscape();
  });
});

test("AI popup closes on outside pointer/mousedown and Escape but not inside clicks or its opener", async () => {
  const ids = [
    "aiBox", "aiBody", "aiExample", "aiDeeper", "aiToNote", "aiTerm", "aiRetry", "aiConfigure", "aiClose",
    "hlAi", "dictionaryAi", "outside",
  ];
  const { document, nodes } = createDocument(ids);
  nodes.get("aiBox").hidden = true;
  const aiBox = nodes.get("aiBox"), aiBody = nodes.get("aiBody");
  aiBox.appendChild(aiBody);
  const opener = nodes.get("hlAi");
  const outside = nodes.get("outside");
  await withDocument(document, async () => {
    const loader = createLoader({
      mocks: {
        "./context": { buildReadingMessages() {}, readingQuestions: {} },
        "./client": {
          loadAiConfig: () => ({}),
          validateAiConfig: () => { throw new Error("未配置"); },
          requestReadingAi: async () => "",
        },
        "../note-markdown": { renderNoteMarkdown() {} },
      },
    });
    const ai = loader.load("src/shared/ai/ui.ts");
    ai.initReadingAi(async () => {}, () => {});
    const open = () => ai.openReadingAi({
      bookId: "b", title: "书", author: "", chapter: "", cfi: "c", percent: 0, text: "概念",
    });

    open();
    assert.equal(aiBox.hidden, false);
    document.dispatch("pointerdown", aiBody);
    document.dispatch("mousedown", aiBody);
    assert.equal(aiBox.hidden, false, "clicking the popup body keeps it open");
    document.dispatch("pointerdown", opener);
    assert.equal(aiBox.hidden, false, "opener button press keeps it open");
    document.dispatch("pointerdown", outside);
    assert.equal(aiBox.hidden, true, "outside pointerdown closes the AI popup");

    open();
    document.dispatch("mousedown", outside);
    assert.equal(aiBox.hidden, true, "outside mousedown closes the AI popup");

    open();
    const escape = document.dispatch("keydown", outside, { key: "Escape" });
    assert.equal(aiBox.hidden, true, "Escape closes the AI popup");
    assert.equal(escape.defaultPrevented, true);
    assert.equal(escape.immediateStopped, true);

    open();
    document.dispatch("keydown", outside, { key: "a" });
    assert.equal(aiBox.hidden, false, "other keys keep it open");
  });
});

test("dictionary popup follows the same outside/inside/Escape contract", async () => {
  const ids = [
    "dictionaryBox", "dictionaryBody", "dictionaryPronunciation", "dictionarySource", "dictionarySave",
    "dictionaryClose", "dictionaryAi", "dictionarySettings", "dictionaryTerm", "dictionaryDetails",
    "dictionaryExtra", "dictionaryAttribution", "hlDictionary", "outside",
  ];
  const { document, nodes } = createDocument(ids);
  nodes.get("dictionaryBox").hidden = true;
  const box = nodes.get("dictionaryBox"), body = nodes.get("dictionaryBody");
  box.appendChild(body);
  const outside = nodes.get("outside");
  await withDocument(document, async () => {
    const loader = createLoader({
      mocks: {
        "./client": { lookupDictionary: async () => [] },
        "./stardict": { normalizeQuery: (value) => String(value ?? "").trim(), sectionText: (section) => section?.text ?? "" },
        "./pinyin": { pinyinFromBopomofo: () => null },
        "../ai/ui": { closeReadingAi() {}, openReadingAi() {} },
      },
    });
    const dictionary = loader.load("src/shared/dictionary/ui.ts");
    dictionary.initDictionary(async () => {}, () => {});
    const open = () => dictionary.openDictionary({
      bookId: "b", title: "书", author: "", chapter: "", cfi: "c", percent: 0, text: "词",
    });

    await open();
    assert.equal(box.hidden, false);
    document.dispatch("pointerdown", body);
    assert.equal(box.hidden, false, "clicking inside the dictionary keeps it open");
    document.dispatch("pointerdown", nodes.get("hlDictionary"));
    assert.equal(box.hidden, false, "dictionary opener press keeps it open");
    document.dispatch("pointerdown", outside);
    assert.equal(box.hidden, true, "outside pointerdown closes the dictionary");

    await open();
    document.dispatch("mousedown", outside);
    assert.equal(box.hidden, true, "outside mousedown closes the dictionary");

    await open();
    document.dispatch("keydown", outside, { key: "Escape" });
    assert.equal(box.hidden, true, "Escape closes the dictionary");
  });
});

test("shared reader overlay rules keep iframe clicks reachable and cover all floating panels", () => {
  const styles = read("src/shared/styles.css");
  const main = read("src/shared/main.ts");
  const ai = read("src/shared/ai/ui.ts");
  const dictionary = read("src/shared/dictionary/ui.ts");
  const annotations = read("src/shared/annotations-ui.ts");

  // Any open reader overlay must let real clicks on the book iframe reach the parent surface.
  assert.match(styles, /#readerView\.reader-sheet-open #viewer iframe[\s\S]*?pointer-events:\s*none/);
  const sheetBlock = main.slice(main.indexOf("function watchReaderSheets"), main.indexOf("/* ---------------- 更多菜单"));
  for (const id of ["tocPanel", "annPanel", "aiBox", "dictionaryBox", "noteBox", "listenMenu", "footnotePop", "searchPanel", "moreMenu"]) {
    assert.ok(sheetBlock.includes(id), `watchReaderSheets must observe #${id}`);
  }
  assert.match(sheetBlock, /readerBar[\s\S]*?closeReaderPopups\(\)/);
  // All floating popups share the capture-phase outside-dismiss helper (incl. topbar drag regions).
  assert.match(ai, /bindOutsideDismiss\(/);
  assert.match(ai, /bindEscapeDismiss\(/);
  assert.match(dictionary, /bindOutsideDismiss\(/);
  assert.match(dictionary, /bindEscapeDismiss\(/);
  assert.match(annotations, /bindOutsideDismiss\(/);
});
