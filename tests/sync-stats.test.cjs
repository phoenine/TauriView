const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

function runTs(source, context) {
  vm.runInContext(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, context);
}

function makeStatsEnv({ local = {}, own = {}, others = {}, ownDeviceId = "dev_own00000-0000-4000-8000-000000000001" } = {}) {
  let currentDeviceId = ownDeviceId;
  const buckets = {};
  for (const [dev, days] of Object.entries(others)) buckets[dev] = { ...days };
  let ownShard = { ...own };
  const store = new Map(Object.entries(local));
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  const buildMerged = () => {
    const byDevice = {};
    const allDevices = new Set([...Object.keys(buckets), currentDeviceId]);
    for (const dev of [...allDevices].sort()) {
      const days = dev === currentDeviceId ? { ...ownShard } : { ...(buckets[dev] ?? {}) };
      byDevice[dev] = days;
    }
    const totalByDate = {};
    for (const days of Object.values(byDevice)) {
      for (const [d, s] of Object.entries(days)) totalByDate[d] = (totalByDate[d] ?? 0) + s;
    }
    return { byDevice, totalByDate, diagnostics: [] };
  };
  const hooks = [];
  const saveCalls = [];
  const storageMock = {
    getDeviceId: () => currentDeviceId,
    loadReadingStats: async () => ({ ...ownShard }),
    saveReadingStats: async (log) => {
      ownShard = { ...log };
      saveCalls.push({ ...log });
    },
    loadOwnReadingStats: async () => ({ ...ownShard }),
    saveOwnReadingStats: async (log) => { ownShard = { ...log }; },
    loadMergedReadingStats: async () => buildMerged(),
    __registerFlushHook: (fn) => { hooks.push(fn); },
  };
  const context = vm.createContext({
    exports: {},
    localStorage,
    setTimeout,
    clearTimeout,
    require: (id) => {
      if (id === "./storage") return storageMock;
      throw new Error(`Unexpected require: ${id}`);
    },
  });
  runTs(read("src/shared/stats.ts"), context);
  return {
    stats: context.exports,
    store,
    hooks,
    saveCalls,
    getOwn: () => ({ ...ownShard }),
    getLocal: () => JSON.parse(localStorage.getItem("tauriview.readseconds") || "null"),
    setOther: (deviceId, days) => { buckets[deviceId] = { ...days }; },
    async simulateDeviceReset(newId) {
      buckets[currentDeviceId] = { ...ownShard };
      currentDeviceId = newId;
      ownShard = {};
      localStorage.removeItem("tauriview.readseconds");
    },
  };
}

test("loadSeconds sums other devices + max(own shard, localStorage) while own ledger stays local", async () => {
  const env = makeStatsEnv({
    own: { "2026-11-05": 100, "2026-11-06": 20 },
    local: { "tauriview.readseconds": JSON.stringify({ "2026-11-05": 120, "2026-11-07": 30 }) },
    others: { "dev_other000-0000-4000-8000-000000000002": { "2026-11-05": 70, "2026-11-06": 10 } },
  });
  await env.stats.initStats();
  // initStats writes max(own shard, local) back to own bucket and localStorage, never the merged total
  assert.deepEqual(env.getOwn(), { "2026-11-05": 120, "2026-11-06": 20, "2026-11-07": 30 });
  assert.deepEqual(env.getLocal(), { "2026-11-05": 120, "2026-11-06": 20, "2026-11-07": 30 });
  assert.deepEqual({ ...env.stats.loadOwnSeconds() }, { "2026-11-05": 120, "2026-11-06": 20, "2026-11-07": 30 });
  assert.deepEqual({ ...env.stats.loadSeconds() }, {
    "2026-11-05": 120 + 70,
    "2026-11-06": 20 + 10,
    "2026-11-07": 30,
  });
  // re-running initStats must not double count or write totals into own bucket/localStorage
  await env.stats.initStats();
  assert.deepEqual(env.getOwn(), { "2026-11-05": 120, "2026-11-06": 20, "2026-11-07": 30 });
  assert.deepEqual({ ...env.stats.loadSeconds() }, { "2026-11-05": 190, "2026-11-06": 30, "2026-11-07": 30 });
  assert.ok(!Array.from(env.store.values()).some((v) => String(v).includes("190")));
});

test("addReadingRange after loadSeconds only increments own ledger (no total+delta double counting)", async () => {
  const env = makeStatsEnv({
    own: { "2026-11-05": 100 },
    others: { "dev_other000-0000-4000-8000-000000000002": { "2026-11-05": 70 } },
  });
  await env.stats.initStats();
  const before = { ...env.stats.loadSeconds() };
  assert.equal(before["2026-11-05"], 170);
  const start = new Date(2026, 10, 5, 12, 0, 0).getTime();
  const end = start + 25_000;
  const added = env.stats.addReadingRange(start, end, true);
  assert.equal(added, 25);
  // own ledger/localStorage increment by only 25, NOT 170+25
  assert.equal(env.stats.loadOwnSeconds()["2026-11-05"], 125);
  assert.equal(env.getLocal()["2026-11-05"], 125);
  assert.equal(env.getOwn()["2026-11-05"], 125);
  // merged display total = other 70 + own 125 = 195
  assert.equal(env.stats.loadSeconds()["2026-11-05"], 195);
  assert.equal(env.stats.loadSeconds()["2026-11-05"], 170 + 25);
  // debounced flush hook writes own snapshot; own bucket stays own only
  const start2 = start + 60_000;
  env.stats.addReadingRange(start2, start2 + 10_000, false);
  await Promise.all(env.hooks.map((fn) => fn()));
  assert.equal(env.getOwn()["2026-11-05"], 135);
  assert.equal(env.stats.loadSeconds()["2026-11-05"], 205);
  assert.equal(env.getLocal()["2026-11-05"], 135);
});

test("same-device conflict bucket participates in merged display while own ledger remains own", async () => {
  // others map contains another deviceId; merged own conflict handled by storage merge. Here simulate merged own bucket larger than own canonical via initStats merged cache:
  const env = makeStatsEnv({
    own: { "2026-11-05": 100 },
    others: { "dev_other000-0000-4000-8000-000000000002": { "2026-11-05": 20 } },
  });
  await env.stats.initStats();
  assert.equal(env.stats.loadSeconds()["2026-11-05"], 120);
  // other device bucket updates externally; next initStats refreshes merged cache
  env.setOther("dev_other000-0000-4000-8000-000000000002", { "2026-11-05": 50, "2026-11-06": 5 });
  await env.stats.initStats();
  assert.deepEqual({ ...env.stats.loadSeconds() }, { "2026-11-05": 150, "2026-11-06": 5 });
  assert.deepEqual(env.getOwn(), { "2026-11-05": 100 });
});

test("deviceId reset retains old device bucket and new reading goes only to the new bucket", async () => {
  const env = makeStatsEnv({
    own: { "2026-11-05": 100 },
    others: { "dev_other000-0000-4000-8000-000000000002": { "2026-11-05": 70 } },
  });
  await env.stats.initStats();
  assert.equal(env.stats.loadSeconds()["2026-11-05"], 170);
  await env.simulateDeviceReset("dev_new00000-0000-4000-8000-000000000003");
  await env.stats.initStats();
  assert.deepEqual(env.getOwn(), {});
  assert.equal(env.getLocal(), null);
  const start = new Date(2026, 10, 6, 9, 0, 0).getTime();
  env.stats.addReadingRange(start, start + 30_000, true);
  assert.equal(env.getOwn()["2026-11-06"], 30);
  assert.equal(env.stats.loadSeconds()["2026-11-05"], 170); // old 100 + other 70 remains
  assert.equal(env.stats.loadSeconds()["2026-11-06"], 30); // new bucket only
  assert.equal(env.stats.loadOwnSeconds()["2026-11-05"], undefined);
});
