/**
 * Pure conservative GC & component-level deletion convergence logic (docs/google-drive-sync.md §4.6.4).
 *
 * Hard invariants:
 * - Zero I/O, zero platform APIs, 100% deterministic & unit-testable.
 * - NEVER uses arbitrary-shard HLC or wall-clock `lastSyncedAt` to infer deletion convergence.
 * - Only accepts Evidence A (exact `observedDeletions[canonicalBookId]` matching `memberBookIds`
 *   and `deleteStampDigest`) or Evidence B (device directly authored `deleted=true` with
 *   `compareVersion >= current delete stamp` on EVERY member of the component and no newer `deleted=false`).
 * - Any unconfirmed active device, partial member deletion, newer restore stamp, or `fullIndexValid=false`
 *   strictly blocks remote EPUB trashing.
 */
import { compareVersion } from "../sync/clock";
import type {
  BookComponent,
  BookId,
  DeviceBookShard,
  DeviceId,
  FieldStamp,
  HashHex,
  HybridClock,
} from "../sync/schema";
import { validateDeviceId } from "../sync/schema";
import { canonicalJson, sha256HexSync } from "../sync/text";
import type {
  DeviceSyncStateInfo,
  GloballyDeletedComponentInfo,
  ObservedDeletionAck,
  RemoteFileIndexEntry,
} from "./types";

export const MS_PER_DAY = 86_400_000;

export interface MemberDeletionStampSummary {
  bookId: BookId;
  latestStamp: FieldStamp<boolean>;
}

/**
 * Deterministic digest of a component-level deletion across all memberBookIds.
 * Any newer delete or member set change produces a different digest.
 */
export function computeDeleteStampDigest(
  memberBookIds: BookId[],
  memberStamps: Record<BookId, FieldStamp<boolean>>,
): HashHex {
  const sortedMembers = [...new Set(memberBookIds)].sort();
  const payload = sortedMembers.map((bookId) => {
    const s = memberStamps[bookId];
    return {
      bookId,
      value: Boolean(s?.value),
      wall: Number(s?.hlc?.wall) || 0,
      counter: Number(s?.hlc?.counter) || 0,
      deviceId: s?.deviceId ?? "",
    };
  });
  return sha256HexSync(canonicalJson({ v: 1, members: payload }));
}

function compareFieldStamps(a: FieldStamp<boolean>, b: FieldStamp<boolean>): number {
  const c = compareVersion(a, b);
  if (c !== 0) return c;
  // Tie-break restore (false) vs delete (true) consistently with foundation D12/D16:
  // at identical (hlc, deviceId), prefer restore (false) to avoid accidental deletion.
  if (a.value !== b.value) return a.value ? -1 : 1;
  return 0;
}

/**
 * Extract component-level deletion/restore state directly from raw DeviceBookShards.
 * Used both during local rematerialization AND during the Pre-Trash Fresh Remote Verification Gate.
 */
export function analyzeDeletedComponents(input: {
  components: BookComponent[];
  bookShards: DeviceBookShard[];
}): GloballyDeletedComponentInfo[] {
  const { components, bookShards } = input;

  // FileHashes referenced by ANY non-deleted component must NEVER be trashed.
  const activeFileHashes = new Set<HashHex>();
  for (const comp of components) {
    if (comp.deleted) continue;
    for (const fh of comp.fileHashes) activeFileHashes.add(fh);
  }

  // Group shards by bookId.
  const shardsByBook = new Map<BookId, DeviceBookShard[]>();
  for (const shard of bookShards) {
    const list = shardsByBook.get(shard.bookId) ?? [];
    list.push(shard);
    shardsByBook.set(shard.bookId, list);
  }

  const results: GloballyDeletedComponentInfo[] = [];

  for (const comp of components) {
    if (!comp.deleted) continue;
    const members = [...new Set(comp.memberBookIds)].sort();
    if (!members.length) continue;

    const latestByMember: Record<BookId, FieldStamp<boolean>> = {};
    const latestDeleteByMember: Record<BookId, FieldStamp<boolean>> = {};
    let allMembersDeleted = true;
    let hasNewerRestoreStamp = false;

    for (const memberId of members) {
      const memberShards = shardsByBook.get(memberId) ?? [];
      let latest: FieldStamp<boolean> | undefined;
      let latestTrue: FieldStamp<boolean> | undefined;
      let latestFalse: FieldStamp<boolean> | undefined;

      for (const shard of memberShards) {
        const stamp = shard.meta?.deleted;
        if (!stamp || typeof stamp.value !== "boolean") continue;
        if (!latest || compareFieldStamps(stamp, latest) > 0) latest = stamp;
        if (stamp.value) {
          if (!latestTrue || compareFieldStamps(stamp, latestTrue) > 0) latestTrue = stamp;
        } else {
          if (!latestFalse || compareFieldStamps(stamp, latestFalse) > 0) latestFalse = stamp;
        }
      }

      if (!latest || !latest.value || !latestTrue) {
        allMembersDeleted = false;
      } else {
        latestByMember[memberId] = latest;
        latestDeleteByMember[memberId] = latestTrue;
      }

      if (latestFalse) {
        if (!latestTrue || compareFieldStamps(latestFalse, latestTrue) >= 0) {
          hasNewerRestoreStamp = true;
        }
      }
    }

    // Compute max deleted stamp across members that do have a deleted=true stamp.
    let maxDeleteStamp: FieldStamp<boolean> | undefined;
    for (const memberId of members) {
      const st = latestDeleteByMember[memberId];
      if (!st) continue;
      if (!maxDeleteStamp || compareFieldStamps(st, maxDeleteStamp) > 0) {
        maxDeleteStamp = st;
      }
    }

    // Also check if ANY member has a restore stamp newer than the component's max delete stamp
    // (or newer than that member's own delete stamp, already checked above).
    if (maxDeleteStamp) {
      for (const memberId of members) {
        for (const shard of shardsByBook.get(memberId) ?? []) {
          const stamp = shard.meta?.deleted;
          if (!stamp || stamp.value !== false) continue;
          if (compareVersion(stamp, maxDeleteStamp) > 0) {
            hasNewerRestoreStamp = true;
          }
        }
      }
    }

    const deletedHlc: HybridClock = maxDeleteStamp
      ? { wall: Number(maxDeleteStamp.hlc.wall) || 0, counter: Number(maxDeleteStamp.hlc.counter) || 0 }
      : { wall: 0, counter: 0 };
    const deletedAt = maxDeleteStamp
      ? Math.max(Number(maxDeleteStamp.updatedAt) || 0, Number(maxDeleteStamp.hlc.wall) || 0)
      : 0;

    // Evidence B: devices that authored deleted=true on EVERY member with compareVersion >= member's delete stamp
    // and have NOT authored a newer deleted=false on any member.
    const directDeletingDevices: DeviceId[] = [];
    if (allMembersDeleted && !hasNewerRestoreStamp) {
      const candidateDevices = new Set<DeviceId>();
      for (const shard of shardsByBook.get(members[0]) ?? []) {
        if (shard.meta?.deleted?.value === true) candidateDevices.add(shard.deviceId);
      }
      for (const devId of [...candidateDevices].sort()) {
        let coversAll = true;
        for (const memberId of members) {
          const memberTarget = latestDeleteByMember[memberId];
          const devShards = (shardsByBook.get(memberId) ?? []).filter((s) => s.deviceId === devId);
          let bestTrue: FieldStamp<boolean> | undefined;
          let bestFalse: FieldStamp<boolean> | undefined;
          for (const s of devShards) {
            const st = s.meta?.deleted;
            if (!st || typeof st.value !== "boolean") continue;
            if (st.value) {
              if (!bestTrue || compareFieldStamps(st, bestTrue) > 0) bestTrue = st;
            } else {
              if (!bestFalse || compareFieldStamps(st, bestFalse) > 0) bestFalse = st;
            }
          }
          if (!bestTrue || compareVersion(bestTrue, memberTarget) < 0) {
            coversAll = false;
            break;
          }
          if (bestFalse && compareFieldStamps(bestFalse, bestTrue) >= 0) {
            coversAll = false;
            break;
          }
        }
        if (coversAll) directDeletingDevices.push(devId);
      }
    }

    const deleteStampDigest = allMembersDeleted
      ? computeDeleteStampDigest(members, latestDeleteByMember)
      : "";

    const unreferencedFileHashes = [...new Set(comp.fileHashes)]
      .filter((fh) => !activeFileHashes.has(fh))
      .sort();

    results.push({
      canonicalBookId: comp.canonicalBookId,
      memberBookIds: members,
      componentDeleted: true,
      allMembersDeleted,
      deleteStampDigest,
      deletedHlc,
      deletedAt,
      directDeletingDevices,
      hasNewerRestoreStamp,
      unreferencedFileHashes,
    });
  }

  return results.sort((a, b) => a.canonicalBookId.localeCompare(b.canonicalBookId));
}

/**
 * Extract deviceId from a Drive file entry's appProperties or filename conventions.
 * Matches:
 * - appProperties.tv_device
 * - data/books/<bookId>.<deviceId>[__drv_...].json
 * - data/books/<bookId>.progress.<deviceId>[__drv_...].json
 * - data/links/<deviceId>[__drv_...].json
 * - data/stats/<deviceId>[__drv_...].json
 * - data/devices/<deviceId>.json
 */
export function extractDeviceIdFromRemoteFile(entry: RemoteFileIndexEntry): DeviceId | undefined {
  const propDev = entry.appProperties?.tv_device;
  if (propDev && validateDeviceId(propDev)) return propDev;
  const name = entry.name ?? "";
  const m = /(dev_[0-9a-f-]{36})(?:__drv_[A-Za-z0-9_-]+)?\.json$/.exec(name);
  if (m && validateDeviceId(m[1])) return m[1];
  return undefined;
}

/**
 * Compute knownDevices & activeKnownDevices per §4.6.4 step 1:
 * union of localDeviceId, all deviceIds found in locally persisted books/sync/ shards,
 * all deviceIds found in remote Drive shards/device files, and cached deviceStates,
 * minus explicitly retiredDevices.
 */
export function computeKnownDevices(input: {
  localDeviceId: DeviceId;
  localShardDeviceIds?: Iterable<DeviceId>;
  remoteFiles: Iterable<RemoteFileIndexEntry>;
  deviceStates: Record<DeviceId, DeviceSyncStateInfo>;
  retiredDevices: DeviceId[];
}): { knownDevices: DeviceId[]; activeKnownDevices: DeviceId[]; retiredSet: Set<DeviceId> } {
  const known = new Set<DeviceId>();
  if (validateDeviceId(input.localDeviceId)) known.add(input.localDeviceId);
  if (input.localShardDeviceIds) {
    for (const devId of input.localShardDeviceIds) {
      if (validateDeviceId(devId)) known.add(devId);
    }
  }
  for (const entry of input.remoteFiles) {
    if (entry.trashed) continue;
    const devId = extractDeviceIdFromRemoteFile(entry);
    if (devId) known.add(devId);
  }
  for (const devId of Object.keys(input.deviceStates ?? {})) {
    if (validateDeviceId(devId)) known.add(devId);
  }
  const retiredSet = new Set<DeviceId>(
    (input.retiredDevices ?? []).filter((d) => validateDeviceId(d)),
  );
  const knownDevices = [...known].sort();
  const activeKnownDevices = knownDevices.filter((d) => !retiredSet.has(d));
  return { knownDevices, activeKnownDevices, retiredSet };
}

/**
 * Build this device's exact `observedDeletions` map from locally materialized globally deleted components.
 * Only records components where `allMembersDeleted === true && !hasNewerRestoreStamp`.
 */
export function buildLocalObservedDeletions(
  deletedComponents: GloballyDeletedComponentInfo[],
): Record<BookId, ObservedDeletionAck> {
  const out: Record<BookId, ObservedDeletionAck> = {};
  for (const comp of deletedComponents) {
    if (!comp.componentDeleted || !comp.allMembersDeleted || comp.hasNewerRestoreStamp) continue;
    if (!comp.deleteStampDigest) continue;
    out[comp.canonicalBookId] = {
      memberBookIds: [...comp.memberBookIds].sort(),
      deleteStampDigest: comp.deleteStampDigest,
      deletedHlc: {
        wall: Number(comp.deletedHlc.wall) || 0,
        counter: Number(comp.deletedHlc.counter) || 0,
      },
    };
  }
  return out;
}

export interface GcEligibilityResult {
  eligible: boolean;
  reasons: string[];
  unconfirmedDevices: DeviceId[];
  fileHashesToTrash: HashHex[];
}

function sameSortedIds(a: BookId[] | undefined, b: BookId[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  for (let i = 0; i < sa.length; i++) {
    if (sa[i] !== sb[i]) return false;
  }
  return true;
}

/**
 * Pure conservative §4.6.4 evaluation for a single globally deleted component.
 * Does NOT make any network calls; the engine MUST run a live Pre-Trash Fresh Remote
 * Verification Gate right before calling `trashFile` and pass the fresh `component` &
 * `deviceStates` here!
 */
export function evaluateComponentGcEligibility(input: {
  component: GloballyDeletedComponentInfo;
  fullIndexValid: boolean;
  activeKnownDevices: DeviceId[];
  deviceStates: Record<DeviceId, DeviceSyncStateInfo>;
  now: number;
  gracePeriodDays?: number;
  /** Latest Drive modifiedTime (epoch ms) among remote deletion shards for this component (§4.6.4). */
  remoteDeletedAt?: number;
  /** When true, missing remoteDeletedAt conservatively blocks GC instead of falling back to local deletedAt. */
  requireRemoteDeletedAt?: boolean;
}): GcEligibilityResult {
  const { component, fullIndexValid, activeKnownDevices, deviceStates, now } = input;
  const graceDays = Number.isFinite(input.gracePeriodDays) ? Math.max(0, input.gracePeriodDays!) : 30;
  const reasons: string[] = [];
  const unconfirmedDevices: DeviceId[] = [];

  if (!fullIndexValid) {
    reasons.push("full_index_invalid");
  }
  if (!component.componentDeleted || !component.allMembersDeleted || !component.deleteStampDigest) {
    reasons.push("not_all_members_deleted");
  }
  if (component.hasNewerRestoreStamp) {
    reasons.push("newer_restore_stamp_present");
  }
  const hasRemoteDeletedAt =
    typeof input.remoteDeletedAt === "number" &&
    Number.isFinite(input.remoteDeletedAt) &&
    input.remoteDeletedAt > 0;
  if (input.requireRemoteDeletedAt && !hasRemoteDeletedAt) {
    reasons.push("missing_remote_deleted_at");
  }
  const effectiveDeletedAt = hasRemoteDeletedAt
    ? Math.max(component.deletedAt || 0, input.remoteDeletedAt!)
    : component.deletedAt || 0;
  if (!effectiveDeletedAt || now - effectiveDeletedAt < graceDays * MS_PER_DAY) {
    reasons.push("grace_period_not_elapsed");
  }
  if (!component.unreferencedFileHashes.length) {
    reasons.push("no_unreferenced_editions");
  }
  if (!activeKnownDevices.length) {
    reasons.push("no_active_known_devices");
  }

  const directSet = new Set(component.directDeletingDevices);
  for (const devId of activeKnownDevices) {
    // Evidence B: device directly wrote deleted=true on every member (no newer deleted=false)
    if (directSet.has(devId)) continue;

    // Evidence A: exact observedDeletions causal confirmation for this component & digest
    const ack = deviceStates[devId]?.observedDeletions?.[component.canonicalBookId];
    const ackOk = Boolean(
      ack &&
      ack.deleteStampDigest === component.deleteStampDigest &&
      sameSortedIds(ack.memberBookIds, component.memberBookIds),
    );
    if (!ackOk) {
      unconfirmedDevices.push(devId);
    }
  }

  if (unconfirmedDevices.length > 0) {
    reasons.push("unconfirmed_devices");
  }

  const eligible = reasons.length === 0;
  return {
    eligible,
    reasons,
    unconfirmedDevices,
    fileHashesToTrash: eligible ? component.unreferencedFileHashes.slice() : [],
  };
}
