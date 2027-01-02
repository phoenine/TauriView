import { isTauri } from "../runtime";
import html from "./listening-settings.html?raw";
import {
  COSY_BASE,
  COSY_DEFAULT_MODEL,
  COSY_LEGACY_MODEL,
  SPEED_VALUES,
  TTS_PREFIX,
  baseHint,
  buildSpeechProfile,
  cacheDescription,
  cosyViewState,
  downloadStats,
  formatSpeedLabel,
  loadApiKey,
  previewDisabled,
  readTtsConfig,
  resolveCustomProbe,
  sanitizeEngine,
  saveApiKey,
  validateEndpoint,
  type CosyStatus,
  type CustomConnState,
  type Engine,
  type SpeechVoice,
} from "./speech-config";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const prefix = TTS_PREFIX;

async function native<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!("__TAURI_INTERNALS__" in window)) throw new Error("请在桌面应用中使用语音服务。");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(command, args);
}

const invokeNative = (command: string, args?: Record<string, unknown>): Promise<unknown> =>
  native(command, args);

interface ReferencePick {
  path: string;
  name: string;
  size: number;
}

export function speechSettings(stop: () => void, preview: () => void) {
  const pane = document.querySelector<HTMLElement>('.sp-pane[data-pane="listening"]')!;
  pane.insertAdjacentHTML("beforeend", html);

  const select = (id: string) => $<HTMLSelectElement>(id);
  const engine = select("macEngine");
  const preload = select("macPreload");
  const speed = select("listenSpeed");
  const rate = select("macSpeechRate");
  const cosyVoice = select("macCosyVoice");
  const base = $<HTMLInputElement>("macSpeechBase");
  const apiKey = $<HTMLInputElement>("macSpeechKey");
  const model = $<HTMLInputElement>("macSpeechModel");
  const voice = $<HTMLInputElement>("macSpeechVoice");
  const persist = $<HTMLButtonElement>("macPersist");
  const check = $<HTMLButtonElement>("macSpeechCheck");
  const listen = $<HTMLButtonElement>("macSpeechPreview");
  const fallbackSystem = $<HTMLButtonElement>("macFallbackSystem");
  const status = $("macSpeechStatus");

  const config = readTtsConfig(localStorage);
  const saved = (key: string) => localStorage.getItem(prefix + key);
  const save = (key: string, value: string) => localStorage.setItem(prefix + key, value);

  let change = 0;
  let previewing = false;
  let generation = 0;
  let persistChecked = config.persist;
  let pollTimer: number | null = null;
  let cosyModelId = COSY_DEFAULT_MODEL;
  let keyDirty = false;
  let lastPersistedKey = "";
  let cacheBytes = 0;

  let cosyState: CosyStatus = {
    supported: true,
    ready: false,
    model_dir: null,
    project_dir: null,
    voices: [],
    skipped: [],
    download: { status: "idle", done: 0, total: 0, percent: 0, phase: "", error: "" },
  };
  let customConn: CustomConnState = "idle";
  let customConnMsg = "";
  let customModels: string[] = [];
  let customVoices: SpeechVoice[] = [];

  const system = () => engine.value === "system";
  const cosy = () => engine.value === "cosy";

  // Speed options mirror the prototype while keeping the shared player select in sync.
  rate.replaceChildren(
    ...SPEED_VALUES.map((value) => new Option(formatSpeedLabel(value), value)),
  );
  speed.replaceChildren(
    ...SPEED_VALUES.map((value) => new Option(formatSpeedLabel(value), value)),
  );
  engine.value = config.engine ?? "cosy";
  preload.value = config.preload;
  persist.setAttribute("aria-pressed", String(persistChecked));
  rate.value = speed.value = config.speed || "1";
  base.value = config.base;
  apiKey.value = config.apiKeyFallback;
  lastPersistedKey = config.apiKeyFallback.trim();
  model.value = config.model;
  voice.value = config.voice;

  rate.onchange = () => {
    speed.value = rate.value;
    speed.dispatchEvent(new Event("change"));
  };
  speed.addEventListener("change", () => {
    rate.value = speed.value;
    save("speed", speed.value);
  });
  preload.onchange = () => save("preload", preload.value);
  persist.onclick = () => {
    persistChecked = !persistChecked;
    persist.setAttribute("aria-pressed", String(persistChecked));
    save("persist", String(persistChecked));
    void cache();
  };

  function selectedCosyVoice() {
    return cosyState.voices.find((item) => item.id === cosyVoice.value) ?? cosyState.voices[0];
  }

  function profile() {
    return buildSpeechProfile({
      engine: engine.value as Engine,
      cosyModel: cosyModelId,
      cosyVoice: selectedCosyVoice()?.id || saved("cosyVoice") || "",
      cosyRevision: selectedCosyVoice()?.fingerprint || saved("revision") || "",
      custom: {
        base: base.value,
        model: model.value,
        voice: voice.value,
        apiKey: apiKey.value,
      },
    });
  }

  function report(message: string, error = false) {
    status.textContent = message;
    status.className = "sp-desc" + (error ? " is-error" : previewing ? " is-info" : "");
    fallbackSystem.hidden = !(error && !system());
  }

  function previewState(active: boolean, message: string, error = false) {
    previewing = active;
    listen.classList.toggle("is-previewing", active);
    if (active) {
      listen.innerHTML =
        '<span class="mac-wave" aria-hidden="true"><i></i><i></i><i></i></span>停止试听';
    } else {
      listen.textContent = "试听";
    }
    report(message, error);
  }

  function defaultStatus(): string {
    if (system()) return "用一段短句试听当前声音。";
    if (cosy()) {
      if (!cosyState.supported) return "当前芯片不支持 CosyVoice 3。";
      if (cosyState.download.status === "downloading") {
        return cosyState.download.phase || "正在下载 CosyVoice 3 模型…";
      }
      return cosyState.ready && cosyState.voices.length
        ? `已就绪 · ${selectedCosyVoice()?.name ?? ""}`
        : "下载或选择 CosyVoice 3 模型后即可试听。";
    }
    if (customConn === "error" || customConn === "invalid") {
      return customConnMsg || "服务未连接。";
    }
    return "可检测连接或直接试听。";
  }

  function syncStatusDefault() {
    if (!previewing) report(defaultStatus(), false);
  }

  function stopDownloadPoll() {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startDownloadPoll() {
    if (pollTimer !== null) return;
    pollTimer = window.setInterval(() => {
      if (pane.hidden || $("settingsView").hidden) {
        stopDownloadPoll();
        return;
      }
      void fetchCosyStatus();
    }, 500);
  }

  function renderComboMenu(
    menuEl: HTMLElement,
    items: { id: string; label: string; lang?: string }[],
    currentVal: string,
    onPick: (id: string) => void,
  ) {
    menuEl.replaceChildren();
    for (const item of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mac-combo-item" + (item.id === currentVal ? " selected" : "");
      const title = document.createElement("span");
      title.textContent = item.label;
      btn.append(title);
      const right = item.lang
        ? `${item.id} · ${item.lang}`
        : item.label !== item.id
          ? item.id
          : "";
      if (right) {
        const small = document.createElement("small");
        small.textContent = right;
        btn.append(small);
      }
      btn.onclick = () => onPick(item.id);
      menuEl.append(btn);
    }
  }

  function renderShared() {
    $("macQueueSettings").hidden = system();
    $("macCacheSize").textContent = cacheDescription(cacheBytes, persistChecked);
    const disabled = previewDisabled({
      engine: engine.value as Engine,
      previewing,
      cosyReady: cosyState.ready,
      cosyVoices: cosyState.voices.length,
      customCheck: validateEndpoint(base.value),
      customModel: model.value,
      customVoice: voice.value,
    });
    listen.disabled = disabled;
    if (!previewing) listen.textContent = "试听";
  }

  function renderCosyCard() {
    const show = cosy();
    $("macCosyCard").hidden = !show;
    if (!show) return;
    const view = cosyViewState(cosyState);
    const ready = view === "ready";
    $("macCosySetupRow").hidden = ready;
    $("macCosyVoiceRow").hidden = !ready;
    $("macCosyModelRow").hidden = !ready;

    if (!ready) {
      const row = $("macCosySetupRow");
      row.replaceChildren();
      if (view === "intel") {
        row.innerHTML = `
          <div class="sp-text">
            <div class="sp-label">当前芯片不支持 CosyVoice 3</div>
            <div class="sp-desc">MLX 需要 Apple Silicon，可改用自定义 TTS 或系统语音。</div>
          </div>
          <div class="mac-speech-actions">
            <button class="sp-btn primary" type="button" id="macIntelToSystem">改用系统语音</button>
          </div>
        `;
        $("macIntelToSystem").onclick = () => switchEngine("system");
      } else if (view === "downloading") {
        const download = cosyState.download;
        row.innerHTML = `
          <div class="mac-dl-wrap">
            <div class="mac-dl-head">
              <span class="sp-label">${download.phase || "正在下载 CosyVoice 3 模型…"}</span>
              <span class="mac-dl-stats">${downloadStats(download)}</span>
            </div>
            <div class="mac-dl-track"><div class="mac-dl-fill" style="width:${download.percent}%"></div></div>
            <div class="mac-dl-foot">
              <button class="sp-btn" type="button" id="macDlCancel">取消</button>
            </div>
          </div>
        `;
        $("macDlCancel").onclick = () => void cancelDownload();
      } else if (view === "download-error") {
        const download = cosyState.download;
        row.innerHTML = `
          <div class="sp-text">
            <div class="sp-label mac-err-text">模型下载未完成</div>
            <div class="sp-desc"></div>
          </div>
          <div class="mac-speech-actions">
            <button class="sp-btn" type="button" id="macPickModelFolder">选择模型文件夹…</button>
            <button class="sp-btn primary" type="button" id="macRetryDownload">重试</button>
          </div>
        `;
        row.querySelector(".sp-desc")!.textContent = download.error || "下载中断，已保留断点。";
        $("macPickModelFolder").onclick = () => void selectModelFolder();
        $("macRetryDownload").onclick = () => void startDownload();
      } else if (view === "missing-env") {
        row.innerHTML = `
          <div class="sp-text">
            <div class="sp-label">未检测到 CosyVoice 3 工程</div>
            <div class="sp-desc">选择已有的 mlx-audio-plus 工程文件夹。</div>
          </div>
          <div class="mac-speech-actions">
            <button class="sp-btn primary" type="button" id="macPickProjectFolder">选择工程文件夹…</button>
          </div>
        `;
        $("macPickProjectFolder").onclick = () => void selectModelFolder();
      } else {
        row.innerHTML = `
          <div class="sp-text">
            <div class="sp-label">未检测到 CosyVoice 3 模型</div>
            <div class="sp-desc">下载模型，或选择已有的模型文件夹。</div>
          </div>
          <div class="mac-speech-actions">
            <button class="sp-btn" type="button" id="macPickModelFolder">选择模型文件夹…</button>
            <button class="sp-btn primary" type="button" id="macStartModelDl">下载模型</button>
          </div>
        `;
        $("macPickModelFolder").onclick = () => void selectModelFolder();
        $("macStartModelDl").onclick = () => void startDownload();
      }
      return;
    }

    cosyVoice.replaceChildren();
    if (cosyState.voices.length === 0) {
      cosyVoice.add(new Option("暂无可用音色", ""));
      cosyVoice.disabled = true;
      $("macCosyVoiceDesc").textContent = "未找到参考音色，可点击右侧导入。";
    } else {
      cosyVoice.disabled = false;
      for (const item of cosyState.voices) cosyVoice.add(new Option(item.name, item.id));
      const preferred = saved("cosyVoice");
      cosyVoice.value = preferred && cosyState.voices.some((item) => item.id === preferred)
        ? preferred
        : cosyState.voices[0].id;
      $("macCosyVoiceDesc").textContent = selectedCosyVoice()?.mode || "";
    }
    const modelDesc = $("macCosyModelDesc");
    modelDesc.textContent = cosyState.model_dir || cosyState.project_dir || "";
    modelDesc.title = modelDesc.textContent;
  }

  function renderCustomCard() {
    const show = engine.value === "custom";
    $("macCustomCard").hidden = !show;
    if (!show) return;
    const urlCheck = validateEndpoint(base.value);
    base.classList.toggle("is-invalid", !urlCheck.ok && !urlCheck.empty);

    const pill = $("macCustomConnPill");
    if (customConn === "connected" || customConn === "nolist") {
      pill.hidden = false;
      pill.className = "mac-pill is-ok";
      pill.innerHTML = '<span class="mac-pill-dot"></span>已连接';
    } else if (customConn === "checking") {
      pill.hidden = false;
      pill.className = "mac-pill is-info";
      pill.textContent = "检测中…";
    } else if (customConn === "error" || customConn === "invalid") {
      pill.hidden = false;
      pill.className = "mac-pill is-err";
      pill.innerHTML = '<span class="mac-pill-dot"></span>未连接';
    } else {
      pill.hidden = true;
    }

    const hint = $("macSpeechBaseHint");
    const baseInfo = baseHint(urlCheck, customConn === "error" ? customConnMsg : "");
    hint.className = "sp-desc" + (baseInfo.kind === "error" ? " is-error" : baseInfo.kind === "warn" ? " is-warn" : "");
    if (baseInfo.kind === "default") {
      hint.innerHTML = "支持本机或云端 <code>/audio/speech</code> 接口。";
    } else {
      hint.textContent = baseInfo.text;
    }

    const hasModels = customModels.length > 0;
    $("macModelToggle").hidden = !hasModels;
    $("macModelComboBox").classList.toggle("no-list", !hasModels);
    $("macSpeechModelHint").textContent = hasModels
      ? `已识别 ${customModels.length} 个模型，可下拉选择或手动编辑。`
      : "检测后自动识别，也可手动输入。";
    renderComboMenu(
      $("macModelMenu"),
      customModels.map((id) => ({ id, label: id })),
      model.value.trim(),
      (id) => {
        model.value = id;
        save("model", id);
        $("macModelMenu").hidden = true;
        report("已更新模型，可试听确认。");
        renderCustomCard();
        renderShared();
      },
    );

    const hasVoices = customVoices.length > 0;
    $("macVoiceToggle").hidden = !hasVoices;
    $("macVoiceComboBox").classList.toggle("no-list", !hasVoices);
    $("macSpeechVoiceHint").textContent = hasVoices
      ? `已识别 ${customVoices.length} 个音色，也可手动输入。`
      : customConn === "nolist"
        ? "服务未提供音色列表，请手动填写音色 ID 后试听。"
        : "支持自动探测，未提供列表时手动填写。";
    renderComboMenu($("macVoiceMenu"), customVoices, voice.value.trim(), (id) => {
      voice.value = id;
      save("voice", id);
      $("macVoiceMenu").hidden = true;
      report("已更新音色，可试听确认。");
      renderCustomCard();
      renderShared();
    });
  }

  function showEngine() {
    ++change;
    const current = engine.value as Engine;
    $("macSystemVoice").hidden = current !== "system";
    $("macEngineHint").textContent =
      current === "system"
        ? "使用 macOS 内置声音。"
        : current === "cosy"
          ? "本机 CosyVoice 3 离线语音。"
          : "连接本机或云端 TTS 服务。";
    $("macModelMenu").hidden = true;
    $("macVoiceMenu").hidden = true;
    renderCosyCard();
    renderCustomCard();
    renderShared();
    syncStatusDefault();
  }

  function switchEngine(next: Engine) {
    stop();
    persistKey();
    engine.value = next;
    save("engine", next);
    showEngine();
    void refreshSettings();
  }

  async function cache(clear = false) {
    try {
      cacheBytes = await native<number>("speech_cache", { clear });
      $("macCacheSize").textContent = cacheDescription(cacheBytes, persistChecked);
    } catch (e) {
      $("macCacheSize").textContent = String(e);
    }
  }

  function applyCosyStatus(next: CosyStatus) {
    cosyState = next;
    if (cosyState.download.status === "downloading") startDownloadPoll();
    else stopDownloadPoll();
    renderCosyCard();
    renderShared();
    syncStatusDefault();
  }

  async function fetchCosyStatus() {
    try {
      const next = await native<CosyStatus>("cosy_status");
      applyCosyStatus(next);
    } catch (e) {
      stopDownloadPoll();
      if (cosy()) report(String(e), true);
    }
  }

  async function selectModelFolder() {
    stop();
    try {
      const updated = await native<CosyStatus | null>("cosy_select_model_dir");
      if (!updated) return;
      applyCosyStatus(updated);
      if (!previewing) report("已选择模型文件夹，可试听确认。");
    } catch (e) {
      report(String(e), true);
    }
  }

  async function clearModelFolder() {
    stop();
    try {
      const updated = await native<CosyStatus>("cosy_clear_model_dir");
      $("macVoiceAuditSheet").hidden = true;
      applyCosyStatus(updated);
      report("已清除模型路径。");
    } catch (e) {
      report(String(e), true);
    }
  }

  async function startDownload() {
    stop();
    try {
      const updated = await native<CosyStatus>("cosy_download_start");
      applyCosyStatus(updated);
      startDownloadPoll();
      report("正在下载 CosyVoice 3 模型…");
    } catch (e) {
      report(String(e), true);
    }
  }

  async function cancelDownload() {
    try {
      const updated = await native<CosyStatus>("cosy_download_cancel");
      stopDownloadPoll();
      applyCosyStatus(updated);
    } catch (e) {
      report(String(e), true);
    }
  }

  async function refreshApiKey() {
    if (keyDirty) return;
    const loaded = await loadApiKey(localStorage, invokeNative);
    if (keyDirty) return;
    apiKey.value = loaded.value;
    lastPersistedKey = loaded.value.trim();
  }

  function persistKey() {
    const value = apiKey.value.trim();
    if (value === lastPersistedKey) return;
    lastPersistedKey = value;
    void saveApiKey(localStorage, invokeNative, value).catch(() => {});
  }

  async function checkCustomService() {
    stop();
    persistKey();
    const token = ++change;
    const urlCheck = validateEndpoint(base.value);
    if (!urlCheck.ok) {
      customConn = "invalid";
      customConnMsg = urlCheck.msg || "接口地址无效。";
      customModels = [];
      customVoices = [];
      renderCustomCard();
      renderShared();
      report(customConnMsg, true);
      return;
    }

    customConn = "checking";
    check.disabled = listen.disabled = true;
    renderCustomCard();
    report("正在检测语音服务…");

    const baseUrl = urlCheck.normalized ?? base.value.trim();
    const key = apiKey.value.trim() || null;
    try {
      const [modelsResult, voicesResult] = await Promise.allSettled([
        native<string[]>("speech_models", { base: baseUrl, apiKey: key }),
        native<SpeechVoice[]>("speech_voices", { base: baseUrl, apiKey: key }),
      ]);
      if (token !== change) return;
      const outcome = resolveCustomProbe({
        check: urlCheck,
        models:
          modelsResult.status === "fulfilled"
            ? { ok: true, value: modelsResult.value }
            : { ok: false, error: String(modelsResult.reason) },
        voices:
          voicesResult.status === "fulfilled"
            ? { ok: true, value: voicesResult.value }
            : { ok: false, error: String(voicesResult.reason) },
        currentModel: model.value,
        currentVoice: voice.value,
      });
      customConn = outcome.state;
      customConnMsg = outcome.error ? outcome.message : "";
      customModels = outcome.models;
      customVoices = outcome.voices;
      if (outcome.model && outcome.model !== model.value) {
        model.value = outcome.model;
        save("model", outcome.model);
      }
      if (outcome.voice && outcome.voice !== voice.value) {
        voice.value = outcome.voice;
        save("voice", outcome.voice);
      }
      renderCustomCard();
      renderShared();
      report(outcome.message, outcome.error);
    } catch (e) {
      if (token !== change) return;
      customConn = "error";
      customConnMsg = String(e);
      customModels = [];
      customVoices = [];
      renderCustomCard();
      renderShared();
      report(customConnMsg, true);
    } finally {
      check.disabled = listen.disabled = false;
      renderShared();
    }
  }

  function openAuditSheet() {
    const list = $("macAuditList");
    list.replaceChildren();
    if (!cosyState.voices.length && !cosyState.skipped.length) {
      const empty = document.createElement("div");
      empty.className = "mac-audit-row";
      empty.textContent = "未发现可用音色。";
      list.append(empty);
    }
    for (const item of cosyState.voices) {
      const row = document.createElement("div");
      row.className = "mac-audit-row";
      const left = document.createElement("div");
      const name = document.createElement("div");
      name.className = "mac-audit-name";
      name.textContent = item.name;
      const source = document.createElement("div");
      source.className = "mac-audit-sub";
      source.textContent = item.source;
      left.append(name, source);
      const pill = document.createElement("span");
      pill.className = "mac-pill is-ok";
      pill.textContent = "可用";
      row.append(left, pill);
      list.append(row);
    }
    for (const skipped of cosyState.skipped) {
      const row = document.createElement("div");
      row.className = "mac-audit-row";
      const left = document.createElement("div");
      const name = document.createElement("div");
      name.className = "mac-audit-name muted";
      name.textContent = skipped.id;
      const source = document.createElement("div");
      source.className = "mac-audit-sub";
      source.textContent = skipped.reason;
      left.append(name, source);
      const pill = document.createElement("span");
      pill.className = "mac-pill is-warn";
      pill.textContent = "已忽略";
      row.append(left, pill);
      list.append(row);
    }
    $("macVoiceAuditSheet").hidden = false;
  }

  let importPath = "";
  function showImportError(message: string) {
    const error = $("macImportError");
    error.textContent = message;
    error.className = "sp-desc is-error";
    error.hidden = false;
  }

  function openImportSheet() {
    importPath = "";
    $<HTMLInputElement>("macImportName").value = "";
    $<HTMLTextAreaElement>("macImportRefText").value = "";
    $("macImportFileName").textContent = "尚未选择音频";
    $("macImportFileMeta").textContent = "支持 WAV / M4A / MP3 / FLAC";
    $("macImportError").hidden = true;
    $("macImportVoiceSheet").hidden = false;
  }

  async function pickImportAudio() {
    try {
      const picked = await native<ReferencePick | null>("cosy_pick_reference_audio");
      if (!picked) return;
      importPath = picked.path;
      $("macImportFileName").textContent = picked.name;
      $("macImportFileMeta").textContent = `${Math.max(1, Math.round(picked.size / 1024))} KB`;
      $("macImportError").hidden = true;
      const nameInput = $<HTMLInputElement>("macImportName");
      if (!nameInput.value.trim()) {
        nameInput.value = picked.name.replace(/\.[^.]+$/, "");
      }
    } catch (e) {
      showImportError(String(e));
    }
  }

  async function confirmImport() {
    const nameInput = $<HTMLInputElement>("macImportName");
    const name = nameInput.value.trim();
    const refText = $<HTMLTextAreaElement>("macImportRefText").value.trim();
    if (!name) {
      showImportError("请填写音色名称。");
      return;
    }
    if (!importPath) {
      showImportError("请选择参考音频。");
      return;
    }
    $("macImportError").hidden = true;
    try {
      const result = await native<{ status: CosyStatus; voice_id: string } | null>(
        "cosy_import_voice",
        { sourcePath: importPath, name, refText },
      );
      if (!result) return;
      save("cosyVoice", result.voice_id);
      applyCosyStatus(result.status);
      $("macImportVoiceSheet").hidden = true;
      report(`已添加并选中「${name}」。`);
    } catch (e) {
      showImportError(String(e));
    }
  }

  async function refreshSettings() {
    persistKey();
    void refreshApiKey();
    if (system()) return;
    void cache();
    if (cosy()) await fetchCosyStatus();
  }

  function applyDefaultEngine(supported: boolean) {
    if (config.engine) return;
    engine.value = sanitizeEngine(null, supported);
    showEngine();
  }

  showEngine();
  if (isTauri) {
    void native<CosyStatus>("cosy_status")
      .then((next) => {
        applyCosyStatus(next);
        applyDefaultEngine(next.supported);
        if (!pane.hidden) void refreshSettings();
      })
      .catch(() => {
        applyDefaultEngine(false);
      });
  }
  void refreshApiKey();

  engine.onchange = () => switchEngine(engine.value as Engine);
  cosyVoice.onchange = () => {
    stop();
    save("cosyVoice", cosyVoice.value);
    const current = selectedCosyVoice();
    $("macCosyVoiceDesc").textContent = current?.mode || "";
    report(`已切换音色：${current?.name ?? cosyVoice.value}。`);
  };
  $("macCosyChangeFolder").onclick = () => void selectModelFolder();
  $("macCosyAudit").onclick = () => openAuditSheet();
  $("macCosyImport").onclick = () => openImportSheet();
  $("macImportClose").onclick = $("macImportCancel").onclick = () => {
    $("macImportVoiceSheet").hidden = true;
  };
  $("macImportVoiceSheet").onclick = (event) => {
    if (event.target === $("macImportVoiceSheet")) $("macImportVoiceSheet").hidden = true;
  };
  $("macImportPick").onclick = () => void pickImportAudio();
  $("macImportConfirm").onclick = () => void confirmImport();

  $("macAuditClose").onclick = $("macAuditDone").onclick = () => {
    $("macVoiceAuditSheet").hidden = true;
  };
  $("macVoiceAuditSheet").onclick = (event) => {
    if (event.target === $("macVoiceAuditSheet")) $("macVoiceAuditSheet").hidden = true;
  };
  $("macAuditRescan").onclick = async () => {
    await fetchCosyStatus();
    openAuditSheet();
  };
  $("macAuditClearModel").onclick = () => void clearModelFolder();

  base.oninput = () => {
    stop();
    ++change;
    save("base", base.value.trim());
    customConn = "idle";
    customConnMsg = "";
    customModels = [];
    customVoices = [];
    renderCustomCard();
    renderShared();
    report("设置已更新，可重新试听。");
  };
  model.oninput = () => {
    stop();
    ++change;
    save("model", model.value.trim());
    renderCustomCard();
    renderShared();
    report("设置已更新，可重新试听。");
  };
  voice.oninput = () => {
    stop();
    ++change;
    save("voice", voice.value.trim());
    renderCustomCard();
    renderShared();
    report("设置已更新，可重新试听。");
  };
  apiKey.oninput = () => {
    keyDirty = true;
    stop();
    ++change;
    report("设置已更新，可重新试听。");
  };
  apiKey.onchange = () => persistKey();

  $("macModelToggle").onclick = (event) => {
    event.stopPropagation();
    $("macVoiceMenu").hidden = true;
    $("macModelMenu").hidden = !$("macModelMenu").hidden;
  };
  $("macVoiceToggle").onclick = (event) => {
    event.stopPropagation();
    $("macModelMenu").hidden = true;
    $("macVoiceMenu").hidden = !$("macVoiceMenu").hidden;
  };
  document.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null;
    if (!target?.closest("#macModelCombo")) $("macModelMenu").hidden = true;
    if (!target?.closest("#macVoiceCombo")) $("macVoiceMenu").hidden = true;
  });

  check.onclick = () => void checkCustomService();
  fallbackSystem.onclick = () => switchEngine("system");
  $("macClear").onclick = () => {
    stop();
    void cache(true);
  };
  listen.onclick = () => {
    persistKey();
    if (previewing) stop();
    else preview();
  };

  const observer = new MutationObserver(() => {
    if (pane.hidden || $("settingsView").hidden) {
      stopDownloadPoll();
      persistKey();
      if (previewing) stop();
    }
  });
  for (const element of [pane, $("settingsView")]) {
    observer.observe(element, { attributes: true, attributeFilter: ["hidden"] });
  }

  async function generate(input: string, sample = false): Promise<ArrayBuffer> {
    const token = generation;
    const request = () => {
      const cfg = profile();
      return native<ArrayBuffer>("speech_wav", {
        profile: cfg,
        input,
        persist: !sample && persistChecked,
      });
    };
    try {
      return await request();
    } catch (e) {
      const message = String(e);
      if (cosy() && token === generation && (message.includes("未连接") || message.includes("未启动"))) {
        await native("cosy_start");
        if (token !== generation) throw new Error("已切换语音设置");
        try {
          const ids = await native<string[]>("speech_models", { base: COSY_BASE, apiKey: null });
          if (ids.includes(COSY_DEFAULT_MODEL)) cosyModelId = COSY_DEFAULT_MODEL;
          else if (ids.includes(COSY_LEGACY_MODEL)) cosyModelId = COSY_LEGACY_MODEL;
        } catch {
          /* keep default model id */
        }
        return request();
      }
      if (
        cosy() &&
        token === generation &&
        cosyModelId === COSY_DEFAULT_MODEL &&
        (message.includes("HTTP 422") || message.includes("HTTP 400"))
      ) {
        // Compatibility with the original single-voice try-soft-voice.py service.
        cosyModelId = COSY_LEGACY_MODEL;
        try {
          return await request();
        } catch (retryError) {
          cosyModelId = COSY_DEFAULT_MODEL;
          throw retryError;
        }
      }
      throw e;
    }
  }

  return {
    system,
    generate,
    cancel: () => {
      generation++;
    },
    refreshSettings,
    previewState,
    preload: () => Number(preload.value),
  };
}
