const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

function runTs(source, context) {
  vm.runInContext(
    ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText,
    context,
  );
}

function statsContext({ local = {}, disk = {} } = {}) {
  const store = new Map(Object.entries(local));
  let diskSnapshot = { ...disk };
  const diskSaves = [];
  const storageStub = {
    loadReadingStats: async () => ({ ...diskSnapshot }),
    saveReadingStats: async (log) => {
      diskSnapshot = { ...log };
      diskSaves.push({ ...log });
    },
  };
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
  };
  const context = vm.createContext({
    exports: {},
    localStorage,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    require: (id) => {
      if (id === "./storage") return storageStub;
      throw new Error(`Unexpected require: ${id}`);
    },
  });
  runTs(read("src/shared/stats.ts"), context);
  return { stats: context.exports, store, diskSaves, getDisk: () => diskSnapshot };
}

function makeGoalDom(initialSeconds, dailyGoal) {
  const classes = new Map();
  const makeClassList = (id) => ({
    toggle(name, force) {
      const set = classes.get(id) ?? new Set();
      classes.set(id, set);
      if (force === undefined) {
        if (set.has(name)) set.delete(name);
        else set.add(name);
      } else if (force) set.add(name);
      else set.delete(name);
    },
    remove(name) { classes.get(id)?.delete(name); },
    has(name) { return classes.get(id)?.has(name) ?? false; },
  });
  const node = (id) => ({
    id, textContent: "", title: "", className: "", style: {}, children: [],
    classList: makeClassList(id),
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
  });
  const goalCard = node("goalCard");
  const goalArc = node("goalArc");
  const goalValue = node("goalValue");
  const goalUnit = node("goalUnit");
  const goalSub = node("goalSub");
  const goalBadge = node("goalBadge");
  const goalWeek = node("goalWeek");
  const goalMonth = node("goalMonth");
  const statsEnv = statsContext();
  const today = statsEnv.stats.dayKey();
  const log = initialSeconds > 0 ? { [today]: initialSeconds } : {};

  const source = ts.createSourceFile("src/shared/main.ts", read("src/shared/main.ts"), ts.ScriptTarget.Latest, true);
  const fnText = source.statements
    .filter((n) => ts.isFunctionDeclaration(n) && n.name?.text === "renderGoal")
    .map((n) => n.getFullText(source))
    .join("\n");

  const ctx = vm.createContext({
    goalCard,
    goalArc,
    goalValue,
    goalUnit,
    goalSub,
    goalBadge,
    goalWeek,
    goalMonth,
    RING_LEN: 2 * Math.PI * 52,
    WEEK_LABELS: ["一", "二", "三", "四", "五", "六", "日"],
    document: { createElement: (tag) => node(tag) },
    prefs: { dailyGoal },
    loadSeconds: () => log,
    dayKey: statsEnv.stats.dayKey,
    streakDays: statsEnv.stats.streakDays,
    formatReadingDuration: statsEnv.stats.formatReadingDuration,
  });
  runTs(fnText, ctx);
  ctx.renderGoal();
  return { goalCard, goalArc, goalValue, goalUnit, goalSub, goalBadge, goalWeek, goalMonth };
}

test("periodic flush saves reading progress continuously without requiring closeReader", () => {
  const { stats } = statsContext();
  let t = new Date(2026, 11, 27, 20, 0, 0).getTime();
  let intervalFn = null;
  const tracker = stats.createReadingTracker({
    now: () => t,
    isHidden: () => false,
    hasFocus: () => true,
    isListening: () => false,
    flushIntervalMs: 15_000,
    setIntervalFn: (fn) => { intervalFn = fn; return 1; },
    clearIntervalFn: () => { intervalFn = null; },
  });

  tracker.start();
  t += 15_000; intervalFn();
  t += 15_000; intervalFn();
  t += 10_000; tracker.flush(true);

  const key = stats.dayKey(new Date(2026, 11, 27));
  assert.equal(stats.loadSeconds()[key], 40);
});

test("leaving a book open over 3 hours pauses on idle without discarding earlier reading", () => {
  const { stats } = statsContext();
  let t = new Date(2026, 11, 27, 14, 0, 0).getTime();
  let intervalFn = null;
  const tracker = stats.createReadingTracker({
    now: () => t,
    isHidden: () => false,
    hasFocus: () => true,
    isListening: () => false,
    idleFocusedMs: 5 * 60 * 1000,
    flushIntervalMs: 15_000,
    setIntervalFn: (fn) => { intervalFn = fn; return 1; },
    clearIntervalFn: () => { intervalFn = null; },
  });

  tracker.start();
  // Active reading for 10 minutes with page turns every minute
  for (let m = 0; m < 10; m++) {
    for (let s = 0; s < 4; s++) {
      t += 15_000;
      intervalFn();
    }
    tracker.activity();
  }
  // Then idle for 4 hours (no interaction, periodic ticks keep running)
  for (let i = 0; i < 4 * 60 * 4; i++) {
    t += 15_000;
    intervalFn();
  }
  tracker.stop();

  const key = stats.dayKey(new Date(2026, 11, 27));
  // 10 min active + 5 min idle grace = 15 min (900s), never dropped to 0 and never inflated to 4h
  assert.equal(stats.loadSeconds()[key], 900);
});

test("system sleep jump does not inflate stats or wipe previously saved minutes", () => {
  const { stats } = statsContext();
  let t = new Date(2026, 11, 27, 10, 0, 0).getTime();
  let intervalFn = null;
  const tracker = stats.createReadingTracker({
    now: () => t,
    isHidden: () => false,
    hasFocus: () => true,
    isListening: () => false,
    flushIntervalMs: 15_000,
    setIntervalFn: (fn) => { intervalFn = fn; return 1; },
    clearIntervalFn: () => { intervalFn = null; },
  });

  tracker.start();
  t += 15_000; intervalFn();
  t += 15_000; intervalFn();
  // Laptop sleeps for 6 hours before next tick fires
  t += 6 * 60 * 60 * 1000;
  intervalFn();
  // User wakes up and resumes reading for 30s
  tracker.activity();
  t += 15_000; intervalFn();
  t += 15_000; intervalFn();
  tracker.stop();

  const key = stats.dayKey(new Date(2026, 11, 27));
  // 30s before sleep + capped 15s pre-sleep slice + 30s after wake = 75s
  assert.equal(stats.loadSeconds()[key], 75);
});

test("reading across midnight splits seconds into both local dates", () => {
  const { stats } = statsContext();
  const start = new Date(2026, 11, 27, 23, 58, 30).getTime();
  const end = new Date(2026, 11, 28, 0, 2, 0).getTime();
  stats.addReadingRange(start, end, true);

  const log = stats.loadSeconds();
  assert.equal(log["2026-12-27"], 90);
  assert.equal(log["2026-12-28"], 120);
});

test("TTS listening continues tracking even when window is hidden", () => {
  const { stats } = statsContext();
  let t = new Date(2026, 11, 27, 21, 0, 0).getTime();
  let hidden = false;
  let listening = true;
  let intervalFn = null;
  const tracker = stats.createReadingTracker({
    now: () => t,
    isHidden: () => hidden,
    hasFocus: () => !hidden,
    isListening: () => listening,
    flushIntervalMs: 15_000,
    setIntervalFn: (fn) => { intervalFn = fn; return 1; },
    clearIntervalFn: () => { intervalFn = null; },
  });

  tracker.start();
  hidden = true;
  tracker.visibilityChange();
  for (let i = 0; i < 8; i++) {
    t += 15_000;
    intervalFn();
  }
  tracker.stop();

  const key = stats.dayKey(new Date(2026, 11, 27));
  assert.equal(stats.loadSeconds()[key], 120);
});

test("switching books flushes the prior book session instead of discarding it", () => {
  const { stats } = statsContext();
  let t = new Date(2026, 11, 27, 19, 0, 0).getTime();
  const tracker = stats.createReadingTracker({
    now: () => t,
    isHidden: () => false,
    hasFocus: () => true,
    flushIntervalMs: 0,
  });

  tracker.start();
  t += 25_000;
  tracker.start(); // opens another book directly
  t += 35_000;
  tracker.stop();

  const key = stats.dayKey(new Date(2026, 11, 27));
  assert.equal(stats.loadSeconds()[key], 60);
});

test("initStats merges localStorage and disk stats taking the max per day", async () => {
  const { stats, getDisk } = statsContext({
    local: { "tauriview.readseconds": JSON.stringify({ "2026-12-26": 300, "2026-12-27": 120 }) },
    disk: { "2026-12-25": 600, "2026-12-26": 180, "2026-12-27": 420 },
  });

  await stats.initStats();
  assert.deepEqual({ ...stats.loadSeconds() }, {
    "2026-12-25": 600,
    "2026-12-26": 300,
    "2026-12-27": 420,
  });
  assert.deepEqual({ ...getDisk() }, {
    "2026-12-25": 600,
    "2026-12-26": 300,
    "2026-12-27": 420,
  });
});

test("renderGoal displays seconds below one minute, avoids premature completion, and marks completion at goal", () => {
  const empty = makeGoalDom(0, 30);
  assert.equal(empty.goalValue.textContent, "0");
  assert.equal(empty.goalUnit.textContent, "/ 30 分钟");
  assert.equal(empty.goalCard.classList.has("empty"), true);

  const subMin = makeGoalDom(25, 30);
  assert.equal(subMin.goalValue.textContent, "25");
  assert.equal(subMin.goalUnit.textContent, "秒 / 30 分钟");
  assert.equal(subMin.goalCard.classList.has("empty"), false);
  assert.equal(subMin.goalCard.classList.has("done"), false);
  assert.match(subMin.goalSub.textContent, /还差 30 分钟/);

  const almost = makeGoalDom(29 * 60 + 45, 30);
  assert.equal(almost.goalValue.textContent, "29");
  assert.equal(almost.goalUnit.textContent, "/ 30 分钟");
  assert.equal(almost.goalCard.classList.has("done"), false);
  assert.match(almost.goalSub.textContent, /还差 1 分钟/);

  const met = makeGoalDom(30 * 60, 30);
  assert.equal(met.goalValue.textContent, "30");
  assert.equal(met.goalUnit.textContent, "/ 30 分钟");
  assert.equal(met.goalCard.classList.has("done"), true);
  assert.match(met.goalSub.textContent, /今日已达标/);
  assert.equal(met.goalBadge.textContent, "目标 30 分钟");
  assert.equal(met.goalWeek.children.length, 7);
  assert.match(met.goalMonth.textContent, /本月累计 30 分钟/);
});
