/**
 * Pure, deterministic merge engine for schema v2 sync shards.
 * No I/O, no clocks, no randomness: output depends only on the input shard set
 * (except `progress.local`, the explicit localDeviceId projection).
 */
import type {
  Anchor, Annotation, AnnotationConflict, AnnotationRevision, AuthoredAnnotationRecord,
  AuthoredBookmarkRecord, BookComponent, BookId, Bookmark, BookmarkRevision, DeviceBookShard,
  DeviceProgressShard, EditionManifest, FieldStamp, HashHex, ManualWorkLink, MergedBook,
  MergedEdition, MergeInput, MergeOutput, Placement, ProgressRecord, ProgressState, WorkMergeInput,
  WorkMergeOutput,
} from "./schema";
import {
  normalizeProgressShard, normalizeShard, validateDeviceId,
} from "./schema";
import { compareVersion } from "./clock";
import {
  buildAnnotationId, buildBookmarkId, buildBookmarkKey, buildSelectionKey,
  compareContentIdentity, compareEditionPrimary, isValidContentIdentity,
  resolveBookComponents, sameSelection,
} from "./identity";
import {
  canonicalJson, countCodePoints, normalizeForChapterHash, sha256HexSync,
} from "./text";
import { mergeReadingStats } from "./stats";

export { resolveBookComponents, mergeReadingStats };
export { buildPlacedKey } from "./identity";

const STRING_COMPARE = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const MAX_STRING = "\uffff";

function clone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function diag(diagnostics: string[], message: string): void {
  diagnostics.push(message);
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(STRING_COMPARE);
}

function normalizeHlc(hlc: { wall?: number; counter?: number } | undefined): { wall: number; counter: number } {
  return { wall: Number(hlc?.wall) || 0, counter: Number(hlc?.counter) || 0 };
}

function compareClockTuple(
  a: { hlc: { wall: number; counter: number }; deviceId: string; extra?: string },
  b: { hlc: { wall: number; counter: number }; deviceId: string; extra?: string },
): number {
  const ah = normalizeHlc(a.hlc), bh = normalizeHlc(b.hlc);
  if (ah.wall !== bh.wall) return ah.wall < bh.wall ? -1 : 1;
  if (ah.counter !== bh.counter) return ah.counter < bh.counter ? -1 : 1;
  const d = STRING_COMPARE(a.deviceId ?? "", b.deviceId ?? "");
  if (d !== 0) return d;
  return STRING_COMPARE(a.extra ?? "", b.extra ?? "");
}

/* ================= anchor helpers ================= */

function placeholderAnchor(): Anchor {
  return {
    quote: "",
    quoteNorm: "",
    quoteHash: sha256HexSync("tv:quote:v1\n"),
    normalizerVersion: 1,
  };
}

function isCompleteAnchor(anchor: Anchor | undefined): boolean {
  return Boolean(anchor && anchor.chapterHash && anchor.quoteHash && anchor.position);
}

export function anchorSortKey(anchor: Anchor): [string, string, string] {
  return [anchor.originFileHash ?? MAX_STRING, buildSelectionKey(anchor), canonicalJson(anchor)];
}

function compareAnchorForOrigin(a: Anchor, b: Anchor): number {
  const ka = anchorSortKey(a), kb = anchorSortKey(b);
  return STRING_COMPARE(ka[0], kb[0]) || STRING_COMPARE(ka[1], kb[1]) || STRING_COMPARE(ka[2], kb[2]);
}

function sortAnchors(anchors: Anchor[]): Anchor[] {
  return [...anchors].sort(compareAnchorForOrigin);
}

export function anchorsCompatible(a: Anchor, b: Anchor): boolean {
  if (a.chapterHash && b.chapterHash && a.chapterHash !== b.chapterHash) return false;
  if (a.position && b.position) {
    if (
      a.position.offset !== b.position.offset ||
      a.position.occurrence !== b.position.occurrence ||
      a.position.charLength !== b.position.charLength
    ) return false;
  }
  if (a.quoteHash && b.quoteHash && a.quoteHash !== b.quoteHash) return false;
  if (isCompleteAnchor(a) && isCompleteAnchor(b)) {
    if (buildSelectionKey(a) !== buildSelectionKey(b)) return false;
  }
  return true;
}

function pickStringPreferNonEmpty(values: Array<string | undefined>): string | undefined {
  const nonEmpty = values.filter((v): v is string => typeof v === "string" && v.length > 0);
  if (!nonEmpty.length) return undefined;
  return nonEmpty.sort(STRING_COMPARE)[0];
}

function pickStringLex(values: Array<string | undefined>): string | undefined {
  const defined = values.filter((v): v is string => typeof v === "string");
  if (!defined.length) return undefined;
  return defined.sort(STRING_COMPARE)[0];
}

function pickNumberLex(values: Array<number | undefined>): number | undefined {
  const defined = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (!defined.length) return undefined;
  return [...defined].sort((a, b) => a - b)[0];
}

function mergeContext(
  side: "before" | "after",
  anchors: Anchor[],
  diagnostics: string[],
): { context?: string; key?: string } {
  const field = side === "before" ? "contextBefore" : "contextAfter";
  const keyField = side === "before" ? "contextBeforeKey" : "contextAfterKey";
  const candidates = anchors
    .map((a) => ({ text: a[field], key: a[keyField] }))
    .filter((c): c is { text: string; key: string | undefined } => typeof c.text === "string" && c.text.length > 0);
  if (!candidates.length) {
    // preserve an empty/undefined value if present
    return {};
  }
  const distinct = new Set(candidates.map((c) => c.text));
  if (distinct.size === 1) {
    const text = candidates[0].text!;
    const key = candidates[0].key ?? sha256HexSync(`tv:context:v1\n${normalizeForChapterHash(text)}`);
    return { context: text, key };
  }
  diag(diagnostics, `anchor-context-diff:${side}`);
  const sorted = [...distinct].sort((a, b) => {
    const la = countCodePoints(a), lb = countCodePoints(b);
    if (la !== lb) return lb - la; // longer first
    return STRING_COMPARE(a, b); // lexicographically smaller first
  });
  const chosen = sorted[0];
  const from = candidates.find((c) => c.text === chosen)!;
  const key = from.key ?? sha256HexSync(`tv:context:v1\n${normalizeForChapterHash(chosen)}`);
  return { context: chosen, key };
}

/** Deterministic anchor merge for same-selection groups (§3.8). */
export function mergeSameSelectionAnchor(rawAnchors: Array<Anchor | undefined>, diagnostics: string[]): Anchor {
  const anchors = rawAnchors
    .filter((a): a is Anchor => Boolean(a))
    .map((a) => clone(a))
    .sort((a, b) => STRING_COMPARE(canonicalJson(a), canonicalJson(b)));
  if (!anchors.length) return placeholderAnchor();
  if (anchors.length === 1) return anchors[0];

  const all = anchors;
  const chapterHash = pickStringLex(all.map((a) => a.chapterHash));
  const quoteHash = pickStringLex(all.map((a) => a.quoteHash)) ?? "";
  const quote = pickStringLex(all.map((a) => a.quote)) ?? "";
  const quoteNorm = pickStringLex(all.map((a) => a.quoteNorm)) ?? "";
  const position = (() => {
    const present = all.map((a) => a.position).filter((p): p is NonNullable<Anchor["position"]> => Boolean(p));
    if (!present.length) return undefined;
    const sorted = present.sort((a, b) =>
      a.offset - b.offset || a.occurrence - b.occurrence || a.charLength - b.charLength);
    return clone(sorted[0]);
  })();
  const before = mergeContext("before", all, diagnostics);
  const after = mergeContext("after", all, diagnostics);

  const originCandidates = all.map((a) => a.originFileHash).filter((v): v is string => Boolean(v));
  const originFileHash = originCandidates.length ? [...originCandidates].sort(STRING_COMPARE)[0] : undefined;
  const matchingOrigin = originFileHash ? all.filter((a) => a.originFileHash === originFileHash) : all;
  const chapterIndexHint = pickNumberLex(matchingOrigin.map((a) => a.chapterIndexHint))
    ?? pickNumberLex(all.map((a) => a.chapterIndexHint));
  const chapterHrefHint = pickStringPreferNonEmpty(matchingOrigin.map((a) => a.chapterHrefHint))
    ?? pickStringPreferNonEmpty(all.map((a) => a.chapterHrefHint));
  const chapterTitle = pickStringPreferNonEmpty(matchingOrigin.map((a) => a.chapterTitle))
    ?? pickStringPreferNonEmpty(all.map((a) => a.chapterTitle));
  const originCfi = originFileHash
    ? pickStringLex(all.filter((a) => a.originFileHash === originFileHash).map((a) => a.originCfi))
    : pickStringLex(all.map((a) => a.originCfi));
  const originPercent = pickNumberLex(
    (originFileHash ? all.filter((a) => a.originFileHash === originFileHash) : all).map((a) => a.originPercent),
  ) ?? pickNumberLex(all.map((a) => a.originPercent));
  const normalizerVersion = Math.max(...all.map((a) => a.normalizerVersion ?? 1), 1);
  if (new Set(all.map((a) => a.normalizerVersion ?? 1)).size > 1) {
    diag(diagnostics, "anchor-normalizer-version-diff");
  }

  // diagnostics for differing contexts that were equal-length/lex resolved are already recorded.
  const merged: Anchor = {
    quote,
    quoteNorm,
    quoteHash,
    normalizerVersion: normalizerVersion as Anchor["normalizerVersion"],
  };
  if (chapterHash !== undefined) merged.chapterHash = chapterHash;
  if (chapterIndexHint !== undefined) merged.chapterIndexHint = chapterIndexHint;
  if (chapterHrefHint !== undefined) merged.chapterHrefHint = chapterHrefHint;
  if (chapterTitle !== undefined) merged.chapterTitle = chapterTitle;
  if (position !== undefined) merged.position = position;
  if (before.context !== undefined) merged.contextBefore = before.context;
  if (before.key !== undefined) merged.contextBeforeKey = before.key;
  if (after.context !== undefined) merged.contextAfter = after.context;
  if (after.key !== undefined) merged.contextAfterKey = after.key;
  if (originFileHash !== undefined) merged.originFileHash = originFileHash;
  if (originCfi !== undefined) merged.originCfi = originCfi;
  if (originPercent !== undefined) merged.originPercent = originPercent;
  return merged;
}

/* ================= placement merge ================= */

function methodPriority(method: Placement["method"]): number {
  switch (method) {
    case "manual": return 5;
    case "exact-cfi": return 4;
    case "legacy-cfi": return 4;
    case "text-context": return 3;
    case "text-unique": return 2;
    case "cross-chapter-text": return 2;
    default: return 0;
  }
}

function isSuccessPlacement(p: Placement): boolean {
  return p.status === "located" || p.status === "relocated";
}

function normalizePlacement(p: Placement, editionKey?: string): Placement {
  const out = clone(p);
  if (!out.editionFileHash && editionKey) out.editionFileHash = editionKey;
  out.hlc = normalizeHlc(out.hlc);
  out.deviceId = out.deviceId ?? "";
  out.updatedAt = Number(out.updatedAt) || 0;
  const validStatus = out.status === "located" || out.status === "relocated" || out.status === "pending";
  if (!validStatus) out.status = "pending";
  return out;
}

function comparePlacement(a: Placement, b: Placement): number {
  const as = isSuccessPlacement(a) ? 1 : 0;
  const bs = isSuccessPlacement(b) ? 1 : 0;
  if (as !== bs) return as - bs;
  if (as === 1) {
    const mp = methodPriority(a.method) - methodPriority(b.method);
    if (mp !== 0) return mp;
  }
  const c = compareClockTuple(
    { hlc: a.hlc, deviceId: a.deviceId, extra: canonicalJson(a) },
    { hlc: b.hlc, deviceId: b.deviceId, extra: canonicalJson(b) },
  );
  return c;
}

export function mergePlacement(
  a: Placement | undefined,
  b: Placement | undefined,
  diagnostics?: string[],
): Placement | undefined {
  if (!a && !b) return undefined;
  const na = a ? normalizePlacement(a) : undefined;
  const nb = b ? normalizePlacement(b) : undefined;
  if (!na) return nb;
  if (!nb) return na;
  if (isSuccessPlacement(na) !== isSuccessPlacement(nb)) {
    const winner = isSuccessPlacement(na) ? na : nb;
    const loser = isSuccessPlacement(na) ? nb : na;
    if (diagnostics) {
      diag(diagnostics, `placement-pending-suppressed:${winner.editionFileHash}:${loser.deviceId}`);
    }
    return winner;
  }
  const c = comparePlacement(na, nb);
  if (c === 0) return na;
  return c > 0 ? na : nb;
}

export function mergePlacementMap(
  entries: Array<Record<string, Placement> | undefined>,
  diagnostics: string[],
): Record<HashHex, Placement> {
  const map = new Map<HashHex, Placement>();
  const keys = new Set<string>();
  for (const entry of entries) {
    if (!entry) continue;
    for (const key of Object.keys(entry)) keys.add(key);
  }
  for (const key of [...keys].sort(STRING_COMPARE)) {
    let best: Placement | undefined;
    for (const entry of entries) {
      if (!entry) continue;
      const raw = entry[key];
      if (!raw) continue;
      const candidate = normalizePlacement(raw, key);
      candidate.editionFileHash = candidate.editionFileHash || key;
      best = mergePlacement(best, candidate, diagnostics);
    }
    if (best) map.set(key, best);
  }
  const out: Record<HashHex, Placement> = {};
  for (const key of [...map.keys()].sort(STRING_COMPARE)) out[key] = map.get(key)!;
  return out;
}

/* ================= revision DAG / collision resolution ================= */

export interface ResolvedRevisions {
  revisions: AnnotationRevision[];
  heads: AnnotationRevision[];
  activeHeads: AnnotationRevision[];
  deleteHeads: AnnotationRevision[];
}

function normalizeRevision(raw: AnnotationRevision): AnnotationRevision {
  const out: AnnotationRevision = {
    revId: String(raw.revId ?? ""),
    deviceId: String(raw.deviceId ?? ""),
    hlc: normalizeHlc(raw.hlc),
    updatedAt: Number(raw.updatedAt) || 0,
    source: raw.source ?? "reader",
    parents: Array.isArray(raw.parents) ? raw.parents.map(String) : [],
    op: raw.op ?? "create",
  };
  if (raw.createdAt !== undefined) out.createdAt = Number(raw.createdAt) || 0;
  if (raw.color !== undefined) out.color = raw.color;
  if (raw.note !== undefined) out.note = raw.note;
  if (raw.fav !== undefined) out.fav = raw.fav;
  if (raw.dictionary !== undefined) out.dictionary = clone(raw.dictionary);
  if (raw.mergedFrom !== undefined) out.mergedFrom = raw.mergedFrom.slice();
  return out;
}

function revisionPayloadHash(rev: AnnotationRevision): string {
  return sha256HexSync(canonicalJson(rev));
}

export function resolveAnnotationHeads(revisions: AnnotationRevision[]): {
  heads: AnnotationRevision[];
  activeHeads: AnnotationRevision[];
  deleteHeads: AnnotationRevision[];
} {
  const sorted = [...revisions].sort((a, b) => STRING_COMPARE(a.revId, b.revId));
  const referenced = new Set<string>();
  for (const rev of sorted) for (const parent of rev.parents ?? []) referenced.add(parent);
  const heads = sorted
    .filter((rev) => !referenced.has(rev.revId))
    .sort((a, b) =>
      compareClockTuple(
        { hlc: a.hlc, deviceId: a.deviceId, extra: a.revId },
        { hlc: b.hlc, deviceId: b.deviceId, extra: b.revId },
      ));
  const activeHeads = heads.filter((r) => r.op !== "delete");
  const deleteHeads = heads.filter((r) => r.op === "delete");
  return { heads, activeHeads, deleteHeads };
}

function resolveRevisionSet<T extends { revId: string; parents: string[]; hlc: { wall: number; counter: number }; deviceId: string }>(
  rawSources: Array<{ revision: T; dirBookId: string; shardDeviceId: string }>,
  diagnostics: string[],
): { revisions: Array<{ revision: T; dirBookId: string; shardDeviceId: string }>; byId: Map<string, T> } {
  const normalizedSources = rawSources.map((s) => ({ ...s, revision: s.revision }));
  const byOriginal = new Map<string, Map<string, T>>();
  for (const source of normalizedSources) {
    const rev = source.revision;
    const payloadHash = revisionPayloadHash(rev as unknown as AnnotationRevision);
    const map = byOriginal.get(rev.revId) ?? new Map<string, T>();
    if (!map.has(payloadHash)) map.set(payloadHash, rev);
    else {
      // identical payload; keep deterministic canonical copy
      const existing = map.get(payloadHash)!;
      if (STRING_COMPARE(canonicalJson(rev), canonicalJson(existing)) < 0) map.set(payloadHash, rev);
    }
    byOriginal.set(rev.revId, map);
  }

  const collisionMap = new Map<string, string[]>();
  const effectiveIdFor = (origId: string, payloadHash: string): string => {
    const variants = byOriginal.get(origId);
    if (!variants || variants.size <= 1) return origId;
    return `${origId}#${payloadHash.slice(0, 8)}`;
  };
  for (const [origId, variants] of byOriginal) {
    if (variants.size > 1) {
      diag(diagnostics, `revision-id-collision:${origId}`);
      collisionMap.set(origId, [...variants.keys()].sort(STRING_COMPARE).map((h) => `${origId}#${h.slice(0, 8)}`));
    }
  }

  const effectiveAll = new Set<string>();
  for (const [origId, variants] of byOriginal) {
    for (const hash of variants.keys()) effectiveAll.add(effectiveIdFor(origId, hash));
  }

  const out = new Map<string, { revision: T; dirBookId: string; shardDeviceId: string }>();
  for (const source of normalizedSources) {
    const rawRev = source.revision;
    const payloadHash = revisionPayloadHash(rawRev as unknown as AnnotationRevision);
    const effId = effectiveIdFor(rawRev.revId, payloadHash);
    const transformedParents: string[] = [];
    for (const parent of rawRev.parents ?? []) {
      if (collisionMap.has(parent)) {
        transformedParents.push(...collisionMap.get(parent)!);
      } else if (effectiveAll.has(parent)) {
        transformedParents.push(parent);
      } else {
        // Parent may itself be an effective colliding id
        const matchedVariant = [...effectiveAll].some((id) => id === parent);
        if (matchedVariant) transformedParents.push(parent);
        else {
          diag(diagnostics, `revision-missing-parent:${parent}`);
          transformedParents.push(parent);
        }
      }
    }
    const revision = { ...rawRev, revId: effId, parents: sortedUnique(transformedParents) } as T;
    if (!out.has(effId)) {
      out.set(effId, { revision, dirBookId: source.dirBookId, shardDeviceId: source.shardDeviceId });
    } else if (STRING_COMPARE(canonicalJson(revision), canonicalJson(out.get(effId)!.revision)) < 0) {
      out.set(effId, { revision, dirBookId: source.dirBookId, shardDeviceId: source.shardDeviceId });
    }
  }
  const revisions = [...out.keys()].sort(STRING_COMPARE).map((id) => out.get(id)!);
  const byId = new Map<string, T>();
  for (const item of revisions) byId.set(item.revision.revId, item.revision);
  return { revisions, byId };
}

/* ================= meta / editions ================= */

function pickStamp<T>(stamps: Array<FieldStamp<T> | undefined>, diagnostics: string[], field: string): FieldStamp<T> | undefined {
  const present = stamps.filter((s): s is FieldStamp<T> => Boolean(s));
  if (!present.length) return undefined;
  let best = present[0];
  let conflict = false;
  for (let i = 1; i < present.length; i++) {
    const cand = present[i];
    const c = compareVersion(cand, best);
    if (c > 0) best = cand;
    else if (c === 0) {
      if (canonicalJson(cand) !== canonicalJson(best)) {
        conflict = true;
        if (STRING_COMPARE(canonicalJson(cand), canonicalJson(best)) > 0) best = cand;
      }
    } else if (canonicalJson(cand) !== canonicalJson(best) && compareVersion(cand, best) === 0) {
      conflict = true;
    }
  }
  if (conflict || new Set(present.map((s) => canonicalJson(s))).size > 1) {
    // Only report when values differ; identical stamp on multiple devices is normal.
    const values = new Set(present.map((s) => canonicalJson(s.value)));
    if (values.size > 1) diag(diagnostics, `meta-${field}-conflict`);
  }
  return clone(best);
}

function mergeEditions(
  shards: DeviceBookShard[],
  diagnostics: string[],
  defaultHomeBookId: BookId,
): MergedEdition[] {
  const byHash = new Map<HashHex, Array<{ manifest: EditionManifest; homeBookId: BookId }>>();
  for (const shard of shards) {
    for (const raw of shard.editions ?? []) {
      if (!raw || typeof raw.fileHash !== "string" || !raw.fileHash) {
        diag(diagnostics, "edition-missing-file-hash");
        continue;
      }
      const list = byHash.get(raw.fileHash) ?? [];
      list.push({ manifest: raw, homeBookId: shard.bookId });
      byHash.set(raw.fileHash, list);
    }
  }
  const out: MergedEdition[] = [];
  for (const fileHash of [...byHash.keys()].sort(STRING_COMPARE)) {
    const candidates = byHash.get(fileHash)!;
    const sorted = [...candidates].sort((a, b) => STRING_COMPARE(canonicalJson(a.manifest), canonicalJson(b.manifest)));
    let winner = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const cand = sorted[i];
      const c = compareContentIdentity(cand.manifest.content, winner.manifest.content);
      if (c > 0) winner = cand;
      else if (c === 0 && STRING_COMPARE(canonicalJson(cand.manifest), canonicalJson(winner.manifest)) < 0) {
        winner = cand;
      }
    }
    const distinctContent = candidates.some((c) => compareContentIdentity(c.manifest.content, winner.manifest.content) !== 0);
    if (distinctContent) diag(diagnostics, `content-identity-conflict:${fileHash}`);
    const homeBookId = candidates
      .map((c) => c.homeBookId)
      .sort(STRING_COMPARE)[0] ?? defaultHomeBookId;
    const manifest = clone(winner.manifest);
    const content = isValidContentIdentity(manifest.content) ? clone(manifest.content) : {
      scheme: "epub-text-v1" as const,
      normalizerVersion: 1 as const,
      spineCount: 0, chapters: [], chapterSetDigest: "", textDigest: "",
      totalChars: 0, strong: false, computedAt: 0,
    };
    const merged: MergedEdition = {
      fileHash,
      size: Number(manifest.size) || 0,
      content,
      hints: clone(manifest.hints ?? {}),
      addedAt: Number(manifest.addedAt) || 0,
      addedBy: manifest.addedBy ?? "",
      homeBookId,
    };
    if (manifest.remote !== undefined) merged.remote = clone(manifest.remote);
    out.push(merged);
  }
  return out;
}

function compareEditionDesc(a: MergedEdition, b: MergedEdition): number {
  return -compareEditionPrimary(a, b);
}

function mergeMergedBook(
  bookId: BookId,
  shards: DeviceBookShard[],
  editions: MergedEdition[],
  diagnostics: string[],
  memberBookIds?: BookId[],
): MergedBook {
  const metaList = shards.map((s) => s.meta ?? {});
  const titleOverride = pickStamp(metaList.map((m) => m.titleOverride), diagnostics, "title");
  const authorOverride = pickStamp(metaList.map((m) => m.authorOverride), diagnostics, "author");
  const favStamp = pickStamp(metaList.map((m) => m.fav), diagnostics, "fav");
  const folderStamp = pickStamp(metaList.map((m) => m.folder), diagnostics, "folder");
  const deletedStamps = metaList.map((m) => m.deleted).filter((s): s is FieldStamp<boolean> => Boolean(s));
  let deletedStamp: FieldStamp<boolean> | undefined;
  for (const stamp of deletedStamps) {
    if (!deletedStamp) deletedStamp = stamp;
    else {
      const c = compareVersion(stamp, deletedStamp);
      if (c > 0) deletedStamp = stamp;
      else if (c === 0 && STRING_COMPARE(canonicalJson(stamp), canonicalJson(deletedStamp)) > 0) deletedStamp = stamp;
    }
  }
  // sticky delete diagnostics: any differing stamp/absence across members/shards
  const memberList = memberBookIds ?? [bookId];
  if (shards.length > 1 || memberList.length > 1) {
    const stampKeys = new Set<string>();
    for (const shard of shards) stampKeys.add(shard.meta?.deleted ? canonicalJson(shard.meta.deleted) : "none");
    if (memberList.length > 1) {
      for (const member of memberList) {
        const memberShards = shards.filter((s) => s.bookId === member);
        const memberStamp = memberShards
          .map((s) => s.meta?.deleted)
          .filter((s): s is FieldStamp<boolean> => Boolean(s))
          .sort((a, b) => compareVersion(a, b) || STRING_COMPARE(canonicalJson(a), canonicalJson(b)))
          .pop();
        stampKeys.add(memberStamp ? canonicalJson(memberStamp) : "none");
      }
    }
    if (stampKeys.size > 1) diag(diagnostics, "deleted-stamp-mismatch");
  }

  const sortedEditions = [...editions].sort(compareEditionDesc);
  const primary = sortedEditions[0];
  const baseTitle = primary?.hints?.title ?? "";
  const baseAuthor = primary?.hints?.author ?? "";
  const book: MergedBook = {
    bookId,
    baseTitle,
    baseAuthor,
    fav: favStamp ? Boolean(favStamp.value) : false,
    deleted: deletedStamp ? Boolean(deletedStamp.value) : false,
    editions: editions as EditionManifest[],
  };
  if (titleOverride) book.titleOverride = titleOverride;
  if (authorOverride) book.authorOverride = authorOverride;
  if (folderStamp && folderStamp.value !== null && folderStamp.value !== undefined) {
    book.folder = folderStamp.value as string;
  }
  if (deletedStamp) book.deletedHlc = clone(deletedStamp.hlc);
  return book;
}

/* ================= record entries & placement-only filtering ================= */

interface EntryBase {
  dirBookId: string;
  shardDeviceId: string;
  shardCanonical: string;
  id: string;
  anchor?: Anchor;
  revisions: any[];
  placements: Record<string, Placement>;
  aliases: string[];
}

export function filterPlacementOnly<T extends { id: string; anchor?: Anchor; revisions: any[]; placements?: Record<string, Placement>; aliases?: string[] }>(
  records: T[],
  dirBookId: string,
  diagnostics: string[],
  kind: "annotation" | "bookmark",
): T[] {
  const bases: T[] = [];
  const placementOnly: T[] = [];
  for (const record of records) {
    if (!record || typeof record.id !== "string") {
      diag(diagnostics, `${kind}-invalid-record`);
      continue;
    }
    const revs = Array.isArray(record.revisions) ? record.revisions : [];
    if (revs.length === 0) placementOnly.push(record);
    else bases.push(record);
  }
  const matchBase = (id: string): T | undefined => {
    const exact = bases.filter((b) => b.id === id);
    if (exact.length) return exact.sort((a, b) => STRING_COMPARE(canonicalJson(a), canonicalJson(b)))[0];
    const aliased = bases.filter((b) => (b.aliases ?? []).includes(id));
    if (aliased.length) return aliased.sort((a, b) => STRING_COMPARE(canonicalJson(a), canonicalJson(b)))[0];
    return undefined;
  };
  for (const po of placementOnly) {
    const base = matchBase(po.id);
    if (!base) {
      diag(diagnostics, `${kind}-placement-only-orphan:${dirBookId}:${po.id}`);
      continue;
    }
    if (po.placements) {
      base.placements = mergePlacementMap([base.placements, po.placements], diagnostics);
    }
    if (base.anchor === undefined && po.anchor !== undefined) base.anchor = clone(po.anchor);
  }
  return bases;
}

function collectEntries<T extends AuthoredAnnotationRecord | AuthoredBookmarkRecord>(
  shards: DeviceBookShard[],
  kind: "annotation" | "bookmark",
  diagnostics: string[],
): EntryBase[] {
  interface RawEntry {
    record: T;
    shardDeviceId: string;
    shardCanonical: string;
    dirBookId: BookId;
  }
  const byDir = new Map<BookId, RawEntry[]>();
  for (const shard of shards) {
    const records: Array<T> = ((kind === "annotation" ? shard.annotations : shard.bookmarks) ?? []) as Array<T>;
    for (const raw of records) {
      if (!raw || typeof raw.id !== "string") {
        diag(diagnostics, `${kind}-invalid-record`);
        continue;
      }
      const list = byDir.get(shard.bookId) ?? [];
      list.push({
        record: clone(raw),
        shardDeviceId: shard.deviceId,
        shardCanonical: canonicalJson(shard),
        dirBookId: shard.bookId,
      });
      byDir.set(shard.bookId, list);
    }
  }
  const entries: EntryBase[] = [];
  for (const [dirBookId, rawList] of [...byDir.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const bases: RawEntry[] = [];
    const placementOnly: RawEntry[] = [];
    for (const item of rawList) {
      const revs = Array.isArray((item.record as any).revisions) ? (item.record as any).revisions : [];
      if (revs.length === 0) placementOnly.push(item);
      else bases.push(item);
    }
    const sortedBases = bases.slice().sort((a, b) => STRING_COMPARE(canonicalJson(a.record), canonicalJson(b.record)));
    const findBase = (id: string): RawEntry | undefined =>
      sortedBases.find((b) => (b.record as any).id === id)
      ?? sortedBases.find((b) => ((b.record as any).aliases ?? []).includes(id));
    for (const po of placementOnly.sort((a, b) => STRING_COMPARE(canonicalJson(a.record), canonicalJson(b.record)))) {
      const base = findBase((po.record as any).id);
      if (!base) {
        diag(diagnostics, `${kind}-placement-only-orphan:${dirBookId}:${(po.record as any).id}`);
        continue;
      }
      const baseRecord: any = base.record;
      const poRecord: any = po.record;
      if (poRecord.placements) {
        baseRecord.placements = mergePlacementMap([baseRecord.placements, poRecord.placements], diagnostics);
      }
      if (baseRecord.anchor === undefined && poRecord.anchor !== undefined) {
        baseRecord.anchor = clone(poRecord.anchor);
      }
    }
    for (const item of bases) {
      const record: any = item.record;
      const revs = Array.isArray(record.revisions) ? record.revisions : [];
      if (!revs.length) continue;
      entries.push({
        dirBookId: item.dirBookId,
        shardDeviceId: item.shardDeviceId,
        shardCanonical: item.shardCanonical,
        id: record.id,
        anchor: record.anchor ? clone(record.anchor) : undefined,
        revisions: revs,
        placements: clone(record.placements ?? {}),
        aliases: Array.isArray(record.aliases) ? record.aliases.slice() : [],
      });
    }
  }
  return entries;
}

/* ================= grouping ================= */

class UnionFind {
  private parent: number[] = [];
  constructor(size: number) {
    for (let i = 0; i < size; i++) this.parent.push(i);
  }
  find(i: number): number {
    let root = i;
    while (this.parent[root] !== root) root = this.parent[root];
    while (this.parent[i] !== root) {
      const next = this.parent[i];
      this.parent[i] = root;
      i = next;
    }
    return root;
  }
  union(a: number, b: number): void {
    const ra = this.find(a), rb = this.find(b);
    if (ra === rb) return;
    if (ra < rb) this.parent[rb] = ra;
    else this.parent[ra] = rb;
  }
}

function groupEntries<T extends EntryBase>(
  entries: T[],
  kind: "annotation" | "bookmark",
  diagnostics: string[],
): Array<{ entries: T[]; mergedAnchor: Anchor; anchorsByEntry: Map<T, Anchor | undefined> }> {
  const sorted = [...entries].sort((a, b) => {
    const ka = [a.dirBookId, a.id, canonicalJson(a.anchor ?? null), a.shardCanonical].join("\u0001");
    const kb = [b.dirBookId, b.id, canonicalJson(b.anchor ?? null), b.shardCanonical].join("\u0001");
    return STRING_COMPARE(ka, kb);
  });
  const uf = new UnionFind(sorted.length);
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i], b = sorted[j];
      if (a.dirBookId !== b.dirBookId) continue;
      const sameId = a.id === b.id;
      const aliasOverlap = a.aliases.includes(b.id) || b.aliases.includes(a.id)
        || a.aliases.some((x) => b.aliases.includes(x));
      const sameSel = Boolean(a.anchor && b.anchor && sameSelection(a.anchor, b.anchor));
      if (sameId || aliasOverlap || sameSel) uf.union(i, j);
    }
  }
  const components = new Map<number, number[]>();
  for (let i = 0; i < sorted.length; i++) {
    const root = uf.find(i);
    const list = components.get(root) ?? [];
    list.push(i);
    components.set(root, list);
  }
  const result: Array<{ entries: T[]; mergedAnchor: Anchor; anchorsByEntry: Map<T, Anchor | undefined> }> = [];
  for (const indices of components.values()) {
    const members = indices.map((i) => sorted[i]);
    // Partition by anchor compatibility. Missing-anchor records attach to matching id class if present.
    const classes: Array<{ entries: T[]; anchors: Anchor[] }> = [];
    const withAnchor = members.filter((m) => m.anchor);
    const withoutAnchor = members.filter((m) => !m.anchor);
    const sortedWithAnchor = [...withAnchor].sort((a, b) => STRING_COMPARE(canonicalJson(a.anchor), canonicalJson(b.anchor)));
    for (const entry of sortedWithAnchor) {
      const anchor = entry.anchor!;
      let placed = false;
      for (const cls of classes) {
        if (cls.anchors.every((other) => anchorsCompatible(anchor, other))) {
          cls.entries.push(entry);
          cls.anchors.push(anchor);
          placed = true;
          break;
        }
      }
      if (!placed) classes.push({ entries: [entry], anchors: [anchor] });
    }
    for (const entry of withoutAnchor) {
      let cls = classes.find((c) => c.entries.some((e) => e.id === entry.id || e.aliases.includes(entry.id) || entry.aliases.includes(e.id)));
      if (!cls) {
        cls = { entries: [], anchors: [] };
        classes.push(cls);
      }
      cls.entries.push(entry);
    }
    if (classes.length > 1) {
      const ids = new Set<string>();
      for (const cls of classes) for (const e of cls.entries) ids.add(e.id);
      for (const id of sortedUnique(ids)) {
        const count = classes.filter((c) => c.entries.some((e) => e.id === id || e.aliases.includes(id))).length;
        if (count > 1) diag(diagnostics, `${kind}-split:${id}`);
      }
    }
    if (!classes.length) continue;
    for (const cls of classes) {
      const mergedAnchor = mergeSameSelectionAnchor(cls.entries.map((e) => e.anchor), diagnostics);
      const anchorsByEntry = new Map<T, Anchor | undefined>();
      for (const e of cls.entries) anchorsByEntry.set(e, e.anchor ? clone(e.anchor) : undefined);
      result.push({ entries: cls.entries, mergedAnchor, anchorsByEntry });
    }
  }
  // Deterministic group order
  result.sort((a, b) => {
    const ka = canonicalJson(a.mergedAnchor) + "|" + a.entries.map((e) => e.id).sort().join(",");
    const kb = canonicalJson(b.mergedAnchor) + "|" + b.entries.map((e) => e.id).sort().join(",");
    return STRING_COMPARE(ka, kb);
  });
  return result;
}

/* ================= annotation/bookmark merging ================= */

interface LogicalGroup {
  kind: "annotation" | "bookmark";
  initial: Array<{ entries: EntryBase[]; mergedAnchor: Anchor }>;
  reason: "same-selection" | "placed-key";
}

function successfulPlacementKeys(placements: Record<string, Placement>): Array<{ edition: string; placedKey: string }> {
  const out: Array<{ edition: string; placedKey: string }> = [];
  for (const [edition, placement] of Object.entries(placements ?? {})) {
    if (!placement) continue;
    if ((placement.status === "located" || placement.status === "relocated") && placement.placedKey) {
      out.push({ edition: placement.editionFileHash || edition, placedKey: placement.placedKey });
    }
  }
  return out;
}

function unifyByPlacedKey(initialGroups: Array<{ entries: EntryBase[]; mergedAnchor: Anchor }>): LogicalGroup[] {
  const n = initialGroups.length;
  const uf = new UnionFind(n);
  const keyToGroups = new Map<string, number[]>();
  initialGroups.forEach((group, index) => {
    const placements = mergePlacementMap(group.entries.map((e) => e.placements), []);
    const keys = new Set<string>();
    for (const { edition, placedKey } of successfulPlacementKeys(placements)) {
      keys.add(`${edition}\u0000${placedKey}`);
    }
    for (const key of keys) {
      const list = keyToGroups.get(key) ?? [];
      list.push(index);
      keyToGroups.set(key, list);
    }
  });
  for (const [, indices] of keyToGroups) {
    if (indices.length > 1) {
      for (let i = 1; i < indices.length; i++) uf.union(indices[0], indices[i]);
    }
  }
  const comps = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = uf.find(i);
    const list = comps.get(root) ?? [];
    list.push(i);
    comps.set(root, list);
  }
  const out: LogicalGroup[] = [];
  for (const indices of comps.values()) {
    const members = indices.map((i) => initialGroups[i]);
    out.push({
      kind: "annotation", // overridden by caller
      initial: members,
      reason: members.length > 1 ? "placed-key" : "same-selection",
    });
  }
  return out;
}

interface SourceRevision {
  revision: AnnotationRevision;
  dirBookId: BookId;
  shardDeviceId: string;
}

function allEntriesOf(group: LogicalGroup): EntryBase[] {
  const out: EntryBase[] = [];
  for (const init of group.initial) for (const e of init.entries) out.push(e);
  return out;
}

function earliestCreateRevisionHome(
  entries: EntryBase[],
  revisionsById: Map<string, AnnotationRevision>,
): BookId {
  const creates: Array<{ revision: AnnotationRevision; dirBookId: BookId }> = [];
  for (const entry of entries) {
    for (const raw of entry.revisions as AnnotationRevision[]) {
      if ((raw.op ?? "create") !== "create") continue;
      const normalized = normalizeRevision(raw);
      const effective = revisionsById.get(normalized.revId) ?? normalized;
      creates.push({ revision: effective, dirBookId: entry.dirBookId });
    }
  }
  const candidates = creates.length
    ? creates
    : entries.flatMap((entry) =>
      (entry.revisions as AnnotationRevision[]).map((raw) => ({
        revision: normalizeRevision(raw),
        dirBookId: entry.dirBookId,
      })));
  if (!candidates.length) {
    return entries.map((e) => e.dirBookId).sort(STRING_COMPARE)[0];
  }
  candidates.sort((a, b) =>
    compareClockTuple(
      { hlc: a.revision.hlc, deviceId: a.revision.deviceId, extra: `${a.dirBookId}\u0001${a.revision.revId}` },
      { hlc: b.revision.hlc, deviceId: b.revision.deviceId, extra: `${b.dirBookId}\u0001${b.revision.revId}` },
    ));
  return candidates[0].dirBookId;
}

function collectSourceAnchors(entries: EntryBase[]): Anchor[] {
  const map = new Map<string, Anchor>();
  for (const entry of entries) {
    if (!entry.anchor) continue;
    const cloned = clone(entry.anchor);
    map.set(canonicalJson(cloned), cloned);
  }
  return sortAnchors([...map.values()]);
}

interface BuiltAnnotation {
  annotation: Omit<Annotation, "id"> & { baseId: string };
  group: LogicalGroup;
  aliases: string[];
  originalIds: Set<string>;
}

function buildAnnotationGroup(
  group: LogicalGroup,
  mergedAnchor: Anchor,
  diagnostics: string[],
): BuiltAnnotation {
  const entries = allEntriesOf(group);
  const sourceRevisions: SourceRevision[] = [];
  for (const entry of entries) {
    for (const raw of entry.revisions as AnnotationRevision[]) {
      sourceRevisions.push({
        revision: normalizeRevision(raw),
        dirBookId: entry.dirBookId,
        shardDeviceId: entry.shardDeviceId,
      });
    }
  }
  const resolved = resolveRevisionSet<AnnotationRevision>(sourceRevisions, diagnostics);
  const revisions = resolved.revisions.map((r) => r.revision);
  const { heads, activeHeads, deleteHeads } = resolveAnnotationHeads(revisions);
  const effectiveById = resolved.byId;
  const homeBookId = earliestCreateRevisionHome(entries, effectiveById);

  // If fully deleted, caller filters; still compute anchor/id basic fields.
  const noteValues = new Set<string>();
  let hasEmptyNoteHead = false;
  for (const head of activeHeads) {
    const note = head.note && head.note.length > 0 ? head.note : undefined;
    if (note === undefined) hasEmptyNoteHead = true;
    else noteValues.add(note);
  }
  const noteDistinct = noteValues.size + (hasEmptyNoteHead ? 1 : 0);
  const conflictKinds: string[] = [];
  let conflict: AnnotationConflict | undefined;
  const sortedHeadIds = heads.map((h) => h.revId).sort(STRING_COMPARE);
  if (activeHeads.length > 0 && deleteHeads.length > 0) {
    conflictKinds.push("delete-vs-edit");
    conflict = {
      kind: "delete-vs-edit",
      heads: sortedHeadIds,
      deletionRevIds: deleteHeads.map((h) => h.revId).sort(STRING_COMPARE),
    };
    if (noteValues.size > 1) conflict.noteVersions = [...noteValues].sort(STRING_COMPARE);
  } else if (activeHeads.length > 0 && noteDistinct > 1) {
    conflictKinds.push("note-diverged");
    conflict = {
      kind: "note-diverged",
      heads: sortedHeadIds,
      noteVersions: [...noteValues].sort(STRING_COMPARE),
    };
  }

  const aliasesFromEntries = new Set<string>();
  for (const entry of entries) {
    aliasesFromEntries.add(entry.id);
    for (const alias of entry.aliases) aliasesFromEntries.add(alias);
  }

  // Determine base canonical id according to grouping reason.
  let baseId: string;
  if (group.reason === "placed-key") {
    const candidates = new Set<string>();
    for (const init of group.initial) {
      for (const entry of init.entries) {
        candidates.add(entry.id);
        for (const alias of entry.aliases) candidates.add(alias);
      }
    }
    baseId = [...candidates].sort(STRING_COMPARE)[0];
  } else if (isCompleteAnchor(mergedAnchor)) {
    baseId = buildAnnotationId(mergedAnchor);
  } else {
    baseId = [...aliasesFromEntries].sort(STRING_COMPARE)[0];
  }

  let primaryAnchor: Anchor;
  let originAnchors: Anchor[];
  if (group.reason === "placed-key") {
    const allAnchors = collectSourceAnchors(entries);
    originAnchors = allAnchors.length ? allAnchors : [clone(mergedAnchor)];
    primaryAnchor = originAnchors[0];
  } else {
    primaryAnchor = clone(mergedAnchor);
    originAnchors = [clone(mergedAnchor)];
  }
  const selectionKey = buildSelectionKey(primaryAnchor);

  // Created meta from earliest create revision.
  const createSources = revisions.filter((r) => r.op === "create");
  const chronological = (createSources.length ? createSources : revisions).slice().sort((a, b) =>
    compareClockTuple(
      { hlc: a.hlc, deviceId: a.deviceId, extra: a.revId },
      { hlc: b.hlc, deviceId: b.deviceId, extra: b.revId },
    ));
  const earliest = chronological[0];
  const createdAt = earliest ? (earliest.createdAt ?? earliest.updatedAt ?? 0) : 0;
  const createdBy = earliest?.deviceId ?? "";

  const placements = mergePlacementMap(entries.map((e) => e.placements), diagnostics);

  const annotation: Omit<Annotation, "id"> & { baseId: string } = {
    baseId,
    anchor: primaryAnchor,
    originAnchors,
    selectionKey,
    revisions,
    placements,
    homeBookId,
    createdAt,
    createdBy,
  };
  const aliases = sortedUnique([...aliasesFromEntries].filter((id) => id !== baseId));
  if (aliases.length) annotation.aliases = aliases;
  if (conflict) annotation.conflict = conflict;

  void conflictKinds;
  return { annotation, group, aliases, originalIds: aliasesFromEntries };
}

function buildBookmarkGroup(
  group: LogicalGroup,
  diagnostics: string[],
): {
  bookmark?: Omit<Bookmark, "id"> & { baseId: string };
  originalIds: Set<string>;
  deleted: boolean;
} {
  const entries = allEntriesOf(group);
  const rawSources: Array<{ revision: BookmarkRevision; dirBookId: string; shardDeviceId: string }> = [];
  for (const entry of entries) {
    for (const raw of entry.revisions as BookmarkRevision[]) {
      rawSources.push({
        revision: {
          revId: String(raw.revId ?? ""),
          deviceId: String(raw.deviceId ?? ""),
          hlc: normalizeHlc(raw.hlc),
          updatedAt: Number(raw.updatedAt) || 0,
          parents: Array.isArray(raw.parents) ? raw.parents.map(String) : [],
          op: raw.op ?? "create",
        },
        dirBookId: entry.dirBookId,
        shardDeviceId: entry.shardDeviceId,
      });
    }
  }
  const resolved = resolveRevisionSet<BookmarkRevision>(rawSources, diagnostics);
  const revisions = resolved.revisions.map((r) => r.revision);
  const sorted = [...revisions].sort((a, b) => STRING_COMPARE(a.revId, b.revId));
  const referenced = new Set<string>();
  for (const rev of sorted) for (const parent of rev.parents) referenced.add(parent);
  const heads = sorted
    .filter((rev) => !referenced.has(rev.revId))
    .sort((a, b) =>
      compareClockTuple(
        { hlc: a.hlc, deviceId: a.deviceId, extra: a.revId },
        { hlc: b.hlc, deviceId: b.deviceId, extra: b.revId },
      ));
  const activeHeads = heads.filter((h) => h.op !== "delete");
  const deleteHeads = heads.filter((h) => h.op === "delete");
  const originalIds = new Set<string>();
  for (const entry of entries) {
    originalIds.add(entry.id);
    for (const alias of entry.aliases) originalIds.add(alias);
  }
  if (!activeHeads.length) {
    return { originalIds, deleted: true };
  }

  // primary anchor / origin ordering for placed-key, merged anchor for same-selection
  const initAnchor = (() => {
    const raw = group.initial.map((g) => g.mergedAnchor);
    return raw[0];
  })();
  let primaryAnchor: Anchor;
  if (group.reason === "placed-key") {
    const anchors = collectSourceAnchors(entries);
    primaryAnchor = anchors.length ? anchors[0] : clone(initAnchor);
  } else {
    // same-selection merged anchor already computed
    primaryAnchor = clone(group.initial[0].mergedAnchor);
  }
  const bookmarkKey = buildBookmarkKey(primaryAnchor);
  let baseId: string;
  if (group.reason === "placed-key") {
    baseId = [...originalIds].sort(STRING_COMPARE)[0];
  } else if (isCompleteAnchor(primaryAnchor)) {
    baseId = buildBookmarkId(primaryAnchor);
  } else {
    baseId = [...originalIds].sort(STRING_COMPARE)[0];
  }
  const effectiveById = resolved.byId as Map<string, BookmarkRevision>;
  const creates = revisions.filter((r) => r.op === "create");
  const sortedCreates = (creates.length ? creates : revisions).slice().sort((a, b) =>
    compareClockTuple(
      { hlc: a.hlc, deviceId: a.deviceId, extra: a.revId },
      { hlc: b.hlc, deviceId: b.deviceId, extra: b.revId },
    ));
  const earliest = sortedCreates[0];
  const createdAt = earliest?.updatedAt ?? 0;
  const createdBy = earliest?.deviceId ?? "";
  const homeBookId = earliestCreateRevisionHome(entries, effectiveById as unknown as Map<string, AnnotationRevision>);
  const placements = mergePlacementMap(entries.map((e) => e.placements), diagnostics);
  const aliases = sortedUnique([...originalIds].filter((id) => id !== baseId));
  const bookmark: Omit<Bookmark, "id"> & { baseId: string } = {
    baseId,
    anchor: primaryAnchor,
    bookmarkKey,
    revisions,
    placements,
    homeBookId,
    createdAt,
    createdBy,
  };
  if (aliases.length) bookmark.aliases = aliases;
  if (deleteHeads.length) bookmark.deleteConflict = true;
  return { bookmark, originalIds, deleted: false };
}

function assignUniqueIds<T>(
  items: T[],
  baseIdOf: (item: T) => string,
  sortKeyOf: (item: T) => string,
  anchorOf: (item: T) => Anchor,
  label: string,
  diagnostics: string[],
): Map<T, string> {
  const ids = new Map<T, string>();
  const used = new Set<string>();
  const ordered = [...items].sort((a, b) =>
    STRING_COMPARE(baseIdOf(a), baseIdOf(b))
    || STRING_COMPARE(sortKeyOf(a), sortKeyOf(b))
    || STRING_COMPARE(canonicalJson(anchorOf(a)), canonicalJson(anchorOf(b))));
  for (const item of ordered) {
    const baseId = baseIdOf(item);
    let id = baseId;
    if (used.has(id)) {
      diag(diagnostics, `${label}-id-collision:${baseId}`);
      id = `${baseId}~${sortKeyOf(item).slice(0, 8)}`;
      if (used.has(id)) id = `${baseId}~${sha256HexSync(canonicalJson(anchorOf(item))).slice(0, 12)}`;
      let n = 2;
      while (used.has(id)) id = `${baseId}~${sortKeyOf(item).slice(0, 8)}~${n++}`;
    }
    used.add(id);
    ids.set(item, id);
  }
  return ids;
}

function collectAliasMap(
  metas: Array<{ id: string; baseId: string; originalIds: Set<string> }>,
): Record<string, string> {
  const map: Record<string, string> = {};
  const groups = new Map<string, string[]>();
  for (const meta of metas) {
    const keys = new Set<string>(meta.originalIds);
    if (meta.baseId !== meta.id) keys.add(meta.baseId);
    for (const key of keys) {
      const list = groups.get(key) ?? [];
      if (!list.includes(meta.id)) list.push(meta.id);
      groups.set(key, list);
    }
  }
  for (const [oldId, reps] of groups) {
    const sorted = sortedUnique(reps);
    const rep = sorted[0];
    if (sorted.length > 1 || oldId !== rep) map[oldId] = rep;
  }
  return map;
}

function buildAnnotationOutputs(
  initialGroups: Array<{ entries: EntryBase[]; mergedAnchor: Anchor }>,
  diagnostics: string[],
): { items: Array<{ annotation: Annotation; originalIds: Set<string>; baseId: string; group: LogicalGroup }>; aliasMap: Record<string, string> } {
  const logical = unifyByPlacedKey(initialGroups).map((g) => ({ ...g, kind: "annotation" as const }));
  const built: Array<{ annotation: Omit<Annotation, "id"> & { baseId: string }; originalIds: Set<string>; group: LogicalGroup }> = [];
  for (const group of logical) {
    const mergedAnchor = group.initial[0].mergedAnchor;
    const result = buildAnnotationGroup(group, mergedAnchor, diagnostics);
    const { activeHeads } = resolveAnnotationHeads(result.annotation.revisions);
    if (activeHeads.length === 0) continue;
    built.push({ annotation: result.annotation, originalIds: result.originalIds, group });
  }
  const idMap = assignUniqueIds(
    built,
    (b) => b.annotation.baseId,
    (b) => b.annotation.selectionKey,
    (b) => b.annotation.anchor,
    "annotation",
    diagnostics,
  );
  const items: Array<{ annotation: Annotation; originalIds: Set<string>; baseId: string; group: LogicalGroup }> = [];
  const metas: Array<{ id: string; baseId: string; originalIds: Set<string> }> = [];
  for (const b of built) {
    const id = idMap.get(b)!;
    const { baseId, ...rest } = b.annotation;
    const annotation: Annotation = { id, ...rest } as Annotation;
    const aliases = new Set<string>(annotation.aliases ?? []);
    for (const oldId of b.originalIds) aliases.add(oldId);
    if (baseId !== id) aliases.add(baseId);
    aliases.delete(id);
    if (aliases.size) annotation.aliases = sortedUnique(aliases);
    else delete annotation.aliases;
    items.push({ annotation, originalIds: b.originalIds, baseId, group: b.group });
    metas.push({ id, baseId, originalIds: b.originalIds });
  }
  const aliasMap = collectAliasMap(metas);
  items.sort((a, b) =>
    (a.annotation.createdAt - b.annotation.createdAt) || STRING_COMPARE(a.annotation.id, b.annotation.id));
  return { items, aliasMap: sortRecord(aliasMap) };
}

function buildBookmarkOutputs(
  initialGroups: Array<{ entries: EntryBase[]; mergedAnchor: Anchor }>,
  diagnostics: string[],
): { items: Bookmark[]; aliasMap: Record<string, string> } {
  const logical = unifyByPlacedKey(initialGroups);
  const built: Array<{ bookmark: Omit<Bookmark, "id"> & { baseId: string }; originalIds: Set<string> }> = [];
  for (const group of logical) {
    const result = buildBookmarkGroup(group, diagnostics);
    if (result.deleted || !result.bookmark) continue;
    built.push({ bookmark: result.bookmark, originalIds: result.originalIds });
  }
  const idMap = assignUniqueIds(
    built,
    (b) => b.bookmark.baseId,
    (b) => b.bookmark.bookmarkKey,
    (b) => b.bookmark.anchor,
    "bookmark",
    diagnostics,
  );
  const items: Bookmark[] = [];
  const metas: Array<{ id: string; baseId: string; originalIds: Set<string> }> = [];
  for (const b of built) {
    const id = idMap.get(b)!;
    const { baseId, ...rest } = b.bookmark;
    const bookmark: Bookmark = { id, ...rest } as Bookmark;
    const aliases = new Set<string>(bookmark.aliases ?? []);
    for (const oldId of b.originalIds) aliases.add(oldId);
    if (baseId !== id) aliases.add(baseId);
    aliases.delete(id);
    if (aliases.size) bookmark.aliases = sortedUnique(aliases);
    else delete bookmark.aliases;
    items.push(bookmark);
    metas.push({ id, baseId, originalIds: b.originalIds });
  }
  const aliasMap = collectAliasMap(metas);
  items.sort((a, b) => (a.createdAt - b.createdAt) || STRING_COMPARE(a.id, b.id));
  return { items, aliasMap: sortRecord(aliasMap) };
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(record).sort(STRING_COMPARE)) out[key] = record[key];
  return out;
}

/* ================= progress / links ================= */

export function mergeProgress(
  progressShards: DeviceProgressShard[],
  localDeviceId?: string,
  diagnostics: string[] = [],
  allowedBookIds?: Set<string>,
): ProgressState {
  const candidates = new Map<string, ProgressRecord[]>();
  for (const raw of progressShards ?? []) {
    const shard = normalizeProgressShard(raw);
    if (!shard) {
      diag(diagnostics, "progress-invalid-shard");
      continue;
    }
    if (!validateDeviceId(shard.deviceId)) {
      diag(diagnostics, `progress-invalid-device:${shard.deviceId}`);
      continue;
    }
    if (allowedBookIds && !allowedBookIds.has(shard.bookId)) continue;
    const p = clone(shard.progress);
    p.deviceId = shard.deviceId;
    p.hlc = normalizeHlc(p.hlc ?? shard.hlc);
    p.at = Number(p.at) || 0;
    p.updatedAt = Number(p.updatedAt) || 0;
    p.loc = p.loc ?? "";
    p.percent = Number.isFinite(Number(p.percent)) ? Number(p.percent) : 0;
    if (p.editionFileHash === undefined && (shard as any).editionFileHash) p.editionFileHash = (shard as any).editionFileHash;
    const list = candidates.get(shard.deviceId) ?? [];
    list.push(p);
    candidates.set(shard.deviceId, list);
  }
  const byDevice: Record<string, ProgressRecord> = {};
  for (const deviceId of [...candidates.keys()].sort(STRING_COMPARE)) {
    const list = candidates.get(deviceId)!;
    const distinct = new Map<string, ProgressRecord>();
    for (const p of list) distinct.set(canonicalJson(p), p);
    const sorted = [...distinct.values()].sort((a, b) =>
      compareClockTuple(
        { hlc: a.hlc, deviceId: a.deviceId, extra: canonicalJson(a) },
        { hlc: b.hlc, deviceId: b.deviceId, extra: canonicalJson(b) },
      ));
    const best = sorted[sorted.length - 1];
    byDevice[deviceId] = best;
    if (sorted.length > 1) diag(diagnostics, `progress-multi-candidates:${deviceId}`);
  }
  const all = Object.values(byDevice).sort((a, b) =>
    compareClockTuple(
      { hlc: a.hlc, deviceId: a.deviceId, extra: canonicalJson(a) },
      { hlc: b.hlc, deviceId: b.deviceId, extra: canonicalJson(b) },
    ));
  const state: ProgressState = { byDevice };
  if (all.length) state.latest = all[all.length - 1];
  if (localDeviceId && byDevice[localDeviceId]) state.local = byDevice[localDeviceId];
  return state;
}

function mergeLinks(
  links: ManualWorkLink[],
  diagnostics: string[],
): ManualWorkLink[] {
  const byId = new Map<string, ManualWorkLink>();
  for (const raw of links ?? []) {
    if (!raw || raw.kind !== "confirmed-same-work" || !raw.id || !raw.bookIdA || !raw.bookIdB) {
      diag(diagnostics, "invalid-work-link");
      continue;
    }
    const link = clone(raw);
    link.hlc = normalizeHlc(link.hlc);
    link.updatedAt = Number(link.updatedAt) || 0;
    const existing = byId.get(link.id);
    if (!existing) {
      byId.set(link.id, link);
      continue;
    }
    const c = compareVersion(link, existing);
    if (c > 0) byId.set(link.id, link);
    else if (c === 0 && STRING_COMPARE(canonicalJson(link), canonicalJson(existing)) > 0) byId.set(link.id, link);
    if (canonicalJson(link) !== canonicalJson(existing)) diag(diagnostics, `work-link-conflict:${link.id}`);
  }
  return [...byId.values()]
    .filter((l) => l.deleted !== true)
    .sort((a, b) => STRING_COMPARE(a.id, b.id));
}

/* ================= core merge ================= */

interface CoreInput {
  bookId: BookId;
  component?: BookComponent;
  shards: DeviceBookShard[];
  progressShards: DeviceProgressShard[];
  workLinks: ManualWorkLink[];
  localDeviceId: string;
  memberBookIds: BookId[];
}

interface CoreOutput {
  book: MergedBook;
  editions: MergedEdition[];
  annotations: Annotation[];
  bookmarks: Bookmark[];
  progress: ProgressState;
  workLinks: ManualWorkLink[];
  aliasMap: Record<string, string>;
  diagnostics: string[];
  componentDeleted: boolean;
}

function sortShards(shards: DeviceBookShard[]): DeviceBookShard[] {
  const map = new Map<string, DeviceBookShard>();
  for (const raw of shards) {
    const canonical = (() => { try { return canonicalJson(raw); } catch { return String(raw); } })();
    if (!map.has(canonical)) map.set(canonical, raw);
  }
  return [...map.values()].sort((a, b) =>
    STRING_COMPARE(a.deviceId ?? "", b.deviceId ?? "")
    || STRING_COMPARE(canonicalJson(a), canonicalJson(b))
    || STRING_COMPARE(a.bookId ?? "", b.bookId ?? ""));
}

function mergeCore(input: CoreInput): CoreOutput {
  const diagnostics: string[] = [];
  const memberSet = new Set(input.memberBookIds);
  const validShards: DeviceBookShard[] = [];
  for (const raw of input.shards ?? []) {
    if (!raw || typeof raw !== "object") {
      diag(diagnostics, "invalid-shard:not-object");
      continue;
    }
    if (typeof (raw as any).schemaVersion === "number" && (raw as any).schemaVersion > 2) {
      const tag = sha256HexSync(canonicalJson(raw)).slice(0, 8);
      diag(diagnostics, `unsupported-shard-schema:${(raw as any).schemaVersion}:${tag}`);
      continue;
    }
    const normalized = normalizeShard(raw);
    if (!normalized) {
      diag(diagnostics, "invalid-shard");
      continue;
    }
    if (!memberSet.has(normalized.bookId)) {
      diag(diagnostics, `shard-book-mismatch:${normalized.bookId}`);
      continue;
    }
    validShards.push(normalized);
  }
  const shards = sortShards(validShards);

  const editions = mergeEditions(shards, diagnostics, input.bookId);
  const book = mergeMergedBook(
    input.bookId,
    shards,
    editions,
    diagnostics,
    input.memberBookIds.length > 1 ? input.memberBookIds : undefined,
  );
  const allowedBooks = new Set(input.memberBookIds);

  // annotations
  const annEntries = collectEntries<AuthoredAnnotationRecord>(shards, "annotation", diagnostics);
  const annInitial = groupEntries(annEntries, "annotation", diagnostics);
  const annBuilt = buildAnnotationOutputs(annInitial, diagnostics);

  // bookmarks
  const bookmarkEntries = collectEntries<AuthoredBookmarkRecord>(shards, "bookmark", diagnostics);
  const bookmarkInitial = groupEntries(bookmarkEntries, "bookmark", diagnostics);
  const bookmarkBuilt = buildBookmarkOutputs(bookmarkInitial, diagnostics);

  const progress = mergeProgress(input.progressShards, input.localDeviceId, diagnostics, allowedBooks);
  const workLinks = mergeLinks(input.workLinks ?? [], diagnostics);

  const aliasMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(annBuilt.aliasMap)) aliasMap[k] = v;
  for (const [k, v] of Object.entries(bookmarkBuilt.aliasMap)) {
    if (!(k in aliasMap)) aliasMap[k] = v;
  }
  if (input.component) {
    for (const member of input.component.memberBookIds) {
      if (member !== input.component.canonicalBookId) aliasMap[member] = input.component.canonicalBookId;
    }
  } else if (input.bookId) {
    // single-book alias map intentionally omits self-mapping
  }

  return {
    book,
    editions,
    annotations: annBuilt.items.map((i) => i.annotation),
    bookmarks: bookmarkBuilt.items,
    progress,
    workLinks,
    aliasMap: sortRecord(aliasMap),
    diagnostics: sortedUnique(diagnostics),
    componentDeleted: book.deleted,
  };
}

export function mergeBook(input: MergeInput): MergeOutput {
  const out = mergeCore({
    bookId: input.bookId,
    shards: input.shards ?? [],
    progressShards: input.progressShards ?? [],
    workLinks: [],
    localDeviceId: input.localDeviceId,
    memberBookIds: [input.bookId],
  });
  const result: MergeOutput = {
    book: out.book,
    editions: out.editions,
    annotations: out.annotations,
    bookmarks: out.bookmarks,
    progress: out.progress,
    aliasMap: out.aliasMap,
    diagnostics: out.diagnostics,
  };
  return result;
}

export function mergeWorkGroup(input: WorkMergeInput): WorkMergeOutput {
  const component = input.component;
  const out = mergeCore({
    bookId: component.canonicalBookId,
    component,
    shards: input.shards ?? [],
    progressShards: input.progressShards ?? [],
    workLinks: input.workLinks ?? [],
    localDeviceId: input.localDeviceId,
    memberBookIds: component.memberBookIds,
  });
  const updatedComponent: BookComponent = { ...clone(component), deleted: out.componentDeleted };
  return {
    component: updatedComponent,
    book: out.book,
    editions: out.editions,
    annotations: out.annotations,
    bookmarks: out.bookmarks,
    progress: out.progress,
    workLinks: out.workLinks,
    aliasMap: out.aliasMap,
    diagnostics: out.diagnostics,
  };
}

export function buildAliasMap(output: Pick<MergeOutput, "annotations" | "bookmarks">): Record<string, string> {
  const map: Record<string, string> = {};
  for (const a of output.annotations) for (const alias of a.aliases ?? []) map[alias] = a.id;
  for (const b of output.bookmarks) for (const alias of b.aliases ?? []) map[alias] = b.id;
  return sortRecord(map);
}
