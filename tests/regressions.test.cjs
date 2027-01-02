const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const { createLoader } = require("./helpers/load-ts-module.cjs");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const tick = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function run(source, context) {
  vm.runInContext(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, context);
}
function functions(file, names) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  return source.statements.filter((node) => ts.isFunctionDeclaration(node) && names.includes(node.name?.text))
    .map((node) => node.getFullText(source).replace(/^export /m, "")).join("\n");
}
function nativeMockFs(disk, overrides = {}) {
  const keysUnder = (dir) => [...disk.keys()].filter((k) => k.startsWith(`${dir}/`)).map((k) => k.slice(dir.length + 1));
  return {
    mkdir: async () => {},
    exists: async (p) => disk.has(p) || [...disk.keys()].some((k) => k.startsWith(`${p}/`)),
    readTextFile: async (p) => {
      if (!disk.has(p)) throw new Error(`missing ${p}`);
      const v = disk.get(p);
      return typeof v === "string" ? v : Buffer.from(v).toString("utf8");
    },
    readFile: async (p) => {
      const v = disk.get(p);
      return typeof v === "string" ? new TextEncoder().encode(v) : new Uint8Array(v);
    },
    writeTextFile: async (p, data) => { disk.set(p, data); },
    writeFile: async (p, data) => { disk.set(p, data); },
    rename: async (from, to) => { disk.set(to, disk.get(from)); disk.delete(from); },
    remove: async (p) => {
      disk.delete(p);
      for (const k of [...disk.keys()]) if (k.startsWith(`${p}/`)) disk.delete(k);
    },
    readDir: async (dir) => {
      const names = new Set();
      for (const rest of keysUnder(dir)) names.add(rest.split("/")[0]);
      return [...names].map((name) => ({
        name,
        isDirectory: keysUnder(`${dir}/${name}`).length > 0 || !disk.has(`${dir}/${name}`),
        isFile: disk.has(`${dir}/${name}`),
        isSymlink: false,
      }));
    },
    copyFile: async (from, to) => { disk.set(to, disk.get(from)); },
    stat: async (p) => {
      if (!disk.has(p)) {
        if (keysUnder(p).length) return { size: 0, isFile: false, isDirectory: true };
        throw new Error(`missing ${p}`);
      }
      const v = disk.get(p);
      const size = typeof v === "string" ? new TextEncoder().encode(v).length : v?.byteLength ?? 0;
      return { size, isFile: true, isDirectory: false };
    },
    ...overrides,
  };
}

function storageContext(mockFs) {
  const loader = createLoader({
    mocks: {
      "../platform": { isTauri: true, platform: {}, readerHooks: {} },
      "@tauri-apps/plugin-fs": mockFs,
      "@tauri-apps/api/path": { appDataDir: async () => "appdata" },
      "@tauri-apps/api/core": { invoke: async () => { throw new Error("invoke not mocked"); } },
    },
  });
  return loader.load("src/shared/storage.ts");
}

test("native writes are serialized and publish complete snapshots", async () => {
  const firstWrite = deferred(), entered = deferred();
  const disk = new Map();
  let shardWrites = 0;
  const fs = nativeMockFs(disk, {
    writeTextFile: async (file, data) => {
      if (file.includes("/books/sync/books/")) {
        shardWrites++;
        if (shardWrites === 1) { entered.resolve(); await firstWrite.promise; }
      }
      disk.set(file, data);
    },
  });
  const storage = storageContext(fs);
  await storage.initStorage();
  const bookId = "bk_" + "a".repeat(32);
  const first = storage.writeOwnBookShard(bookId, (shard) => {
    shard.meta.fav = { value: true, hlc: { wall: 1, counter: 0 }, deviceId: "dev_x", updatedAt: 1 };
  });
  await entered.promise;
  const second = storage.writeOwnBookShard(bookId, (shard) => {
    shard.meta.folder = { value: "Folder", hlc: { wall: 2, counter: 0 }, deviceId: "dev_x", updatedAt: 2 };
  });
  await tick();
  assert.equal(shardWrites, 1);
  firstWrite.resolve();
  await Promise.all([first, second]);
  const shardKey = [...disk.keys()].find((k) => k.includes(`/books/sync/books/${bookId}/`) && k.endsWith(".json"));
  assert.ok(shardKey);
  const shard = JSON.parse(disk.get(shardKey));
  assert.equal(shard.meta.fav.value, true);
  assert.equal(shard.meta.folder.value, "Folder");
  assert.equal(shard.meta.deleted, undefined);
  assert.equal([...disk.keys()].some((k) => k.includes("/library.json")), false);
});

test("a failed temporary write preserves the shard and does not poison the queue", async () => {
  const disk = new Map();
  let fail = false;
  const fs = nativeMockFs(disk, {
    writeTextFile: async (file, data) => {
      if (fail && file.includes("/books/sync/books/")) { fail = false; throw new Error("disk full"); }
      disk.set(file, data);
    },
  });
  const storage = storageContext(fs);
  await storage.initStorage();
  const bookId = "bk_" + "b".repeat(32);
  await storage.writeOwnBookShard(bookId, (shard) => {
    shard.meta.folder = { value: "original", hlc: { wall: 1, counter: 0 }, deviceId: "dev_x", updatedAt: 1 };
  });
  const shardKey = [...disk.keys()].find((k) => k.includes(`/books/sync/books/${bookId}/`) && k.endsWith(".json"));
  const original = disk.get(shardKey);
  fail = true;
  await assert.rejects(storage.writeOwnBookShard(bookId, (shard) => {
    shard.meta.folder = { value: "broken", hlc: { wall: 2, counter: 0 }, deviceId: "dev_x", updatedAt: 2 };
  }), /disk full/);
  assert.equal(disk.get(shardKey), original);
  await storage.writeOwnBookShard(bookId, (shard) => {
    shard.meta.fav = { value: true, hlc: { wall: 3, counter: 0 }, deviceId: "dev_x", updatedAt: 3 };
  });
  const next = JSON.parse(disk.get(shardKey));
  assert.equal(next.meta.folder.value, "original");
  assert.equal(next.meta.fav.value, true);
});

function element() {
  return {
    style: {}, classList: { add() {}, remove() {} }, clientWidth: 800,
    children: [], hidden: false, textContent: "",
    set innerHTML(value) { this.children = []; },
    appendChild(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
    addEventListener() {}, removeEventListener() {}, setAttribute() {},
    getContext: () => ({}),
  };
}
function pdfContext(getPage) {
  const container = element(), reports = [];
  const context = vm.createContext({
    exports: {}, pdfjsLib: { getDocument: () => ({ promise: Promise.resolve({
      numPages: 5, getPage, destroy: async () => {},
    }) }) },
    document: { createElement: element }, window: { addEventListener() {}, removeEventListener() {} },
  });
  const source = read("src/shared/reader/pdf.ts");
  run(source.slice(source.indexOf("export interface PdfHandle")), context);
  return { container, reports, open: () => context.exports.openPdf(container, new ArrayBuffer(0), {
    onRendered: (report) => reports.push(report),
  }) };
}
const page = (number, render) => ({
  getViewport: () => ({ width: 500, height: 700 }),
  render: render ?? (({ canvas }) => {
    canvas.page = number;
    return { promise: Promise.resolve(), cancel() {} };
  }),
});

test("late PDF page lookup cannot replace the latest page or report stale progress", async () => {
  const slow = deferred();
  const pdf = pdfContext((n) => n === 2 ? slow.promise : Promise.resolve(page(n)));
  const handle = await pdf.open();
  handle.next(); handle.next();
  await tick();
  slow.resolve(page(2)); await tick();
  assert.equal(handle.page(), 3);
  assert.equal(pdf.container.children[0].children[0].page, 3);
  assert.deepEqual(pdf.reports.map((r) => r.page), [1, 3]);
});

test("superseded PDF render tasks are cancelled", async () => {
  const rendering = deferred(); let cancelled = false;
  const pdf = pdfContext(async (n) => page(n, n === 2 ? () => ({
    promise: rendering.promise,
    cancel() { cancelled = true; rendering.reject(new Error("cancelled")); },
  }) : undefined));
  const handle = await pdf.open();
  handle.next(); await tick(); handle.next(); await tick();
  assert.equal(cancelled, true);
  assert.equal(pdf.container.children[0].children[0].page, 3);
  assert.deepEqual(pdf.reports.map((r) => r.page), [1, 3]);
});

test("destroying PDF during page lookup prevents further drawing", async () => {
  const slow = deferred(); let drawn = false;
  const pdf = pdfContext((n) => n === 2 ? slow.promise : Promise.resolve(page(n)));
  const handle = await pdf.open();
  handle.next(); handle.destroy();
  slow.resolve(page(2, () => { drawn = true; })); await tick();
  assert.equal(drawn, false);
  assert.deepEqual(pdf.reports.map((r) => r.page), [1]);
});

function mainContext(overrides = {}) {
  const nodes = Object.fromEntries([
    "viewer", "libraryView", "annView", "settingsView", "topline", "readerView", "docTitle", "footLeft",
    "footCenter", "footRight", "tocPanel", "settingsPop", "moreMenu", "insightView",
    "backToText", "footnotePop", "footnoteText", "prevBtn", "nextBtn",
    "readerLoading", "readerLoadingText", "toast", "toastText",
  ].map((key) => [key, element()]));
  const context = vm.createContext({
    ...nodes, readerSession: 0, currentId: null, handle: null, tocCache: [],
    lastOpenAt: 0, lastOpenId: "",
    lastListView: "ann", lastPercent: 0, typo: {}, performance,
    prefs: { transition: "slide", spread: "auto", unifiedMargin: true, startView: "home", confirmRemove: false },
    document: { createElement: element, getElementById: (id) => nodes[id] ?? element(), body: element() },
    $: (selector) => nodes[String(selector).replace(/^#/, "")] ?? element(),
    window: { setTimeout, clearTimeout },
    listBooks: () => ["a", "b"].map((id) => ({ id, kind: "pdf", title: id })),
    getProgress: () => ({}), getBytes: async () => new ArrayBuffer(0),
    closeReaderSheets() {}, closeSearch() {}, annClear() {}, annLoadFor: async () => [], setProgressBar() {}, beginSession() {}, flushSession() {}, noteReadingActivity() {},
    isFullscreen: () => false, exitFullscreen: async () => {},
    setWindowTitle: async () => {}, refreshTocCache() {}, persistTocMap: async () => {},
    renderShelf() {}, renderAnnView: async () => {}, setProgress: async () => {},
    alert(message) { throw new Error(`Unexpected alert: ${message}`); },
    findComponentByBookId: () => undefined,
    setRelocationResolver: () => {},
    ...overrides,
  });
  run(functions("src/shared/main.ts", ["openBook", "closeReader", "showLibrary"]), context);
  return context;
}

test("returning during file loading cannot reopen the reader", async () => {
  const bytes = deferred(); let engineCalls = 0;
  const context = mainContext({ getBytes: () => bytes.promise, openPdf: async () => { engineCalls++; } });
  const opening = context.openBook("a");
  context.closeReader(); bytes.resolve(new ArrayBuffer(0)); await opening;
  assert.equal(engineCalls, 0);
  assert.equal(context.handle, null);
  assert.equal(context.readerView.hidden, true);
  assert.equal(context.annView.hidden, false);
});

test("overlapping book engines use separate containers and discard old handles and callbacks", async () => {
  const oldEngine = deferred(), mounts = [], options = [];
  let destroyed = false;
  const latestHandle = { destroy() {} };
  const context = mainContext({ openPdf: async (mount, bytes, opts) => {
    mounts.push(mount); options.push(opts);
    return mounts.length === 1 ? oldEngine.promise : latestHandle;
  } });
  const old = context.openBook("a"); await tick();
  await context.openBook("b");
  options[1].onRendered({ page: 3, pageCount: 5, percent: 0.5 });
  options[0].onRendered({ page: 1, pageCount: 5, percent: 0 });
  oldEngine.resolve({ destroy() { destroyed = true; } }); await old;
  assert.notEqual(mounts[0], mounts[1]);
  assert.equal(context.viewer.children[0], mounts[1]);
  assert.equal(context.handle, latestHandle);
  assert.equal(context.footLeft.textContent, "3/5");
  assert.equal(destroyed, true);
});

test("annotation loads cannot restore state after leaving the book", async () => {
  const loaded = deferred();
  const context = vm.createContext({
    exports: {}, loadVersion: 0, bookId: null, highlights: [], bookmarks: [],
    loadAnnotations: () => loaded.promise, loadBookmarks: async () => [],
    panel: element(), filterMenu: element(), hideBar() {}, hideNote() {}, hidePreview() {}, renderCount() {}, closeReadingAi() {}, closeDictionary() {},
  });
  run(functions("src/shared/annotations-ui.ts", ["annLoadFor", "annClear"]), context);
  const loading = context.annLoadFor("a");
  context.annClear(); loaded.resolve([{ id: "stale" }]); await loading;
  assert.equal(context.bookId, null);
  assert.equal(context.highlights.length, 0);
});

test("annotation filters distinguish plain highlights and notes", async () => {
  const context = vm.createContext({
    annOnlyFav: false, annFilterBook: "", annFilterKind: "hl",
    listBooks: () => [{ id: "a" }],
    loadAnnotations: async () => [{ id: "plain", createdAt: 1 }, { id: "note", note: "memo", createdAt: 2 }],
  });
  run(functions("src/shared/main.ts", ["collectAnnGroups"]), context);
  assert.equal((await context.collectAnnGroups())[0].items.map((a) => a.id).join(), "plain");
  context.annFilterKind = "note";
  assert.equal((await context.collectAnnGroups())[0].items.map((a) => a.id).join(), "note");
});

test("back button and Escape both return to annotations, including while loading", () => {
  const context = mainContext();
  let back, keydown;
  context.prevBtn = context.nextBtn = { addEventListener() {} };
  context.backBtn = { addEventListener(event, fn) { back = fn; } };
  context.window.addEventListener = (event, fn) => { keydown = fn; };
  const source = read("src/shared/main.ts");
  run(source.slice(source.indexOf('prevBtn.addEventListener("click"'), source.indexOf("function annPanelVisible")), context);
  back();
  assert.equal(context.annView.hidden, false);
  context.annView.hidden = true; context.readerView.hidden = false;
  keydown({ key: "Escape", target: { tagName: "BODY" } });
  assert.equal(context.annView.hidden, false);
  assert.equal(context.readerView.hidden, true);
});

test("imports are serialized so double-clicked files cannot race into two copies", async () => {
  const order = [];
  const context = vm.createContext({
    importQueue: Promise.resolve(),
    importNativePath: async (src) => {
      order.push(`start:${src}`);
      await tick();
      order.push(`end:${src}`);
    },
  });
  run(functions("src/shared/main.ts", ["enqueueImport"]), context);
  await Promise.all([context.enqueueImport("a"), context.enqueueImport("b")]);
  assert.deepEqual(order, ["start:a", "end:a", "start:b", "end:b"]);
});

test("opening the same source file again reuses the library entry instead of importing a copy", async () => {
  const opened = [];
  const books = [{ id: "book-1", kind: "epub", title: "书", sourcePath: "C:/Books/One.epub" }];
  const context = vm.createContext({
    importQueue: Promise.resolve(),
    listBooks: () => books,
    renderShelf() {}, hideToast() {},
    currentId: null, readerView: { hidden: true },
    upsertBook: async () => { throw new Error("should not import twice"); },
    invoke: async () => { throw new Error("should not copy the file again"); },
  });
  context.openBook = async (id) => {
    opened.push(id);
    context.currentId = id;
    context.readerView.hidden = false;
  };
  run(functions("src/windows/index.ts", ["sourceKey"]), context);
  context.platform = { sourceKey: context.sourceKey };
  run(functions("src/shared/main.ts", ["findBySource", "enqueueImport", "importNativePath"]), context);
  await context.enqueueImport("c:\\books\\ONE.epub");
  await context.enqueueImport("C:/Books/One.epub");
  assert.deepEqual(opened, ["book-1"]);
  assert.equal(books.length, 1);
});

test("EPUB last spread and end-of-book always resolve to 100% progress", () => {
  const context = vm.createContext({
    sum: (a) => a.reduce((x, y) => x + y, 0),
  });
  run(functions("src/shared/reader/epub.ts", ["resolveEpubProgress"]), context);
  const resolve = (params) => ({ ...context.resolveEpubProgress(params) });

  // Two-column spread on the last spread: start is page 124 of 125 (99.2%), atEnd is true.
  assert.deepEqual(
    resolve({
      perSpine: [25, 50, 50],
      sectionIndex: 2,
      pageInSection: 49,
      endSectionIndex: 2,
      endPageInSection: 50,
      spread: true,
      atEnd: true,
    }),
    { globalPage: 125, totalPages: 125, percent: 1 },
  );

  // Even before background pagination finishes, reaching the end reports 100%.
  assert.deepEqual(
    resolve({
      perSpine: undefined,
      sectionIndex: 2,
      pageInSection: 49,
      endSectionIndex: 2,
      endPageInSection: 50,
      spread: true,
      atEnd: true,
    }),
    { globalPage: 0, totalPages: 0, percent: 1 },
  );

  // Intermediate two-column spread advances by the right-hand displayed page.
  assert.deepEqual(
    resolve({
      perSpine: [25, 50, 50],
      sectionIndex: 0,
      pageInSection: 1,
      endSectionIndex: 0,
      endPageInSection: 2,
      spread: true,
      atEnd: false,
    }),
    { globalPage: 2, totalPages: 125, percent: 2 / 125 },
  );

  // Single-column intermediate page reports start page without rounding up to done.
  assert.deepEqual(
    resolve({
      perSpine: [25, 50, 50],
      sectionIndex: 2,
      pageInSection: 49,
      endSectionIndex: 2,
      endPageInSection: 49,
      spread: false,
      atEnd: false,
    }),
    { globalPage: 124, totalPages: 125, percent: 124 / 125 },
  );
});

test("hero card treats finished books as 已读完 while keeping active books in progress", () => {
  const cta = { textContent: "继续阅读 →" };
  let recent = { id: "b1", percent: 1, at: new Date(2026, 11, 31).getTime() };
  const context = vm.createContext({
    continueSection: { hidden: true },
    continueHero: { querySelector: () => cta },
    heroTitle: { textContent: "" },
    heroAuthor: { textContent: "" },
    heroFill: { style: { width: "" } },
    heroSub: { textContent: "" },
    heroCover: { innerHTML: "" },
    mountCoverImage() {},
    lastRead: () => recent,
    listBooks: () => [{ id: "b1", title: "纳瓦尔宝典", author: "埃里克·乔根森", kind: "epub" }],
  });
  run(functions("src/shared/main.ts", ["statusOf", "renderHero"]), context);

  context.renderHero();
  assert.equal(context.continueSection.hidden, false);
  assert.equal(context.heroFill.style.width, "100%");
  assert.equal(context.heroSub.textContent, "已读完 · 12月31日");
  assert.equal(cta.textContent, "再次阅读 →");

  recent = { id: "b1", percent: 0.992, at: new Date(2026, 11, 31).getTime() };
  context.renderHero();
  assert.equal(context.heroFill.style.width, "100%");
  assert.equal(context.heroSub.textContent, "已读完 · 12月31日");
  assert.equal(cta.textContent, "再次阅读 →");

  recent = { id: "b1", percent: 0.45, at: new Date(2026, 11, 31).getTime() };
  context.renderHero();
  assert.equal(context.heroFill.style.width, "45.0%");
  assert.equal(context.heroSub.textContent, "上次读到 45.0% · 12月31日");
  assert.equal(cta.textContent, "继续阅读 →");
});

test("POSIX source filenames retain case, spaces and literal backslashes", () => {
  const context = vm.createContext({});
  run(functions("src/macos/index.ts", ["sourceKey"]), context);
  const key = context.sourceKey;
  assert.notEqual(key("/Books/A.epub"), key("/Books/a.epub"));
  assert.notEqual(key("/Books/A\\B.epub"), key("/Books/A/B.epub"));
  assert.equal(key("/书架/书 名.epub"), "/书架/书 名.epub");
  const win = vm.createContext({});
  run(functions("src/windows/index.ts", ["sourceKey"]), win);
  assert.equal(win.sourceKey("D:/Books/Title.epub"), win.sourceKey("d:\\books\\title.epub"));
});

test("changing only the font invalidates saved page counts", () => {
  const context = vm.createContext({ exports: {} });
  run(read("src/shared/reader/theme.ts"), context);
  const { signatureOf, DEFAULT_TYPO } = context.exports;
  const stage = { clientWidth: 1280, clientHeight: 800 };
  const signature = font => signatureOf(stage, true, { ...DEFAULT_TYPO, font });
  assert.notEqual(signature("Songti SC"), signature("PingFang SC"));
  assert.equal(signature("system"), signature(""));
});

test("native close waits for pending shard and link writes", async () => {
  const shardWrite = deferred(), linkWrite = deferred();
  const disk = new Map();
  const fs = nativeMockFs(disk, {
    writeTextFile: async (file, data) => {
      if (file.includes("/books/sync/books/")) await shardWrite.promise;
      else if (file.includes("/books/sync/links/")) await linkWrite.promise;
      disk.set(file, data);
    },
  });
  const storage = storageContext(fs);
  await storage.initStorage();
  const bookId = "bk_" + "c".repeat(32);
  const writes = [
    storage.writeOwnBookShard(bookId, (shard) => {
      shard.meta.fav = { value: true, hlc: { wall: 1, counter: 0 }, deviceId: "dev_x", updatedAt: 1 };
    }),
    storage.appendWorkLink({
      kind: "confirmed-same-work", id: "wl_" + "1".repeat(32),
      bookIdA: bookId, bookIdB: "bk_" + "d".repeat(32),
      hlc: { wall: 1, counter: 0 }, deviceId: "dev_x", updatedAt: 1,
    }),
  ];
  let closed = false;
  const close = storage.flushStorage().then(() => { closed = true; });
  await tick();
  assert.equal(closed, false);
  shardWrite.resolve();
  await tick();
  assert.equal(closed, false);
  linkWrite.resolve();
  await Promise.all([...writes, close]);
  assert.equal(closed, true);
});

test("migration overlay appears immediately for recovery progress and hides smoothly", () => {
  const classes = new Set();
  const attrs = new Map();
  const makeNode = (hidden) => ({
    hidden, textContent: "", style: {},
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
      contains: (name) => classes.has(name),
    },
    setAttribute: (key, value) => attrs.set(key, value),
    removeAttribute: (key) => attrs.delete(key),
  });
  let timerFn = null;
  const context = vm.createContext({
    migrationOverlayTimer: undefined,
    migrationOverlay: makeNode(true),
    migrationTitle: makeNode(false),
    migrationPhase: makeNode(false),
    migrationBar: makeNode(false),
    migrationBarFill: makeNode(false),
    clearTimeout() {},
    window: { setTimeout(fn) { timerFn = fn; return 1; } },
  });
  run(functions("src/shared/main.ts", ["migrationPhaseLabel", "updateMigrationProgress", "hideMigrationOverlay"]), context);
  context.updateMigrationProgress({ phase: "recover", done: 0, total: 1 });
  assert.equal(context.migrationOverlay.hidden, false);
  assert.equal(context.migrationTitle.textContent, "正在恢复书库…");
  assert.equal(context.migrationPhase.textContent, "正在从中断中恢复书库…");
  assert.equal(classes.has("is-indeterminate"), true);
  context.updateMigrationProgress({ phase: "upgrade", done: 1, total: 105, legacyId: "u1" });
  assert.equal(context.migrationPhase.textContent, "正在升级书库与计算书籍指纹（1 / 105）");
  assert.equal(classes.has("is-indeterminate"), false);
  assert.equal(context.migrationBarFill.style.width, "1%");
  assert.equal(attrs.get("aria-valuenow"), "1");
  context.hideMigrationOverlay();
  assert.equal(classes.has("is-leaving"), true);
  timerFn();
  assert.equal(context.migrationOverlay.hidden, true);
  assert.equal(classes.has("is-leaving"), false);
});

test("Windows installer keeps all voice assets and Mac package only shares dictionaries", () => {
  const base = JSON.parse(read("src-tauri/tauri.conf.json"));
  const win = JSON.parse(read("src-tauri/tauri.windows.conf.json"));
  const mac = JSON.parse(read("src-tauri/tauri.macos.conf.json"));
  assert.equal(base.bundle.resources["../resources/dictionaries/"], "dictionaries/");
  assert.ok(win.bundle.targets.includes("nsis"));
  assert.ok(win.bundle.icon.includes("icons/icon.ico"));
  assert.equal(win.bundle.windows.nsis.installerHooks, "installer-hooks.nsh");
  for (const asset of ["worker.py", "model.json", "setup.ps1", "requirements.txt",
    "references/Serena.wav", "references/Uncle_Fu.wav", "references/Fairy.wav"]) {
    assert.equal(win.bundle.resources["../resources/tts/" + asset], "tts/" + asset);
  }
  assert.deepEqual(mac.bundle.targets, ["app", "dmg"]);
  assert.ok(mac.bundle.icon.includes("icons/icon.icns"));
  assert.equal(mac.app.windows[0].decorations, true);
  assert.equal(mac.app.windows[0].transparent, true);
  assert.equal(mac.app.windows[0].titleBarStyle, "Overlay");
  assert.equal(mac.app.windows[0].hiddenTitle, true);
  assert.deepEqual(mac.app.windows[0].trafficLightPosition, { x: 18, y: 20 });
  assert.ok(mac.app.windows[0].windowEffects.effects.includes("sidebar"));
  assert.equal(base.app.windows[0].decorations, false);
  assert.deepEqual(Object.values({ ...base.bundle.resources, ...mac.bundle.resources }), ["dictionaries/"]);
});

test("macOS appearance resolver, drag regions, fullscreen layering and sage theme stay consistent", () => {
  const themeCtx = vm.createContext({ exports: {} });
  run(read("src/shared/reader/theme.ts"), themeCtx);
  assert.ok(themeCtx.exports.READER_THEMES.sage);
  assert.equal(themeCtx.exports.READER_THEMES.sage.bg, "#e8f0e6");

  const attrs = new Map();
  const mockDoc = {
    getElementById: (id) => ({
      setAttribute: (k, v) => attrs.set(`${id}:${k}`, v),
    }),
  };
  const chromeCtx = vm.createContext({ document: mockDoc });
  run(functions("src/macos/chrome.ts", ["resolveAppearance", "attachDragRegions"]), chromeCtx);
  assert.equal(chromeCtx.resolveAppearance("system", true), "dark");
  assert.equal(chromeCtx.resolveAppearance("system", false), "light");
  assert.equal(chromeCtx.resolveAppearance("light", true), "light");
  assert.equal(chromeCtx.resolveAppearance("dark", false), "dark");

  chromeCtx.attachDragRegions(mockDoc);
  assert.equal(attrs.get("topbar:data-tauri-drag-region"), "deep");
  assert.equal(attrs.get("readerBar:data-tauri-drag-region"), "deep");
  assert.equal(attrs.get("macRailTop:data-tauri-drag-region"), "deep");
  assert.equal(attrs.get("libSearchWrap:data-tauri-drag-region"), "false");
  assert.equal(attrs.get("libFilterSeg:data-tauri-drag-region"), "false");
  assert.equal(attrs.get("macSidebarToggle:data-tauri-drag-region"), "false");
  assert.equal(attrs.get("macSidebarExpand:data-tauri-drag-region"), "false");

  const nativeCss = read("src/macos/native.css");
  assert.match(nativeCss, /body\.fullscreen #readerBar[\s\S]*?z-index:\s*64/);
  assert.match(nativeCss, /body\.fullscreen\.fs-bar-show \.toc-sheet[\s\S]*?top:\s*calc\(var\(--mac-titlebar-h\) \+ 10px\)/);
  assert.match(nativeCss, /body\.fullscreen\.fs-bar-show \.marks-sheet[\s\S]*?top:\s*calc\(var\(--mac-titlebar-h\) \+ 10px\)/);
  assert.match(nativeCss, /#annView > #annBulkList[\s\S]*?max-width:\s*1352px/);
  assert.match(nativeCss, /\.ab-body[\s\S]*?--ann-masonry-cols:\s*2/);
  assert.match(nativeCss, /\.ann-masonry-cols\[data-cols="2"\][\s\S]*?grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(nativeCss, /\.ann-book\.collapsed \.ab-body[\s\S]*?display:\s*none/);
  assert.match(nativeCss, /--mac-ann-canvas:\s*#f5f5f7/);
  assert.match(nativeCss, /--mac-ann-card-bg:\s*#ffffff/);
  assert.match(nativeCss, /--mac-ann-note-ink:\s*#b44332/);
  assert.match(nativeCss, /\.ann-note:not\(\.ann-note-conflict\)::before[\s\S]*?content:\s*"✦"/);
  assert.ok(!nativeCss.includes(".ab-open"), "redundant .ab-open button CSS should be removed");
  assert.ok(!nativeCss.includes(".ann-card-bar"), "redundant .ann-card-bar CSS should be removed");
  assert.match(nativeCss, /#macSidebarExpand[\s\S]*?position:\s*fixed[\s\S]*?left:\s*var\(--mac-traffic-safe\)/);
  assert.match(nativeCss, /body\.mac-sidebar-collapsed #settingsNav[\s\S]*?padding-top:\s*calc\(var\(--mac-titlebar-h\) \+ 6px\)/);
  assert.match(nativeCss, /body\.reading #macSidebarExpand[\s\S]*?display:\s*none !important/);
  for (const sel of [".empty-title", ".export-template-info h4", ".export-feedback-copy strong", ".back-to-text", "#macSpeechStatus.error"]) {
    assert.ok(nativeCss.includes(sel), `missing light-mode contrast override for ${sel}`);
  }

  const indexHtml = read("index.html");
  const controls = new Map();
  const mountCtx = vm.createContext({ document: {
    getElementById(id) {
      assert.ok(indexHtml.includes(`id="${id}"`), `missing mount point #${id}`);
      return { insertAdjacentHTML: (where, html) => controls.set(`${id}:${where}`, html) };
    },
  } });
  run(functions("src/macos/chrome.ts", ["mountMacControls"]), mountCtx);
  mountCtx.mountMacControls();
  assert.match(controls.get("app:beforebegin"), /id="macSidebarExpand"[^>]*data-tauri-drag-region="false"/);
  assert.match(controls.get("rail:afterbegin"), /id="macRailTop"[\s\S]*id="macSidebarToggle"/);
  assert.match(controls.get("railSettings:beforeend"), /⌘,/);
  assert.match(controls.get("backToShelf:beforeend"), /mac-back-label/);

  const navBlock = indexHtml.match(/<aside id="settingsNav">([\s\S]*?)<\/aside>/);
  assert.ok(navBlock, "missing #settingsNav block");
  const panes = [...navBlock[1].matchAll(/data-pane="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(panes, ["general", "reading", "ai", "dictionary", "listening", "sync", "export", "about"]);
  const settingsUi = read("src/shared/settings-ui.ts");
  assert.match(settingsUi, /export function showSettings\(pane = "general"\)/);
});

test("macOS sidebar expand button stays visible when collapsed across Home and Settings and restores sidebar on click", () => {
  const classes = new Set();
  const expandBtn = {
    hidden: true,
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, v); },
  };
  const toggleBtn = {
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, v); },
  };
  const store = new Map();
  const chromeCtx = vm.createContext({
    exports: {},
    localStorage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
    },
    document: {
      body: {
        classList: {
          toggle(cls, force) {
            if (force) classes.add(cls);
            else classes.delete(cls);
          },
        },
      },
      getElementById(id) {
        if (id === "macSidebarExpand") return expandBtn;
        if (id === "macSidebarToggle") return toggleBtn;
        return null;
      },
    },
  });
  run(
    `const SIDEBAR_KEY = "tauriview.mac.sidebarCollapsed"; let sidebarCollapsed = false;\n` +
      functions("src/macos/chrome.ts", ["syncSidebarDom", "toggleMacSidebar"]),
    chromeCtx,
  );
  // Collapse sidebar -> #macSidebarExpand becomes visible (not hidden) regardless of active view
  assert.equal(chromeCtx.toggleMacSidebar(), true);
  assert.equal(classes.has("mac-sidebar-collapsed"), true);
  assert.equal(expandBtn.hidden, false);
  assert.equal(expandBtn.attrs.get("aria-expanded"), "false");

  // Click expand -> restores sidebar and hides expand button again
  assert.equal(chromeCtx.toggleMacSidebar(), false);
  assert.equal(classes.has("mac-sidebar-collapsed"), false);
  assert.equal(expandBtn.hidden, true);
  assert.equal(expandBtn.attrs.get("aria-expanded"), "true");
});

test("annotations accordion defaults to recent read book, toggles exclusively, lazy-batches 24 items, and balances shortest-column masonry", () => {
  const annCtx = vm.createContext({ exports: {} });
  run(read("src/shared/ann-layout.ts"), annCtx);
  const {
    ANN_BATCH_SIZE,
    resolveExpandedAnnBook,
    toggleExpandedAnnBook,
    nextAnnBatch,
    distributeShortestColumn,
    shortChapterLabel,
  } = annCtx.exports;

  // Leaf chapter label formatter
  assert.equal(shortChapterLabel("第一部分 财富 PART ONE WEALTH › 第一章 积累财富 › 保持耐心"), "保持耐心");
  assert.equal(shortChapterLabel("第一部分 > 财富 / 打造专长 · 保持耐心"), "保持耐心");
  assert.equal(shortChapterLabel("第2章，第84页"), "第2章，第84页");
  assert.equal(shortChapterLabel("第一章 › 保持耐心 ›  "), "保持耐心");
  assert.equal(shortChapterLabel("   "), "");
  assert.equal(shortChapterLabel(""), "");

  assert.equal(ANN_BATCH_SIZE, 24);
  // Default: expand most recently read book if present in groups
  assert.equal(
    resolveExpandedAnnBook({ groupIds: ["b1", "b2", "b3"], filterBookId: "", recentReadBookId: "b2", selectedBookId: undefined }),
    "b2",
  );
  // Fallback to first book when recent read book is absent from groups
  assert.equal(
    resolveExpandedAnnBook({ groupIds: ["b1", "b2"], filterBookId: "", recentReadBookId: "b9", selectedBookId: undefined }),
    "b1",
  );
  // Single-book filter always expands that book even if user previously collapsed all
  assert.equal(
    resolveExpandedAnnBook({ groupIds: ["b3"], filterBookId: "b3", recentReadBookId: "b1", selectedBookId: null }),
    "b3",
  );
  // Mutually exclusive accordion switching and collapse-all toggle
  const expandedB2 = toggleExpandedAnnBook("b1", "b2");
  assert.equal(expandedB2, "b2");
  assert.equal(toggleExpandedAnnBook(expandedB2, "b2"), null);
  assert.equal(
    resolveExpandedAnnBook({ groupIds: ["b1", "b2"], filterBookId: "", recentReadBookId: "b1", selectedBookId: null }),
    null,
  );

  // Lazy batching (60 items -> 24 + 24 + 12)
  const items = Array.from({ length: 60 }, (_, i) => ({ id: i, h: i % 3 === 0 ? 240 : 110 }));
  const b1 = nextAnnBatch(items, 0);
  assert.equal(b1.batch.length, 24);
  assert.equal(b1.nextRendered, 24);
  assert.equal(b1.remaining, 36);
  const b2 = nextAnnBatch(items, b1.nextRendered);
  assert.equal(b2.batch.length, 24);
  assert.equal(b2.remaining, 12);
  const b3 = nextAnnBatch(items, b2.nextRendered);
  assert.equal(b3.batch.length, 12);
  assert.equal(b3.remaining, 0);

  // Shortest-column masonry eliminates gaps and never moves earlier cards on incremental append
  const firstPass = distributeShortestColumn(
    [{ id: "short1", h: 100 }, { id: "tall1", h: 260 }, { id: "short2", h: 100 }],
    2,
    (x) => x.h,
  );
  // short1 -> col 0 (100), tall1 -> col 1 (260), short2 -> col 0 (214, right under short1!)
  assert.deepEqual(Array.from(firstPass.columns[0], (x) => x.id), ["short1", "short2"]);
  assert.deepEqual(Array.from(firstPass.columns[1], (x) => x.id), ["tall1"]);
  const secondPass = distributeShortestColumn(
    [{ id: "next1", h: 120 }, { id: "next2", h: 120 }],
    2,
    (x) => x.h,
    firstPass.heights,
  );
  // col 0 is shorter (214 < 260), so next1 goes to col 0 (348), then next2 goes to col 1 (394)
  assert.deepEqual(Array.from(secondPass.columns[0], (x) => x.id), ["next1"]);
  assert.deepEqual(Array.from(secondPass.columns[1], (x) => x.id), ["next2"]);

  // Source contract: header click toggles accordion (no openBook button, no redundant card header bar)
  const mainTs = read("src/shared/main.ts");
  assert.match(mainTs, /head\.addEventListener\("click", \(\) => activateGroup\(book\.id\)\)/);
  assert.ok(!mainTs.includes("ab-open"), "redundant .ab-open button must not exist in main.ts");
  assert.ok(!mainTs.includes("ann-card-bar"), "redundant .ann-card-bar must not exist in main.ts");
  assert.match(mainTs, /shortChapterLabel\(fullChapter\)/);
  assert.match(mainTs, /if \(initiallyExpanded\) ensureExpandedMounted\(\);/);
});

test("computeMenuPosition anchors context menus to cursor and flips cleanly near viewport edges", () => {
  const ctx = vm.createContext({});
  run(functions("src/shared/lib-menu.ts", ["computeMenuPosition"]), ctx);
  const { computeMenuPosition } = ctx;
  const cardRect = { left: 260, top: 320, right: 420, bottom: 580, width: 160, height: 260 };

  // Context menu opens right next to pointer rather than below the tall card bottom
  const normal = computeMenuPosition({
    anchorRect: cardRect,
    menuWidth: 210,
    menuHeight: 180,
    viewportWidth: 1280,
    viewportHeight: 840,
    point: { x: 340, y: 400 },
  });
  assert.deepEqual({ ...normal }, { left: 342, top: 402 });

  // Near bottom-right corner flips left & up inside viewport margin
  const flipped = computeMenuPosition({
    anchorRect: cardRect,
    menuWidth: 210,
    menuHeight: 180,
    viewportWidth: 1280,
    viewportHeight: 840,
    point: { x: 1200, y: 760 },
  });
  assert.equal(flipped.left, 988);
  assert.equal(flipped.top, 578);

  // Dropdown anchor near bottom flips above the button
  const above = computeMenuPosition({
    anchorRect: { left: 120, top: 760, right: 240, bottom: 794, width: 120, height: 34 },
    menuWidth: 180,
    menuHeight: 160,
    viewportWidth: 1280,
    viewportHeight: 840,
  });
  assert.equal(above.left, 120);
  assert.equal(above.top, 594);
});

test("macOS UI polish contracts hold for highlight clicks, drawer dismissal, card footer, About palette, and goal strip", () => {
  const nativeCss = read("src/macos/native.css");
  const settingsMacCss = read("src/macos/settings-mac.css");
  const stylesCss = read("src/shared/styles.css");
  const mainTs = read("src/shared/main.ts");

  // Highlight click hit-testing & drawer iframe click passthrough
  assert.match(nativeCss, /\.tv-highlight rect[\s\S]*?pointer-events:\s*fill/);
  assert.match(stylesCss, /#readerView\.reader-sheet-open #viewer iframe[\s\S]*?pointer-events:\s*none/);

  // Annotation excerpt card actions live in static footer (never overlapping quote text)
  assert.match(nativeCss, /\.ann-actions\s*\{[^}]*position:\s*static/);
  assert.doesNotMatch(nativeCss, /\.ann-actions\s*\{[^}]*position:\s*absolute/);

  // About page on macOS uses neutral grouped inset palette without legacy teal/amber gradient
  assert.doesNotMatch(settingsMacCss, /--mac-star-bg/);
  assert.doesNotMatch(settingsMacCss, /#0d9488|#14b8a6/);
  assert.match(settingsMacCss, /html\[data-platform="macos"\]\[data-appearance="dark"\] #settingsView/);

  // Goal week strip does not duplicate weekday labels inside the status dot
  assert.match(mainTs, /dot\.textContent = ok \? "✓" : "";/);
});

test("openBook does not debounce explicit startCfi jumps within 500ms", async () => {
  const startCfis = [];
  const context = mainContext({
    listBooks: () => [{ id: "a", kind: "epub", title: "Sherlock" }],
    fileSignature: async () => "sig-a",
    runBackgroundRelocation: async () => {},
    openEpub: async (_mount, _bytes, opts) => {
      startCfis.push(opts.startCfi);
      return { destroy() {}, toc: async () => [] };
    },
  });
  await context.openBook("a");
  // Accidental duplicate open without startCfi within 500ms is debounced.
  await context.openBook("a");
  // Explicit startCfi navigation immediately after opening must not be dropped.
  const target = "epubcfi(/6/6!/4/2[a-scandal-in-bohemia]/4/6/1:1116)";
  await context.openBook("a", target);
  assert.deepEqual(startCfis, [undefined, target]);
});

test("epub rendered handler only references bindings declared before rendition.on('rendered')", () => {
  const epubTs = read("src/shared/reader/epub.ts");
  const renderedIdx = epubTs.indexOf('rendition.on("rendered"');
  assert.ok(renderedIdx > 0, "rendered handler must exist in epub.ts");
  for (const decl of [
    "let onWheel:",
    "let listenCfi:",
    "let listenEl:",
    "let paintListen:",
    "let reportSelection:",
  ]) {
    const idx = epubTs.indexOf(decl);
    assert.ok(idx > 0 && idx < renderedIdx, `${decl} must be declared before rendition.on("rendered") to avoid TDZ on startCfi reopen`);
  }
});

test("reader chrome redesign: topbar centering, Aa button, inline counts, floating cards, search well, and menu cleanup", () => {
  const html = read("index.html");
  const stylesCss = read("src/shared/styles.css");
  const nativeCss = read("src/macos/native.css");
  const mainTs = read("src/shared/main.ts");
  const annTs = read("src/shared/annotations-ui.ts");

  // 1) Reader topbar: truly centered title grid, inline counters, Aa typography icon, narrow fallback
  assert.match(stylesCss, /#readerBar\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto\s+minmax\(0,\s*1fr\)/);
  assert.match(nativeCss, /#readerBar\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto\s+minmax\(0,\s*1fr\)/);
  assert.match(stylesCss, /@media \(max-width:\s*860px\)[\s\S]*?#readerBar[\s\S]*?grid-template-columns:\s*auto\s+minmax\(0,\s*1fr\)\s+auto/);
  assert.match(stylesCss, /\.ann-count\s*\{[^}]*position:\s*static/);
  assert.match(html, /id="readerSettings"[^>]*class="icon-btn rb-aa"[^>]*>Aa<\/button>/);
  assert.match(html, /id="searchBtn"[\s\S]{0,400}id="listenBtn"/);

  // 2) Floating adaptive-height cards (not stretched to bottom: 0), bookmarks left / annotations right, unclamped full quote, top-right actions
  assert.match(nativeCss, /\.toc-sheet\s*\{[^}]*height:\s*auto;[^}]*max-height:\s*min\(680px,\s*calc\(100vh - var\(--mac-titlebar-h\) - 36px\)\);[^}]*border-radius:\s*14px/);
  assert.match(nativeCss, /\.toc-sheet\s*\{[^}]*bottom:\s*auto/);
  assert.match(nativeCss, /\.marks-sheet\s*\{[^}]*right:\s*12px;[^}]*bottom:\s*auto;[\s\S]*?height:\s*auto;[\s\S]*?border-radius:\s*14px/);
  assert.match(nativeCss, /\.marks-sheet\[data-scope="bm"\]\s*\{[^}]*left:\s*12px;[^}]*right:\s*auto/);
  assert.match(stylesCss, /\.toc-label\s*\{[^}]*white-space:\s*normal/);
  assert.match(stylesCss, /\.mark-text\s*\{[^}]*white-space:\s*normal/);
  assert.doesNotMatch(stylesCss, /\.mark-text\s*\{[^}]*-webkit-line-clamp/);
  assert.doesNotMatch(nativeCss, /\.mark-text\s*\{[^}]*-webkit-line-clamp/);
  assert.match(annTs, /head\.append\(chapWrap,\s*actGroup\)/);
  assert.match(annTs, /actGroup\.append\(editBtn,\s*star,\s*del\)/);
  assert.match(annTs, /head\.append\(headLeft,\s*del\)/);

  // 3) Search panel: Search Well, clear button, Aa/Ab, segmented scope, paired prev/next, empty/error fallback
  for (const id of ["searchClear", "searchScopeSeg", "searchPrev", "searchNext", "searchProgress", "searchEmpty", "searchFallbackBtn", "searchHintBar"]) {
    assert.ok(html.includes(`id="${id}"`), `search panel missing #${id}`);
  }
  assert.match(stylesCss, /\.search-well\s*\{/);

  // 4) Listening player: draggable handle, guidance banner separated from quote, quote hidden by default, caption menu toggle, minimized pill
  for (const id of ["listenGrab", "listenBanner", "listenOpenSettings", "listenRetry", "listenCaptionToggle", "listenSpeedBtn", "listenSpeedMenu", "listenLocate", "listenPill", "listenPillPlay", "listenPillExpand", "listenPillClose"]) {
    assert.ok(html.includes(`id="${id}"`), `listening UI missing #${id}`);
  }
  assert.match(read("src/macos/listening.ts"), /id="listenUseSystem"/);
  assert.match(html, /id="listenQuote"[^>]*hidden/);

  // 5) Menu cleanup: remove "添加为本书另一版本" from both shelf context menu and reader more menu, keep same-work merge/unlink, zero prototype text
  const moreMenuMatch = html.match(/<div id="moreMenu"[\s\S]*?<\/div>/);
  assert.ok(moreMenuMatch, "missing #moreMenu");
  assert.ok(!moreMenuMatch[0].includes("add-edition"), "#moreMenu must not include add-edition");
  assert.ok(!moreMenuMatch[0].includes("添加为本书另一版本"), "#moreMenu must not include 添加为本书另一版本");
  assert.ok(!moreMenuMatch[0].includes("原型"), "#moreMenu must not include prototype labels");

  const ctxMenuStart = mainTs.indexOf("function openCardContextMenu(");
  const ctxMenuEnd = mainTs.indexOf("openLibMenu(anchorEl", ctxMenuStart);
  assert.ok(ctxMenuStart > 0 && ctxMenuEnd > ctxMenuStart, "missing openCardContextMenu");
  const ctxMenuSrc = mainTs.slice(ctxMenuStart, ctxMenuEnd);
  assert.ok(!ctxMenuSrc.includes("添加为本书另一版本"), "shelf context menu must not include 添加为本书另一版本");
  assert.ok(ctxMenuSrc.includes("与其他书视为同一本"), "shelf context menu must retain merge action");
  assert.ok(ctxMenuSrc.includes("取消视为同一本"), "shelf context menu must retain unlink action");
});

test("closing search discards late results and a new failed search offers retry", async () => {
  const pending = deferred();
  let reveals = 0;
  const reader = { search: () => pending.promise, revealHit() { reveals++; } };
  const ctx = vm.createContext({
    ctx: { handle: () => reader }, window: { clearTimeout },
    searchPanel: { hidden: false }, searchInput: { value: "Holmes" }, searchScope: { value: "book" },
    searchClear: {}, searchStatus: {}, searchProgress: {}, searchProgressFill: { style: {} },
    searchPrev: {}, searchNext: {}, searchList: {}, searchEmpty: {}, searchEmptyTitle: {},
    searchEmptyDesc: {}, searchFallbackBtn: {}, searchHintBar: {},
    searchEpoch: 0, searchTimer: undefined, searchCase: false, searchWord: false,
    searchQuery: "", searchHits: [], searchCursor: -1, lastFailed: false, renderSearchResults() {},
  });
  run(functions("src/shared/search-ui.ts", [
    "runSearch", "invalidateSearch", "showIdleState", "showEmptyState", "closeSearch", "revealResult",
  ]), ctx);
  const request = ctx.runSearch();
  assert.equal(ctx.searchProgress.hidden, false);
  ctx.closeSearch();
  pending.resolve([{ snippet: "【Holmes】" }]);
  await request;
  assert.equal(reveals, 0);
  assert.equal(ctx.searchHits.length, 0);
  assert.equal(ctx.searchStatus.textContent, "");

  ctx.searchPanel.hidden = false;
  reader.search = async () => { throw new Error("unreadable chapter"); };
  await ctx.runSearch();
  assert.equal(ctx.searchProgress.hidden, true);
  assert.equal(ctx.searchFallbackBtn.hidden, false);
  assert.equal(ctx.searchFallbackBtn.textContent, "重试");
  assert.equal(ctx.searchNext.disabled, true);
});

test("listening player drag clamp and progress percentage helpers handle bounds cleanly", () => {
  const ctx = vm.createContext({ exports: {} });
  run(read("src/shared/listening/player-ui.ts"), ctx);
  const { clampPlayerPosition, computeRangePercent } = ctx.exports;

  // Normal inside viewport
  assert.deepEqual(
    { ...clampPlayerPosition(400, 300, 376, 180, 1280, 840) },
    { left: 400, top: 300 },
  );
  // Clamps negative and overflow edges to 12px safe margin
  assert.deepEqual(
    { ...clampPlayerPosition(-80, -40, 376, 180, 1280, 840) },
    { left: 12, top: 12 },
  );
  assert.deepEqual(
    { ...clampPlayerPosition(1200, 900, 376, 180, 1280, 840) },
    { left: 892, top: 648 },
  );
  // Progress percentage handles zero-span, normal, and out-of-range values
  assert.equal(computeRangePercent(0, 0, 0), 0);
  assert.equal(computeRangePercent(25, 0, 50), 50);
  assert.equal(computeRangePercent(80, 0, 50), 100);
  assert.equal(computeRangePercent(-5, 0, 50), 0);
});
