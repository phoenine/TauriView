import { isTauri } from "../runtime";
import html from "./listening-settings.html?raw";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const preset = { base: "http://127.0.0.1:7861/v1", model: "cosyvoice3-soft", voice: "soft" };
const prefix = "tauriview.mac.tts.";
async function native<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!("__TAURI_INTERNALS__" in window)) throw new Error("请在桌面应用中使用本地语音服务。");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(command, args);
}

export function speechSettings(stop: () => void, preview: () => void) {
  const pane = document.querySelector<HTMLElement>('.sp-pane[data-pane="listening"]')!;
  pane.insertAdjacentHTML("beforeend", html);
  const select = (id: string) => $<HTMLSelectElement>(id);
  const engine = select("macEngine"), preload = select("macPreload"), speed = select("listenSpeed"), rate = select("macSpeechRate");
  const base = $<HTMLInputElement>("macSpeechBase"), model = $<HTMLInputElement>("macSpeechModel");
  const voice = $<HTMLInputElement>("macSpeechVoice"), persist = $<HTMLInputElement>("macPersist");
  const project = $<HTMLButtonElement>("macProject"), check = $<HTMLButtonElement>("macSpeechCheck");
  const forget = $<HTMLButtonElement>("macForget");
  const listen = $<HTMLButtonElement>("macSpeechPreview"), status = $("macSpeechStatus");
  const saved = (key: string) => localStorage.getItem(prefix + key);
  const save = (key: string, value: string) => localStorage.setItem(prefix + key, value);
  let change = 0;
  let previewing = false;
  let generation = 0;
  const system = () => engine.value === "system";
  const cosy = () => engine.value === "cosy";
  const profile = () => cosy() ? { ...preset, revision: saved("revision") ?? "" } : { base: base.value.trim(), model: model.value.trim(), voice: voice.value.trim() };
  engine.value = saved("engine") || "system";
  preload.value = saved("preload") ?? "3";
  persist.checked = saved("persist") !== "false";
  rate.innerHTML = speed.innerHTML;
  rate.value = speed.value = saved("speed") || "1";
  rate.onchange = () => { speed.value = rate.value; speed.dispatchEvent(new Event("change")); };
  speed.addEventListener("change", () => { rate.value = speed.value; save("speed", speed.value); });
  preload.onchange = () => save("preload", preload.value);
  persist.onchange = () => save("persist", String(persist.checked));

  function report(message: string, error = false) {
    status.textContent = message;
    status.classList.toggle("error", error);
  }
  function previewState(active: boolean, message: string, error = false) {
    previewing = active;
    listen.textContent = active ? "停止试听" : "试听";
    report(message, error);
  }
  function showEngine() {
    ++change;
    $("macSystemVoice").hidden = !system();
    $("macSpeechService").hidden = $("macQueueSettings").hidden = check.hidden = system();
    $("macSpeechBaseRow").hidden = cosy();
    $("macSpeechModelRow").hidden = cosy();
    $("macProjectRow").hidden = !cosy();
    $("macEngineHint").textContent = system() ? "使用已安装的系统声音，无需运行模型。" :
      cosy() ? "使用本机 MLX 服务与已调好的轻声女声。" : "连接兼容 OpenAI 语音合成格式的本机服务。";
    $("macSpeechModelHint").textContent = cosy() ? "使用工程内的 CosyVoice3 模型。" : "可手动输入，或检测连接后从列表选择。";
    $("macSpeechVoiceHint").textContent = cosy() ? "沿用本地工程的参考录音与语速。" : "填写服务支持的音色 ID。";
    $("macModelOptions").replaceChildren();
    for (const [key, field] of [["base", base], ["model", model], ["voice", voice]] as const) {
      field.readOnly = cosy();
      field.value = cosy() ? preset[key] : saved(key) ?? "";
    }
    voice.value = cosy() ? "轻声女声 · soft" : voice.value;
    report(system() ? "用一段短句试听当前声音。" : "可检测服务或直接试听。");
  }
  async function cache(clear = false) {
    try {
      const bytes = await native<number>("speech_cache", { clear });
      $("macCacheSize").textContent = `已用 ${(bytes / 1048576).toFixed(1)} MB，最多 256 MB，自动清理较早的音频。`;
    } catch (e) { $("macCacheSize").textContent = String(e); }
  }
  async function projectInfo(choose = false) {
    const root = await native<string | null>("cosy_project", { choose });
    if (!root && choose) return false;
    if (choose) save("revision", crypto.randomUUID());
    forget.hidden = !root;
    project.textContent = root ? "更换工程" : "选择工程并启动";
    $("macProjectHint").textContent = root ? "已授权按需启动 · " + root :
      "选择可信的 mlx-audio-plus 目录，授权运行语音脚本。已自行启动服务时可跳过。";
    return !!root;
  }
  async function checkService(choose = false) {
    stop();
    const token = ++change;
    const cfg = profile();
    project.disabled = forget.disabled = check.disabled = listen.disabled = true;
    report(choose ? "等待选择工程…" : "正在检测本机服务…");
    try {
      if (choose) {
        if (!await projectInfo(true)) { report("已取消选择工程。"); return; }
        if (token !== change) return;
        report("正在加载 CosyVoice 3…");
        await native("cosy_start");
      }
      const ids = await native<string[]>("speech_models", { base: cfg.base });
      if (token !== change) return;
      $("macModelOptions").replaceChildren(...ids.map(id => new Option(id, id)));
      if (cosy() && !ids.includes(preset.model)) throw new Error("服务未提供 cosyvoice3-soft 模型。");
      report(cosy() ? "已连接 · 轻声女声" : `已连接，找到 ${ids.length} 个模型。请试听确认音色。`);
    } catch (e) {
      if (token === change) report(String(e) + (cosy() ? "" : " 可直接试听不提供模型列表的服务。"), true);
    } finally {
      project.disabled = forget.disabled = check.disabled = listen.disabled = false;
    }
  }

  async function refreshSettings() {
    if (system()) return;
    void cache();
    if (cosy()) {
      try { await projectInfo(); }
      catch (e) { forget.hidden = false; $("macProjectHint").textContent = String(e); }
    }
  }
  showEngine();
  if (isTauri && !saved("engine")) {
    void native<boolean>("cosy_available").then(found => {
      if (found && !saved("engine")) {
        engine.value = "cosy";
        showEngine();
        if (!pane.hidden) void refreshSettings();
      }
    }).catch(() => {}); // System speech remains available without a local installation.
  }
  engine.onchange = () => { stop(); save("engine", engine.value); showEngine(); void refreshSettings(); };
  for (const [key, field] of [["base",base], ["model",model], ["voice",voice]] as const) {
    field.oninput = () => {
      if (cosy()) return;
      stop(); ++change;
      save(key, field.value.trim());
      if (field === base) $("macModelOptions").replaceChildren();
      report("设置已更新，可重新试听。");
    };
  }
  forget.onclick = async () => {
    stop();
    const token = ++change;
    try {
      await native("cosy_forget");
      if (token !== change) return;
      await projectInfo();
      report("已取消按需启动授权。自行启动的服务不受影响。");
    } catch (e) { report(String(e), true); }
  };
  check.onclick = () => void checkService();
  project.onclick = () => void checkService(true);
  $("macClear").onclick = () => { stop(); void cache(true); };
  listen.onclick = () => { if (previewing) stop(); else preview(); };
  const observer = new MutationObserver(() => {
    if (previewing && (pane.hidden || $("settingsView").hidden)) stop();
  });
  for (const el of [pane, $("settingsView")]) observer.observe(el, { attributes: true, attributeFilter: ["hidden"] });

  async function generate(input: string, sample = false): Promise<ArrayBuffer> {
    const cfg = profile(), token = generation;
    const request = () => native<ArrayBuffer>("speech_wav", { profile: cfg, input, persist: !sample && persist.checked });
    try { return await request(); }
    catch (e) {
      if (!cosy() || token !== generation || !String(e).includes("本机语音服务未连接")) throw e;
      await native("cosy_start");
      if (token !== generation) throw new Error("已切换语音设置");
      return request();
    }
  }
  const engineLabel = () => system() ? "系统朗读" : cosy() ? "CosyVoice3" : "本机服务";
  const useSystem = () => {
    if (system()) return;
    engine.value = "system";
    engine.dispatchEvent(new Event("change"));
  };
  return { system, engineLabel, useSystem, generate, cancel: () => { generation++; }, refreshSettings, previewState, preload: () => Number(preload.value) };
}
