// Pure macOS listening settings logic: config migration, endpoint validation,
// custom TTS probe outcome, Keychain fallback and preview gating.

export const TTS_PREFIX = "tauriview.mac.tts.";
export const VOICE_KEY = "tauriview.mac.voice";
export const COSY_BASE = "http://127.0.0.1:7861/v1";
export const COSY_DEFAULT_MODEL = "cosyvoice3";
export const COSY_LEGACY_MODEL = "cosyvoice3-soft";
export const DEFAULT_SPEED = "1";
export const DEFAULT_PRELOAD = "3";
export const SPEED_VALUES = ["0.8", "0.9", "1", "1.15", "1.25", "1.5", "1.75", "2"] as const;
export const PRELOAD_VALUES = ["0", "1", "2", "3"] as const;
export const ENGINES = ["cosy", "custom", "system"] as const;
export type Engine = (typeof ENGINES)[number];

export interface StorageLike {
  getItem(key: string): string | null;
  setItem?(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface KeychainInvoke {
  (command: string, args?: Record<string, unknown>): Promise<unknown>;
}

export interface TtsConfig {
  engine: Engine | null;
  base: string;
  model: string;
  voice: string;
  cosyVoice: string;
  cosyModelDir: string;
  apiKeyFallback: string;
  speed: string;
  preload: string;
  persist: boolean;
  systemVoice: string;
}

export interface EndpointCheck {
  ok: boolean;
  empty?: boolean;
  isRemote: boolean;
  normalized?: string;
  msg?: string;
}

export interface SpeechVoice {
  id: string;
  label: string;
  lang?: string;
}

export interface CosyDownloadState {
  status: string;
  done: number;
  total: number;
  percent: number;
  phase: string;
  error: string;
}

export interface CosyVoiceInfo {
  id: string;
  name: string;
  mode: string;
  source: string;
  ref_path: string;
  ref_text: string;
  tempo: number;
  fingerprint: string;
}

export interface CosySkippedVoice {
  id: string;
  reason: string;
}

export interface CosyStatus {
  supported: boolean;
  ready: boolean;
  model_dir: string | null;
  project_dir: string | null;
  voices: CosyVoiceInfo[];
  skipped: CosySkippedVoice[];
  download: CosyDownloadState;
}

export type CosyViewState =
  | "intel"
  | "downloading"
  | "download-error"
  | "missing-model"
  | "missing-env"
  | "ready";

export interface SpeechProfile {
  base: string;
  model: string;
  voice: string;
  api_key: string;
  revision: string;
}

export type CustomConnState = "idle" | "checking" | "connected" | "nolist" | "error" | "invalid";

export interface ProbeInput {
  check: EndpointCheck;
  models: { ok: true; value: string[] } | { ok: false; error: string };
  voices: { ok: true; value: SpeechVoice[] } | { ok: false; error: string };
  currentModel?: string;
  currentVoice?: string;
}

export interface ProbeOutcome {
  state: Exclude<CustomConnState, "idle" | "checking">;
  models: string[];
  voices: SpeechVoice[];
  model: string;
  voice: string;
  message: string;
  error: boolean;
}

function isEngine(value: string | null | undefined): value is Engine {
  return value === "cosy" || value === "custom" || value === "system";
}

export function sanitizeEngine(saved: string | null | undefined, supported: boolean): Engine {
  if (isEngine(saved)) return saved;
  return supported ? "cosy" : "system";
}

export function readTtsConfig(storage: StorageLike): TtsConfig {
  const saved = (key: string) => storage.getItem(TTS_PREFIX + key);
  const engine = saved("engine");
  const speed = saved("speed");
  const preload = saved("preload");
  return {
    engine: isEngine(engine) ? engine : null,
    base: saved("base") ?? "",
    model: saved("model") ?? "",
    voice: saved("voice") ?? "",
    cosyVoice: saved("cosyVoice") ?? "",
    cosyModelDir: saved("cosyModelDir") ?? "",
    apiKeyFallback: saved("apiKey") ?? "",
    speed: speed && (SPEED_VALUES as readonly string[]).includes(speed) ? speed : DEFAULT_SPEED,
    preload: preload && (PRELOAD_VALUES as readonly string[]).includes(preload) ? preload : DEFAULT_PRELOAD,
    persist: saved("persist") !== "false",
    systemVoice: storage.getItem(VOICE_KEY) ?? "",
  };
}

export function formatSpeedLabel(value: string): string {
  return value === "1" || value === "2" ? `${value}.0×` : `${value}×`;
}

export function validateEndpoint(raw: string): EndpointCheck {
  const value = raw.trim();
  if (!value) return { ok: false, empty: true, isRemote: false, msg: "请填写接口地址。" };
  try {
    const url = new URL(value);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { ok: false, isRemote: !loopback, msg: "仅支持 http:// 或 https:// 地址。" };
    }
    if (!loopback && url.protocol !== "https:") {
      return { ok: false, isRemote: true, msg: "云端服务请使用 https:// 加密地址。" };
    }
    if (url.username || url.password || url.search || url.hash) {
      return { ok: false, isRemote: !loopback, msg: "地址不能包含凭据或查询参数。" };
    }
    if (url.pathname.replace(/\/+$/, "").endsWith("/audio/speech")) {
      return { ok: false, isRemote: !loopback, msg: "请填写基础地址，去掉 /audio/speech。" };
    }
    return { ok: true, isRemote: !loopback, normalized: value.replace(/\/+$/, "") };
  } catch {
    return { ok: false, isRemote: false, msg: "接口地址格式无效。" };
  }
}

export function originOf(raw: string): string {
  try {
    const url = new URL(raw.trim());
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return "";
  }
}

export function baseHint(
  check: EndpointCheck,
  connectionError: string,
): { text: string; kind: "default" | "error" | "warn" } {
  if (!check.ok && !check.empty) return { text: check.msg || "接口地址无效。", kind: "error" };
  if (connectionError) return { text: connectionError, kind: "error" };
  if (check.ok && check.isRemote) return { text: "云端服务：朗读正文将发往该接口。", kind: "warn" };
  return { text: "支持本机或云端 /audio/speech 接口。", kind: "default" };
}

function isFatalProbeError(message: string): boolean {
  return (
    message.includes("认证失败") ||
    message.includes("HTTP 401") ||
    message.includes("HTTP 403") ||
    message.includes("未连接") ||
    message.includes("超时") ||
    message.includes("请求失败")
  );
}

export function resolveCustomProbe(input: ProbeInput): ProbeOutcome {
  const currentModel = input.currentModel?.trim() ?? "";
  const currentVoice = input.currentVoice?.trim() ?? "";
  if (!input.check.ok) {
    return {
      state: "invalid",
      models: [],
      voices: [],
      model: currentModel,
      voice: currentVoice,
      message: input.check.msg || "接口地址无效。",
      error: true,
    };
  }
  const modelsError = input.models.ok ? "" : input.models.error;
  const voicesError = input.voices.ok ? "" : input.voices.error;
  if (modelsError && isFatalProbeError(modelsError)) {
    return {
      state: "error",
      models: [],
      voices: [],
      model: currentModel,
      voice: currentVoice,
      message: modelsError,
      error: true,
    };
  }
  if (voicesError && isFatalProbeError(voicesError) && !input.models.ok) {
    return {
      state: "error",
      models: [],
      voices: [],
      model: currentModel,
      voice: currentVoice,
      message: voicesError,
      error: true,
    };
  }
  const models = input.models.ok ? input.models.value : [];
  const voices = input.voices.ok ? input.voices.value : [];
  const model = currentModel || models[0] || "";
  const voice = currentVoice || voices[0]?.id || "";
  if (models.length && voices.length) {
    return {
      state: "connected",
      models,
      voices,
      model,
      voice,
      message: `已连接，识别 ${models.length} 个模型、${voices.length} 个音色。`,
      error: false,
    };
  }
  if (models.length) {
    return {
      state: "nolist",
      models,
      voices,
      model,
      voice,
      message: `已连接，识别 ${models.length} 个模型；请手动填写音色 ID 后试听。`,
      error: false,
    };
  }
  if (voices.length) {
    return {
      state: "connected",
      models,
      voices,
      model,
      voice,
      message: `已连接，识别 ${voices.length} 个音色；请手动填写模型 ID 后试听。`,
      error: false,
    };
  }
  return {
    state: "nolist",
    models,
    voices,
    model,
    voice,
    message: "已连接；服务未提供列表，请手动填写模型与音色后试听。",
    error: false,
  };
}

export function cosyViewState(status: CosyStatus): CosyViewState {
  if (!status.supported) return "intel";
  if (status.download.status === "downloading") return "downloading";
  if (!status.ready && (status.download.status === "error" || status.download.status === "paused")) {
    return "download-error";
  }
  if (status.ready) return "ready";
  if (status.model_dir) return "missing-env";
  return "missing-model";
}

export function formatGb(bytes: number): string {
  return (bytes / 1024 / 1024 / 1024).toFixed(2);
}

export function downloadStats(download: CosyDownloadState): string {
  const percent = `${Math.round(download.percent)}%`;
  return download.total > 0
    ? `${percent} · ${formatGb(download.done)} / ${formatGb(download.total)} GB`
    : percent;
}

export function cacheDescription(bytes: number, persist: boolean): string {
  const mb = (bytes / 1048576).toFixed(1);
  return persist ? `已用 ${mb} MB（上限 256 MB）。` : `已关闭磁盘缓存（现有 ${mb} MB）。`;
}

export function buildSpeechProfile(input: {
  engine: Engine;
  cosyModel: string;
  cosyVoice: string;
  cosyRevision: string;
  custom: { base: string; model: string; voice: string; apiKey: string };
}): SpeechProfile {
  if (input.engine === "cosy") {
    return {
      base: COSY_BASE,
      model: input.cosyModel || COSY_DEFAULT_MODEL,
      voice: input.cosyVoice || "soft",
      api_key: "",
      revision: input.cosyRevision || "",
    };
  }
  return {
    base: input.custom.base.trim(),
    model: input.custom.model.trim(),
    voice: input.custom.voice.trim(),
    api_key: input.custom.apiKey.trim(),
    revision: "",
  };
}

export function previewDisabled(input: {
  engine: Engine;
  previewing: boolean;
  cosyReady: boolean;
  cosyVoices: number;
  customCheck: EndpointCheck;
  customModel: string;
  customVoice: string;
}): boolean {
  if (input.previewing) return false;
  if (input.engine === "system") return false;
  if (input.engine === "cosy") return !(input.cosyReady && input.cosyVoices > 0);
  return !(
    input.customCheck.ok &&
    input.customModel.trim().length > 0 &&
    input.customVoice.trim().length > 0
  );
}

export async function loadApiKey(
  storage: StorageLike,
  invoke: KeychainInvoke,
): Promise<{ value: string; source: "keychain" | "fallback" | "none" }> {
  const fallbackKey = TTS_PREFIX + "apiKey";
  const fallback = storage.getItem(fallbackKey) ?? "";
  try {
    const value = await invoke("speech_api_key_get");
    if (typeof value === "string" && value.length) {
      storage.removeItem?.(fallbackKey);
      return { value, source: "keychain" };
    }
    if (fallback) return { value: fallback, source: "fallback" };
    return { value: "", source: "none" };
  } catch {
    if (fallback) return { value: fallback, source: "fallback" };
    return { value: "", source: "none" };
  }
}

export async function saveApiKey(
  storage: StorageLike,
  invoke: KeychainInvoke,
  value: string,
): Promise<{ stored: "keychain" | "fallback" | "none" }> {
  const fallbackKey = TTS_PREFIX + "apiKey";
  const trimmed = value.trim();
  if (!trimmed) {
    try {
      await invoke("speech_api_key_delete");
    } catch {
      /* A missing keychain entry or denied Keychain must not block clearing. */
    }
    storage.removeItem?.(fallbackKey);
    return { stored: "none" };
  }
  try {
    await invoke("speech_api_key_set", { value: trimmed });
    storage.removeItem?.(fallbackKey);
    return { stored: "keychain" };
  } catch {
    storage.setItem?.(fallbackKey, trimmed);
    return { stored: "fallback" };
  }
}
