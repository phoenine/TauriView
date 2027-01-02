/**
 * DOM adapter for chapter text normalization, selection anchor capture and CFI conversion.
 * Shared reader layer; no platform detection or persistence.
 */
import { EpubCFI } from "epubjs";
import type { Anchor, HashHex } from "../sync/schema";
import { ANCHOR_CONTEXT_LIMIT } from "../sync/schema";
import {
  buildPlacedKey, quoteFingerprint,
} from "../sync/identity";
import {
  countCodePoints, normalizeForMatch, sha256HexSync, sliceCodePoints,
} from "../sync/text";

const SKIP_TAGS = new Set(["head", "script", "style", "noscript", "template", "nav", "rt", "rp"]);
const BLOCK_TAGS = new Set([
  "p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre",
  "td", "th", "tr", "section", "article", "header", "footer", "aside", "figure",
  "figcaption", "dt", "dd", "br",
]);

interface CharSource {
  node: Text | null;
  startOffset: number;
  endOffset: number;
}

export class TextBoundaryMap {
  normalized = "";
  chars: string[] = [];
  sources: CharSource[] = [];

  offsetForDomPoint(node: Node | null, offset: number): number {
    if (!node) return 0;
    if (node.nodeType === 3) {
      const text = node as Text;
      let first = -1;
      let last = -1;
      let answer = -1;
      for (let i = 0; i < this.sources.length; i++) {
        const src = this.sources[i];
        if (src.node !== text) continue;
        if (first < 0) first = i;
        last = i;
        if (answer < 0 && src.startOffset >= offset) answer = i;
      }
      if (first < 0) return 0; // invisible/empty node
      if (answer >= 0) return answer;
      if (offset <= 0) return first;
      // end of node or inside last normalized char expansion
      void last;
      return last + 1;
    }
    if (node.nodeType === 1) {
      const el = node as Element;
      const children = el.childNodes;
      const target = children[Math.min(offset, children.length)];
      // find first visible normalized char at/after child boundary
      let seenNode: Node | null = null;
      if (target) {
        for (const src of this.sources) {
          if (!src.node) continue;
          if (containsNode(target, src.node)) return this.sources.indexOf(src);
        }
        seenNode = target.previousSibling;
      } else {
        seenNode = children[children.length - 1] ?? null;
      }
      if (seenNode) {
        for (let i = this.sources.length - 1; i >= 0; i--) {
          const src = this.sources[i];
          if (src.node && (src.node === seenNode || containsNode(seenNode, src.node))) return i + 1;
        }
      }
      return offset > 0 ? this.sources.length : 0;
    }
    return 0;
  }

  rangeForSpan(start: number, charLength: number): Range | undefined {
    if (start < 0 || start > this.sources.length) return undefined;
    const doc = this.sources.find((s) => s.node)?.node?.ownerDocument;
    if (!doc) return undefined;
    const range = doc.createRange();
    if (charLength <= 0) {
      const boundary = this.boundaryForPoint(start);
      if (!boundary) return undefined;
      range.setStart(boundary.node, boundary.offset);
      range.setEnd(boundary.node, boundary.offset);
      return range;
    }
    const endIndex = start + charLength - 1;
    if (endIndex >= this.sources.length) return undefined;
    const startSource = this.nearestSource(start, 1);
    const endSource = this.nearestSource(endIndex, -1);
    if (!startSource || !endSource) return undefined;
    range.setStart(startSource.node!, startSource.startOffset);
    range.setEnd(endSource.node!, endSource.endOffset);
    return range;
  }

  private nearestSource(index: number, dir: 1 | -1): CharSource | undefined {
    if (this.sources[index]?.node) return this.sources[index];
    for (let i = index + dir; i >= 0 && i < this.sources.length; i += dir) {
      if (this.sources[i].node) return this.sources[i];
    }
    for (let i = index - dir; i >= 0 && i < this.sources.length; i -= dir) {
      if (this.sources[i].node) return this.sources[i];
    }
    return undefined;
  }

  private boundaryForPoint(index: number): { node: Node; offset: number } | undefined {
    if (index < this.sources.length && this.sources[index]?.node) {
      return { node: this.sources[index].node!, offset: this.sources[index].startOffset };
    }
    for (let i = index - 1; i >= 0; i--) {
      if (this.sources[i]?.node) return { node: this.sources[i].node!, offset: this.sources[i].endOffset };
    }
    for (let i = index; i < this.sources.length; i++) {
      if (this.sources[i]?.node) return { node: this.sources[i].node!, offset: this.sources[i].startOffset };
    }
    return undefined;
  }
}

function containsNode(container: Node, node: Node): boolean {
  try {
    return container === node || container.contains(node);
  } catch {
    return false;
  }
}

function localTag(el: Element): string {
  const name = (el as any).localName ?? el.tagName ?? "";
  return String(name).toLowerCase();
}

function isHiddenElement(el: Element): boolean {
  try {
    if (el.hasAttribute("hidden")) return true;
    if ((el.getAttribute("aria-hidden") ?? "").trim().toLowerCase() === "true") return true;
    const style = (el.getAttribute("style") ?? "").toLowerCase().replace(/\s+/g, "");
    if (style.includes("display:none")) return true;
  } catch { /* ignore */ }
  return false;
}

interface Segment {
  node: Text | null;
  text: string;
}

function collectSegments(root: Node, segments: Segment[]): void {
  const children = root.childNodes ?? [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.nodeType === 3) {
      const text = (child as Text).data ?? child.textContent ?? "";
      if (text.length) segments.push({ node: child as Text, text });
    } else if (child.nodeType === 1) {
      const el = child as Element;
      const tag = localTag(el);
      if (SKIP_TAGS.has(tag) || isHiddenElement(el)) continue;
      const block = BLOCK_TAGS.has(tag);
      if (block) segments.push({ node: null, text: " " });
      if (tag !== "br") collectSegments(el, segments);
      if (block) segments.push({ node: null, text: " " });
    }
  }
}

function buildNormalizedMap(doc: Document): TextBoundaryMap {
  const root = doc.body ?? doc.documentElement;
  const segments: Segment[] = [];
  if (root) collectSegments(root, segments);
  const map = new TextBoundaryMap();
  const out: string[] = [];
  const sources: CharSource[] = [];
  let pendingSpace = false;
  let pendingSource: CharSource | null = null;

  const appendChar = (ch: string, source: CharSource) => {
    if (pendingSpace && out.length > 0) {
      out.push(" ");
      sources.push(pendingSource ?? source);
    }
    pendingSpace = false;
    pendingSource = null;
    out.push(ch);
    sources.push(source);
  };

  for (const seg of segments) {
    if (!seg.node) {
      // separator
      if (out.length > 0) {
        pendingSpace = true;
        pendingSource = pendingSpace && pendingSource ? pendingSource : { node: null, startOffset: 0, endOffset: 0 };
      }
      continue;
    }
    const text = seg.text;
    const originalChars: Array<{ ch: string; start: number; end: number }> = [];
    for (let i = 0; i < text.length;) {
      const cp = text.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      originalChars.push({ ch, start: i, end: i + ch.length });
      i += ch.length;
    }
    const normalizedFull = Array.from(text.normalize("NFKC"));
    const originalIndexForNorm = (idx: number): number => {
      if (originalChars.length === normalizedFull.length) return idx;
      if (!originalChars.length) return 0;
      return Math.min(originalChars.length - 1, Math.floor((idx * originalChars.length) / Math.max(1, normalizedFull.length)));
    };
    for (let ni = 0; ni < normalizedFull.length; ni++) {
      const ch = normalizedFull[ni];
      const orig = originalChars[originalIndexForNorm(ni)];
      const source: CharSource = {
        node: seg.node,
        startOffset: orig?.start ?? 0,
        endOffset: orig?.end ?? 0,
      };
      if (/^\p{Cf}$/u.test(ch)) continue;
      if (/^\s$/u.test(ch)) {
        if (out.length > 0) {
          pendingSpace = true;
          pendingSource = pendingSource ?? source;
        }
        continue;
      }
      if (/^\p{Cc}$/u.test(ch)) continue;
      appendChar(ch, source);
    }
  }
  map.chars = out;
  map.sources = sources;
  map.normalized = out.join("");
  return map;
}

export interface BuiltChapterTextIndex {
  normalized: string;
  searchText: string;
  codePointCount: number;
  map: TextBoundaryMap;
}

export function buildChapterTextIndex(doc: Document): BuiltChapterTextIndex {
  const map = buildNormalizedMap(doc);
  return {
    normalized: map.normalized,
    searchText: map.normalized,
    codePointCount: map.sources.length,
    map,
  };
}

export function rangeToCfi(range: Range, section: { cfiBase?: string } | string): string | undefined {
  try {
    const base = typeof section === "string" ? section : section.cfiBase;
    if (!base) return undefined;
    return new EpubCFI(range, base).toString();
  } catch {
    return undefined;
  }
}

function contextKeyOf(context: string): HashHex {
  return sha256HexSync(`tv:context:v1\n${normalizeForMatch(context).replace(/\s+/gu, "")}`);
}

export interface CaptureAnchorParams {
  doc: Document;
  range: Range;
  fileHash: HashHex;
  chapterHash?: HashHex;
  chapterIndex?: number;
  chapterHref?: string;
  chapterTitle?: string;
  cfi?: string;
  percent?: number;
  index?: BuiltChapterTextIndex;
}

export function captureAnchorFromRange(params: CaptureAnchorParams): Anchor | undefined {
  const { doc, range, fileHash } = params;
  const index = params.index ?? buildChapterTextIndex(doc);
  const map = index.map;
  const spanStart = map.offsetForDomPoint(range.startContainer, range.startOffset);
  const spanEnd = map.offsetForDomPoint(range.endContainer, range.endOffset);
  // 使用与章节索引相同的规范化文本切出选区，避免相邻块级元素之间缺失的空白造成锚点无法落位。
  const mappedChars = map.chars.slice(spanStart, spanEnd);
  let first = 0;
  let last = mappedChars.length;
  while (first < last && /^\s$/u.test(mappedChars[first])) first++;
  while (last > first && /^\s$/u.test(mappedChars[last - 1])) last--;
  const normalizedQuote = mappedChars.slice(first, last).join("");
  const fp = quoteFingerprint(normalizedQuote);
  if (!fp.quoteNorm) return undefined;
  const quote = normalizedQuote;
  const mappedStart = spanStart + first;
  const needleChars = Array.from(fp.quoteNorm);
  const normalizedChars = map.chars;
  const occurrences: number[] = [];
  for (let i = 0; i + needleChars.length <= normalizedChars.length; i++) {
    let ok = true;
    for (let j = 0; j < needleChars.length; j++) {
      if (normalizedChars[i + j] !== needleChars[j]) { ok = false; break; }
    }
    if (ok) occurrences.push(i);
  }
  if (!occurrences.length) return undefined;
  const mappedMatches = normalizedQuote === fp.quoteNorm && occurrences.includes(mappedStart);
  const occurrenceOf = (off: number): number => occurrences.filter((o) => o < off).length;
  let offset: number | undefined;
  if (mappedMatches) {
    offset = mappedStart;
  } else {
    // pick occurrence closest to mapped start
    let best: number | undefined;
    let bestDist = Infinity;
    for (const o of occurrences) {
      const d = Math.abs(o - mappedStart);
      if (d < bestDist) { bestDist = d; best = o; }
    }
    offset = best;
  }
  if (offset === undefined) return undefined;
  const occurrence = occurrenceOf(offset);
  const charLength = countCodePoints(fp.quoteNorm);
  const before = sliceCodePoints(index.normalized, Math.max(0, offset - ANCHOR_CONTEXT_LIMIT), offset);
  const after = sliceCodePoints(index.normalized, offset + charLength, offset + charLength + ANCHOR_CONTEXT_LIMIT);
  const anchor: Anchor = {
    quote,
    quoteNorm: fp.quoteNorm,
    quoteHash: fp.quoteHash,
    chapterHash: params.chapterHash,
    chapterIndexHint: params.chapterIndex,
    chapterHrefHint: params.chapterHref,
    chapterTitle: params.chapterTitle,
    position: { offset, occurrence, charLength },
    contextBefore: before || undefined,
    contextAfter: after || undefined,
    contextBeforeKey: before ? contextKeyOf(before) : undefined,
    contextAfterKey: after ? contextKeyOf(after) : undefined,
    originFileHash: fileHash,
    originCfi: params.cfi,
    originPercent: params.percent,
    normalizerVersion: 1,
  };
  for (const key of Object.keys(anchor)) {
    if ((anchor as any)[key] === undefined) delete (anchor as any)[key];
  }
  return anchor;
}

export function anchorToCfi(
  doc: Document,
  start: number,
  charLength: number,
  cfiBase: string,
  index?: BuiltChapterTextIndex,
): string | undefined {
  const built = index ?? buildChapterTextIndex(doc);
  const range = built.map.rangeForSpan(start, charLength);
  if (!range) return undefined;
  if (charLength > 0 && range.collapsed) return undefined;
  return rangeToCfi(range, cfiBase);
}

export interface EnrichLegacyAnchorParams {
  anchor: Anchor;
  range?: Range | null;
  doc?: Document;
  chapterHash?: HashHex;
  chapterHref?: string;
  chapterTitle?: string;
  chapterIndex?: number;
  cfi?: string;
  percent?: number;
}

/**
 * Fill missing position/context fields of a legacy anchor without overwriting existing different values.
 */
export function enrichLegacyAnchor(params: EnrichLegacyAnchorParams): Anchor | undefined {
  const { anchor, range, doc } = params;
  const hasPosition = Boolean(anchor.position);
  const hasContext = Boolean(anchor.contextBefore || anchor.contextAfter);
  if (hasPosition && hasContext) return { ...anchor };
  if (!range || !doc) return undefined;
  let map: TextBoundaryMap;
  try {
    map = buildChapterTextIndex(doc).map;
  } catch {
    return undefined;
  }
  const quoteNorm = anchor.quoteNorm || normalizeForMatch(anchor.quote ?? "");
  const start = map.offsetForDomPoint(range.startContainer, range.startOffset);
  const charLength = countCodePoints(quoteNorm);
  const slice = map.chars.slice(start, start + charLength).join("");
  if (quoteNorm && slice !== quoteNorm) return undefined;
  const result: Anchor = { ...anchor };
  if (!result.chapterHash && params.chapterHash) result.chapterHash = params.chapterHash;
  if (result.chapterHrefHint === undefined && params.chapterHref) result.chapterHrefHint = params.chapterHref;
  if (result.chapterTitle === undefined && params.chapterTitle) result.chapterTitle = params.chapterTitle;
  if (result.chapterIndexHint === undefined && params.chapterIndex !== undefined) result.chapterIndexHint = params.chapterIndex;
  if (!result.originCfi && (params.cfi ?? anchor.originCfi)) result.originCfi = params.cfi ?? anchor.originCfi;
  if (!result.position) {
    const beforeChars = map.chars.slice(0, start);
    const needle = Array.from(quoteNorm);
    let occurrence = 0;
    for (let i = 0; i + needle.length <= beforeChars.length; i++) {
      let ok = true;
      for (let j = 0; j < needle.length; j++) if (beforeChars[i + j] !== needle[j]) { ok = false; break; }
      if (ok) occurrence++;
    }
    result.position = { offset: start, occurrence, charLength };
  }
  if (!hasContext) {
    const before = sliceCodePoints(map.normalized, Math.max(0, start - ANCHOR_CONTEXT_LIMIT), start);
    const after = sliceCodePoints(map.normalized, start + charLength, start + charLength + ANCHOR_CONTEXT_LIMIT);
    if (before && result.contextBefore === undefined) {
      result.contextBefore = before;
      result.contextBeforeKey = result.contextBeforeKey ?? contextKeyOf(before);
    }
    if (after && result.contextAfter === undefined) {
      result.contextAfter = after;
      result.contextAfterKey = result.contextAfterKey ?? contextKeyOf(after);
    }
  }
  return result;
}

export interface CapturePointAnchorParams {
  doc: Document;
  range?: Range | null;
  offset?: number;
  fileHash: HashHex;
  chapterHash?: HashHex;
  chapterIndex?: number;
  chapterHref?: string;
  chapterTitle?: string;
  cfi?: string;
  percent?: number;
  index?: BuiltChapterTextIndex;
}

/** Capture a point bookmark anchor (empty quote) with context around the point. */
export function capturePointAnchor(params: CapturePointAnchorParams): Anchor | undefined {
  const { doc, fileHash } = params;
  const index = params.index ?? buildChapterTextIndex(doc);
  const map = index.map;
  let offset = params.offset;
  if (offset === undefined && params.range) {
    offset = map.offsetForDomPoint(params.range.startContainer, params.range.startOffset);
  }
  if (offset === undefined || offset < 0 || offset > map.sources.length) return undefined;
  const before = sliceCodePoints(index.normalized, Math.max(0, offset - ANCHOR_CONTEXT_LIMIT), offset);
  const after = sliceCodePoints(index.normalized, offset, offset + ANCHOR_CONTEXT_LIMIT);
  const fp = quoteFingerprint("");
  const anchor: Anchor = {
    quote: "",
    quoteNorm: "",
    quoteHash: fp.quoteHash,
    chapterHash: params.chapterHash,
    chapterIndexHint: params.chapterIndex,
    chapterHrefHint: params.chapterHref,
    chapterTitle: params.chapterTitle,
    position: { offset, occurrence: 0, charLength: 1 },
    contextBefore: before || undefined,
    contextAfter: after || undefined,
    contextBeforeKey: before ? contextKeyOf(before) : undefined,
    contextAfterKey: after ? contextKeyOf(after) : undefined,
    originFileHash: fileHash,
    originCfi: params.cfi,
    originPercent: params.percent,
    normalizerVersion: 1,
  };
  for (const key of Object.keys(anchor)) {
    if ((anchor as any)[key] === undefined) delete (anchor as any)[key];
  }
  return anchor;
}

export function anchorPlacedKey(anchor: Anchor, fileHash: HashHex): HashHex | undefined {
  const normalizedAnchor = anchor;
  if (!normalizedAnchor.chapterHash || !normalizedAnchor.position) return undefined;
  const key = `${normalizedAnchor.position.offset}:${normalizedAnchor.position.occurrence}:${normalizedAnchor.position.charLength}`;
  const quoteHash = normalizedAnchor.quoteHash || quoteFingerprint(normalizedAnchor.quote ?? "").quoteHash;
  return buildPlacedKey(fileHash, normalizedAnchor.chapterHash, key, quoteHash);
}
