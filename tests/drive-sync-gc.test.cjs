const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createLoader } = require("./helpers/load-ts-module.cjs");

const loader = createLoader({
  mocks: {
    "../platform": { isTauri: false, platform: {}, readerHooks: {} },
    "../../platform": { isTauri: false, platform: {}, readerHooks: {} },
  },
});
const gc = loader.load("src/shared/drive-sync/gc.ts");
const identity = loader.load("src/shared/sync/identity.ts");

const DEV_A = "dev_11111111-1111-4111-8111-111111111111";
const DEV_B = "dev_22222222-2222-4222-8222-222222222222";
const DEV_C = "dev_33333333-3333-4333-8333-333333333333";
const BOOK_1 = "bk_" + "a".repeat(32);
const BOOK_2 = "bk_" + "b".repeat(32);
const BOOK_ACTIVE = "bk_" + "c".repeat(32);
const HASH_1 = "1".repeat(64);
const HASH_2 = "2".repeat(64);
const HASH_SHARED = "3".repeat(64);

const DAY = 86_400_000;
const T0 = Date.UTC(2027, 0, 1, 0, 0, 0);

function makeEdition(fileHash, title = "Book") {
  return {
    fileHash,
    size: 1024,
    content: {
      scheme: "epub-text-v1",
      normalizerVersion: 1,
      spineCount: 1,
      chapters: [{ index: 0, href: "ch1.xhtml", textHash: fileHash, charCount: 500 }],
      chapterSetDigest: fileHash,
      textDigest: fileHash,
      totalChars: 500,
      strong: true,
      computedAt: T0,
    },
    hints: { title },
    addedAt: T0,
    addedBy: DEV_A,
  };
}

function makeBookShard(bookId, deviceId, editions, deletedStamp, hlcWall = T0) {
  return {
    schemaVersion: 2,
    kind: "device-book",
    bookId,
    deviceId,
    updatedAt: hlcWall,
    hlc: { wall: hlcWall, counter: 1 },
    meta: deletedStamp ? { deleted: deletedStamp } : {},
    editions,
    annotations: [],
    bookmarks: [],
  };
}

function makeLink(id, bookIdA, bookIdB, deviceId = DEV_A, wall = T0) {
  return {
    kind: "confirmed-same-work",
    source: "hint-prompt",
    id,
    bookIdA,
    bookIdB,
    hlc: { wall, counter: 1 },
    deviceId,
    updatedAt: wall,
  };
}

test("GC rejects weak HLC advancement on other books/stats and clock-skewed lastSyncedAt", () => {
  const delStamp1 = { value: true, hlc: { wall: T0, counter: 1 }, deviceId: DEV_A, updatedAt: T0 };
  const shards = [
    makeBookShard(BOOK_1, DEV_A, [makeEdition(HASH_1)], delStamp1, T0),
    // DEV_B wrote another book at T0 + 40 days (advancing B's HLC far beyond deletion HLC)
    makeBookShard(BOOK_ACTIVE, DEV_B, [makeEdition(HASH_2)], undefined, T0 + 40 * DAY),
  ];
  const components = identity.resolveBookComponents(shards, []);
  const deleted = gc.analyzeDeletedComponents({ components, bookShards: shards });
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0].allMembersDeleted, true);
  assert.deepEqual(deleted[0].directDeletingDevices, [DEV_A]);

  // DEV_B has lastSyncedAt = T0 + 40 days (skewed/recent) but NO observedDeletions entry for BOOK_1.
  const deviceStates = {
    [DEV_A]: { deviceId: DEV_A, lastSyncedAt: T0 + 35 * DAY, observedDeletions: {} },
    [DEV_B]: { deviceId: DEV_B, lastSyncedAt: T0 + 40 * DAY, observedDeletions: {} },
  };
  const { activeKnownDevices } = gc.computeKnownDevices({
    localDeviceId: DEV_A,
    remoteFiles: [
      { fileId: "f1", name: `${BOOK_1}.${DEV_A}.json`, appProperties: { tv_device: DEV_A } },
      { fileId: "f2", name: `${DEV_B}.json`, appProperties: { tv_device: DEV_B, tv_type: "stats_shard" } },
    ],
    deviceStates,
    retiredDevices: [],
  });
  assert.deepEqual(activeKnownDevices, [DEV_A, DEV_B]);

  const res = gc.evaluateComponentGcEligibility({
    component: deleted[0],
    fullIndexValid: true,
    activeKnownDevices,
    deviceStates,
    now: T0 + 35 * DAY,
    gracePeriodDays: 30,
  });
  assert.equal(res.eligible, false);
  assert.ok(res.reasons.includes("unconfirmed_devices"));
  assert.deepEqual(res.unconfirmedDevices, [DEV_B]);
  assert.deepEqual(res.fileHashesToTrash, []);
});

test("GC rejects partial member deletion, newer restore stamp, stale digest, unelapsed grace, and invalid fullIndex", () => {
  const delStamp1 = { value: true, hlc: { wall: T0, counter: 1 }, deviceId: DEV_A, updatedAt: T0 };
  const delStamp2 = { value: true, hlc: { wall: T0, counter: 2 }, deviceId: DEV_A, updatedAt: T0 };
  const link = makeLink("lnk_1", BOOK_1, BOOK_2);

  // 1. Only BOOK_1 deleted, BOOK_2 not deleted -> allMembersDeleted must be false & GC must refuse
  const partialShards = [
    makeBookShard(BOOK_1, DEV_A, [makeEdition(HASH_1)], delStamp1, T0),
    makeBookShard(BOOK_2, DEV_A, [makeEdition(HASH_2)], undefined, T0),
  ];
  const partialComps = identity.resolveBookComponents(partialShards, [link]);
  const partialDeleted = gc.analyzeDeletedComponents({ components: partialComps, bookShards: partialShards });
  if (partialDeleted.length > 0) {
    assert.equal(partialDeleted[0].allMembersDeleted, false);
    const partialEval = gc.evaluateComponentGcEligibility({
      component: partialDeleted[0],
      fullIndexValid: true,
      activeKnownDevices: [DEV_A],
      deviceStates: {},
      now: T0 + 35 * DAY,
      gracePeriodDays: 30,
    });
    assert.equal(partialEval.eligible, false);
    assert.ok(partialEval.reasons.includes("not_all_members_deleted"));
  }

  // 2. Both deleted, then DEV_B writes a newer restore stamp (deleted=false) on BOOK_2
  const restoreStamp = { value: false, hlc: { wall: T0 + 1000, counter: 1 }, deviceId: DEV_B, updatedAt: T0 + 1000 };
  const restoredShards = [
    makeBookShard(BOOK_1, DEV_A, [makeEdition(HASH_1)], delStamp1, T0),
    makeBookShard(BOOK_2, DEV_A, [makeEdition(HASH_2)], delStamp2, T0),
    makeBookShard(BOOK_2, DEV_B, [], restoreStamp, T0 + 1000),
  ];
  const restoredComps = identity.resolveBookComponents(restoredShards, [link]);
  const restoredDeleted = gc.analyzeDeletedComponents({ components: restoredComps, bookShards: restoredShards });
  // Foundation D16: restore on member makes component active OR flags hasNewerRestoreStamp
  if (restoredDeleted.length > 0) {
    assert.equal(restoredDeleted[0].hasNewerRestoreStamp, true);
  }

  // 3. Clean 2-member deletion: verify stale digest, unelapsed grace, and fullIndexValid=false all block GC
  const bothDeletedShards = [
    makeBookShard(BOOK_1, DEV_A, [makeEdition(HASH_1)], delStamp1, T0),
    makeBookShard(BOOK_2, DEV_A, [makeEdition(HASH_2)], delStamp2, T0),
  ];
  const comps = identity.resolveBookComponents(bothDeletedShards, [link]);
  const delInfos = gc.analyzeDeletedComponents({ components: comps, bookShards: bothDeletedShards });
  assert.equal(delInfos.length, 1);
  const compInfo = delInfos[0];
  assert.equal(compInfo.allMembersDeleted, true);
  assert.equal(compInfo.hasNewerRestoreStamp, false);
  assert.deepEqual(compInfo.memberBookIds, [BOOK_1, BOOK_2]);

  // Stale digest on DEV_B
  const staleRes = gc.evaluateComponentGcEligibility({
    component: compInfo,
    fullIndexValid: true,
    activeKnownDevices: [DEV_A, DEV_B],
    deviceStates: {
      [DEV_B]: {
        deviceId: DEV_B,
        lastSyncedAt: T0 + 35 * DAY,
        observedDeletions: {
          [compInfo.canonicalBookId]: {
            memberBookIds: [BOOK_1, BOOK_2],
            deleteStampDigest: "0".repeat(64),
            deletedHlc: compInfo.deletedHlc,
          },
        },
      },
    },
    now: T0 + 35 * DAY,
    gracePeriodDays: 30,
  });
  assert.equal(staleRes.eligible, false);
  assert.deepEqual(staleRes.unconfirmedDevices, [DEV_B]);

  // Valid ack from DEV_B, but only 29 days elapsed
  const validDeviceStates = {
    [DEV_B]: {
      deviceId: DEV_B,
      lastSyncedAt: T0 + 29 * DAY,
      observedDeletions: gc.buildLocalObservedDeletions(delInfos),
    },
  };
  const earlyRes = gc.evaluateComponentGcEligibility({
    component: compInfo,
    fullIndexValid: true,
    activeKnownDevices: [DEV_A, DEV_B],
    deviceStates: validDeviceStates,
    now: T0 + 29 * DAY,
    gracePeriodDays: 30,
  });
  assert.equal(earlyRes.eligible, false);
  assert.ok(earlyRes.reasons.includes("grace_period_not_elapsed"));

  // Valid ack + 31 days, but fullIndexValid=false
  const invalidIdxRes = gc.evaluateComponentGcEligibility({
    component: compInfo,
    fullIndexValid: false,
    activeKnownDevices: [DEV_A, DEV_B],
    deviceStates: validDeviceStates,
    now: T0 + 31 * DAY,
    gracePeriodDays: 30,
  });
  assert.equal(invalidIdxRes.eligible, false);
  assert.ok(invalidIdxRes.reasons.includes("full_index_invalid"));
});

test("GC passes with exact observedDeletions + directDeletingDevices + retiredDevice, and skips active-referenced hashes", () => {
  const delStamp1 = { value: true, hlc: { wall: T0, counter: 1 }, deviceId: DEV_A, updatedAt: T0 };
  const delStamp2 = { value: true, hlc: { wall: T0, counter: 2 }, deviceId: DEV_A, updatedAt: T0 };
  const link = makeLink("lnk_1", BOOK_1, BOOK_2);

  // BOOK_1 + BOOK_2 deleted; BOOK_ACTIVE still active (different edition HASH_SHARED)
  const shards = [
    makeBookShard(BOOK_1, DEV_A, [makeEdition(HASH_1)], delStamp1, T0),
    makeBookShard(BOOK_2, DEV_A, [makeEdition(HASH_2)], delStamp2, T0),
    makeBookShard(BOOK_ACTIVE, DEV_B, [makeEdition(HASH_SHARED)], undefined, T0),
  ];
  const comps = identity.resolveBookComponents(shards, [link]);
  const delInfos = gc.analyzeDeletedComponents({ components: comps, bookShards: shards });
  assert.equal(delInfos.length, 1);
  const compInfo = delInfos[0];

  const { activeKnownDevices } = gc.computeKnownDevices({
    localDeviceId: DEV_A,
    remoteFiles: [
      { fileId: "f1", name: `${BOOK_1}.${DEV_A}.json`, appProperties: { tv_device: DEV_A } },
      { fileId: "f2", name: `${DEV_B}.json`, appProperties: { tv_device: DEV_B } },
      { fileId: "f3", name: `${DEV_C}.json`, appProperties: { tv_device: DEV_C } },
    ],
    deviceStates: {},
    retiredDevices: [DEV_C],
  });
  assert.deepEqual(activeKnownDevices, [DEV_A, DEV_B]);

  const deviceStates = {
    [DEV_B]: {
      deviceId: DEV_B,
      lastSyncedAt: T0 + 31 * DAY,
      observedDeletions: gc.buildLocalObservedDeletions(delInfos),
    },
  };

  const res = gc.evaluateComponentGcEligibility({
    component: compInfo,
    fullIndexValid: true,
    activeKnownDevices,
    deviceStates,
    now: T0 + 31 * DAY,
    gracePeriodDays: 30,
  });
  assert.equal(res.eligible, true);
  assert.deepEqual(res.unconfirmedDevices, []);
  assert.deepEqual(res.fileHashesToTrash, [HASH_1, HASH_2]);
});

test("P2-2 & P2-3: local shard deviceId enters knownDevices and remoteDeletedAt > deletedAt blocks GC", () => {
  const delStamp1 = { value: true, hlc: { wall: T0, counter: 1 }, deviceId: DEV_A, updatedAt: T0 };
  const shards = [makeBookShard(BOOK_1, DEV_A, [makeEdition(HASH_1)], delStamp1, T0)];
  const comps = identity.resolveBookComponents(shards, []);
  const delInfos = gc.analyzeDeletedComponents({ components: comps, bookShards: shards });
  const compInfo = delInfos[0];

  // P2-2: DEV_C appears ONLY in localShardDeviceIds (absent from remoteFiles and deviceStates) -> must block GC!
  const { knownDevices, activeKnownDevices } = gc.computeKnownDevices({
    localDeviceId: DEV_A,
    localShardDeviceIds: [DEV_A, DEV_C],
    remoteFiles: [{ fileId: "f1", name: `${BOOK_1}.${DEV_A}.json`, appProperties: { tv_device: DEV_A } }],
    deviceStates: {},
    retiredDevices: [],
  });
  assert.deepEqual(knownDevices, [DEV_A, DEV_C]);
  assert.deepEqual(activeKnownDevices, [DEV_A, DEV_C]);

  const blockedByLocalShardDev = gc.evaluateComponentGcEligibility({
    component: compInfo,
    fullIndexValid: true,
    activeKnownDevices,
    deviceStates: {},
    now: T0 + 40 * DAY,
    gracePeriodDays: 30,
    remoteDeletedAt: T0,
    requireRemoteDeletedAt: true,
  });
  assert.equal(blockedByLocalShardDev.eligible, false);
  assert.deepEqual(blockedByLocalShardDev.unconfirmedDevices, [DEV_C]);

  // P2-3: component.deletedAt = T0 (35d ago), but remoteDeletedAt = T0 + 10d (only 25d ago) -> must block GC!
  const blockedByRemoteTime = gc.evaluateComponentGcEligibility({
    component: compInfo,
    fullIndexValid: true,
    activeKnownDevices: [DEV_A],
    deviceStates: {},
    now: T0 + 35 * DAY,
    gracePeriodDays: 30,
    remoteDeletedAt: T0 + 10 * DAY,
    requireRemoteDeletedAt: true,
  });
  assert.equal(blockedByRemoteTime.eligible, false);
  assert.ok(blockedByRemoteTime.reasons.includes("grace_period_not_elapsed"));

  // P2-3: missing remoteDeletedAt with requireRemoteDeletedAt=true -> conservatively blocked!
  const blockedByMissingRemoteTime = gc.evaluateComponentGcEligibility({
    component: compInfo,
    fullIndexValid: true,
    activeKnownDevices: [DEV_A],
    deviceStates: {},
    now: T0 + 45 * DAY,
    gracePeriodDays: 30,
    remoteDeletedAt: undefined,
    requireRemoteDeletedAt: true,
  });
  assert.equal(blockedByMissingRemoteTime.eligible, false);
  assert.ok(blockedByMissingRemoteTime.reasons.includes("missing_remote_deleted_at"));

  // Once now - max(deletedAt, remoteDeletedAt) >= 30d -> eligible!
  const allowedAfterRemoteGrace = gc.evaluateComponentGcEligibility({
    component: compInfo,
    fullIndexValid: true,
    activeKnownDevices: [DEV_A],
    deviceStates: {},
    now: T0 + 41 * DAY,
    gracePeriodDays: 30,
    remoteDeletedAt: T0 + 10 * DAY,
    requireRemoteDeletedAt: true,
  });
  assert.equal(allowedAfterRemoteGrace.eligible, true);
});
