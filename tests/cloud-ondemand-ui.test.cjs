const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { createLoader } = require("./helpers/load-ts-module.cjs");

function makeElement(tag = "div") {
  let listeners = new Map();
  const el = {
    tagName: String(tag).toUpperCase(),
    hidden: false,
    disabled: false,
    checked: false,
    textContent: "",
    value: "",
    className: "",
    type: "",
    title: "",
    dataset: {},
    style: {},
    options: [],
    attrs: new Map(),
    children: [],
    classList: {
      _set: new Set(),
      add(...names) { for (const n of names) this._set.add(n); },
      remove(...names) { for (const n of names) this._set.delete(n); },
      toggle(name, on) {
        if (on === undefined) {
          if (this._set.has(name)) this._set.delete(name);
          else this._set.add(name);
        } else if (on) this._set.add(name);
        else this._set.delete(name);
        return this._set.has(name);
      },
      contains(name) { return this._set.has(name); },
    },
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener() {},
    click() {
      for (const fn of listeners.get("click") ?? []) fn({ target: el, currentTarget: el, stopPropagation() {}, preventDefault() {} });
    },
    change(value) {
      if (value !== undefined) el.value = String(value);
      for (const fn of listeners.get("change") ?? []) fn({ target: el, currentTarget: el, stopPropagation() {}, preventDefault() {} });
    },
    replaceChildren() { this.children = []; },
    appendChild(child) { this.children.push(child); return child; },
    append(...nodes) { this.children.push(...nodes); },
    replaceWith() {},
    remove() {},
    querySelector() { return null; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 }; },
  };
  return el;
}

function buildEngineState(overrides = {}) {
  const state = {
    snapshot: {
      state: "idle",
      auth: { connected: true, email: "reader@example.com", displayName: "Reader", quotaUsageBytes: 1024, quotaLimitBytes: 15e9 },
      lastSyncedAt: Date.now(),
      pendingOutboxCount: 0,
      notices: [],
      bookStatuses: {},
      editionStatuses: {},
      ...(overrides.snapshot || {}),
    },
    config: {
      schemaVersion: 1,
      enabled: true,
      autoDownloadMaxMb: 50,
      remoteEpubGraceDays: 30,
      retiredDevices: [],
      autoOffloadEnabled: false,
      keepReadingDays: 14,
      keepReadingCount: 3,
      donePolicy: "after_sync",
      unstartedPolicy: "after_24h",
      autoDownloadPolicy: "up_to_50mb",
      wifiOnlyAutoDownload: true,
      autoOffloadGuideDismissed: false,
      skipSingleEvictConfirm: false,
      ...(overrides.config || {}),
    },
    summary: {
      localBooks: 2,
      cloudBooks: 3,
      localBytes: 3 * 1024 * 1024,
      readingBytes: 1 * 1024 * 1024,
      evictableBytes: 1536 * 1024,
      localOnlyBytes: 512 * 1024,
      evictable: [{ book: { title: "Old Book", size: 1536 * 1024 }, evaluation: { reasonLabel: "已读完 · 云端校验完整" } }],
      protected: [],
      localOnly: [],
      cloudOnly: [],
      all: [],
      heroBookId: undefined,
      topRecentReadingIds: [],
      ...(overrides.summary || {}),
    },
  };
  return state;
}

async function mountDriveSyncSettings(overrides = {}) {
  const state = buildEngineState(overrides);
  const elements = new Map();
  const listeners = [];
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement("div"));
      return elements.get(id);
    },
    createElement(tag) {
      return makeElement(tag);
    },
  };
  const events = [];
  const dispatch = (event) => {
    events.push(event);
    return true;
  };
  const configCalls = [];
  const engine = {
    getSnapshot: () => state.snapshot,
    subscribeStatus(listener) {
      listeners.push(listener);
      listener(state.snapshot);
      return () => {};
    },
    getConfig: () => ({ ...state.config, retiredDevices: [...state.config.retiredDevices] }),
    getBuiltinClientInfo: () => ({ configured: true, defaultDeviceName: "Mock" }),
    getKnownDevicesSnapshot: () => ({ localDeviceId: "dev_local", knownDevices: [{ deviceId: "dev_local", isLocal: true, retired: false }] }),
    listPreSyncBackups: async () => [],
    getSpaceOptimizationSnapshot: async () => state.summary,
    updateConfig: async (patch) => {
      configCalls.push(patch);
      Object.assign(state.config, patch);
      return { ...state.config };
    },
    reuploadMissingCloudEpub: async () => {},
    dismissNotice: async () => {},
    cancelAuth: async () => {},
    signOut: async () => {},
    syncNow: async () => {},
  };
  const loader = createLoader({
    mocks: {
      "../../platform": { isTauri: true, platform: {}, readerHooks: {} },
      "./index": {
        getDriveSyncEngine: () => engine,
        initDriveSync: async () => engine,
      },
    },
  });
  const prev = {
    document: Object.getOwnPropertyDescriptor(globalThis, "document"),
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    CustomEvent: Object.getOwnPropertyDescriptor(globalThis, "CustomEvent"),
  };
  class FakeCustomEvent {
    constructor(type, init) { this.type = type; this.detail = init?.detail; }
  }
  globalThis.document = document;
  globalThis.window = {
    confirm: () => true,
    alert: () => {},
    dispatchEvent: dispatch,
    addEventListener() {},
  };
  globalThis.CustomEvent = FakeCustomEvent;
  let ui;
  try {
    ui = loader.load("src/shared/drive-sync/ui.ts");
    await ui.refreshDriveSyncSettings();
  } finally {
    // restore after we finish calling handlers in this function
    ui.__restore = () => {
      if (prev.document) Object.defineProperty(globalThis, "document", prev.document);
      else delete globalThis.document;
      if (prev.window) Object.defineProperty(globalThis, "window", prev.window);
      else delete globalThis.window;
      if (prev.CustomEvent) Object.defineProperty(globalThis, "CustomEvent", prev.CustomEvent);
      else delete globalThis.CustomEvent;
    };
  }
  return { ui, elements, state, configCalls, events, listeners };
}

test("space optimization settings are disabled with explanation when cloud sync is not connected", async () => {
  const ctx = await mountDriveSyncSettings({
    snapshot: { state: "signed_out", auth: { connected: false }, lastSyncedAt: undefined },
    config: { enabled: false },
  });
  try {
    assert.equal(ctx.elements.get("driveSyncSpaceDisabledNote").hidden, false);
    for (const id of [
      "driveSyncAutoOffloadSwitch",
      "driveSyncKeepDaysSelect",
      "driveSyncKeepCountSelect",
      "driveSyncDonePolicySelect",
      "driveSyncUnstartedPolicySelect",
      "driveSyncWifiOnlySwitch",
      "driveSyncCleanNowBtn",
    ]) {
      assert.equal(ctx.elements.get(id).disabled, true, `${id} must be disabled when disconnected`);
    }
    assert.equal(ctx.elements.get("driveSyncCleanNowBtn").textContent, "连接云同步后可清理");
  } finally {
    ctx.ui.__restore();
  }
});

test("space optimization settings render stats, policy values, enabled controls and persist changes", async () => {
  const ctx = await mountDriveSyncSettings({
    config: { autoOffloadEnabled: true, keepReadingDays: 30, keepReadingCount: 5, donePolicy: "after_7d", unstartedPolicy: "keep_local", autoDownloadPolicy: "reading_only", wifiOnlyAutoDownload: false },
    summary: {
      localBooks: 5,
      cloudBooks: 4,
      localBytes: 10 * 1024 * 1024,
      readingBytes: 4 * 1024 * 1024,
      evictableBytes: 5 * 1024 * 1024,
      localOnlyBytes: 1 * 1024 * 1024,
      evictable: [{ book: { title: "A", size: 5 * 1024 * 1024 }, evaluation: { reasonLabel: "已读完" } }],
    },
  });
  try {
    const els = ctx.elements;
    assert.equal(els.get("driveSyncSpaceDisabledNote").hidden, true);
    assert.equal(els.get("driveSyncAutoOffloadSwitch").getAttribute("aria-pressed"), "true");
    assert.equal(els.get("driveSyncAutoOffloadSwitch").disabled, false);
    assert.equal(els.get("driveSyncWifiOnlySwitch").getAttribute("aria-pressed"), "false");
    assert.equal(els.get("driveSyncKeepDaysSelect").value, "30");
    assert.equal(els.get("driveSyncKeepCountSelect").value, "5");
    assert.equal(els.get("driveSyncDonePolicySelect").value, "after_7d");
    assert.equal(els.get("driveSyncUnstartedPolicySelect").value, "keep_local");
    assert.equal(els.get("driveSyncAutoDownloadSelect").value, "reading_only");
    assert.match(els.get("driveSyncSpaceTotal").textContent, /10\.0 MB/);
    assert.match(els.get("driveSyncSpaceBreakdown").textContent, /本地已下载 5 本 · 仅云端 4 本/);
    assert.equal(els.get("driveSyncSpaceBarReading").style.width, `${(4 / 10) * 100}%`);
    assert.equal(els.get("driveSyncSpaceBarEvictable").style.width, `${(5 / 10) * 100}%`);
    assert.equal(els.get("driveSyncSpaceBarLocalOnly").style.width, `${(1 / 10) * 100}%`);
    assert.equal(els.get("driveSyncSpaceLegend").children.length, 3);
    for (const [idx, expectedDot] of ["sb-reading", "sb-evictable", "sb-local-only"].entries()) {
      const item = els.get("driveSyncSpaceLegend").children[idx];
      assert.equal(item.className, "storage-legend-item");
      assert.ok(item.children.some((c) => String(c.className).includes(expectedDot)), `legend item ${idx} must render ${expectedDot} dot`);
    }
    assert.equal(els.get("driveSyncCleanNowBtn").disabled, false);
    assert.match(els.get("driveSyncCleanNowBtn").textContent, /立即清理（释放 5\.0 MB）/);

    // Toggling auto-offload off persists boolean and dismisses guide.
    els.get("driveSyncAutoOffloadSwitch").click();
    await Promise.resolve();
    assert.equal(ctx.configCalls[0].autoOffloadEnabled, false);
    assert.equal(ctx.configCalls[0].autoOffloadGuideDismissed, true);

    // Changing policy select maps to persisted autoDownloadPolicy + threshold.
    els.get("driveSyncAutoDownloadSelect").change("on_demand");
    await Promise.resolve();
    const call = ctx.configCalls[ctx.configCalls.length - 1];
    assert.equal(call.autoDownloadPolicy, "on_demand");
    assert.equal(call.autoDownloadMaxMb, 0);

    // Cleaning opens the shared batch cleanup sheet via custom event.
    els.get("driveSyncCleanNowBtn").click();
    assert.ok(ctx.events.some((e) => e.type === "tauri:open-batch-cleanup" && e.detail?.source === "settings"));
  } finally {
    ctx.ui.__restore();
  }
});

test("enabling auto-offload from settings links download policy to on-demand with a hint", async () => {
  const ctx = await mountDriveSyncSettings({
    config: { autoOffloadEnabled: false, autoDownloadPolicy: "up_to_50mb" },
  });
  try {
    ctx.elements.get("driveSyncAutoOffloadSwitch").click();
    await Promise.resolve();
    const call = ctx.configCalls[0];
    assert.equal(call.autoOffloadEnabled, true);
    assert.equal(call.autoDownloadPolicy, "on_demand");
    assert.equal(call.autoOffloadGuideDismissed, true);
    assert.ok(ctx.events.some((e) => e.type === "tauri:cloud-toast" && /仅按需下载/.test(e.detail)));
  } finally {
    ctx.ui.__restore();
  }
});

test("cloud on-demand UI markup and source contracts (cards, menus, sheets, filters, responsive CSS)", () => {
  const root = path.resolve(__dirname, "..");
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const html = read("index.html");
  const mainTs = read("src/shared/main.ts");
  const styles = read("src/shared/styles.css");
  const nativeCss = read("src/macos/native.css");
  const settingsCss = read("src/macos/settings-mac.css");
  const syncUi = read("src/shared/drive-sync/ui.ts");

  // Shared markup IDs for filters, guide, strip, sheets, multi-bar, reader loading, settings pane
  for (const id of [
    'data-filter="downloaded"',
    'data-filter="cloud"',
    'id="autoOffloadGuide"',
    'id="storageStrip"',
    'id="cloudSheetScrim"',
    'id="cloudStatusRibbon"',
    'id="libQuickCleanBtn"',
    'id="heroEyebrow"',
    'id="topbarLeft"',
    'id="annTopFilters"',
    'id="annKindSeg"',
    'id="annFavToggle"',
    'id="annPageTitle"',
    'id="annCountPill"',
    'id="insightTopFilters"',
    'id="multiDownload"',
    'id="multiEvict"',
    'id="readerLoadingCover"',
    'id="readerLoadingBar"',
    'id="readerLoadingSub"',
    'id="readerLoadingActions"',
    'id="driveSyncAutoOffloadSwitch"',
    'id="driveSyncKeepDaysSelect"',
    'id="driveSyncKeepCountSelect"',
    'id="driveSyncDonePolicySelect"',
    'id="driveSyncUnstartedPolicySelect"',
    'id="driveSyncAutoDownloadSelect"',
    'id="driveSyncWifiOnlySwitch"',
    'id="driveSyncCleanNowBtn"',
    'id="driveSyncSpaceLegend"',
    'id="driveSyncSpaceDisabledNote"',
  ]) {
    assert.ok(html.includes(id), `index.html must include ${id}`);
  }
  assert.match(html, /id="libFilterSeg"[\s\S]*全部<\/button>[\s\S]*正在阅读[\s\S]*收藏[\s\S]*本机已下载[\s\S]*仅云端/);
  assert.ok(!html.includes('id="viewTitle"'), "toolbar no longer renders a duplicate page title");
  assert.ok(!html.includes('class="ann-toolbar"'), "annotation filters moved to the unified toolbar");
  assert.ok(!html.includes('id="annKindBtn"'), "annotation kind filter uses the topbar segmented control");
  assert.ok(mainTs.includes("annTopFilters") && mainTs.includes("annKindSeg") && mainTs.includes("annCountPill"));
  assert.ok(html.includes("仅在云端"), "sidebar smart list should use prototype label 仅在云端");
  assert.ok(html.includes("本机书库存储占用"), "settings should include 本机书库存储占用 group");
  assert.ok(html.includes("自动优化本机存储"), "settings should include 自动优化本机存储 group");
  assert.ok(html.includes("按需下载与网络策略"), "settings should include 按需下载与网络策略 group");
  // Guide, strip, ribbon & reader loading text actions must use .cloud-btn rather than square icon .tb-btn
  assert.match(html, /id="autoOffloadGuide"[\s\S]*class="cloud-btn primary" id="autoOffloadGuideEnable"/);
  assert.match(html, /id="storageStrip"[\s\S]*class="cloud-btn primary" id="storageStripClean"/);
  assert.match(html, /id="readerLoadingActions"[\s\S]*class="cloud-btn" id="readerLoadingBg"/);

  // Card redesign: wireframe cloud icon + footer/menu layout, old blue pill removed
  assert.ok(mainTs.includes("card-footer"));
  assert.ok(mainTs.includes("card-cloud-btn"));
  assert.ok(mainTs.includes("card-more-btn"));
  assert.ok(!mainTs.includes("cover-sync-badge is-cloud"), "old blue cloud capsule on cover must be removed");
  assert.ok(!mainTs.includes("cover-badge"), "default format watermark on cover removed");
  assert.ok(mainTs.includes('label: "释放本地文件"') || mainTs.includes("释放本地文件"));
  assert.ok(mainTs.includes("省 ${formatBytesCompact(book.size)}"));
  assert.ok(mainTs.includes("版本与合并…"));
  assert.match(mainTs, /opts\.advanced && advancedItems\.length/);
  assert.ok(mainTs.includes("alignRight"));
  assert.ok(mainTs.includes("下载到本地"));
  assert.ok(mainTs.includes("始终保留在本地"));
  assert.ok(mainTs.includes("下次不再询问（仅单本释放）"));
  assert.ok(mainTs.includes("仅保存在云端"));
  assert.ok(mainTs.includes("前往重新登录"));
  assert.ok(mainTs.includes("清理本机非在读书籍"));
  assert.ok(!mainTs.includes("自动跳过保护"), "cleanup preview must not render the verbose protected-books list");
  assert.ok(mainTs.includes('sheetActionButton("释放"'), "cleanup confirm button label is 释放");
  assert.match(styles, /\.cloud-btn\.primary:disabled\s*\{[^}]*color:\s*var\(--muted\)/);
  assert.ok(mainTs.includes("已自动释放"));
  assert.ok(mainTs.includes("仅云端 · 批注离线可用"));
  assert.ok(mainTs.includes("下载并继续阅读"));
  assert.ok(mainTs.includes("is-downloading"));
  assert.ok(mainTs.includes("is-err"));
  assert.ok(mainTs.includes("shouldShowAutoOffloadGuide"));
  assert.ok(mainTs.includes("cloud-sheet-body"));
  assert.ok(mainTs.includes("sheet-cover"));
  assert.ok(mainTs.includes("sheet-icon-badge"));
  assert.ok(mainTs.includes("is-cloud-download"));
  assert.ok(mainTs.includes("is-determinate"));
  assert.ok(mainTs.includes("showNoticeToast"));
  assert.match(mainTs, /className = `cloud-btn\$\{opts\.primary/);
  assert.match(mainTs, /label:\s*"从所有设备删除…",\s*danger:\s*true/);

  // Settings UI references all controls and stats
  for (const marker of [
    "driveSyncAutoOffloadSwitch",
    "driveSyncKeepDaysSelect",
    "driveSyncKeepCountSelect",
    "driveSyncDonePolicySelect",
    "driveSyncUnstartedPolicySelect",
    "driveSyncAutoDownloadSelect",
    "driveSyncWifiOnlySwitch",
    "driveSyncCleanNowBtn",
    "driveSyncSpaceDisabledNote",
    "getSpaceOptimizationSnapshot",
  ]) {
    assert.ok(syncUi.includes(marker), `drive-sync/ui.ts must handle ${marker}`);
  }

  // Shared + platform CSS: cloud card/sheet/storage styles, macOS overrides scoped in platform dir
  for (const marker of [
    ".cloud-btn",
    ".status-ribbon",
    ".card-cloud-btn",
    ".card-footer",
    ".cloud-sheet",
    ".cloud-sheet-body",
    ".cloud-sheet-foot",
    ".cloud-guide-card",
    ".storage-strip",
    ".verify-pill",
    ".cleanup-list",
    ".safety-card",
    ".ann-cloud-tag",
    ".reader-loading.is-cloud-download",
    ".reader-loading-bar.is-determinate",
  ]) {
    assert.ok(styles.includes(marker), `shared styles must define ${marker}`);
  }
  assert.ok(nativeCss.includes('html[data-desktop-chrome="macos"] .cloud-btn'));
  assert.ok(nativeCss.includes('html[data-desktop-chrome="macos"] .card-cloud-btn'));
  assert.ok(nativeCss.includes('html[data-desktop-chrome="macos"] .cloud-sheet'));
  assert.match(nativeCss, /html\[data-desktop-chrome="macos"\] \.card-progress\s*\{[^}]*height:\s*2px;[^}]*padding-top:\s*0;/);
  assert.ok(settingsCss.includes("--mac-amber:"));
  assert.ok(settingsCss.includes("--mac-purple:"));
  assert.ok(settingsCss.includes('html[data-platform="macos"] #settingsBody .space-total'));
  assert.ok(settingsCss.includes('html[data-platform="macos"] #settingsBody .safety-card'));
  assert.ok(!styles.includes('data-desktop-chrome="macos"'), "shared styles must not leak macOS scoping");

  // Shared layer must not sniff platform identifiers
  for (const file of ["src/shared/main.ts", "src/shared/drive-sync/engine.ts", "src/shared/drive-sync/eviction.ts", "src/shared/drive-sync/ui.ts", "src/shared/storage.ts"]) {
    const src = read(file);
    assert.doesNotMatch(src, /navigator\.(platform|userAgent)|\bisMac\b|\bisWebKit\b|\bisWindows\b/, file);
  }
});
