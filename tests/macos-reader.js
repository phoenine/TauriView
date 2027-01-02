window.addEventListener("load", async () => {
  const report = value => window.webkit.messageHandlers.report.postMessage(value);
  // Hidden WKWebView can heavily throttle setTimeout; MessageChannel macrotasks
  // keep polling responsive without relying on timer scheduling.
  const yieldTask = () => new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => resolve();
    channel.port2.postMessage(0);
  });
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  // Headless/hidden WKWebView can reject programmatic autoplay with NotAllowedError
  // even when mediaTypesRequiringUserActionForPlayback is empty. Real playback is
  // still used when allowed; otherwise settings previews complete via an ended event.
  const originalPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const element = this;
    const result = originalPlay.call(this);
    if (!result || typeof result.catch !== "function") return result;
    return result.catch((error) => {
      const settings = document.getElementById("settingsView");
      if (error?.name === "NotAllowedError" && settings && !settings.hidden) {
        void yieldTask().then(() => {
          element.dispatchEvent(new Event("ended"));
        });
        return;
      }
      throw error;
    });
  };
  const waitTimeoutMs = 20000;
  async function until(predicate, message, timeoutMs = waitTimeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (predicate()) return;
      if (Date.now() >= deadline) {
        const text = typeof message === "function" ? message() : message;
        throw new Error(text);
      }
      await yieldTask();
    }
  }

  try {
    const { openEpub } = await import("tauri://localhost/assets/__READER__");
    await until(() => document.getElementById("setTtsVoice"), "macOS listening settings not initialized");
    if (document.getElementById("winMin") || document.getElementById("setTtsDownload")) {
      throw new Error("Windows controls in macOS build");
    }
    document.getElementById("railSettings").click();
    document.querySelector('.sn-item[data-pane="ai"]').click();
    const ai = name => document.getElementById("setAi" + name);
    function edit(name, value) {
      const element = ai(name);
      element.value = value;
      element.dispatchEvent(new Event("input"));
      element.dispatchEvent(new Event("change"));
    }
    if (!ai("Provider").getBoundingClientRect().width) throw Error("AI settings not visible");
    edit("Provider", "openai");
    if (ai("Base").value !== "https://api.openai.com/v1" || !ai("Model").value) throw Error("OpenAI preset");
    edit("Key", "fake-test-only");
    edit("Provider", "lmstudio");
    if (ai("Key").value || ai("Model").value || ai("Base").value !== "http://127.0.0.1:1234/v1") {
      throw Error("LM Studio profile isolation");
    }
    const originalFetch = window.fetch;
    try {
      window.fetch = async (url, options) => {
        if (url !== "http://127.0.0.1:1234/v1/models" || options.headers.Authorization) throw Error("model discovery");
        return Response.json({ data: [{ id: "local-test" }] });
      };
      ai("Fetch").click();
      await until(() => !ai("Models").hidden, "model picker unavailable");
      edit("Models", "local-test");
      if (ai("Model").value !== "local-test") throw Error("model selection");
      let resolveModels;
      window.fetch = () => new Promise(resolve => { resolveModels = resolve; });
      ai("Fetch").click();
      edit("Provider", "openai");
      resolveModels(Response.json({ data: [{ id: "stale" }] }));
      await delay(50);
      if (ai("Models").options.length || ai("Model").value === "stale") throw Error("stale model list");
    } finally { window.fetch = originalFetch; }
    if (!ai("Models").hidden || ai("Key").value !== "fake-test-only") throw Error("profile restoration");
    edit("Base", "https://different.invalid/v1");
    if (ai("Key").value) throw Error("key reused on a different host");
    edit("Provider", "lmstudio");
    if (ai("Model").value !== "local-test") throw Error("local model not retained");
    // Isolate the native boundary. WKWebView still decodes and plays the silent WAV.
    const control = name => document.getElementById(name);
    const change = (id, value) => {
      control(id).value = value;
      control(id).dispatchEvent(new Event("change"));
    };
    const calls = [];
    function silentWav() {
      const buffer = new ArrayBuffer(44 + 24000 * 2);
      const view = new DataView(buffer);
      const tag = (i, s) => [...s].forEach((c, j) => view.setUint8(i+j, c.charCodeAt(0)));
      tag(0, "RIFF"); view.setUint32(4, buffer.byteLength-8, true); tag(8, "WAVEfmt ");
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, 24000, true); view.setUint32(28, 48000, true);
      view.setUint16(32, 2, true); view.setUint16(34, 16, true);
      tag(36, "data"); view.setUint32(40, buffer.byteLength-44, true);
      return buffer;
    }
    const input = (id, value) => {
      const element = control(id);
      element.value = value;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    };
    let cosyStatus = {
      supported: true,
      ready: true,
      model_dir: "/tmp/Fun-CosyVoice3-0.5B-2512-8bit",
      project_dir: "/tmp/mlx-audio-plus",
      voices: [
        { id: "soft", name: "轻声女声 · soft", mode: "Zero-Shot · 1.16× 原调", source: "runtime/soft-voice/轻声女声-参考片段.wav", ref_path: "/tmp/soft.wav", ref_text: "", tempo: 1.15752, fingerprint: "fp-soft" },
        { id: "grimm", name: "格林童话 · 温柔女声 (grimm)", mode: "Zero-Shot", source: "runtime/grimm/voice.json", ref_path: "/tmp/grimm.wav", ref_text: "", tempo: 1.0, fingerprint: "fp-grimm" },
      ],
      skipped: [{ id: "story_e", reason: "参考音频缺失，已自动跳过" }],
      download: { status: "idle", done: 0, total: 0, percent: 0, phase: "", error: "" },
    };
    let cosyServiceMode = "multi";
    let keyConfigured = false;
    let keyStorage = "none";
    let keyBase = null;
    let keySetStorage = "keychain";
    let pickedPath = "";
    const keySetValues = [];
    const keyMigrateCalls = [];
    const speechCommands = [];
    const probe = { authFail: false, noModels: false };
    const detectCalls = [];
    const importCalls = [];
    const projectSelectCalls = [];
    let projectForgetCalls = 0;
    const speechBridge = { async invoke(command, args) {
      if (command === "speech_api_key_status") {
        return { configured: keyConfigured, storage: keyStorage, base: keyBase };
      }
      if (command === "speech_api_key_migrate") {
        keyMigrateCalls.push(args);
        if (keyConfigured) {
          return {
            outcome: "already_present",
            status: { configured: true, storage: keyStorage, base: keyBase },
          };
        }
        keyConfigured = true;
        keyStorage = "keychain";
        keyBase = args.base;
        return {
          outcome: "migrated",
          status: { configured: true, storage: "keychain", base: keyBase },
        };
      }
      if (command === "speech_api_key_set") {
        if (args.value === "sk-reject") throw Error("keychain denied");
        keySetValues.push(args.value);
        keyConfigured = true;
        keyStorage = keySetStorage;
        keyBase = args.base;
        return { configured: true, storage: keyStorage, base: keyBase };
      }
      if (command === "speech_api_key_delete") {
        keyConfigured = false;
        keyStorage = "none";
        keyBase = null;
        return { configured: false, storage: "none", base: null };
      }
      if (command === "cosy_status") return structuredClone(cosyStatus);
      if (command === "cosy_service_probe") {
        const messages = {
          multi: "正在使用应用内多音色服务。",
          legacy: "检测到旧版单音色 try-soft-voice.py 服务，仅可使用 soft；停止旧服务后可启用多音色。",
          offline: "语音服务未启动，试听或朗读时自动启动。",
          foreign: "7861 端口被其他服务占用，未提供 CosyVoice 3 模型或服务。",
        };
        return { mode: cosyServiceMode, message: messages[cosyServiceMode] || "" };
      }
      if (command === "cosy_select_project") {
        projectSelectCalls.push(args);
        cosyStatus = { ...cosyStatus, ready: true, project_dir: "/tmp/mlx-audio-plus" };
        return structuredClone(cosyStatus);
      }
      if (command === "cosy_forget") {
        projectForgetCalls++;
        cosyStatus = { ...cosyStatus, ready: false, project_dir: null };
        return structuredClone(cosyStatus);
      }
      if (command === "cosy_pick_reference_audio") {
        pickedPath = "/tmp/ref.wav";
        return { path: pickedPath, name: "ref.wav", size: 4096 };
      }
      if (command === "cosy_import_voice") {
        if (args.sourcePath !== pickedPath || !pickedPath) {
          throw Error("import source not authorized by picker");
        }
        importCalls.push(args);
        cosyStatus.voices.push({
          id: "custom_1", name: args.name, mode: "Zero-Shot", source: "voices/custom_1/voice.json",
          ref_path: "/tmp/ref.wav", ref_text: args.refText, tempo: 1.0, fingerprint: "fp-custom",
        });
        return { status: structuredClone(cosyStatus), voice_id: "custom_1" };
      }
      if (command === "cosy_start") return null;
      if (command === "speech_models") {
        if (args && Object.prototype.hasOwnProperty.call(args, "apiKey")) {
          throw Error("API key leaked to renderer IPC");
        }
        detectCalls.push({ command, args });
        if (probe.authFail) throw Error("认证失败（HTTP 401），请检查 API Key。");
        if (probe.noModels) throw Error("语音服务返回 HTTP 404，请检查接口地址与音色。");
        return ["tts-1", "gpt-4o-mini-tts"];
      }
      if (command === "speech_voices") {
        if (args && Object.prototype.hasOwnProperty.call(args, "apiKey")) {
          throw Error("API key leaked to renderer IPC");
        }
        detectCalls.push({ command, args });
        if (probe.authFail || probe.noModels) return [];
        return [{ id: "nova", label: "Nova", lang: "en" }];
      }
      if (command === "speech_cache") return Math.round(142.8 * 1048576);
      if (command !== "speech_wav" && command !== "cosy_speech_wav") {
        throw Error("unexpected command " + command);
      }
      if (args.profile && Object.prototype.hasOwnProperty.call(args.profile, "api_key")) {
        throw Error("API key leaked in speech profile");
      }
      speechCommands.push(command);
      calls.push(args);
      return silentWav();
    }};
    localStorage.setItem("tauriview.mac.tts.base", "https://api.openai.com/v1");
    localStorage.setItem("tauriview.mac.tts.apiKey", "sk-legacy-migrate");
    window.__TAURI_INTERNALS__ = speechBridge;
    control("macSpeechBase").value = "https://api.openai.com/v1";
    document.querySelector('.sn-item[data-pane="listening"]').click();
    change("macEngine", "cosy");
    await until(() => localStorage.getItem("tauriview.mac.tts.apiKey") === null
      && keyConfigured && keyBase === "https://api.openai.com/v1"
      && control("macSpeechKeyHint").textContent.includes("已保存在钥匙串"), "legacy api key migration");
    if (keyMigrateCalls.length !== 1 || keyMigrateCalls[0].value !== "sk-legacy-migrate"
      || keyMigrateCalls[0].base !== "https://api.openai.com/v1"
      || keySetValues.length !== 0) throw Error("legacy api key migration request");
    await until(() => control("macCosyVoice").options.length === 2, "cosy multi-voice scan");
    if (!control("macSystemVoice").hidden || control("macCosyCard").hidden || !control("macCustomCard").hidden) {
      throw Error("unexpected card visibility in cosy mode");
    }
    if (control("macCosyVoice").options[0].value !== "soft" || control("macCosyVoice").options[1].value !== "grimm") {
      throw Error("cosy voices not scanned from project");
    }
    if (control("macCosyProjectRow").hidden) throw Error("cosy project row hidden while ready");
    if (!control("macCosyProjectDesc").textContent.includes("已授权按需启动")
      || !control("macCosyProjectDesc").textContent.includes("mlx-audio-plus")) {
      throw Error("cosy project authorization status missing");
    }
    if (!control("macCacheSize").textContent.includes("142.8 MB")) throw Error("cache description");
    change("macCosyVoice", "grimm");
    if (!control("macCosyVoiceDesc").textContent.includes("Zero-Shot")) throw Error("cosy voice mode missing");
    control("macCosyAudit").click();
    if (control("macVoiceAuditSheet").hidden) throw Error("voice audit sheet not opened");
    if (!control("macAuditList").textContent.includes("格林童话")
      || !control("macAuditList").textContent.includes("参考音频缺失")) throw Error("voice audit content");
    control("macAuditDone").click();
    control("macCosyChangeProject").click();
    await until(() => projectSelectCalls.length === 1, "change project action");
    control("macCosyForget").click();
    await until(() => projectForgetCalls === 1 && control("macCosyProjectRow").hidden, "forget project action");
    await until(() => control("macPickProject")
      && control("macCosySetupRow").textContent.includes("已检测到 CosyVoice 3 模型")
      && control("macCosySetupRow").textContent.includes("选择本机 mlx-audio-plus 工程即可启用"), "missing project prompt");
    control("macPickProject").click();
    await until(() => projectSelectCalls.length === 2 && !control("macCosyProjectRow").hidden, "re-link project");
    await until(() => control("macCosyVoice").options.length === 2, "cosy voices restored after project relink");
    change("macCosyVoice", "grimm");
    control("macCosyImport").click();
    if (control("macImportVoiceSheet").hidden) throw Error("import sheet not opened");
    control("macImportPick").click();
    await until(() => control("macImportFileName").textContent === "ref.wav", "reference picker");
    input("macImportName", "测试音色");
    const transcript = control("macImportRefText");
    transcript.value = "参考文本";
    transcript.dispatchEvent(new Event("input", { bubbles: true }));
    control("macImportConfirm").click();
    await until(() => control("macImportVoiceSheet").hidden && control("macCosyVoice").options.length === 3, "imported voice");
    if (importCalls.length !== 1 || importCalls[0].sourcePath !== "/tmp/ref.wav"
      || importCalls[0].name !== "测试音色" || importCalls[0].refText !== "参考文本") throw Error("import request");
    if (control("macCosyVoice").value !== "custom_1") throw Error("imported voice not selected");
    const beforeCosyPreview = calls.length;
    const beforeCosyCommands = speechCommands.length;
    control("macSpeechPreview").click();
    await until(() => control("macSpeechStatus").textContent.includes("试听完成"), "WAV playback: cosy preview");
    if (calls.length !== beforeCosyPreview + 1) throw Error("cosy preview did not issue one request");
    if (speechCommands.length !== beforeCosyCommands + 1
      || speechCommands.at(-1) !== "cosy_speech_wav") {
      throw Error("cosy preview must use the fixed unkeyed command");
    }
    if (calls.at(-1).profile.voice !== "custom_1" || calls.at(-1).profile.revision !== "fp-custom"
      || calls.at(-1).profile.base !== "http://127.0.0.1:7861/v1" || calls.at(-1).persist) {
      throw Error("incorrect cosy preview request");
    }
    if (Object.keys(calls.at(-1)).sort().join(",") !== "input,persist,profile") {
      throw Error("unexpected cosy preview args");
    }
    // Legacy try-soft-voice.py occupying 7861: lock to soft and use legacy model/voice.
    cosyServiceMode = "legacy";
    change("macEngine", "cosy");
    await until(() => control("macCosyVoice").options.length === 1
      && control("macCosyVoice").value === "soft", "legacy single-voice lock");
    if (!control("macSpeechStatus").textContent.includes("旧版单音色")) throw Error("legacy service status missing");
    const beforeLegacyPreview = calls.length;
    control("macSpeechPreview").click();
    await until(() => calls.length === beforeLegacyPreview + 1
      && control("macSpeechStatus").textContent.includes("试听完成"), "legacy soft preview");
    if (speechCommands.at(-1) !== "cosy_speech_wav") {
      throw Error("legacy cosy preview must use the fixed unkeyed command");
    }
    if (calls.at(-1).profile.model !== "cosyvoice3-soft" || calls.at(-1).profile.voice !== "soft") {
      throw Error("legacy service did not lock model/voice to soft");
    }
    cosyServiceMode = "multi";
    change("macEngine", "cosy");
    await until(() => control("macCosyVoice").options.length === 3
      && control("macCosyVoice").value === "custom_1", "multi-voice restored after legacy service stops");
    if (localStorage.getItem("tauriview.mac.tts.cosyVoice") !== "custom_1") {
      throw Error("legacy lock overwrote saved cosy voice preference");
    }
    change("macEngine", "custom");
    if (control("macCustomCard").hidden || !control("macCosyCard").hidden || control("macQueueSettings").hidden) {
      throw Error("custom TTS engine must show custom card");
    }
    await until(() => control("macSpeechKeyHint").textContent.includes("已保存在钥匙串"), "keychain api key status");
    if (control("macSpeechKey").value !== "") throw Error("API key must not be read back into renderer");
    if (!control("macSpeechKeyHint").textContent.includes("绑定当前接口地址")) {
      throw Error("key hint must show address binding");
    }
    keySetStorage = "fallback";
    input("macSpeechKey", "sk-new-key");
    await until(() => control("macSpeechKey").value === ""
      && control("macSpeechKeyHint").textContent.includes("仅保存在本机"), "key fallback storage hint");
    if (!control("macSpeechKeyHint").classList.contains("is-warn")) throw Error("fallback key hint style");
    if (keySetValues.at(-1) !== "sk-new-key" || keyBase !== "https://api.openai.com/v1") {
      throw Error("custom key must be bound to the current canonical base");
    }
    keySetStorage = "keychain";
    input("macSpeechBase", "https://api.openai.com/v1");
    if (!control("macSpeechBaseHint").textContent.includes("云端服务")) throw Error("missing cloud service hint");
    if (!control("macSpeechBaseHint").classList.contains("is-warn")) throw Error("cloud hint style");
    control("macSpeechCheck").click();
    await until(() => control("macSpeechStatus").textContent.includes("已连接"), "custom service check");
    const lastModels = detectCalls.filter(call => call.command === "speech_models").at(-1);
    const lastVoices = detectCalls.filter(call => call.command === "speech_voices").at(-1);
    if (!lastModels || lastModels.args.base !== "https://api.openai.com/v1"
      || Object.keys(lastModels.args).length !== 1) throw Error("custom model probe args");
    if (!lastVoices || lastVoices.args.base !== "https://api.openai.com/v1"
      || Object.keys(lastVoices.args).length !== 1) throw Error("custom voice probe args");
    if (control("macSpeechModel").value !== "tts-1" || control("macSpeechVoice").value !== "nova") {
      throw Error("custom probe autofill");
    }
    if (control("macModelToggle").hidden || control("macVoiceToggle").hidden) throw Error("combo toggles hidden");
    control("macModelToggle").click();
    if (control("macModelMenu").hidden || control("macModelMenu").children.length !== 2) throw Error("model combo menu");
    control("macModelMenu").children[1].click();
    if (control("macSpeechModel").value !== "gpt-4o-mini-tts" || !control("macModelMenu").hidden) {
      throw Error("model combo pick");
    }
    probe.authFail = true;
    control("macSpeechCheck").click();
    await until(() => control("macSpeechStatus").textContent.includes("认证失败"), "auth error state");
    if (control("macCustomConnPill").textContent !== "未连接") throw Error("unconnected pill");
    if (control("macFallbackSystem").hidden) throw Error("missing system fallback link");
    control("macFallbackSystem").click();
    if (control("macSystemVoice").hidden || !control("macCosyCard").hidden || !control("macCustomCard").hidden
      || !control("macQueueSettings").hidden) throw Error("system voice fallback");
    change("macEngine", "custom");
    probe.authFail = false;
    probe.noModels = true;
    input("macSpeechBase", "http://127.0.0.1:9999/v1");
    await until(() => !keyConfigured && !control("macSpeechKeyHint").textContent.includes("已保存在钥匙串")
      && !control("macSpeechKeyHint").textContent.includes("仅保存在本机"),
      "changing base clears bound key");
    if (!control("macSpeechStatus").textContent.includes("接口地址已变更")) {
      throw Error("address change key prompt missing");
    }
    input("macSpeechModel", "manual-model");
    input("macSpeechVoice", "manual-voice");
    control("macSpeechCheck").click();
    await until(() => control("macSpeechStatus").textContent.includes("未提供列表"), "probe fallback nolist");
    if (control("macSpeechModel").value !== "manual-model" || control("macSpeechVoice").value !== "manual-voice") {
      throw Error("manual fallback values lost");
    }
    if (control("macSpeechPreview").disabled) throw Error("manual fallback preview disabled");
    const beforeCustomPreview = calls.length;
    control("macSpeechPreview").click();
    await until(() => control("macSpeechStatus").textContent.includes("试听完成"), "custom preview");
    if (calls.length !== beforeCustomPreview + 1
      || calls.at(-1).profile.model !== "manual-model" || calls.at(-1).profile.voice !== "manual-voice"
      || calls.at(-1).persist) {
      throw Error("incorrect custom preview request");
    }
    if (speechCommands.at(-1) !== "speech_wav") {
      throw Error("custom preview must use the custom command");
    }
    change("macEngine", "system");
    if (control("macSystemVoice").hidden || !control("macCosyCard").hidden || !control("macCustomCard").hidden
      || !control("macQueueSettings").hidden) throw Error("system voice fallback");
    await until(() => window.speechSynthesis?.getVoices().some(v => v.localService), "no local voice");
    const systemOptions = [...control("setTtsVoice").options];
    if (systemOptions[0].textContent !== "自动匹配语言（推荐）" || systemOptions[0].value !== "") {
      throw Error("system auto option");
    }
    const allowedGroups = ["中文（常用）", "英语（常用）", "其他语言与系统音效"];
    for (const option of systemOptions.slice(1)) {
      const group = option.parentElement?.tagName === "OPTGROUP" ? option.parentElement.label : "";
      if (!allowedGroups.includes(group)) throw Error("ungrouped system voice: " + option.textContent);
      if (/^(Bells|Boing|Bubbles|Organ) ·/.test(option.textContent) && group !== "其他语言与系统音效") {
        throw Error("novelty voice outside effects group: " + option.textContent);
      }
    }
    probe.noModels = false;
    change("macEngine", "cosy");
    await until(() => control("macCosyVoice").options.length === 3, "cosy ready for listening");
    change("macSpeechRate", "1.25");
    change("macPreload", "1");
    await delay(100);
    if (detectCalls.some(call => call.args?.base === "http://127.0.0.1:7861/v1")) {
      throw Error("built-in cosy must not be probed through keyed custom speech commands");
    }
    delete window.__TAURI_INTERNALS__;
    const bytes = await (await fetch("tauri://localhost/sherlock.epub")).arrayBuffer();
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;background:white";
    document.body.append(host);
    let selection, location;
    const options = {
      onReady() {}, onPagination() {},
      onRelocated(info) { location = info; },
      onSelect(value) { selection = value; },
    };
    const book = await openEpub(host, bytes.slice(0), options);
    await until(() => location?.spread && book.pagination(), "no spread pagination");
    const hits = await book.search("Sherlock");
    const hit = hits.find(h => h.href.includes("bohemia"));
    if (!hit) throw new Error("no search result");
    await book.revealHit(hit, "Sherlock");
    await until(() => location.sectionIndex === hit.sectionIndex, "search navigation");
    const frame = host.querySelector("iframe");
    if (frame.sandbox.contains("allow-scripts")) throw new Error("book scripts must remain disabled");
    const doc = frame.contentDocument;
    const node = [...doc.querySelectorAll("p")].find(n => n.firstChild?.nodeType === 3 && n.firstChild.length >= 15).firstChild;
    const range = doc.createRange();
    range.setStart(node, 0);
    range.setEnd(node, 15);
    doc.getSelection().removeAllRanges();
    doc.getSelection().addRange(range);
    doc.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await until(() => selection?.cfi && selection.text === range.toString().trim(), "missing selection");
    book.addHighlight({ id: "one", cfi: selection.cfi, text: selection.text, color: "1" });
    await until(() => host.querySelector(".tv-highlight rect")?.getBoundingClientRect().width > 0, "no highlight");
    doc.getSelection().removeAllRanges();
    book.next();
    await until(() => location.pageInSection > 1 && location.sectionIndex === hit.sectionIndex, "body page turn");
    const target = book.cfi();
    const cachedPagination = structuredClone(book.pagination());
    book.destroy();
    const events = [];
    const reopened = await openEpub(host, bytes.slice(0), {
      ...options, startCfi: target, cachedPagination,
      onRelocated(info) { events.push(info.cfi); },
    });
    await until(() => events.length, "no restore event");
    await delay(400);
    if (events.some(cfi => cfi !== target) || reopened.cfi() !== target) {
      throw new Error(`expected ${target}, got ${events.join(",")}`);
    }
    reopened.destroy();
    host.remove();
    // Exercise real selection, follow-up actions, retry and annotation saving in the built UI.
    await window.__tauriview.importBytes("sherlock.epub", bytes.slice(0));
    const readerFrame = () => [...document.querySelectorAll("#viewer iframe")].find(
      frame => frame.contentDocument?.body?.textContent.trim().length > 10);
    await until(readerFrame, "no text in imported EPUB");
    // Wait for the rendered handler and background pagination pass to settle.
    // A late relocation clears the annotation bar, so selecting before then can
    // lose the toolbar even though selection itself works.
    await until(() => {
      const frame = readerFrame();
      const footLeft = document.getElementById("footLeft")?.textContent ?? "";
      return document.getElementById("readerLoading")?.hidden === true &&
        frame?.contentDocument?.__tvDeselectBound === true &&
        /^\d+\/\d+$/.test(footLeft);
    }, "imported EPUB reader not ready");
    const page = readerFrame().contentDocument;
    const walker = page.createTreeWalker(page.body, NodeFilter.SHOW_TEXT);
    let selected;
    while ((selected = walker.nextNode()) && selected.textContent.trim().length < 10) {}
    const passage = page.createRange();
    passage.selectNodeContents(selected);
    page.getSelection().removeAllRanges();
    page.getSelection().addRange(passage);
    page.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await until(() => !document.getElementById("hlBar").hidden, "missing selection toolbar");
    const btn = id => document.getElementById("ai" + id);
    const requests = [];
    try {
      window.fetch = async (url, options) => {
        if (url !== "http://127.0.0.1:1234/v1/chat/completions") return originalFetch(url, options);
        requests.push(JSON.parse(options.body).messages);
        if (requests.length === 3) return new Response("", { status: 503 });
        return Response.json({ choices: [{ message: { content: "回答" + requests.length } }] });
      };
      document.getElementById("hlAi").click();
      await until(() => btn("Body").textContent.includes("回答1"), "no AI explanation");
      if (requests.length !== 1 || !requests[0].at(-1).content.includes("不要举例")) throw Error("default action");
      btn("Example").click();
      await until(() => btn("Body").textContent.includes("回答2"), "no AI example");
      if (!requests[1].at(-1).content.includes("举一个")) throw Error("wrong example request");
      btn("Deeper").click();
      if (!btn("Deeper").disabled || !btn("ToNote").disabled) throw Error("busy buttons");
      await until(() => !btn("Retry").hidden, "no retry for deeper explanation");
      btn("Retry").click();
      await until(() => btn("Body").textContent.includes("回答4"), "no deeper explanation");
      if (!requests[3].at(-1).content.includes("深入解释") || JSON.stringify(requests[2]) !== JSON.stringify(requests[3])
        || requests[3][1].content !== requests[0][1].content) throw Error("wrong retry or anchor");
      if (requests[3].some(message => message.content === "回答2")) throw Error("example leaked into deeper explanation");
      btn("ToNote").click();
      await until(() => btn("ToNote").textContent === "已补充", "deeper answer not saved");
      btn("Close").click();
    } finally { window.fetch = originalFetch; }
    // Regression: reader drawers (TOC & annotations) close via close button, outside click on viewer, Escape, and toggle button.
    const tocPanel = document.getElementById("tocPanel");
    const annPanel = document.getElementById("annPanel");
    const viewerEl = document.getElementById("viewer");
    const readerViewEl = document.getElementById("readerView");
    document.getElementById("tocBtn").click();
    await until(() => !tocPanel.hidden && readerViewEl.classList.contains("reader-sheet-open"), "TOC did not open");
    document.getElementById("tocClose").click();
    await until(() => tocPanel.hidden && !readerViewEl.classList.contains("reader-sheet-open"), "TOC close button failed");
    document.getElementById("tocBtn").click();
    await until(() => !tocPanel.hidden, "TOC reopen failed");
    viewerEl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await until(() => tocPanel.hidden, "TOC outside click did not close");
    document.getElementById("tocBtn").click();
    await until(() => !tocPanel.hidden, "TOC reopen for Escape failed");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await until(() => tocPanel.hidden, "TOC Escape did not close");
    document.getElementById("tocBtn").click();
    await until(() => !tocPanel.hidden, "TOC reopen for toggle failed");
    document.getElementById("tocBtn").click();
    await until(() => tocPanel.hidden, "TOC toolbar button toggle did not close");
    document.getElementById("annBtn").click();
    await until(() => !annPanel.hidden && readerViewEl.classList.contains("reader-sheet-open"), "annotations panel did not open");
    document.getElementById("annClose").click();
    await until(() => annPanel.hidden, "annotations close button failed");
    document.getElementById("annBtn").click();
    await until(() => !annPanel.hidden, "annotations reopen failed");
    viewerEl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await until(() => annPanel.hidden, "annotations outside click did not close");
    document.getElementById("annBtn").click();
    await until(() => !annPanel.hidden, "annotations reopen for Escape failed");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await until(() => annPanel.hidden, "annotations Escape did not close");
    document.getElementById("annBtn").click();
    await until(() => !annPanel.hidden, "annotations reopen for toggle failed");
    document.getElementById("annBtn").click();
    await until(() => annPanel.hidden, "annotations toolbar button toggle did not close");
    // Regression: in a real text chapter, creating a highlight and clicking its SVG mark opens #hlBar with delete and removes it.
    const bookId = window.__tauriview.listBooks()[0].id;
    await window.__tauriview.openBook(bookId, target);
    const bodyTextNode = () => {
      for (const f of document.querySelectorAll("#viewer iframe")) {
        const d = f.contentDocument;
        if (!d) continue;
        const p = [...d.querySelectorAll("p")].find(n => n.firstChild?.nodeType === 3 && n.firstChild.textContent.trim().length >= 15);
        if (p) return { doc: d, text: p.firstChild };
      }
      return null;
    };
    const describeReaderState = () => {
      const frames = [...document.querySelectorAll("#viewer iframe")].map((f, idx) => {
        const d = f.contentDocument;
        const ps = d ? [...d.querySelectorAll("p")] : [];
        const matchP = ps.some(n => n.firstChild?.nodeType === 3 && n.firstChild.textContent.trim().length >= 15);
        return {
          idx,
          pCount: ps.length,
          matchP,
          deselectBound: Boolean(d?.__tvDeselectBound),
          linkBound: Boolean(d?.__tvLinkBound),
          text: d?.body?.textContent?.trim().slice(0, 60) ?? "",
        };
      });
      return JSON.stringify({
        readerHidden: document.getElementById("readerView")?.hidden ?? null,
        loadingHidden: document.getElementById("readerLoading")?.hidden ?? null,
        footLeft: document.getElementById("footLeft")?.textContent ?? "",
        footCenter: document.getElementById("footCenter")?.textContent ?? "",
        frames,
      });
    };
    await until(() => {
      const f = bodyTextNode();
      return Boolean(f) &&
        document.getElementById("readerLoading")?.hidden === true &&
        f.doc.__tvDeselectBound === true &&
        f.doc.__tvLinkBound === true;
    }, () => `reopened chapter not ready (paragraph/loading/iframe handlers): ${describeReaderState()}`);
    const found = bodyTextNode();
    const hlRange = found.doc.createRange();
    hlRange.setStart(found.text, 0);
    hlRange.setEnd(found.text, 15);
    found.doc.getSelection().removeAllRanges();
    found.doc.getSelection().addRange(hlRange);
    found.doc.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await until(() => !document.getElementById("hlBar").hidden, "selection toolbar did not open for highlight test");
    document.querySelector('#hlBar .hl-dot[data-color="1"]').click();
    await until(() => document.querySelector("#viewer .tv-highlight rect")?.getBoundingClientRect().width > 0, "no rendered highlight mark");
    const hlRect = document.querySelector("#viewer .tv-highlight rect");
    const hlBox = hlRect.getBoundingClientRect();
    hlRect.dispatchEvent(new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      clientX: hlBox.left + hlBox.width / 2,
      clientY: hlBox.top + hlBox.height / 2,
    }));
    await until(() => !document.getElementById("hlBar").hidden && !document.getElementById("hlDelete").hidden,
      "clicking existing highlight did not open delete toolbar");
    document.getElementById("hlDelete").click();
    await until(() => document.getElementById("hlBar").hidden && !document.querySelector("#viewer .tv-highlight rect"),
      "deleting highlight from toolbar failed");
    // Start in a multi-paragraph chapter, independent of the cover's text.
    localStorage.setItem("tauriview.mac.speech." + bookId, target);
    calls.length = 0;
    window.__TAURI_INTERNALS__ = speechBridge;
    control("listenBtn").click();
    await until(() => control("listenStatus").textContent === "正在朗读", "start listening");
    control("listenPlay").click();
    if (control("listenStatus").textContent !== "已暂停" || control("listenSpeed").value !== "1.25") throw Error("pause/speed");
    const first = control("listenSeek").value;
    if (control("listenNext").disabled) throw Error("expected multiple listening segments");
    await until(() => [...document.querySelectorAll("#viewer iframe")].some(
      f => f.contentDocument?.querySelector(".tv-listen")), "missing follow highlight");
    await delay(150);
    if (calls.length !== 2 || !calls[0].persist) throw Error("prefetch count " + calls.length);
    control("listenPlay").click();
    await until(() => control("listenSeek").value !== first && control("listenStatus").textContent === "正在朗读", "resume playback");
    const continuedText = control("listenQuote").textContent;
    control("listenClose").click();
    control("listenBtn").click();
    await until(() => control("listenStatus").textContent === "正在朗读", "no restored audio");
    if (control("listenQuote").textContent !== continuedText) throw Error("listening progress lost");
    control("listenNext").click();
    const next = control("listenSeek").value;
    control("listenPrev").click();
    await until(() => control("listenStatus").textContent === "正在朗读", "seek didn't resume");
    if (control("listenSeek").value === next || control("listenQuote").textContent !== continuedText) throw Error("stale audio after seek");
    control("listenClose").click();
    if (!control("listenPlayer").hidden) throw Error("player close");
    delete window.__TAURI_INTERNALS__;
    await until(() => window.speechSynthesis?.getVoices().some(v => v.localService), "no local voice");
    if (typeof crypto.randomUUID !== "function") throw Error("missing UUID support");
    report("PASS");
  } catch (error) {
    report(String(error) + " " + error.stack);
  }
});
