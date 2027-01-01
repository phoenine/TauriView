/**
 * Pure relocation logic for EPUB anchors (§4.2).
 * No DOM/platform APIs: callers provide normalized chapter text and a CFI factory.
 */
import type {
  Anchor, DeviceId, HashHex, HybridClock, Placement, RelocationFailureReason,
} from "./schema";
import { ANCHOR_CONTEXT_LIMIT, MIN_CHAPTER_CHARS } from "./schema";
import { buildPlacedKey, quoteFingerprint } from "./identity";
import { countCodePoints, normalizeForMatch, sliceCodePoints } from "./text";

export { buildPlacedKey } from "./identity";

export interface ChapterTextIndex {
  /** normalizeForMatch 后的整章文本（保留单空格） */
  searchText: string;
  codePointCount: number;
}

export interface RelocationCandidate {
  offset: number;
  occurrence: number;
  /** scalar length of the matched quote in the target chapter */
  charLength: number;
  before: string;
  after: string;
  positionMatch: boolean;
  contextMatch: "full" | "strong" | "weak" | "none";
}

export interface RelocationChapter {
  chapterIndex: number;
  chapterHash: HashHex;
  chapterHref?: string;
  chapterTitle?: string;
  index: ChapterTextIndex;
}

export type ContextMatch = RelocationCandidate["contextMatch"];

function quoteNormOf(anchor: Anchor): string {
  return anchor.quoteNorm || normalizeForMatch(anchor.quote ?? "");
}

function commonSuffixLength(a: string, b: string): number {
  const aa = Array.from(a), bb = Array.from(b);
  let n = 0;
  while (n < aa.length && n < bb.length && aa[aa.length - 1 - n] === bb[bb.length - 1 - n]) n++;
  return n;
}

function commonPrefixLength(a: string, b: string): number {
  const aa = Array.from(a), bb = Array.from(b);
  let n = 0;
  while (n < aa.length && n < bb.length && aa[n] === bb[n]) n++;
  return n;
}

export function anchorContextScore(
  anchor: Pick<Anchor, "contextBefore" | "contextAfter">,
  before: string,
  after: string,
): ContextMatch {
  const storedBefore = anchor.contextBefore ?? "";
  const storedAfter = anchor.contextAfter ?? "";
  const sides: Array<{ stored: string; actual: string; kind: "before" | "after" }> = [];
  if (storedBefore.length > 0) sides.push({ stored: storedBefore, actual: before, kind: "before" });
  if (storedAfter.length > 0) sides.push({ stored: storedAfter, actual: after, kind: "after" });
  if (!sides.length) return "none";
  const matchLen = (side: { stored: string; actual: string; kind: "before" | "after" }): number =>
    side.kind === "before" ? commonSuffixLength(side.actual, side.stored) : commonPrefixLength(side.actual, side.stored);
  const full = sides.every((side) => matchLen(side) >= countCodePoints(side.stored));
  if (full) return "full";
  const strongThresholds = sides.map((side) => Math.min(12, countCodePoints(side.stored)));
  const strong = sides.every((side, i) => matchLen(side) >= strongThresholds[i]);
  if (strong) return "strong";
  const weak = sides.some((side) => matchLen(side) >= Math.min(8, countCodePoints(side.stored)));
  if (weak) return "weak";
  return "none";
}

function findOccurrences(searchText: string, needleNorm: string): Array<{ offset: number; occurrence: number; charLength: number }> {
  const needle = Array.from(needleNorm);
  if (!needle.length) return [];
  const hay = Array.from(searchText);
  const out: Array<{ offset: number; occurrence: number; charLength: number }> = [];
  let occurrence = 0;
  for (let i = 0; i + needle.length <= hay.length; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) { ok = false; break; }
    }
    if (ok) {
      out.push({ offset: i, occurrence, charLength: needle.length });
      occurrence++;
      // overlapping matches are allowed (same as naive search)
    }
  }
  return out;
}

function candidateAt(
  anchor: Anchor,
  searchChars: string[],
  offset: number,
  occurrence: number,
  charLength: number,
): RelocationCandidate {
  const chars = searchChars;
  const before = chars.slice(Math.max(0, offset - ANCHOR_CONTEXT_LIMIT), offset).join("");
  const after = chars.slice(offset + charLength, offset + charLength + ANCHOR_CONTEXT_LIMIT).join("");
  const pm = anchor.position
    ? anchor.position.offset === offset
      && anchor.position.occurrence === occurrence
      && anchor.position.charLength === charLength
    : false;
  return {
    offset,
    occurrence,
    charLength,
    before,
    after,
    positionMatch: pm,
    contextMatch: anchorContextScore(anchor, before, after),
  };
}

export function findRelocationCandidates(
  anchor: Anchor,
  chapter: ChapterTextIndex,
): RelocationCandidate[] {
  const needleNorm = quoteNormOf(anchor);
  // P3-N5: empty quote point bookmarks never run full-text search on empty string.
  if (needleNorm === "") return [];
  const searchText = chapter.searchText ?? "";
  const hayChars = Array.from(searchText);
  const occurrences = findOccurrences(searchText, needleNorm);
  const out = occurrences.map((o) => candidateAt(anchor, hayChars, o.offset, o.occurrence, o.charLength));
  if (out.length === 0 && (anchor.contextBefore || anchor.contextAfter)) {
    // case-insensitive unique retry (§4.2 step 3)
    const noCaseNeedle = needleNorm.toLowerCase();
    const noCaseHay = searchText.toLowerCase();
    if (Array.from(noCaseHay).length === hayChars.length) {
      const retry = findOccurrences(noCaseHay, noCaseNeedle);
      const ci = retry.map((o) => candidateAt(anchor, hayChars, o.offset, o.occurrence, o.charLength));
      if (ci.length === 1) return ci;
    }
  }
  return out;
}

export function findRelocationCandidatesAcrossChapters(
  anchor: Anchor,
  chapters: Array<{ chapterIndex: number; chapterHash: HashHex; index: ChapterTextIndex }>,
): Array<RelocationCandidate & { chapterIndex: number; chapterHash: HashHex }> {
  const needleNorm = quoteNormOf(anchor);
  if (needleNorm === "") return [];
  const out: Array<RelocationCandidate & { chapterIndex: number; chapterHash: HashHex }> = [];
  for (const chapter of chapters) {
    for (const candidate of findRelocationCandidates(anchor, chapter.index)) {
      out.push({ ...candidate, chapterIndex: chapter.chapterIndex, chapterHash: chapter.chapterHash });
    }
  }
  return out;
}

export interface SameEditionCfiCheck {
  valid: boolean;
  spineIndex?: number;
  chapterHash?: HashHex;
  chapterHref?: string;
  chapterTitle?: string;
  percent?: number;
  cfi?: string;
  textMatches?: boolean;
}

export interface RelocationDecisionInput {
  anchor: Anchor;
  targetFileHash: HashHex;
  chapters: RelocationChapter[];
  /** true only when target edition belongs to the same work component / bookId */
  allowCrossChapter?: boolean;
  /** Optional DOM-validated result of the same-edition CFI fast path */
  sameEditionCfi?: SameEditionCfiCheck;
  /** Caller DOM adapter turns a target match into a CFI; return undefined on failure */
  makeCfi?: (match: {
    chapterIndex: number;
    chapterHash: HashHex;
    offset: number;
    charLength: number;
    chapter: RelocationChapter;
  }) => string | undefined;
  /** Optional percent computation */
  percentForMatch?: (chapterIndex: number, offset: number, charLength: number) => number | undefined;
  hlc: HybridClock;
  deviceId: DeviceId;
  updatedAt: number;
}

function parseCfiSpineIndex(cfi: string | undefined): number | undefined {
  if (!cfi) return undefined;
  const m = /^epubcfi\(\/(\d+)\/(\d+)/.exec(cfi);
  if (!m) return undefined;
  const idx = Math.floor(parseInt(m[2], 10) / 2 - 1);
  return Number.isFinite(idx) && idx >= 0 ? idx : undefined;
}

function positionKeyOf(position: { offset: number; occurrence: number; charLength: number }): string {
  return `${position.offset}:${position.occurrence}:${position.charLength}`;
}

function pendingPlacement(
  input: RelocationDecisionInput,
  reason: RelocationFailureReason,
): Placement {
  return {
    editionFileHash: input.targetFileHash,
    status: "pending",
    reason,
    hlc: input.hlc,
    deviceId: input.deviceId,
    updatedAt: input.updatedAt,
  };
}

function successPlacement(
  input: RelocationDecisionInput,
  params: {
    status: "located" | "relocated";
    method: NonNullable<Placement["method"]>;
    cfi: string;
    chapter: RelocationChapter;
    offset: number;
    occurrence: number;
    charLength: number;
    percent?: number;
  },
): Placement {
  const quoteHash = input.anchor.quoteHash || quoteFingerprint(input.anchor.quote ?? "").quoteHash;
  const placedKey = buildPlacedKey(
    input.targetFileHash,
    params.chapter.chapterHash,
    `${params.offset}:${params.occurrence}:${params.charLength}`,
    quoteHash,
  );
  const placement: Placement = {
    editionFileHash: input.targetFileHash,
    status: params.status,
    method: params.method,
    cfi: params.cfi,
    chapterIndex: params.chapter.chapterIndex,
    chapterHash: params.chapter.chapterHash,
    chapterHref: params.chapter.chapterHref,
    chapterTitle: params.chapter.chapterTitle,
    percent: params.percent ?? input.percentForMatch?.(params.chapter.chapterIndex, params.offset, params.charLength) ?? input.anchor.originPercent,
    placedKey,
    hlc: input.hlc,
    deviceId: input.deviceId,
    updatedAt: input.updatedAt,
  };
  return placement;
}

function chapterByHash(chapters: RelocationChapter[], hash: HashHex | undefined): RelocationChapter[] {
  if (!hash) return [];
  return chapters.filter((c) => c.chapterHash === hash);
}

function makeCfiOrFail(
  input: RelocationDecisionInput,
  chapter: RelocationChapter,
  offset: number,
  charLength: number,
): string | undefined {
  if (input.makeCfi) return input.makeCfi({ chapterIndex: chapter.chapterIndex, chapterHash: chapter.chapterHash, offset, charLength, chapter });
  return undefined;
}

function sameEditionFastPath(input: RelocationDecisionInput): Placement | { failed: true } {
  const { anchor, targetFileHash, chapters } = input;
  if (anchor.originFileHash !== targetFileHash || !anchor.originCfi) return { failed: true };
  const check = input.sameEditionCfi;
  let spineIndex: number | undefined;
  let chapter: RelocationChapter | undefined;
  if (check) {
    if (!check.valid || check.textMatches === false) return { failed: true };
    spineIndex = check.spineIndex ?? parseCfiSpineIndex(anchor.originCfi);
    chapter = chapters.find((c) => c.chapterIndex === spineIndex)
      ?? (check.chapterHash ? chapters.find((c) => c.chapterHash === check.chapterHash) : undefined);
  } else {
    spineIndex = parseCfiSpineIndex(anchor.originCfi);
    if (spineIndex === undefined) return { failed: true };
    chapter = chapters.find((c) => c.chapterIndex === spineIndex);
    if (!chapter) return { failed: true };
    if (anchor.chapterHash && chapter.chapterHash !== anchor.chapterHash) return { failed: true };
    const needle = quoteNormOf(anchor);
    if (needle !== "" && !chapter.index.searchText.includes(needle)) return { failed: true };
  }
  if (!chapter) {
    const chapterHash = check?.chapterHash ?? anchor.chapterHash ?? "";
    if (check?.chapterHash && spineIndex !== undefined) {
      chapter = {
        chapterIndex: spineIndex,
        chapterHash,
        chapterHref: check.chapterHref,
        chapterTitle: check.chapterTitle,
        index: { searchText: "", codePointCount: 0 },
      };
    } else {
      return { failed: true };
    }
  }
  const cfi = check?.cfi ?? anchor.originCfi;
  const placement: Placement = {
    editionFileHash: targetFileHash,
    status: "located",
    method: "exact-cfi",
    cfi,
    chapterIndex: spineIndex ?? chapter.chapterIndex,
    chapterHash: check?.chapterHash ?? chapter.chapterHash ?? anchor.chapterHash,
    chapterHref: check?.chapterHref ?? chapter.chapterHref,
    chapterTitle: check?.chapterTitle ?? chapter.chapterTitle,
    percent: check?.percent ?? anchor.originPercent,
    hlc: input.hlc,
    deviceId: input.deviceId,
    updatedAt: input.updatedAt,
  };
  if (anchor.position && anchor.chapterHash) {
    placement.placedKey = buildPlacedKey(
      targetFileHash,
      anchor.chapterHash,
      positionKeyOf(anchor.position),
      anchor.quoteHash,
    );
  }
  return placement;
}

function decideEmptyQuoteBookmark(input: RelocationDecisionInput): Placement {
  const { anchor, chapters, allowCrossChapter } = input;
  const matching = chapterByHash(chapters, anchor.chapterHash);
  const contextBefore = anchor.contextBefore ?? "";
  const contextAfter = anchor.contextAfter ?? "";

  // 2b.2 matching chapter hash + valid point position
  if (matching.length) {
    const positionValid = (chapter: RelocationChapter): boolean => {
      if (!anchor.position) return false;
      const len = chapter.index.codePointCount;
      return anchor.position.offset >= 0 && anchor.position.offset <= len;
    };
    // If only one matching chapter, accept by position; with duplicates require context to disambiguate
    const valid = matching.filter(positionValid);
    if (matching.length === 1 && valid.length === 1) {
      const chapter = matching[0];
      const pos = anchor.position!;
      const cfi = makeCfiOrFail(input, chapter, pos.offset, Math.max(0, pos.charLength ?? 0));
      if (cfi) {
        const before = sliceCodePoints(chapter.index.searchText, Math.max(0, pos.offset - ANCHOR_CONTEXT_LIMIT), pos.offset);
        const after = sliceCodePoints(chapter.index.searchText, pos.offset, Math.min(chapter.index.codePointCount, pos.offset + ANCHOR_CONTEXT_LIMIT));
        const cm = anchorContextScore(anchor, before, after);
        if ((contextBefore || contextAfter) && cm !== "full" && cm !== "strong") {
          return pendingPlacement(input, "ambiguous-context");
        }
        return successPlacement(input, {
          status: "relocated",
          method: cm === "full" || cm === "strong" ? "text-context" : "text-unique",
          cfi, chapter, offset: pos.offset, occurrence: pos.occurrence ?? 0,
          charLength: Math.max(0, pos.charLength ?? 0),
        });
      }
      return pendingPlacement(input, "invalid-cfi");
    }
    if (valid.length > 1) {
      // disambiguate duplicate chapter hashes via context match
      const scored = valid.map((chapter) => {
        const pos = anchor.position!;
        const before = sliceCodePoints(chapter.index.searchText, Math.max(0, pos.offset - ANCHOR_CONTEXT_LIMIT), pos.offset);
        const after = sliceCodePoints(chapter.index.searchText, pos.offset, Math.min(chapter.index.codePointCount, pos.offset + ANCHOR_CONTEXT_LIMIT));
        return { chapter, match: anchorContextScore(anchor, before, after) };
      });
      const best = scored.filter((s) => s.match === "full" || s.match === "strong");
      if (best.length === 1) {
        const pos = anchor.position!;
        const cfi = makeCfiOrFail(input, best[0].chapter, pos.offset, Math.max(0, pos.charLength ?? 0));
        if (!cfi) return pendingPlacement(input, "invalid-cfi");
        return successPlacement(input, {
          status: "relocated", method: "text-context", cfi, chapter: best[0].chapter,
          offset: pos.offset, occurrence: pos.occurrence ?? 0, charLength: Math.max(0, pos.charLength ?? 0),
        });
      }
      return pendingPlacement(input, "ambiguous-context");
    }
    if (!anchor.position) return pendingPlacement(input, "insufficient-anchor");
    return pendingPlacement(input, "insufficient-anchor");
  }

  // 2b.3 cross-chapter with both non-empty contexts only
  if (allowCrossChapter && contextBefore.length > 0 && contextAfter.length > 0) {
    const combined = contextBefore + contextAfter;
    const combinedChars = Array.from(contextBefore).length;
    const matches: Array<{ chapter: RelocationChapter; offset: number; before: string; after: string; contextMatch: ContextMatch }> = [];
    for (const chapter of chapters) {
      const occ = findOccurrences(chapter.index.searchText, combined);
      for (const o of occ) {
        const pointOffset = o.offset + combinedChars;
        const before = sliceCodePoints(chapter.index.searchText, Math.max(0, pointOffset - ANCHOR_CONTEXT_LIMIT), pointOffset);
        const after = sliceCodePoints(chapter.index.searchText, pointOffset, pointOffset + ANCHOR_CONTEXT_LIMIT);
        const cm = anchorContextScore(anchor, before, after);
        matches.push({ chapter, offset: pointOffset, before, after, contextMatch: cm });
      }
    }
    const strong = matches.filter((m) => m.contextMatch === "full" || m.contextMatch === "strong");
    if (strong.length === 1) {
      const m = strong[0];
      const cfi = makeCfiOrFail(input, m.chapter, m.offset, 0);
      if (!cfi) return pendingPlacement(input, "invalid-cfi");
      return successPlacement(input, {
        status: "relocated", method: "cross-chapter-text", cfi, chapter: m.chapter,
        offset: m.offset, occurrence: 0, charLength: 0,
      });
    }
    return pendingPlacement(input, "ambiguous-context");
  }

  if (!anchor.chapterHash && !(contextBefore && contextAfter) && !anchor.position) {
    return pendingPlacement(input, "insufficient-anchor");
  }
  if (!matching.length && anchor.chapterHash && !allowCrossChapter) return pendingPlacement(input, "chapter-missing");
  return pendingPlacement(input, "insufficient-anchor");
}

function selectChapterCandidates(
  anchor: Anchor,
  chapters: RelocationChapter[],
): Array<{ chapter: RelocationChapter; candidate: RelocationCandidate }> {
  const out: Array<{ chapter: RelocationChapter; candidate: RelocationCandidate }> = [];
  for (const chapter of chapters) {
    for (const candidate of findRelocationCandidates(anchor, chapter.index)) {
      out.push({ chapter, candidate });
    }
  }
  return out;
}

function decideTextQuote(input: RelocationDecisionInput): Placement {
  const { anchor, chapters, allowCrossChapter } = input;
  const matching = chapterByHash(chapters, anchor.chapterHash);
  const hasContext = Boolean((anchor.contextBefore && anchor.contextBefore.length > 0) || (anchor.contextAfter && anchor.contextAfter.length > 0));

  if (!matching.length) {
    if (anchor.chapterHash && !allowCrossChapter) return pendingPlacement(input, "chapter-missing");
    // Cross-chapter fallback (§4.2 step 2a)
    if (!chapters.length) return pendingPlacement(input, "chapter-unreadable");
    const withText = chapters.filter((c) => c.index.codePointCount > 0);
    if (!withText.length) return pendingPlacement(input, "chapter-unreadable");
    const significant = withText.filter((c) => c.index.codePointCount >= MIN_CHAPTER_CHARS);
    const pool = significant.length ? significant : withText;
    const all = selectChapterCandidates(anchor, pool);
    if (!all.length) return pendingPlacement(input, "text-not-found");
    if (!hasContext) {
      if (all.length !== 1) return pendingPlacement(input, "ambiguous-context");
      const hit = all[0];
      const cfi = makeCfiOrFail(input, hit.chapter, hit.candidate.offset, hit.candidate.charLength);
      if (!cfi) return pendingPlacement(input, "invalid-cfi");
      return successPlacement(input, {
        status: "relocated", method: "cross-chapter-text", cfi, chapter: hit.chapter,
        offset: hit.candidate.offset, occurrence: hit.candidate.occurrence, charLength: hit.candidate.charLength,
      });
    }
    const full = all.filter((x) => x.candidate.contextMatch === "full");
    if (full.length === 1) {
      const hit = full[0];
      const cfi = makeCfiOrFail(input, hit.chapter, hit.candidate.offset, hit.candidate.charLength);
      if (!cfi) return pendingPlacement(input, "invalid-cfi");
      return successPlacement(input, {
        status: "relocated", method: "cross-chapter-text", cfi, chapter: hit.chapter,
        offset: hit.candidate.offset, occurrence: hit.candidate.occurrence, charLength: hit.candidate.charLength,
      });
    }
    if (full.length > 1) return pendingPlacement(input, "ambiguous-context");
    const strong = all.filter((x) => x.candidate.contextMatch === "strong");
    if (strong.length === 1) {
      const hit = strong[0];
      const cfi = makeCfiOrFail(input, hit.chapter, hit.candidate.offset, hit.candidate.charLength);
      if (!cfi) return pendingPlacement(input, "invalid-cfi");
      return successPlacement(input, {
        status: "relocated", method: "cross-chapter-text", cfi, chapter: hit.chapter,
        offset: hit.candidate.offset, occurrence: hit.candidate.occurrence, charLength: hit.candidate.charLength,
      });
    }
    return pendingPlacement(input, "ambiguous-context");
  }

  // same chapter hash (one or multiple duplicate chapters)
  const readable = matching.filter((c) => c.index.codePointCount > 0);
  if (!readable.length) return pendingPlacement(input, "chapter-unreadable");
  let pool = readable;
  if (pool.length > 1 && anchor.chapterIndexHint !== undefined) {
    const hinted = pool.filter((c) => c.chapterIndex === anchor.chapterIndexHint);
    if (hinted.length === 1) pool = hinted;
  }
  const all = selectChapterCandidates(anchor, pool);
  if (!all.length) return pendingPlacement(input, "text-not-found");

  const positionMatches = all.filter((x) => x.candidate.positionMatch);
  if (positionMatches.length === 1) {
    const hit = positionMatches[0];
    const cm = hit.candidate.contextMatch;
    if (hasContext && cm !== "full" && cm !== "strong" && cm !== "weak") {
      // position matches but stored context conflicts: do not accept if context explicitly contradicts
      return pendingPlacement(input, "ambiguous-context");
    }
    const cfi = makeCfiOrFail(input, hit.chapter, hit.candidate.offset, hit.candidate.charLength);
    if (!cfi) return pendingPlacement(input, "invalid-cfi");
    return successPlacement(input, {
      status: "relocated",
      method: cm === "full" || cm === "strong" ? "text-context" : "text-unique",
      cfi, chapter: hit.chapter,
      offset: hit.candidate.offset, occurrence: hit.candidate.occurrence, charLength: hit.candidate.charLength,
    });
  }
  if (positionMatches.length > 1) return pendingPlacement(input, "ambiguous-occurrence");

  const full = all.filter((x) => x.candidate.contextMatch === "full");
  if (full.length === 1) {
    const hit = full[0];
    const cfi = makeCfiOrFail(input, hit.chapter, hit.candidate.offset, hit.candidate.charLength);
    if (!cfi) return pendingPlacement(input, "invalid-cfi");
    return successPlacement(input, {
      status: "relocated", method: "text-context", cfi, chapter: hit.chapter,
      offset: hit.candidate.offset, occurrence: hit.candidate.occurrence, charLength: hit.candidate.charLength,
    });
  }
  if (full.length > 1) return pendingPlacement(input, "ambiguous-context");

  const strong = all.filter((x) => x.candidate.contextMatch === "strong");
  if (strong.length === 1) {
    const hit = strong[0];
    const cfi = makeCfiOrFail(input, hit.chapter, hit.candidate.offset, hit.candidate.charLength);
    if (!cfi) return pendingPlacement(input, "invalid-cfi");
    return successPlacement(input, {
      status: "relocated", method: "text-context", cfi, chapter: hit.chapter,
      offset: hit.candidate.offset, occurrence: hit.candidate.occurrence, charLength: hit.candidate.charLength,
    });
  }
  if (strong.length > 1) return pendingPlacement(input, "ambiguous-context");

  if (all.length === 1 && !hasContext) {
    const hit = all[0];
    const cfi = makeCfiOrFail(input, hit.chapter, hit.candidate.offset, hit.candidate.charLength);
    if (!cfi) return pendingPlacement(input, "invalid-cfi");
    return successPlacement(input, {
      status: "relocated", method: "text-unique", cfi, chapter: hit.chapter,
      offset: hit.candidate.offset, occurrence: hit.candidate.occurrence, charLength: hit.candidate.charLength,
    });
  }
  if (all.length === 1 && hasContext) return pendingPlacement(input, "ambiguous-context");
  return pendingPlacement(input, "ambiguous-context");
}

export function decidePlacement(input: RelocationDecisionInput): Placement {
  const { anchor, chapters } = input;
  // Same-edition CFI fast path (1)
  const fast = sameEditionFastPath(input);
  if (!("failed" in fast)) return fast;
  const sameEditionCfiInvalid = Boolean(
    anchor.originFileHash === input.targetFileHash && anchor.originCfi
    && (input.sameEditionCfi?.valid === false || input.sameEditionCfi?.textMatches === false),
  );

  const quoteNorm = quoteNormOf(anchor);
  if (quoteNorm === "") {
    const placement = decideEmptyQuoteBookmark(input);
    if (sameEditionCfiInvalid && placement.status === "pending"
      && (placement.reason === "insufficient-anchor" || placement.reason === "text-not-found")) {
      placement.reason = "invalid-cfi";
    }
    return placement;
  }
  const placement = decideTextQuote(input);
  if (sameEditionCfiInvalid && placement.status === "pending"
    && (placement.reason === "insufficient-anchor" || placement.reason === "text-not-found")) {
    placement.reason = "invalid-cfi";
  }
  void chapters;
  return placement;
}

/** Convenience: build a chapter text index from a normalized chapter string. */
export function makeChapterTextIndex(normalizedText: string): ChapterTextIndex {
  return { searchText: normalizedText, codePointCount: countCodePoints(normalizedText) };
}
