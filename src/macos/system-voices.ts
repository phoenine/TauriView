// macOS system voice list cleaning/grouping and audio MIME sniffing.

export interface SystemVoiceLike {
  name: string;
  lang: string;
  voiceURI: string;
  localService?: boolean;
}

export interface SystemVoiceOption {
  value: string;
  label: string;
  name: string;
  lang: string;
}

export interface SystemVoiceGroup {
  label: string;
  voices: SystemVoiceOption[];
}

export const AUTO_SYSTEM_VOICE_LABEL = "自动匹配语言（推荐）";

const NOVELTY_VOICES = new Set([
  "albert",
  "bad news",
  "bahh",
  "bells",
  "boing",
  "bubbles",
  "cellos",
  "deranged",
  "fred",
  "good news",
  "hysterical",
  "jester",
  "junior",
  "kathy",
  "organ",
  "pipe organ",
  "ralph",
  "superstar",
  "trinoids",
  "whisper",
  "whispering",
  "wobble",
  "zarvox",
]);

const SECONDARY_PREFIXES = [
  "eddy",
  "flo",
  "grandma",
  "grandpa",
  "reed",
  "rocko",
  "sandy",
  "shelley",
];

const COMMON_NAMES = /tingting|meijia|sinji|siri|samantha|daniel|karen|moira/;

const LANGUAGE_LABELS: Record<string, string> = {
  "zh-cn": "中文（中国大陆）",
  "zh-hans": "中文（简体）",
  "zh-tw": "中文（台湾）",
  "zh-hant": "中文（繁体）",
  "zh-hk": "粤语（中国香港）",
  "zh-yue": "粤语",
  "en-us": "English (US)",
  "en-gb": "English (UK)",
  "en-au": "English (Australia)",
  "en-in": "English (India)",
  "en-ie": "English (Ireland)",
  "en-za": "English (South Africa)",
  "ja-jp": "日本語",
  "ko-kr": "한국어",
  "fr-fr": "Français",
  "de-de": "Deutsch",
  "es-es": "Español",
  "it-it": "Italiano",
  "pt-br": "Português (Brasil)",
  "ru-ru": "Русский",
};

function isEnhanced(name: string): boolean {
  return /\b(enhanced|premium)\b|增强|优质/i.test(name);
}

export function languageLabel(lang: string): string {
  const normalized = lang.trim().toLowerCase().replace(/_/g, "-");
  return LANGUAGE_LABELS[normalized] ?? (lang.trim() || "其他语言");
}

export function cleanSystemVoiceName(name: string): string {
  let base = name
    .replace(/\s*[(（]\s*(enhanced|premium|增强版?|优质)\s*[)）]\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!base) base = name.trim();
  if (isEnhanced(name) && !/增强|优质/.test(base)) base += "（增强版）";
  return base;
}

export function formatSystemVoiceLabel(voice: SystemVoiceLike): string {
  return `${cleanSystemVoiceName(voice.name)} · ${languageLabel(voice.lang)}`;
}

function voiceRank(voice: SystemVoiceLike): number {
  const lower = voice.name.toLowerCase();
  if (isEnhanced(voice.name)) return 0;
  if (COMMON_NAMES.test(lower)) return 1;
  if (SECONDARY_PREFIXES.some((prefix) => lower.startsWith(prefix))) return 3;
  if (NOVELTY_VOICES.has(lower)) return 4;
  return 2;
}

function languageRank(lang: string): number {
  const normalized = lang.trim().toLowerCase();
  if (normalized === "zh-cn" || normalized === "en-us") return 0;
  if (normalized === "zh-tw" || normalized === "en-gb") return 1;
  if (normalized === "zh-hk") return 2;
  if (normalized.startsWith("zh")) return 1;
  if (normalized.startsWith("en")) return 2;
  return 3;
}

function voiceGroup(voice: SystemVoiceLike): "zh" | "en" | "other" {
  const lowerName = voice.name.trim().toLowerCase();
  const lang = voice.lang.trim().toLowerCase();
  if (
    NOVELTY_VOICES.has(lowerName) ||
    SECONDARY_PREFIXES.some((prefix) => lowerName.startsWith(prefix))
  ) {
    return "other";
  }
  if (lang.startsWith("zh")) return "zh";
  if (lang.startsWith("en")) return "en";
  return "other";
}

export function groupSystemVoices(voices: SystemVoiceLike[]): SystemVoiceGroup[] {
  const buckets = { zh: [] as SystemVoiceLike[], en: [] as SystemVoiceLike[], other: [] as SystemVoiceLike[] };
  const seen = new Set<string>();
  for (const voice of voices) {
    if (voice.localService === false) continue;
    const key = voice.voiceURI || `${voice.name}\u0000${voice.lang}`;
    if (seen.has(key)) continue;
    seen.add(key);
    buckets[voiceGroup(voice)].push(voice);
  }
  const sortVoices = (list: SystemVoiceLike[]) =>
    [...list].sort(
      (a, b) =>
        voiceRank(a) - voiceRank(b) ||
        languageRank(a.lang) - languageRank(b.lang) ||
        a.name.localeCompare(b.name) ||
        a.lang.localeCompare(b.lang),
    );
  const groups: SystemVoiceGroup[] = [];
  for (const [label, list] of [
    ["中文（常用）", buckets.zh],
    ["英语（常用）", buckets.en],
    ["其他语言与系统音效", buckets.other],
  ] as const) {
    const sorted = sortVoices(list);
    if (!sorted.length) continue;
    groups.push({
      label,
      voices: sorted.map((voice) => ({
        value: voice.voiceURI,
        label: formatSystemVoiceLabel(voice),
        name: voice.name,
        lang: voice.lang,
      })),
    });
  }
  return groups;
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end && i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

export function audioMimeType(bytes: ArrayBuffer | Uint8Array): string {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (data.length >= 12 && ascii(data, 0, 4) === "RIFF" && ascii(data, 8, 12) === "WAVE") {
    return "audio/wav";
  }
  if (data.length >= 8 && ascii(data, 4, 8) === "ftyp") return "audio/mp4";
  if (data.length >= 4 && ascii(data, 0, 4) === "fLaC") return "audio/flac";
  if (data.length >= 4 && ascii(data, 0, 4) === "OggS") return "audio/ogg";
  if (data.length >= 3 && ascii(data, 0, 3) === "ID3") return "audio/mpeg";
  if (data.length >= 2 && data[0] === 0xff && (data[1] & 0xe0) === 0xe0) return "audio/mpeg";
  return "audio/wav";
}
