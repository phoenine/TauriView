import { loadAiConfig, providers, saveAiProfile, validateAiConfig, type Provider } from "./config";
import { listAiModels, requestReadingAi } from "./client";

export function initAiSettings(): void {
  const field = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const provider = field<HTMLSelectElement>("setAiProvider");
  const base = field<HTMLInputElement>("setAiBase");
  const key = field<HTMLInputElement>("setAiKey");
  const model = field<HTMLInputElement>("setAiModel");
  const models = field<HTMLSelectElement>("setAiModels");
  const fetchButton = field<HTMLButtonElement>("setAiFetch");
  const testButton = field<HTMLButtonElement>("setAiTest");
  const status = field("setAiStatus");
  let pending: AbortController | undefined;
  let persisted = true;

  function report(message: string, error = false) {
    status.textContent = persisted ? message : `仅本次运行生效 · ${message}`;
    status.classList.toggle("error", error);
  }
  function invalidate(clearModels: boolean) {
    pending?.abort();
    pending = undefined;
    testButton.disabled = fetchButton.disabled = false;
    if (clearModels) {
      models.replaceChildren();
      models.hidden = true;
    }
  }
  function show(id: Provider) {
    const config = loadAiConfig(id);
    const preset = providers[id];
    provider.value = id;
    field("setAiHint").textContent = preset.hint;
    base.value = config.base;
    key.value = config.key;
    key.placeholder = id === "openai" || id === "deepseek" ? "必填" : "本机服务未启用鉴权时可留空";
    model.value = config.model;
    model.placeholder = preset.model || "输入模型 ID";
  }
  function save() {
    const profile = { provider: provider.value as Provider, base: base.value, key: key.value, model: model.value };
    persisted = saveAiProfile(profile);
    try {
      validateAiConfig(profile);
      report(persisted ? "已保存" : "配置可用");
    } catch (error) {
      report((error as Error).message);
    }
    return profile;
  }
  async function run(action: "models" | "test") {
    invalidate(action === "models");
    const config = save();
    const current = pending = new AbortController();
    testButton.disabled = fetchButton.disabled = true;
    try {
      if (action === "models") {
        report("正在获取模型…");
        const ids = await listAiModels(config);
        if (current.signal.aborted) return;
        models.replaceChildren(new Option("请选择对话模型", ""), ...ids.map(id => new Option(id, id)));
        models.value = ids.includes(model.value) ? model.value : "";
        models.hidden = false;
        report(`获取到 ${ids.length} 个模型，请选择支持对话的模型。`);
        models.focus();
      } else {
        report("测试中…");
        await requestReadingAi(config, [{ role: "user", content: "只回复：连接成功" }], current.signal);
        if (!current.signal.aborted) report("连接成功");
      }
    } catch (error) {
      if (!current.signal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        report(action === "models" ? `${message} 也可手动填写模型 ID。` : message, true);
      }
    } finally {
      if (pending === current) {
        testButton.disabled = fetchButton.disabled = false;
        pending = undefined;
      }
    }
  }

  for (const [id, preset] of Object.entries(providers)) provider.add(new Option(preset.name, id));
  show(loadAiConfig().provider);
  provider.addEventListener("change", () => {
    invalidate(true);
    show(provider.value as Provider);
    save();
  });
  for (const input of [base, key, model]) {
    input.addEventListener("input", () => {
      invalidate(input !== model);
      if (input === base && key.value) {
        key.value = "";
        report("地址已修改，请重新填写 API Key。");
      } else report("");
      if (input === model) models.value = model.value;
    });
    input.addEventListener("change", save);
  }
  models.addEventListener("change", () => {
    if (!models.value) return;
    invalidate(false);
    model.value = models.value;
    save();
  });
  fetchButton.addEventListener("click", () => void run("models"));
  testButton.addEventListener("click", () => void run("test"));
}
