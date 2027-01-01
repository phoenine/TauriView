/**
 * 阅读统计：
 *  1. 本机热账本 localStorage["tauriview.readseconds"] 只保存本设备每日秒数；
 *     addReadingRange/initStats 只累加/落盘本机桶（libs/storage 的 books/sync/stats/<deviceId>.json）
 *  2. loadSeconds() 返回跨设备合并合计（其他设备求和 + max(本机桶, localStorage)），用于 UI 展示
 *  3. 提供会话计时器与按天/周/月统计整理工具
 */

import * as storage from "./storage";
import type { ReadingStatsMerge } from "./sync/schema";

function isValidCalendarDate(key: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
  const [y, m, d] = key.split("-").map(Number);
  if (y < 1970 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const SECONDS_KEY = "tauriview.readseconds";
const MAX_DIRECT_MS = 12 * 60 * 60 * 1000;

const pad = (n: number): string => String(n).padStart(2, "0");

/** 本地时区的日期键：2026-10-24 */
export function dayKey(date: Date = new Date()): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export type SecondsLog = Record<string, number>;

function sanitizeLog(raw: unknown): SecondsLog {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: SecondsLog = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidCalendarDate(k)) continue;
    const sec = Math.floor(Number(v));
    if (Number.isFinite(sec) && sec > 0) out[k] = sec;
  }
  return out;
}

function readLocalSeconds(): SecondsLog {
  try {
    const raw = localStorage.getItem(SECONDS_KEY);
    return raw ? sanitizeLog(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

/** 本机桶镜像（books/sync/stats/<deviceId>.json）；只用于本机累加账本 */
let cachedOwn: SecondsLog | null = null;
/** 跨设备合并缓存（initStats / 同步刷新时重建）；不写回本机桶 */
let mergedCache: ReadingStatsMerge | null = null;
let diskSyncTimer: ReturnType<typeof setTimeout> | undefined;
let pendingDiskSnapshot: SecondsLog | null = null;

/** 本机累加底账：max(本机桶, localStorage 热账本) */
export function loadOwnSeconds(): SecondsLog {
  const local = readLocalSeconds();
  if (!cachedOwn) return local;
  const merged: SecondsLog = { ...cachedOwn };
  for (const [k, v] of Object.entries(local)) {
    merged[k] = Math.max(merged[k] ?? 0, v);
  }
  return merged;
}

function maxLogs(a: SecondsLog, b: SecondsLog): SecondsLog {
  const out: SecondsLog = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = Math.max(out[k] ?? 0, v);
  return out;
}

/**
 * UI 展示用跨设备每日合计（只读合并视图）。
 * 其他设备按日期求和；本设备取 max(本机分片/合并桶, localStorage 热账本)。
 */
export function loadSeconds(): SecondsLog {
  const local = readLocalSeconds();
  if (mergedCache && typeof (storage as any).getDeviceId === "function") {
    const ownDeviceId = (storage as any).getDeviceId() as string | null;
    if (ownDeviceId) {
      const other: SecondsLog = {};
      for (const [deviceId, days] of Object.entries(mergedCache.byDevice ?? {})) {
        if (deviceId === ownDeviceId) continue;
        for (const [date, sec] of Object.entries(days ?? {})) {
          if (!isValidCalendarDate(date)) continue;
          const n = Math.floor(Number(sec));
          if (!Number.isFinite(n) || n <= 0) continue;
          other[date] = (other[date] ?? 0) + n;
        }
      }
      const own = maxLogs(maxLogs(mergedCache.byDevice?.[ownDeviceId] ?? {}, cachedOwn ?? {}), local);
      const out: SecondsLog = { ...other };
      for (const [date, sec] of Object.entries(own)) out[date] = (out[date] ?? 0) + sec;
      return out;
    }
  }
  return loadOwnSeconds();
}

function updateMergedOwnCache(clean: SecondsLog): void {
  if (!mergedCache || typeof (storage as any).getDeviceId !== "function") return;
  const ownDeviceId = (storage as any).getDeviceId() as string | null;
  if (!ownDeviceId) return;
  const prev = mergedCache.byDevice?.[ownDeviceId] ?? {};
  const next = maxLogs(prev, clean);
  mergedCache.byDevice = { ...(mergedCache.byDevice ?? {}), [ownDeviceId]: next };
  // recompute shared totalByDate for any consumer holding the cache
  const total: SecondsLog = {};
  for (const days of Object.values(mergedCache.byDevice)) {
    for (const [date, sec] of Object.entries(days ?? {})) total[date] = (total[date] ?? 0) + sec;
  }
  const sorted: SecondsLog = {};
  for (const k of Object.keys(total).sort()) sorted[k] = total[k];
  mergedCache.totalByDate = sorted;
}

function persistDiskSoon(snapshot: SecondsLog): void {
  pendingDiskSnapshot = snapshot;
  if (typeof setTimeout === "function") {
    if (diskSyncTimer !== undefined) clearTimeout(diskSyncTimer);
    diskSyncTimer = setTimeout(() => {
      diskSyncTimer = undefined;
      const snap = pendingDiskSnapshot;
      pendingDiskSnapshot = null;
      if (snap) void storage.saveReadingStats(snap).catch(() => { /* 磁盘写入失败时仍保留 localStorage */ });
    }, 300);
    return;
  }
  pendingDiskSnapshot = null;
  void storage.saveReadingStats(snapshot).catch(() => {});
}

function saveSeconds(log: SecondsLog, immediateDisk = false): void {
  const clean = sanitizeLog(log);
  cachedOwn = { ...clean };
  try {
    localStorage.setItem(SECONDS_KEY, JSON.stringify(clean));
  } catch {
    /* localStorage 不可用时仍保留内存与磁盘同步 */
  }
  updateMergedOwnCache(clean);
  if (immediateDisk) {
    if (diskSyncTimer !== undefined) {
      clearTimeout(diskSyncTimer);
      diskSyncTimer = undefined;
    }
    pendingDiskSnapshot = null;
    void storage.saveReadingStats(clean).catch(() => {});
  } else {
    persistDiskSoon(clean);
  }
}

/** 强制把防抖中的本机统计写入本机桶（flushStorage / 关窗前调用） */
export async function flushStats(): Promise<void> {
  if (diskSyncTimer !== undefined) {
    clearTimeout(diskSyncTimer);
    diskSyncTimer = undefined;
  }
  const snap = pendingDiskSnapshot;
  pendingDiskSnapshot = null;
  if (snap) await storage.saveReadingStats(snap).catch(() => {});
}

if (typeof (storage as any).__registerFlushHook === "function") {
  (storage as any).__registerFlushHook(() => flushStats());
}

/** 启动时合并本地 localStorage 与磁盘本机桶（按天取较大值，避免数据丢失），并刷新跨设备合并缓存 */
export async function initStats(): Promise<void> {
  const local = readLocalSeconds();
  const disk = sanitizeLog(await storage.loadReadingStats().catch(() => ({})));
  const merged = maxLogs(disk, local);
  cachedOwn = { ...merged };
  let localDiff = false;
  let diskDiff = false;
  for (const [k, v] of Object.entries(merged)) {
    if ((local[k] ?? 0) !== v) localDiff = true;
    if ((disk[k] ?? 0) !== v) diskDiff = true;
  }
  if (localDiff) {
    try {
      localStorage.setItem(SECONDS_KEY, JSON.stringify(merged));
      if (localStorage.getItem(SECONDS_KEY) !== null) {
        for (const k of Object.keys(local)) if (!(k in merged)) localDiff = true;
      }
    } catch { /* 忽略 */ }
  }
  if (diskDiff) {
    await storage.saveReadingStats(merged).catch(() => {});
  }
  if (typeof (storage as any).loadMergedReadingStats === "function") {
    try {
      mergedCache = await (storage as any).loadMergedReadingStats() as ReadingStatsMerge;
    } catch {
      mergedCache = null;
    }
  }
}

/** 累加一次阅读时长（毫秒）到本机账本（绝不使用 loadSeconds 的跨设备合计作底账）；跨午夜按本地日期拆分 */
export function addReadingRange(startMs: number, endMs: number, immediateDisk = false): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  const totalMs = endMs - startMs;
  if (totalMs < 1000 || totalMs > MAX_DIRECT_MS) return 0;

  const log = loadOwnSeconds();
  let cursor = startMs;
  let addedSec = 0;

  while (cursor < endMs) {
    const startDate = new Date(cursor);
    const nextMidnight = new Date(
      startDate.getFullYear(),
      startDate.getMonth(),
      startDate.getDate() + 1,
    ).getTime();
    const segEnd = Math.min(endMs, nextMidnight);
    const segSec = Math.round((segEnd - cursor) / 1000);
    if (segSec > 0) {
      const key = dayKey(startDate);
      log[key] = (log[key] ?? 0) + segSec;
      addedSec += segSec;
    }
    cursor = segEnd;
  }

  if (addedSec > 0) saveSeconds(log, immediateDisk);
  return addedSec;
}

/** 兼容单次毫秒累加入口 */
export function addReadingMs(ms: number, at: Date = new Date()): void {
  if (!Number.isFinite(ms) || ms < 1000 || ms > MAX_DIRECT_MS) return;
  const endMs = at.getTime();
  addReadingRange(endMs - ms, endMs);
}

/** 格式化阅读时长，用于提示文案 */
export function formatReadingDuration(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec));
  if (sec < 60) return `${sec} 秒`;
  const totalMin = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (totalMin < 60) return remSec > 0 ? `${totalMin} 分 ${remSec} 秒` : `${totalMin} 分钟`;
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours} 小时 ${remMin} 分钟` : `${hours} 小时`;
}

export interface ReadingTrackerOptions {
  now?: () => number;
  isHidden?: () => boolean;
  hasFocus?: () => boolean;
  isListening?: () => boolean;
  idleFocusedMs?: number;
  idleUnfocusedMs?: number;
  flushIntervalMs?: number;
  sleepGapMs?: number;
  onAdd?: (startMs: number, endMs: number, immediateDisk?: boolean) => void;
  onUpdate?: () => void;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (id: unknown) => void;
}

export interface ReadingTracker {
  start(): void;
  stop(): void;
  flush(immediateDisk?: boolean): void;
  activity(): void;
  visibilityChange(): void;
  focusChange(focused: boolean): void;
  tick(): void;
  isActive(): boolean;
}

/**
 * 阅读会话计时器：
 *  - 每 15 秒自动落盘，直接关窗/断电/崩溃不会丢掉整次阅读
 *  - 有交互（翻页/滚轮/点击/按键/划线）或正在听书时持续计时；长时间无交互自动暂停，不会像旧逻辑那样超 3 小时把整段清零
 *  - 识别系统休眠导致的时钟大跳变，只结算休眠前最后一段，既不丢数据也不虚增挂机时长
 */
export function createReadingTracker(opts: ReadingTrackerOptions = {}): ReadingTracker {
  const now = opts.now ?? (() => Date.now());
  const isHidden = opts.isHidden ?? (() => (typeof document !== "undefined" ? document.hidden : false));
  const hasFocus = opts.hasFocus ?? (() => (typeof document !== "undefined" ? document.hasFocus() : true));
  const isListening = opts.isListening ?? (() => false);
  const idleFocusedMs = opts.idleFocusedMs ?? 5 * 60 * 1000;
  const idleUnfocusedMs = opts.idleUnfocusedMs ?? 2 * 60 * 1000;
  const flushIntervalMs = opts.flushIntervalMs ?? 15 * 1000;
  const sleepGapMs = opts.sleepGapMs ?? Math.max(flushIntervalMs * 4, 60 * 1000);
  const onAdd = opts.onAdd ?? addReadingRange;
  const setIntervalFn = opts.setIntervalFn ?? ((fn, ms) => globalThis.setInterval(fn, ms));
  const clearIntervalFn = opts.clearIntervalFn ?? ((id) => globalThis.clearInterval(id as ReturnType<typeof setInterval>));

  let active = false;
  let sliceStart = 0;
  let lastActivity = 0;
  let carryMs = 0;
  let timer: unknown = null;

  const idleLimit = (): number => {
    if (isListening()) return Infinity;
    return hasFocus() ? idleFocusedMs : idleUnfocusedMs;
  };

  const shouldRun = (): boolean => active && (!isHidden() || isListening());

  const stopTimer = (): void => {
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
  };

  const commit = (ts: number, immediateDisk = false): void => {
    if (!sliceStart) return;
    if (ts < sliceStart) {
      // 系统时间被往前回调：丢弃异常负差值并重置起点
      sliceStart = shouldRun() ? ts : 0;
      lastActivity = ts;
      return;
    }

    const listening = isListening();
    if (listening) lastActivity = Math.max(lastActivity, ts);

    const rawDelta = ts - sliceStart;
    const limit = idleLimit();
    let effectiveEnd: number;
    let sleepJumped = false;

    if (flushIntervalMs > 0 && rawDelta > sleepGapMs && !listening) {
      // 周期心跳本应每 15s 触发一次；超过 sleepGapMs 说明进程被休眠挂起，只计入挂起前最多一个心跳周期
      effectiveEnd = Math.min(sliceStart + flushIntervalMs, lastActivity + limit);
      sleepJumped = true;
    } else {
      effectiveEnd = Number.isFinite(limit) ? Math.min(ts, lastActivity + limit) : ts;
    }

    if (effectiveEnd > sliceStart) {
      const totalMs = (effectiveEnd - sliceStart) + carryMs;
      const wholeSec = Math.floor(totalMs / 1000);
      carryMs = totalMs - wholeSec * 1000;
      if (wholeSec > 0) {
        const creditedMs = wholeSec * 1000;
        onAdd(effectiveEnd - creditedMs, effectiveEnd, immediateDisk);
        opts.onUpdate?.();
      }
    }

    if (!shouldRun() || sleepJumped || (Number.isFinite(limit) && ts >= lastActivity + limit)) {
      sliceStart = 0;
    } else {
      sliceStart = ts;
    }
  };

  const start = (): void => {
    const t = now();
    if (active) commit(t);
    active = true;
    lastActivity = t;
    carryMs = 0;
    sliceStart = shouldRun() ? t : 0;
    stopTimer();
    if (flushIntervalMs > 0) {
      timer = setIntervalFn(() => tick(), flushIntervalMs);
    }
  };

  const stop = (): void => {
    if (!active) return;
    commit(now(), true);
    active = false;
    sliceStart = 0;
    carryMs = 0;
    stopTimer();
  };

  const flush = (immediateDisk = true): void => {
    if (!active) return;
    commit(now(), immediateDisk);
  };

  const activity = (): void => {
    if (!active) return;
    const t = now();
    if (sliceStart > 0) {
      const limit = idleLimit();
      const timedOut = Number.isFinite(limit) && t >= lastActivity + limit;
      const jumped = flushIntervalMs > 0 && (t - sliceStart) > sleepGapMs;
      if (timedOut || jumped) {
        commit(t);
        lastActivity = t;
        sliceStart = shouldRun() ? t : 0;
      } else {
        lastActivity = t;
      }
      return;
    }
    lastActivity = t;
    if (shouldRun()) sliceStart = t;
  };

  const visibilityChange = (): void => {
    if (!active) return;
    const t = now();
    if (isHidden() && !isListening()) {
      commit(t, true);
    } else if (!isHidden()) {
      if (sliceStart === 0) {
        lastActivity = t;
        sliceStart = t;
      } else {
        activity();
      }
    }
  };

  const focusChange = (focused: boolean): void => {
    if (!active) return;
    const t = now();
    if (focused) {
      activity();
    } else if (!hasFocus()) {
      // 真正切到其他应用（而非点击书内 iframe）：先落盘已读部分，避免随后从任务栏直接关闭丢数据
      commit(t);
    }
  };

  const tick = (): void => {
    if (!active) return;
    const t = now();
    if (isListening() && sliceStart === 0) {
      lastActivity = t;
      sliceStart = t;
      return;
    }
    commit(t);
  };

  return {
    start,
    stop,
    flush,
    activity,
    visibilityChange,
    focusChange,
    tick,
    isActive: () => active,
  };
}

/** 从「有阅读活动」的日期集合里算连续天数（今天没读则从昨天往前算） */
export function streakDays(days: Set<string>, now: Date = new Date()): number {
  let streak = 0;
  const cursor = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (!days.has(dayKey(cursor))) cursor.setDate(cursor.getDate() - 1);
  while (days.has(dayKey(cursor))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

/** 最长连续天数记录，附起止日期 */
export function maxStreakRange(days: Set<string>): { length: number; start?: string; end?: string } {
  const sorted = [...days].sort();
  let best = { length: 0, start: undefined as string | undefined, end: undefined as string | undefined };
  let runStart: string | undefined;
  let prev: Date | undefined;
  let run = 0;
  for (const key of sorted) {
    const d = new Date(`${key}T00:00:00`);
    if (prev && Math.round((d.getTime() - prev.getTime()) / 86400000) === 1) {
      run++;
    } else {
      run = 1;
      runStart = key;
    }
    if (run > best.length) best = { length: run, start: runStart, end: key };
    prev = d;
  }
  return best;
}

/** 最长连续周记录，附起止日期（周一为一周起点） */
export function maxWeekStreakRange(days: Set<string>): { length: number; start?: string; end?: string } {
  const weekKey = (d: Date): string => {
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    t.setDate(t.getDate() - ((t.getDay() + 6) % 7));
    return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
  };
  const weeks = new Map<string, string[]>();
  for (const key of [...days].sort()) {
    const wk = weekKey(new Date(`${key}T00:00:00`));
    const arr = weeks.get(wk);
    if (arr) arr.push(key);
    else weeks.set(wk, [key]);
  }
  const keys = [...weeks.keys()].sort();
  let best = { length: 0, start: undefined as string | undefined, end: undefined as string | undefined };
  let runStart: string | undefined;
  let prev: Date | undefined;
  let run = 0;
  for (const wk of keys) {
    const d = new Date(`${wk}T00:00:00`);
    if (prev && Math.round((d.getTime() - prev.getTime()) / (7 * 86400000)) === 1) {
      run++;
    } else {
      run = 1;
      runStart = wk;
    }
    if (run > best.length) {
      const last = weeks.get(wk)!;
      best = { length: run, start: runStart, end: last[last.length - 1] };
    }
    prev = d;
  }
  return best;
}

/** 周连续：以周一为一周起点 */
export function streakWeeks(days: Set<string>, now: Date = new Date()): number {
  const weekStart = (d: Date): Date => {
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const shift = (t.getDay() + 6) % 7; // 周一 = 0
    t.setDate(t.getDate() - shift);
    return t;
  };
  const hasWeek = (start: Date): boolean => {
    for (let i = 0; i < 7; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      if (days.has(dayKey(d))) return true;
    }
    return false;
  };
  let cursor = weekStart(now);
  if (!hasWeek(cursor)) cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() - 7);
  let streak = 0;
  while (hasWeek(cursor)) {
    streak++;
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() - 7);
  }
  return streak;
}
