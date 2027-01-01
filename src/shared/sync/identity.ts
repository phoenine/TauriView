import type {
  Anchor, BookComponent, BookId, ChapterFingerprint, ContentIdentity, DeviceBookShard,
  HashHex, ManualWorkLink,
} from "./schema";
import { compareVersion } from "./clock";
import { canonicalJson, countCodePoints, normalizeForChapterHash, normalizeForMatch, sha256HexSync } from "./text";

export interface IdentityMaterial {
  fileHash: HashHex;
  chapterSetDigest: HashHex;
  strong: boolean;
}

export const MIN_CHAPTER_CHARS = 40;
export const MIN_BOOK_CHARS = 200;

export function buildChapterSetDigest(chapters: ChapterFingerprint[]): string {
  const significant = chapters
    .filter((c) => c.charCount >= MIN_CHAPTER_CHARS)
    .map((c) => `${c.charCount}:${c.textHash}`)
    .sort();
  return sha256HexSync(`tv:chapter-set:v1\n${significant.join("\n")}`);
}

export function buildTextDigest(chapters: ChapterFingerprint[]): string {
  return sha256HexSync(`tv:text:v1\n${chapters.map((c) => `${c.index}:${c.charCount}:${c.textHash}`).join("\n")}`);
}

export function isStrongContent(content: Pick<ContentIdentity, "chapters" | "totalChars">): boolean {
  const significant = content.chapters.filter((c) => c.charCount >= MIN_CHAPTER_CHARS);
  const total = significant.reduce((sum, c) => sum + c.charCount, 0);
  return significant.length > 0 && total >= MIN_BOOK_CHARS;
}

export function isValidContentIdentity(content: ContentIdentity | undefined | null): content is ContentIdentity {
  if (!content || typeof content !== "object") return false;
  if (content.scheme !== "epub-text-v1") return false;
  if (!Array.isArray(content.chapters)) return false;
  if (typeof content.chapterSetDigest !== "string" || typeof content.textDigest !== "string") return false;
  return true;
}

export function bookIdFromMaterial(material: IdentityMaterial): BookId {
  const suffix = material.strong ? `text:${material.chapterSetDigest}` : `file:${material.fileHash}`;
  return `bk_${sha256HexSync(`tv:book-id:v1\n${suffix}`).slice(0, 32)}`;
}

export function bookIdFromIdentity(fileHash: HashHex, content: ContentIdentity): BookId {
  return bookIdFromMaterial({ fileHash, chapterSetDigest: content.chapterSetDigest, strong: content.strong });
}

export function positionKeyOfPosition(position: Anchor["position"]): string | undefined {
  if (!position) return undefined;
  return `${position.offset}:${position.occurrence}:${position.charLength}`;
}

export function selectionPositionKey(anchor: Anchor): string {
  const positioned = positionKeyOfPosition(anchor.position);
  if (positioned) return positioned;
  if (anchor.originFileHash && anchor.originCfi) return `legacy:${anchor.originFileHash}:${anchor.originCfi}`;
  return `unpositioned:${anchor.quoteHash ?? ""}`;
}

export function buildSelectionKey(anchor: Anchor): string {
  return sha256HexSync(
    `tv:selection:v1\n${[anchor.chapterHash ?? "unknown", anchor.quoteHash ?? "", selectionPositionKey(anchor)].join("\n")}`,
  );
}

export function buildAnnotationId(anchor: Anchor): string {
  return `ann_${buildSelectionKey(anchor).slice(0, 32)}`;
}

export function buildBookmarkKey(anchor: Anchor): string {
  return sha256HexSync(
    `tv:bookmark:v1\n${[anchor.chapterHash ?? "unknown", selectionPositionKey(anchor)].join("\n")}`,
  );
}

export function buildBookmarkId(anchor: Anchor): string {
  return `bm_${buildBookmarkKey(anchor).slice(0, 32)}`;
}

export function buildPlacedKey(
  editionFileHash: HashHex,
  chapterHash: HashHex | undefined,
  positionKey: string,
  quoteHash: HashHex | undefined,
): HashHex {
  return sha256HexSync(
    `tv:placed:v1\n${[editionFileHash, chapterHash ?? "", positionKey, quoteHash ?? ""].join("\n")}`,
  );
}

export function buildWorkLinkId(bookIdA: BookId, bookIdB: BookId): string {
  const sorted = [bookIdA, bookIdB].sort();
  return `wl_${sha256HexSync(sorted.join("\n")).slice(0, 32)}`;
}

export function anchorCompletenessScore(anchor: Anchor | undefined): number {
  if (!anchor) return 0;
  let score = 0;
  if (anchor.chapterHash) score += 2;
  if (anchor.quoteHash) score += 1;
  if (anchor.position) score += 2;
  if (anchor.contextBefore || anchor.contextAfter) score += 1;
  if (anchor.originFileHash && anchor.originCfi) score += 1;
  return score;
}

export function compareAnchorCompleteness(a: Anchor | undefined, b: Anchor | undefined): number {
  return anchorCompletenessScore(a) - anchorCompletenessScore(b);
}

function samePosition(a: Anchor["position"], b: Anchor["position"]): boolean {
  if (!a || !b) return false;
  return a.offset === b.offset && a.occurrence === b.occurrence && a.charLength === b.charLength;
}

/**
 * Same-selection rules (same-edition/same-book only). Cross-version placedKey
 * grouping is handled separately by mergeWorkGroup and never calls this for splitting.
 */
export function sameSelection(a: Anchor, b: Anchor): boolean {
  const aComplete = Boolean(a.chapterHash && a.quoteHash && a.position);
  const bComplete = Boolean(b.chapterHash && b.quoteHash && b.position);
  // Rule 0: complete anchors decide on their own; contradiction is never merged by legacy rules.
  if (aComplete && bComplete) {
    return a.chapterHash === b.chapterHash && a.quoteHash === b.quoteHash && samePosition(a.position, b.position);
  }
  if (a.chapterHash && b.chapterHash && a.quoteHash && b.quoteHash) {
    if (a.chapterHash !== b.chapterHash || a.quoteHash !== b.quoteHash) return false;
    if (a.position && b.position) return samePosition(a.position, b.position);
  }
  // Rule 3: same edition + same CFI + same quote.
  if (a.originFileHash && b.originFileHash && a.originCfi && b.originCfi && a.quoteHash && b.quoteHash) {
    if (a.originFileHash === b.originFileHash && a.originCfi === b.originCfi && a.quoteHash === b.quoteHash) return true;
  }
  // Rule 4: no position -> never merge from context alone.
  return false;
}

/** Positive when `a` is preferred over `b`; ignores computedAt. */
export function compareContentIdentity(a: ContentIdentity | undefined, b: ContentIdentity | undefined): number {
  const av = isValidContentIdentity(a);
  const bv = isValidContentIdentity(b);
  if (av && !bv) return 1;
  if (!av && bv) return -1;
  if (!av && !bv) return 0;
  const ac = a as ContentIdentity;
  const bc = b as ContentIdentity;
  if ((ac.normalizerVersion ?? 0) !== (bc.normalizerVersion ?? 0)) {
    return (ac.normalizerVersion ?? 0) - (bc.normalizerVersion ?? 0);
  }
  if (ac.chapters.length !== bc.chapters.length) return ac.chapters.length - bc.chapters.length;
  if (Boolean(ac.strong) !== Boolean(bc.strong)) return ac.strong ? 1 : -1;
  if (ac.chapterSetDigest !== bc.chapterSetDigest) {
    return ac.chapterSetDigest < bc.chapterSetDigest ? 1 : -1; // smaller digest wins
  }
  if (ac.textDigest !== bc.textDigest) {
    return ac.textDigest < bc.textDigest ? 1 : -1; // smaller digest wins
  }
  const ca = canonicalJson({ ...ac, computedAt: undefined });
  const cb = canonicalJson({ ...bc, computedAt: undefined });
  if (ca === cb) return 0;
  return ca < cb ? 1 : -1; // smaller canonical JSON wins
}

/** Alias matching §3.6 naming: positive when `a` is preferred. */
export const identityComparator = compareContentIdentity;

export function pickPreferredContent(
  a: ContentIdentity | undefined, b: ContentIdentity | undefined,
): ContentIdentity | undefined {
  return compareContentIdentity(a, b) >= 0 ? (isValidContentIdentity(a) ? a : isValidContentIdentity(b) ? b : a) : (isValidContentIdentity(b) ? b : a);
}

/**
 * Primary edition comparator: positive when `a` is preferred over `b`.
 * identityComparator first, then smaller fileHash; never addedAt/timestamps.
 */
export function compareEditionPrimary(
  a: { content: ContentIdentity; fileHash: HashHex },
  b: { content: ContentIdentity; fileHash: HashHex },
): number {
  const c = compareContentIdentity(a.content, b.content);
  if (c !== 0) return c;
  if (a.fileHash === b.fileHash) return 0;
  return a.fileHash < b.fileHash ? 1 : -1;
}

export function contentFromChapters(params: {
  chapters: ChapterFingerprint[];
  spineCount?: number;
  computedAt?: number;
}): ContentIdentity {
  const chapters = params.chapters;
  const totalChars = chapters.reduce((s, c) => s + c.charCount, 0);
  return {
    scheme: "epub-text-v1",
    normalizerVersion: 1,
    spineCount: params.spineCount ?? chapters.length,
    chapters,
    chapterSetDigest: buildChapterSetDigest(chapters),
    textDigest: buildTextDigest(chapters),
    totalChars,
    strong: isStrongContent({ chapters, totalChars }),
    computedAt: params.computedAt ?? 0,
  };
}

export function finalizeContentIdentity(
  chapters: ChapterFingerprint[],
  spineCount?: number,
  computedAt = 0,
): ContentIdentity {
  return contentFromChapters({ chapters, spineCount, computedAt });
}

export function anchorFromSelection(params: {
  text: string;
  chapterHash?: string;
  chapterIndexHint?: number;
  chapterHrefHint?: string;
  chapterTitle?: string;
  position?: Anchor["position"];
  contextBefore?: string;
  contextAfter?: string;
  originFileHash?: string;
  originCfi?: string;
  originPercent?: number;
  quoteHash?: string;
  contextBeforeKey?: string;
  contextAfterKey?: string;
}): Anchor {
  const quote = params.text.trim();
  const hash = params.quoteHash ?? sha256HexSync(`tv:quote:v1\n${normalizeForChapterHash(quote)}`);
  return {
    quote,
    quoteNorm: normalizeForMatch(quote),
    quoteHash: hash,
    chapterHash: params.chapterHash,
    chapterIndexHint: params.chapterIndexHint,
    chapterHrefHint: params.chapterHrefHint,
    chapterTitle: params.chapterTitle,
    position: params.position,
    contextBefore: params.contextBefore,
    contextAfter: params.contextAfter,
    contextBeforeKey: params.contextBeforeKey,
    contextAfterKey: params.contextAfterKey,
    originFileHash: params.originFileHash,
    originCfi: params.originCfi,
    originPercent: params.originPercent,
    normalizerVersion: 1,
  };
}

export function quoteFingerprint(text: string): { quoteNorm: string; normalizedHashText: string; quoteHash: string } {
  const quote = text.trim();
  const normalizedHashText = normalizeForChapterHash(quote);
  return {
    quoteNorm: normalizeForMatch(quote),
    normalizedHashText,
    quoteHash: sha256HexSync(`tv:quote:v1\n${normalizedHashText}`),
  };
}

export function codePointLength(value: string): number {
  return countCodePoints(value);
}

interface BookNode {
  bookId: BookId;
  fileHashes: Set<HashHex>;
  strongDigests: Set<HashHex>;
  deletedStamp?: { value: boolean; hlc: { wall: number; counter: number }; deviceId: string };
}

function collectBookNode(map: Map<BookId, BookNode>, shard: DeviceBookShard): BookNode {
  let node = map.get(shard.bookId);
  if (!node) {
    node = { bookId: shard.bookId, fileHashes: new Set(), strongDigests: new Set() };
    map.set(shard.bookId, node);
  }
  for (const edition of shard.editions ?? []) {
    if (edition.fileHash) node.fileHashes.add(edition.fileHash);
    if (edition.content?.strong && edition.content.chapterSetDigest) {
      node.strongDigests.add(edition.content.chapterSetDigest);
    }
  }
  const del = shard.meta?.deleted;
  if (del && (!node.deletedStamp || compareVersion(del, node.deletedStamp) > 0)) {
    node.deletedStamp = { value: del.value, hlc: del.hlc, deviceId: del.deviceId };
  }
  return node;
}

function nodeDeleted(nodes: BookNode[], members: string[]): boolean {
  let best: BookNode["deletedStamp"];
  for (const id of members) {
    const stamp = nodes.find((n) => n.bookId === id)?.deletedStamp;
    if (stamp && (!best || compareVersion(stamp, best) > 0)) best = stamp;
  }
  return best ? best.value : false;
}

class UnionFind {
  private parent = new Map<string, string>();
  add(id: string): void {
    if (!this.parent.has(id)) this.parent.set(id, id);
  }
  find(id: string): string {
    this.add(id);
    let root = id;
    while (this.parent.get(root) !== root) root = this.parent.get(root)!;
    let cur = id;
    while (this.parent.get(cur) !== root) {
      const next = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }
  union(a: string, b: string): void {
    const ra = this.find(a), rb = this.find(b);
    if (ra === rb) return;
    if (ra < rb) this.parent.set(rb, ra);
    else this.parent.set(ra, rb);
  }
}

function collectComponents(
  nodes: BookNode[],
  uf: UnionFind,
  reasons: Map<string, Set<string>>,
): BookComponent[] {
  const groups = new Map<string, string[]>();
  for (const node of nodes) {
    const root = uf.find(node.bookId);
    const list = groups.get(root) ?? [];
    list.push(node.bookId);
    groups.set(root, list);
  }
  const out: BookComponent[] = [];
  for (const members of groups.values()) {
    members.sort();
    const canonicalBookId = members[0];
    const aliasBookIds: Record<BookId, BookId> = {};
    for (const id of members) aliasBookIds[id] = canonicalBookId;
    const fileHashes = new Set<HashHex>();
    const reasonSet = new Set<string>();
    for (const id of members) {
      const node = nodes.find((n) => n.bookId === id)!;
      node.fileHashes.forEach((h) => fileHashes.add(h));
      reasons.get(id)?.forEach((v) => reasonSet.add(v));
    }
    out.push({
      canonicalBookId,
      memberBookIds: members,
      aliasBookIds,
      fileHashes: [...fileHashes].sort(),
      reasons: [...reasonSet]
        .filter((v): v is BookComponent["reasons"][number] =>
          v === "file-hash" || v === "text-digest" || v === "confirmed-link")
        .sort() as BookComponent["reasons"],
      deleted: nodeDeleted(nodes, members),
    });
  }
  out.sort((a, b) => (a.canonicalBookId < b.canonicalBookId ? -1 : a.canonicalBookId > b.canonicalBookId ? 1 : 0));
  return out;
}

/**
 * Two-phase deterministic component resolution:
 * 1) hard fileHash + confirmed links, compute sticky deleted per provisional component;
 * 2) digest edges only between components with the same deleted state.
 */
export function resolveBookComponents(shards: DeviceBookShard[], workLinks: ManualWorkLink[]): BookComponent[] {
  const nodesMap = new Map<BookId, BookNode>();
  for (const shard of shards) collectBookNode(nodesMap, shard);
  const nodes = [...nodesMap.values()].sort((a, b) => a.bookId.localeCompare(b.bookId));
  const uf = new UnionFind();
  const reasons = new Map<string, Set<string>>();
  const addReason = (id: string, reason: string) => {
    const set = reasons.get(id) ?? new Set<string>();
    set.add(reason);
    reasons.set(id, set);
  };
  for (const n of nodes) uf.add(n.bookId);

  const byFileHash = new Map<HashHex, string[]>();
  for (const n of nodes) for (const h of n.fileHashes) {
    const list = byFileHash.get(h) ?? [];
    list.push(n.bookId);
    byFileHash.set(h, list);
  }
  for (const ids of byFileHash.values()) {
    ids.sort();
    if (ids.length > 1) ids.forEach((id) => addReason(id, "file-hash"));
    for (let i = 1; i < ids.length; i++) {
      uf.union(ids[0], ids[i]);
    }
  }
  const links = [...workLinks].filter((l) => !l.deleted).sort((a, b) => a.id.localeCompare(b.id));
  for (const link of links) {
    uf.union(link.bookIdA, link.bookIdB);
    addReason(link.bookIdA, "confirmed-link");
    addReason(link.bookIdB, "confirmed-link");
  }

  // Evaluate provisional components before applying text-digest edges.
  const provisional = collectComponents(nodes, uf, reasons);

  const byDigest = new Map<HashHex, string[]>();
  for (const n of nodes) for (const digest of n.strongDigests) {
    const list = byDigest.get(digest) ?? [];
    list.push(n.bookId);
    byDigest.set(digest, list);
  }
  for (const ids of byDigest.values()) {
    const sorted = [...new Set(ids)].sort();
    const groups = new Map<string, string[]>();
    for (const id of sorted) {
      const comp = provisional.find((c) => c.memberBookIds.includes(id));
      if (!comp) continue;
      const key = comp.deleted ? "d" : "a";
      const list = groups.get(key) ?? [];
      list.push(comp.canonicalBookId);
      groups.set(key, list);
    }
    for (const roots of groups.values()) {
      if (roots.length > 1) roots.forEach((id) => addReason(id, "text-digest"));
      for (let i = 1; i < roots.length; i++) {
        uf.union(roots[0], roots[i]);
      }
    }
  }
  return collectComponents(nodes, uf, reasons);
}
