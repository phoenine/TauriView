/**
 * Deterministic text normalization and hashing helpers shared by sync modules.
 * Pure module except WebCrypto digest; no platform detection or I/O.
 */

const encoder = new TextEncoder();

export function utf8Bytes(value: string): Uint8Array {
  return encoder.encode(value);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Pure synchronous SHA-256 over UTF-8 bytes; used by pure sync merge functions. */
export function sha256HexSync(input: string | Uint8Array): string {
  const data = typeof input === "string" ? encoder.encode(input) : input;
  const bitLen = data.length * 8;
  const padded = new Uint8Array(((data.length + 9 + 63) >> 6) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  view.setUint32(padded.length - 4, bitLen >>> 0);
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  return [...h].map((x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

/** normalizeForMatch: NFKC, strip format chars, collapse whitespace to single spaces. */
export function normalizeForMatch(value: string): string {
  let out = "";
  let pendingSpace = false;
  for (const ch of value.normalize("NFKC")) {
    const cp = ch.codePointAt(0)!;
    // Format characters (Cf): soft hyphen, ZWJ, BOM, etc.
    if (/^\p{Cf}$/u.test(ch)) continue;
    // Whitespace becomes a single ASCII space (check before Cc so tabs/newlines separate words).
    if (/^\s$/u.test(ch)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    // Control characters (Cc) other than whitespace are removed.
    if (/^\p{Cc}$/u.test(ch)) continue;
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    out += ch;
    void cp;
  }
  return out;
}

/** normalizeForChapterHash: normalizeForMatch then remove all whitespace. */
export function normalizeForChapterHash(value: string): string {
  return normalizeForMatch(value).replace(/\s+/gu, "");
}

export function countCodePoints(value: string): number {
  return Array.from(value).length;
}

export function sliceCodePoints(value: string, start: number, end?: number): string {
  return Array.from(value).slice(start, end).join("");
}

export function contextSuffix(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.slice(Math.max(0, chars.length - limit)).join("");
}

export function contextPrefix(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.slice(0, limit).join("");
}

export function chapterTextHash(normalizedVisibleText: string): Promise<string> {
  return sha256Hex(`tv:chapter-text:v1\n${normalizeForChapterHash(normalizedVisibleText)}`);
}

export function quoteHashOf(quote: string): Promise<string> {
  return sha256Hex(`tv:quote:v1\n${normalizeForChapterHash(quote)}`);
}

export function contextKeyOf(context: string): Promise<string> {
  return sha256Hex(`tv:context:v1\n${normalizeForChapterHash(context)}`);
}

/** Normalize title/author hints for strong-prompt matching. */
export function normalizeHint(value: string): string {
  return normalizeForMatch(value).toLowerCase();
}

export function normalizeIsbn(raw: string): { isbn10?: string; isbn13?: string } {
  const cleaned = raw.toUpperCase().replace(/[-\s]/g, "");
  if (/^\d{9}[\dX]$/.test(cleaned)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) {
      const n = cleaned[i] === "X" ? 10 : Number(cleaned[i]);
      sum += n * (10 - i);
    }
    if (sum % 11 !== 0) return {};
    const core = `978${cleaned.slice(0, 9)}`;
    let s = 0;
    for (let i = 0; i < 12; i++) s += Number(core[i]) * (i % 2 === 0 ? 1 : 3);
    const check = (10 - (s % 10)) % 10;
    return { isbn10: cleaned, isbn13: `${core}${check}` };
  }
  if (/^\d{13}$/.test(cleaned)) {
    let s = 0;
    for (let i = 0; i < 12; i++) s += Number(cleaned[i]) * (i % 2 === 0 ? 1 : 3);
    const check = (10 - (s % 10)) % 10;
    if (check !== Number(cleaned[12])) return {};
    return { isbn13: cleaned };
  }
  return {};
}

export function strongHintMatch(
  a: { title?: string; author?: string; isbn10?: string; isbn13?: string },
  b: { title?: string; author?: string; isbn10?: string; isbn13?: string },
): { strong: boolean; weak: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const a13 = a.isbn13 ?? normalizeIsbn(a.isbn10 ?? "").isbn13;
  const b13 = b.isbn13 ?? normalizeIsbn(b.isbn10 ?? "").isbn13;
  if (a13 && b13 && a13 === b13) reasons.push("ISBN 相同");
  else if (a.isbn10 && b.isbn10 && a.isbn10 === b.isbn10) reasons.push("ISBN-10 相同");
  const at = a.title ? normalizeHint(a.title) : "";
  const bt = b.title ? normalizeHint(b.title) : "";
  const aa = a.author ? normalizeHint(a.author) : "";
  const ba = b.author ? normalizeHint(b.author) : "";
  if (at && bt && at === bt && aa && ba && aa === ba) reasons.push("书名+作者均相同");
  const weak = !reasons.length && Boolean((at && bt && at === bt) || (aa && ba && aa === ba));
  return { strong: reasons.length > 0, weak, reasons };
}

/** Canonical JSON: object keys sorted recursively; arrays keep order. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

export function isValidCalendarDate(key: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
  const [y, m, d] = key.split("-").map(Number);
  if (y < 1970 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
