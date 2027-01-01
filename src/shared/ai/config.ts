export const providers = {
  deepseek: { name: "DeepSeek", base: "https://api.deepseek.com/v1", model: "deepseek-chat", hint: "填写 DeepSeek API Key，可更换对话模型。" },
  lmstudio: { name: "LM Studio", base: "http://127.0.0.1:1234/v1", model: "", hint: "在 LM Studio 中启动本地服务器，再获取模型。" },
  openai: { name: "OpenAI", base: "https://api.openai.com/v1", model: "gpt-4.1-mini", hint: "填写 OpenAI API Key，选择支持 Chat Completions 的模型。" },
  ollama: { name: "Ollama", base: "http://127.0.0.1:11434/v1", model: "", hint: "启动 Ollama，选择本机已下载的对话模型。" },
  custom: { name: "自定义（OpenAI 兼容）", base: "", model: "", hint: "填写兼容 OpenAI Chat Completions 的服务地址。" },
};
export type Provider = keyof typeof providers;
export interface AiConfig { base: string; key: string; model: string; provider?: Provider }
type Profile = AiConfig & { provider: Provider };
type Settings = { active: Provider; profiles: Partial<Record<Provider, AiConfig>> };
const STORAGE = "tauriview.ai.profiles";
let session: Settings | undefined;
let legacy = false;

function inferProvider(base: string): Provider {
  const address = base.trim().replace(/\/+$/, "").replace(/^http:\/\/(localhost|\[::1\])(?=:)/i, "http://127.0.0.1");
  return (Object.keys(providers) as Provider[]).find(id => providers[id].base === address) ?? "custom";
}

function settings(): Settings {
  if (session) return session;
  try {
    const raw = localStorage.getItem(STORAGE);
    if (raw) {
      const data = JSON.parse(raw);
      if (typeof data?.active === "string" && Object.hasOwn(providers, data.active)
        && data.profiles && typeof data.profiles === "object" && !Array.isArray(data.profiles)) return session = data;
    } else {
      const oldBase = localStorage.getItem("tauriview.ai.base");
      const oldKey = localStorage.getItem("tauriview.ai.key");
      const oldModel = localStorage.getItem("tauriview.ai.model");
      legacy = [oldBase, oldKey, oldModel].some(value => value != null);
      const base = oldBase ?? providers.deepseek.base;
      const active = inferProvider(base);
      const key = oldKey ?? "";
      const model = oldModel ?? providers[active].model;
      return session = { active, profiles: { [active]: { base, key, model } } };
    }
  } catch { /* 存储不可用时使用内存配置 */ }
  return session = { active: "deepseek", profiles: {} };
}

export function loadAiConfig(provider = settings().active): Profile {
  const saved = settings().profiles[provider];
  if (saved && [saved.base, saved.key, saved.model].every(value => typeof value === "string")) {
    return { ...saved, provider };
  }
  const { base, model } = providers[provider];
  return { provider, base, model, key: "" };
}

// 切换到尚未填完的服务也要立即生效，避免把书摘发往上一次使用的服务。
export function saveAiProfile({ provider, base, model, key }: Profile): boolean {
  const data = settings();
  data.active = provider;
  // 地址可能误含密码或查询参数，校验失败时不把它和密钥写入磁盘。
  try { base = validateBase(base); }
  catch { base = ""; key = ""; }
  data.profiles[provider] = { base, model: model.trim(), key: key.trim() };
  try {
    localStorage.setItem(STORAGE, JSON.stringify(data));
    if (legacy) {
      for (const field of ["key", "base", "model"]) localStorage.removeItem(`tauriview.ai.${field}`);
      legacy = false;
    }
    return true;
  } catch { return false; }
}

function validateBase(value: string): string {
  const base = value.trim().replace(/\/+$/, "");
  let url: URL;
  try { url = new URL(base); } catch { throw new Error("请输入有效的接口地址。"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(base)) {
    throw new Error("接口地址需为 HTTP(S) 地址，不能包含密码、查询参数或片段。");
  }
  if (/\/chat\/completions$/i.test(url.pathname)) throw new Error("请去掉地址末尾的 /chat/completions。");
  return base;
}

export function validateAiEndpoint(config: AiConfig): Profile {
  const base = validateBase(config.base);
  const provider = config.provider ?? inferProvider(base);
  const key = config.key.trim();
  if (!key && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(base).hostname)) {
    throw new Error("请填写 API Key。");
  }
  return { provider, base, key, model: config.model.trim() };
}

export function validateAiConfig(config: AiConfig): Profile {
  const cfg = validateAiEndpoint(config);
  if (!cfg.model) throw new Error("请获取或填写对话模型名称。");
  return cfg;
}

export function saveAiConfig(config: AiConfig): boolean {
  return saveAiProfile(validateAiConfig(config));
}
