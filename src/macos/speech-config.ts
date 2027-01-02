// Pure macOS listening settings logic: config migration, endpoint validation,
// custom TTS probe outcome, Keychain status, CosyVoice service gating.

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
export type CosyServiceMode = "unknown" | "multi" | "legacy" | "offline" | "foreign";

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

export interface ApiKeyStatus {
  configured: boolean;
  storage: "keychain" | "fallback" | "none";
  base: string | null;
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

export interface CosyServiceStatus {
  mode: CosyServiceMode;
  message: string;
}

export type CosyViewState =
  | "intel"
  | "downloading"
  | "download-error"
  | "missing-all"
  | "missing-project"
  | "missing-model"
  | "ready";

export interface SpeechProfile {
  base: string;
  model: string;
  voice: string;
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

const LEGACY_SOFT_VOICE: CosyVoiceInfo = {
  id: "soft",
  name: "轻声女声 · soft",
  mode: "旧版单音色服务",
  source: "try-soft-voice.py",
  ref_path: "",
  ref_text: "",
  tempo: 1.0,
  fingerprint: "legacy-try-soft-voice",
};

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
    speed: speed && (SPEED_VALUES as readonly string[]).includes(speed) ? speed : DEFAULT_SPEED,
    preload: preload && (PRELOAD_VALUES as readonly string[]).includes(preload) ? preload : DEFAULT_PRELOAD,
    persist: saved("persist") !== "false",
    systemVoice: storage.getItem(VOICE_KEY) ?? "",
  };
}

export function formatSpeedLabel(value: string): string {
  return value === "1" || value === "2" ? `${value}.0×` : `${value}×`;
}

function isForbiddenIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function ipv4FromHex(hi: string, lo: string): string {
  const high = parseInt(hi, 16);
  const low = parseInt(lo, 16);
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

export function isForbiddenPrivateHost(hostname: string): boolean {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const raw = hostname.slice(1, -1).toLowerCase();
    if (raw === "::" || raw === "::1") return true;
    const mappedHex = raw.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) return isForbiddenIpv4(ipv4FromHex(mappedHex[1], mappedHex[2]));
    const mappedDotted = raw.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedDotted) return isForbiddenIpv4(mappedDotted[1]);
    const first = parseInt(raw.split(":")[0] || "0", 16);
    if (
      (first & 0xfe00) === 0xfc00 ||
      (first & 0xffc0) === 0xfe80 ||
      (first & 0xff00) === 0xff00
    ) {
      return true;
    }
    return false;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return isForbiddenIpv4(hostname);
  const lower = hostname.replace(/\.$/, "").toLowerCase();
  return (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "metadata" ||
    lower === "metadata.google.internal" ||
    lower === "instance-data" ||
    lower.endsWith(".internal") ||
    !lower.includes(".")
  );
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
    if (!loopback && isForbiddenPrivateHost(url.hostname)) {
      return {
        ok: false,
        isRemote: true,
        msg: "云端服务请使用公网 https:// 地址，不能指向私网或元数据地址。",
      };
    }
    if (url.pathname.replace(/\/+$/, "").endsWith("/audio/speech")) {
      return { ok: false, isRemote: !loopback, msg: "请填写基础地址，去掉 /audio/speech。" };
    }
    return { ok: true, isRemote: !loopback, normalized: value.replace(/\/+$/, "") };
  } catch {
    return { ok: false, isRemote: false, msg: "接口地址格式无效。" };
  }
}

/** Canonical custom TTS base URL used when binding an API Key in Rust. */
export function canonicalBase(raw: string): string | null {
  const check = validateEndpoint(raw);
  if (!check.ok) return null;
  try {
    const url = new URL(raw.trim());
    const path = url.pathname.replace(/\/+$/, "");
    if (path.endsWith("/audio/speech")) return null;
    const canonical = `${url.protocol}//${url.host}${path}`.replace(/\/+$/, "");
    return canonical || null;
  } catch {
    return null;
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
  if (status.model_dir && !status.project_dir) return "missing-project";
  if (status.project_dir && !status.model_dir) return "missing-model";
  return "missing-all";
}

export function visibleCosyVoices(
  voices: CosyVoiceInfo[],
  serviceMode: CosyServiceMode,
): CosyVoiceInfo[] {
  if (serviceMode !== "legacy") return voices;
  return [voices.find((voice) => voice.id === "soft") ?? { ...LEGACY_SOFT_VOICE }];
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
  serviceMode?: CosyServiceMode;
  cosyModel: string;
  cosyVoice: string;
  cosyRevision: string;
  custom: { base: string; model: string; voice: string };
}): SpeechProfile {
  if (input.engine === "cosy") {
    const legacy = input.serviceMode === "legacy";
    return {
      base: COSY_BASE,
      model: legacy ? COSY_LEGACY_MODEL : input.cosyModel || COSY_DEFAULT_MODEL,
      voice: legacy ? "soft" : input.cosyVoice || "soft",
      revision: legacy
        ? input.cosyRevision || "legacy-try-soft-voice"
        : input.cosyRevision || "",
    };
  }
  return {
    base: input.custom.base.trim(),
    model: input.custom.model.trim(),
    voice: input.custom.voice.trim(),
    revision: "",
  };
}

export function previewDisabled(input: {
  engine: Engine;
  previewing: boolean;
  cosyReady: boolean;
  cosyVoices: number;
  cosyServiceMode?: CosyServiceMode;
  customCheck: EndpointCheck;
  customModel: string;
  customVoice: string;
}): boolean {
  if (input.previewing) return false;
  if (input.engine === "system") return false;
  if (input.engine === "cosy") {
    if (input.cosyServiceMode === "foreign") return true;
    return !(input.cosyReady && input.cosyVoices > 0);
  }
  return !(
    input.customCheck.ok &&
    input.customModel.trim().length > 0 &&
    input.customVoice.trim().length > 0
  );
}

function noApiKeyStatus(): ApiKeyStatus {
  return { configured: false, storage: "none", base: null };
}

function normalizeApiKeyStatus(value: unknown): ApiKeyStatus {
  if (typeof value === "object" && value !== null) {
    const record = value as { configured?: unknown; storage?: unknown; base?: unknown };
    const configured = record.configured === true;
    const storage =
      record.storage === "keychain" || record.storage === "fallback" ? record.storage : "none";
    const base = typeof record.base === "string" ? canonicalBase(record.base) : null;
    if (configured && storage !== "none" && base) {
      return { configured: true, storage, base };
    }
  }
  return noApiKeyStatus();
}

export interface ApiKeyStatusResult {
  ok: boolean;
  status: ApiKeyStatus;
  error?: string;
}

export async function fetchApiKeyStatus(invoke: KeychainInvoke): Promise<ApiKeyStatusResult> {
  try {
    const raw = await invoke("speech_api_key_status");
    const configured =
      typeof raw === "object" && raw !== null
        ? (raw as { configured?: unknown }).configured === true
        : null;
    if (configured === null) {
      return { ok: false, status: noApiKeyStatus(), error: "无效的 API Key 状态响应。" };
    }
    const status = normalizeApiKeyStatus(raw);
    if (configured && !status.configured) {
      return {
        ok: false,
        status: noApiKeyStatus(),
        error: "检测到缺少可信绑定地址的 API Key，请重新填写。",
      };
    }
    return { ok: true, status };
  } catch (error) {
    return { ok: false, status: noApiKeyStatus(), error: String(error) };
  }
}

export async function loadApiKeyStatus(invoke: KeychainInvoke): Promise<ApiKeyStatus> {
  return (await fetchApiKeyStatus(invoke)).status;
}

export async function saveApiKey(
  invoke: KeychainInvoke,
  value: string,
  base: string,
): Promise<{ ok: boolean; status: ApiKeyStatus; error?: string }> {
  const trimmed = value.trim();
  try {
    if (!trimmed) {
      const raw = await invoke("speech_api_key_delete");
      const deleted =
        typeof raw === "object" &&
        raw !== null &&
        (raw as { configured?: unknown }).configured === false;
      if (!deleted) {
        return { ok: false, status: noApiKeyStatus(), error: "无效的 API Key 状态响应。" };
      }
      return { ok: true, status: noApiKeyStatus() };
    }
    const canonical = canonicalBase(base);
    if (!canonical) {
      return {
        ok: false,
        status: noApiKeyStatus(),
        error: "请先填写有效的自定义 TTS 接口地址。",
      };
    }
    const raw = await invoke("speech_api_key_set", { value: trimmed, base: canonical });
    const status = normalizeApiKeyStatus(raw);
    if (!status.configured || status.base !== canonical) {
      return { ok: false, status: noApiKeyStatus(), error: "无法保存 API Key。" };
    }
    return { ok: true, status };
  } catch (error) {
    return {
      ok: false,
      status: noApiKeyStatus(),
      error: String(error),
    };
  }
}

/** Read and immediately remove the legacy renderer-readable API Key. */
export function takeLegacyApiKey(storage: StorageLike): string | null {
  const legacyKey = TTS_PREFIX + "apiKey";
  let raw: string | null = null;
  try {
    raw = storage.getItem(legacyKey);
  } catch {
    raw = null;
  }
  try {
    storage.removeItem?.(legacyKey);
  } catch {
    /* ignore storage cleanup errors; caller still receives the value */
  }
  const value = (raw ?? "").trim();
  return value || null;
}

export interface LegacyKeyMigration {
  hadLegacy: boolean;
  migrated: boolean;
  status: ApiKeyStatus;
  error?: string;
}

export async function migrateLegacyApiKey(
  invoke: KeychainInvoke,
  value: string,
  base: string,
): Promise<LegacyKeyMigration> {
  const canonical = canonicalBase(base);
  if (!canonical) {
    const current = await fetchApiKeyStatus(invoke);
    if (current.ok && current.status.configured) {
      return { hadLegacy: true, migrated: false, status: current.status };
    }
    return {
      hadLegacy: true,
      migrated: false,
      status: noApiKeyStatus(),
      error: "旧版 API Key 缺少已绑定的服务地址，请填写接口地址后重新输入 API Key。",
    };
  }
  try {
    const raw = await invoke("speech_api_key_migrate", {
      value: value.trim(),
      base: canonical,
    });
    const record =
      typeof raw === "object" && raw !== null
        ? (raw as { outcome?: unknown; status?: unknown })
        : null;
    const outcome = record?.outcome;
    const status = normalizeApiKeyStatus(record?.status);
    if ((outcome !== "migrated" && outcome !== "already_present") || !status.configured) {
      return {
        hadLegacy: true,
        migrated: false,
        status: noApiKeyStatus(),
        error: "API Key 迁移失败，请重新填写。",
      };
    }
    return { hadLegacy: true, migrated: outcome === "migrated", status };
  } catch (error) {
    const current = await fetchApiKeyStatus(invoke);
    return {
      hadLegacy: true,
      migrated: false,
      status: current.ok && current.status.configured ? current.status : noApiKeyStatus(),
      error: String(error),
    };
  }
}

export interface KeySyncState {
  inFlight: Promise<LegacyKeyMigration> | null;
}

export function createKeySyncState(): KeySyncState {
  return { inFlight: null };
}

export async function syncLegacyApiKey(
  storage: StorageLike,
  invoke: KeychainInvoke,
  base: string,
  state: KeySyncState = createKeySyncState(),
): Promise<LegacyKeyMigration> {
  const legacy = takeLegacyApiKey(storage);
  if (legacy) {
    if (!state.inFlight) {
      let run: Promise<LegacyKeyMigration> | null = null;
      run = migrateLegacyApiKey(invoke, legacy, base).finally(() => {
        if (state.inFlight === run) state.inFlight = null;
      });
      state.inFlight = run;
    }
    return state.inFlight;
  }
  if (state.inFlight) {
    try {
      return await state.inFlight;
    } catch {
      /* fall through to a status reload */
    }
  }
  const loaded = await fetchApiKeyStatus(invoke);
  return {
    hadLegacy: false,
    migrated: false,
    status: loaded.ok ? loaded.status : noApiKeyStatus(),
    error: loaded.ok ? undefined : loaded.error,
  };
}

export function shouldApplyApiKeyResult(
  resultEpoch: number,
  currentEpoch: number,
  keyDirty: boolean,
): boolean {
  return !keyDirty && resultEpoch === currentEpoch;
}

export function apiKeyHint(status: ApiKeyStatus): string {
  if (status.storage === "fallback") {
    return "云端服务填写密钥；钥匙串不可用，密钥仅保存在本机并绑定当前接口地址。";
  }
  if (status.configured) return "云端服务填写密钥；已保存在钥匙串并绑定当前接口地址。";
  return "云端服务填写密钥，本机服务留空。";
}
