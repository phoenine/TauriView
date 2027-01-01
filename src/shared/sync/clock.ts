import type { HybridClock } from "./schema";

export interface Versioned {
  hlc: HybridClock;
  deviceId: string;
}

const ZERO: HybridClock = { wall: 0, counter: 0 };

export function cloneClock(clock: HybridClock): HybridClock {
  return { wall: clock.wall, counter: clock.counter };
}

/** Monotonic hybrid logical clock tick. */
export function tickHlc(prev: HybridClock = ZERO, wallNow?: number): HybridClock {
  const wall = Math.max(wallNow ?? Date.now(), prev.wall);
  if (wall === prev.wall) return { wall, counter: prev.counter + 1 };
  return { wall, counter: 0 };
}

/** Observe a remote clock to keep local clock ahead of remote events. */
export function observeHlc(local: HybridClock = ZERO, remote: HybridClock = ZERO): HybridClock {
  const wall = Math.max(local.wall, remote.wall);
  if (wall > local.wall) return { wall, counter: local.counter };
  if (remote.wall === local.wall && remote.counter > local.counter) {
    return { wall, counter: remote.counter };
  }
  return cloneClock(local);
}

export function compareHlc(a: HybridClock, b: HybridClock): number {
  if (a.wall !== b.wall) return a.wall < b.wall ? -1 : 1;
  if (a.counter !== b.counter) return a.counter < b.counter ? -1 : 1;
  return 0;
}

/** Deterministic total order for versioned records: HLC then deviceId. */
export function compareVersion(a: Versioned, b: Versioned): number {
  const c = compareHlc(a.hlc, b.hlc);
  if (c !== 0) return c;
  if (a.deviceId === b.deviceId) return 0;
  return a.deviceId < b.deviceId ? -1 : 1;
}

export function compareVersionValues(
  aHlc: HybridClock, aDevice: string, bHlc: HybridClock, bDevice: string,
): number {
  return compareVersion({ hlc: aHlc, deviceId: aDevice }, { hlc: bHlc, deviceId: bDevice });
}

export function maxVersion<T extends Versioned>(items: T[]): T | undefined {
  let best: T | undefined;
  for (const item of items) {
    if (!best || compareVersion(item, best) > 0) best = item;
  }
  return best;
}
