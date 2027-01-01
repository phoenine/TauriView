/**
 * Reading-time statistics merge (pure).
 * Each device owns one stats shard; same-device conflict copies take max per day,
 * cross-device totals sum per day. No localDeviceId projection is part of the shared view.
 */
import type { DeviceStatsShard, ReadingStatsMerge } from "./schema";
import { validateDeviceId } from "./schema";
import { canonicalJson, isValidCalendarDate, sha256HexSync } from "./text";

export interface SanitizedStatsDays {
  days: Record<string, number>;
  diagnostics: string[];
}

/** Sanitizes a date -> seconds map. Invalid dates/values are dropped and diagnosed. */
export function sanitizeStatsDays(raw: unknown): SanitizedStatsDays {
  const days: Record<string, number> = {};
  const diagnostics: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    if (raw !== undefined && raw !== null) diagnostics.push("stats-days-not-object");
    return { days, diagnostics };
  }
  const keys = Object.keys(raw as Record<string, unknown>).sort();
  for (const key of keys) {
    if (!isValidCalendarDate(key)) {
      diagnostics.push(`stats-invalid-date:${key}`);
      continue;
    }
    const value = (raw as Record<string, unknown>)[key];
    const seconds = Math.floor(Number(value));
    if (!Number.isFinite(seconds) || seconds <= 0) {
      diagnostics.push(`stats-invalid-seconds:${key}`);
      continue;
    }
    days[key] = seconds;
  }
  return { days, diagnostics };
}

/**
 * Pure merge for DeviceStatsShard[].
 * - invalid shards -> diagnostics, never crash
 * - same deviceId multiple shards: per date max, differing values diagnosed
 * - different deviceIds: kept in byDevice, totalByDate sums across devices
 */
export function mergeReadingStats(shards: DeviceStatsShard[]): ReadingStatsMerge {
  const diagnostics: string[] = [];
  const grouped = new Map<string, DeviceStatsShard[]>();
  for (const raw of Array.isArray(shards) ? shards : []) {
    if (!raw || typeof raw !== "object") {
      diagnostics.push("stats-invalid-shard:not-object");
      continue;
    }
    const s = raw as Partial<DeviceStatsShard>;
    const canonical = (() => {
      try {
        return canonicalJson(s);
      } catch {
        return String(raw);
      }
    })();
    const tag = sha256HexSync(canonical).slice(0, 8);
    if (s.kind !== "device-stats") {
      diagnostics.push(`stats-invalid-shard:kind:${tag}`);
      continue;
    }
    if (typeof s.schemaVersion !== "number" || s.schemaVersion > 2) {
      diagnostics.push(`stats-invalid-shard:schema:${tag}`);
      continue;
    }
    if (!s.deviceId || typeof s.deviceId !== "string" || !validateDeviceId(s.deviceId)) {
      diagnostics.push(`stats-invalid-shard:device:${tag}`);
      continue;
    }
    if (!s.days || typeof s.days !== "object" || Array.isArray(s.days)) {
      diagnostics.push(`stats-invalid-shard:days:${s.deviceId}:${tag}`);
      continue;
    }
    const list = grouped.get(s.deviceId) ?? [];
    list.push(s as DeviceStatsShard);
    grouped.set(s.deviceId, list);
  }

  const byDevice: Record<string, Record<string, number>> = {};
  const allDates = new Set<string>();
  for (const deviceId of [...grouped.keys()].sort()) {
    const list = grouped.get(deviceId)!;
    // Canonical JSON sorted so duplicate/conflict shard handling is order independent.
    const sorted = [...list].sort((a, b) => {
      const ca = canonicalJson(a);
      const cb = canonicalJson(b);
      return ca < cb ? -1 : ca > cb ? 1 : 0;
    });
    const valuesByDate = new Map<string, Set<number>>();
    const mergedDays: Record<string, number> = {};
    for (const shard of sorted) {
      const { days, diagnostics: dayDiags } = sanitizeStatsDays(shard.days);
      for (const d of dayDiags) diagnostics.push(`${d}:${deviceId}`);
      for (const [date, seconds] of Object.entries(days)) {
        const set = valuesByDate.get(date) ?? new Set<number>();
        set.add(seconds);
        valuesByDate.set(date, set);
        mergedDays[date] = Math.max(mergedDays[date] ?? 0, seconds);
      }
    }
    const outDays: Record<string, number> = {};
    for (const date of Object.keys(mergedDays).sort()) {
      outDays[date] = mergedDays[date];
      allDates.add(date);
    }
    for (const [date, values] of valuesByDate) {
      if (values.size > 1) diagnostics.push(`stats-same-device-conflict:${deviceId}:${date}`);
    }
    byDevice[deviceId] = outDays;
  }

  const totalByDate: Record<string, number> = {};
  for (const date of [...allDates].sort()) {
    let sum = 0;
    for (const deviceId of Object.keys(byDevice)) {
      sum += byDevice[deviceId][date] ?? 0;
    }
    totalByDate[date] = sum;
  }

  return {
    byDevice,
    totalByDate,
    diagnostics: [...new Set(diagnostics)].sort(),
  };
}

export function statsTotalForDate(merge: ReadingStatsMerge | undefined, date: string): number {
  return merge?.totalByDate?.[date] ?? 0;
}

/** Empty stats shard factory; used by storage/migration. */
export function emptyStatsShard(
  deviceId: string,
  now = 0,
  hlc: { wall: number; counter: number } = { wall: 0, counter: 0 },
): DeviceStatsShard {
  return {
    schemaVersion: 2,
    kind: "device-stats",
    deviceId,
    updatedAt: now,
    hlc,
    days: {},
  };
}
