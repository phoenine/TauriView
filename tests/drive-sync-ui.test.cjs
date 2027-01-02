const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { createLoader } = require("./helpers/load-ts-module.cjs");

function makeElement() {
  return {
    hidden: false,
    disabled: false,
    textContent: "",
    value: "",
    className: "",
    type: "",
    dataset: {},
    style: {},
    options: [],
    attrs: new Map(),
    children: [],
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    },
    getAttribute(k) {
      return this.attrs.get(k) ?? null;
    },
    addEventListener() {},
    removeEventListener() {},
    replaceChildren() {
      this.children = [];
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
  };
}

async function renderDriveSyncSettings({ builtinConfigured, customClientId, backups = [], notices = [], knownDevices = [] }) {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement());
      return elements.get(id);
    },
    createElement() {
      return makeElement();
    },
  };
  const snapshot = {
    state: "disabled",
    auth: { connected: false },
    notices,
    pendingOutboxCount: 0,
    activeTransfer: undefined,
    lastSyncedAt: undefined,
  };
  const config = {
    schemaVersion: 1,
    enabled: false,
    autoDownloadMaxMb: 50,
    remoteEpubGraceDays: 30,
    retiredDevices: [],
    ...(customClientId ? { customClientId } : {}),
  };
  const engine = {
    getSnapshot: () => snapshot,
    subscribeStatus(listener) {
      listener(snapshot);
      return () => {};
    },
    getConfig: () => ({ ...config, retiredDevices: [...config.retiredDevices] }),
    getBuiltinClientInfo: () => ({
      configured: builtinConfigured,
      defaultDeviceName: "",
    }),
    getKnownDevicesSnapshot: () => ({ knownDevices }),
    listPreSyncBackups: async () => backups,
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
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  globalThis.document = document;
  globalThis.window = { confirm: () => true, alert: () => {} };
  try {
    const ui = loader.load("src/shared/drive-sync/ui.ts");
    await ui.refreshDriveSyncSettings();
  } finally {
    if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
    else delete globalThis.document;
    if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
    else delete globalThis.window;
  }
  return elements;
}

test("drive sync settings exposes the BYO OAuth container in HTML", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  assert.match(html, /<details[^>]*id="driveSyncByoDetails"/);
});

test("drive sync settings hides BYO OAuth card when built-in client is configured", async () => {
  const elements = await renderDriveSyncSettings({ builtinConfigured: true });
  const byoDetails = elements.get("driveSyncByoDetails");
  assert.ok(byoDetails, "BYO container should be queried");
  assert.equal(byoDetails.hidden, true);
});

test("drive sync settings shows BYO OAuth card when built-in client is not configured", async () => {
  const elements = await renderDriveSyncSettings({ builtinConfigured: false });
  const byoDetails = elements.get("driveSyncByoDetails");
  assert.ok(byoDetails, "BYO container should be queried");
  assert.equal(byoDetails.hidden, false);
});

test("drive sync settings hides empty backup and notice sections and keeps copy concise", async () => {
  const empty = await renderDriveSyncSettings({
    builtinConfigured: true,
    backups: [],
    notices: [],
    knownDevices: [{ deviceId: "dev_local", isLocal: true, retired: false }],
  });
  assert.equal(empty.get("driveSyncBackupsSection").hidden, true);
  assert.equal(empty.get("driveSyncNoticesSection").hidden, true);
  assert.equal(empty.get("driveSyncDevicesSection").hidden, true);
  assert.equal(empty.get("driveSyncBuiltinHint").hidden, true);
  assert.equal(empty.get("driveSyncMetaDesc").hidden, true);

  const fallback = await renderDriveSyncSettings({ builtinConfigured: false, backups: [], notices: [] });
  assert.equal(fallback.get("driveSyncBuiltinHint").hidden, false);
  assert.doesNotMatch(fallback.get("driveSyncBuiltinHint").textContent, /TAURIVIEW_GDRIVE_CLIENT_ID/);

  const populated = await renderDriveSyncSettings({
    builtinConfigured: true,
    backups: [{ backupId: "sync-20270102T010000Z", createdAt: Date.now() }],
    notices: [{ id: "n1", level: "warning", kind: "conflict", message: "检测到冲突", dismissed: false }],
  });
  assert.equal(populated.get("driveSyncBackupsSection").hidden, false);
  assert.equal(populated.get("driveSyncNoticesSection").hidden, false);
});

test("drive sync settings keeps BYO OAuth card visible when a custom BYO client is saved", async () => {
  const elements = await renderDriveSyncSettings({
    builtinConfigured: true,
    customClientId: "custom-client.apps.googleusercontent.com",
  });
  const byoDetails = elements.get("driveSyncByoDetails");
  assert.ok(byoDetails, "BYO container should be queried");
  assert.equal(byoDetails.hidden, false);
});

test("drive sync settings hides empty backup and notice sections and keeps copy concise", async () => {
  const empty = await renderDriveSyncSettings({
    builtinConfigured: true,
    backups: [],
    notices: [],
    knownDevices: [{ deviceId: "dev_local", isLocal: true, retired: false }],
  });
  assert.equal(empty.get("driveSyncBackupsSection").hidden, true);
  assert.equal(empty.get("driveSyncNoticesSection").hidden, true);
  assert.equal(empty.get("driveSyncDevicesSection").hidden, true);
  assert.equal(empty.get("driveSyncBuiltinHint").hidden, true);
  assert.equal(empty.get("driveSyncMetaDesc").hidden, true);

  const fallback = await renderDriveSyncSettings({ builtinConfigured: false, backups: [], notices: [] });
  assert.equal(fallback.get("driveSyncBuiltinHint").hidden, false);
  assert.doesNotMatch(fallback.get("driveSyncBuiltinHint").textContent, /TAURIVIEW_GDRIVE_CLIENT_ID/);

  const populated = await renderDriveSyncSettings({
    builtinConfigured: true,
    backups: [{ backupId: "sync-20270102T010000Z", createdAt: Date.now() }],
    notices: [{ id: "n1", level: "warning", kind: "conflict", message: "检测到冲突", dismissed: false }],
  });
  assert.equal(populated.get("driveSyncBackupsSection").hidden, false);
  assert.equal(populated.get("driveSyncNoticesSection").hidden, false);
});
