const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadTsModule } = require("./helpers/load-ts-module.cjs");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const config = loadTsModule("src/macos/speech-config.ts");
const voices = loadTsModule("src/macos/system-voices.ts");

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
}

function cosyStatus(overrides = {}) {
  return {
    supported: true,
    ready: false,
    model_dir: null,
    project_dir: null,
    voices: [],
    skipped: [],
    download: { status: "idle", done: 0, total: 0, percent: 0, phase: "", error: "" },
    ...overrides,
  };
}

test("engine defaults and legacy config migration preserve old settings", () => {
  assert.equal(config.sanitizeEngine(null, true), "cosy");
  assert.equal(config.sanitizeEngine(null, false), "system");
  assert.equal(config.sanitizeEngine("custom", true), "custom");
  assert.equal(config.sanitizeEngine("system", true), "system");
  assert.equal(config.sanitizeEngine("unknown", true), "cosy");

  const empty = config.readTtsConfig(memoryStorage());
  assert.deepEqual(empty, {
    engine: null,
    base: "",
    model: "",
    voice: "",
    cosyVoice: "",
    cosyModelDir: "",
    apiKeyFallback: "",
    speed: "1",
    preload: "3",
    persist: true,
    systemVoice: "",
  });

  const legacy = config.readTtsConfig(
    memoryStorage({
      "tauriview.mac.tts.engine": "custom",
      "tauriview.mac.tts.base": "http://127.0.0.1:7861/v1",
      "tauriview.mac.tts.model": "cosyvoice3-multi",
      "tauriview.mac.tts.voice": "grimm",
      "tauriview.mac.tts.speed": "1.25",
      "tauriview.mac.tts.preload": "2",
      "tauriview.mac.tts.persist": "false",
      "tauriview.mac.tts.apiKey": "sk-legacy",
      "tauriview.mac.tts.cosyVoice": "soft",
      "tauriview.mac.tts.cosyModelDir": "/tmp/models",
      "tauriview.mac.voice": "com.apple.voice.compact.zh-CN.Tingting",
    }),
  );
  assert.equal(legacy.engine, "custom");
  assert.equal(legacy.base, "http://127.0.0.1:7861/v1");
  assert.equal(legacy.model, "cosyvoice3-multi");
  assert.equal(legacy.voice, "grimm");
  assert.equal(legacy.speed, "1.25");
  assert.equal(legacy.preload, "2");
  assert.equal(legacy.persist, false);
  assert.equal(legacy.apiKeyFallback, "sk-legacy");
  assert.equal(legacy.cosyVoice, "soft");
  assert.equal(legacy.cosyModelDir, "/tmp/models");
  assert.equal(legacy.systemVoice, "com.apple.voice.compact.zh-CN.Tingting");

  const invalid = config.readTtsConfig(
    memoryStorage({
      "tauriview.mac.tts.engine": "old-engine",
      "tauriview.mac.tts.speed": "9",
      "tauriview.mac.tts.preload": "9",
    }),
  );
  assert.equal(invalid.engine, null);
  assert.equal(invalid.speed, "1");
  assert.equal(invalid.preload, "3");
});

test("custom TTS endpoint validation allows loopback/HTTPS and rejects unsafe addresses", () => {
  for (const [address, remote] of [
    ["http://127.0.0.1:7861/v1/", false],
    ["http://localhost:9000/v1", false],
    ["http://[::1]:8001/v1", false],
    ["https://api.openai.com/v1", true],
    ["https://tts.example.com/custom/v1/", true],
  ]) {
    const check = config.validateEndpoint(address);
    assert.equal(check.ok, true, address);
    assert.equal(check.isRemote, remote, address);
    assert.equal(check.normalized.endsWith("/"), false, address);
  }
  for (const [address, message] of [
    ["", "请填写接口地址"],
    ["file:///tmp/tts", "http://"],
    ["http://api.openai.com/v1", "https://"],
    ["http://user@localhost/v1", "凭据"],
    ["https://example.com/v1?key=1", "凭据"],
    ["https://example.com/v1#x", "凭据"],
    ["http://localhost:7861/v1/audio/speech", "/audio/speech"],
    ["not a url", "格式无效"],
  ]) {
    const check = config.validateEndpoint(address);
    assert.equal(check.ok, false, address);
    assert.ok(check.msg.includes(message), `${address} -> ${check.msg}`);
  }

  const remote = config.validateEndpoint("https://tts.example.com/v1");
  assert.deepEqual(config.baseHint(remote, ""), {
    text: "云端服务：朗读正文将发往该接口。",
    kind: "warn",
  });
  const bad = config.validateEndpoint("http://tts.example.com/v1");
  assert.equal(config.baseHint(bad, "").kind, "error");
  assert.equal(
    config.baseHint(config.validateEndpoint("http://localhost:1/v1"), "语音服务未连接").kind,
    "error",
  );
  assert.equal(config.originOf("https://Example.com/v1/").toLowerCase(), "https://example.com");
  assert.notEqual(config.originOf("https://a.example.com/v1"), config.originOf("https://b.example.com/v1"));
});

test("custom TTS probe fallback keeps manual entry and reports auth/offline errors", () => {
  const valid = config.validateEndpoint("http://127.0.0.1:7861/v1");
  const invalid = config.resolveCustomProbe({
    check: config.validateEndpoint("http://api.openai.com/v1"),
    models: { ok: true, value: [] },
    voices: { ok: true, value: [] },
  });
  assert.equal(invalid.state, "invalid");
  assert.equal(invalid.error, true);

  const full = config.resolveCustomProbe({
    check: valid,
    models: { ok: true, value: ["cosyvoice3-multi", "qwen3"] },
    voices: {
      ok: true,
      value: [
        { id: "soft", label: "轻声女声", lang: "zh" },
        { id: "grimm", label: "格林童话", lang: "zh" },
      ],
    },
  });
  assert.equal(full.state, "connected");
  assert.equal(full.error, false);
  assert.equal(full.model, "cosyvoice3-multi");
  assert.equal(full.voice, "soft");
  assert.match(full.message, /2 个模型、2 个音色/);

  const manual = config.resolveCustomProbe({
    check: valid,
    models: { ok: true, value: ["custom-model"] },
    voices: { ok: true, value: [{ id: "custom-voice", label: "Custom" }] },
    currentModel: "my-model",
    currentVoice: "my-voice",
  });
  assert.equal(manual.model, "my-model");
  assert.equal(manual.voice, "my-voice");

  const noModelCatalogue = config.resolveCustomProbe({
    check: valid,
    models: { ok: false, error: "语音服务返回 HTTP 404，请检查接口地址与音色。" },
    voices: { ok: true, value: [{ id: "af_heart", label: "Heart" }] },
  });
  assert.equal(noModelCatalogue.state, "connected");
  assert.equal(noModelCatalogue.error, false);
  assert.deepEqual(noModelCatalogue.models, []);
  assert.equal(noModelCatalogue.model, "");
  assert.equal(noModelCatalogue.voice, "af_heart");
  assert.match(noModelCatalogue.message, /手动填写模型/);

  const noVoiceCatalogue = config.resolveCustomProbe({
    check: valid,
    models: { ok: true, value: ["tts-1"] },
    voices: { ok: true, value: [] },
  });
  assert.equal(noVoiceCatalogue.state, "nolist");
  assert.equal(noVoiceCatalogue.error, false);
  assert.equal(noVoiceCatalogue.model, "tts-1");
  assert.match(noVoiceCatalogue.message, /手动填写音色/);

  const neither = config.resolveCustomProbe({
    check: valid,
    models: { ok: false, error: "语音服务返回 HTTP 404，请检查接口地址与音色。" },
    voices: { ok: true, value: [] },
  });
  assert.equal(neither.state, "nolist");
  assert.equal(neither.error, false);
  assert.match(neither.message, /未提供列表/);

  for (const error of [
    "认证失败（HTTP 401），请检查 API Key。",
    "语音服务未连接，请确认服务已启动或检查网络。",
    "语音服务响应超时",
  ]) {
    const outcome = config.resolveCustomProbe({
      check: valid,
      models: { ok: false, error },
      voices: { ok: true, value: [] },
    });
    assert.equal(outcome.state, "error", error);
    assert.equal(outcome.error, true);
    assert.equal(outcome.message, error);
  }
});

test("API Key prefers Keychain and falls back to localStorage on read/write failure", async () => {
  const fallbackKey = "tauriview.mac.tts.apiKey";
  const calls = [];
  const storage = memoryStorage({ [fallbackKey]: "sk-fallback" });
  const keychain = {
    invoke: async (command, args) => {
      calls.push({ command, args });
      if (command === "speech_api_key_get") return "sk-keychain";
      if (command === "speech_api_key_set") return null;
      if (command === "speech_api_key_delete") return null;
      throw new Error("unexpected " + command);
    },
  };
  const loaded = await config.loadApiKey(storage, keychain.invoke);
  assert.deepEqual(loaded, { value: "sk-keychain", source: "keychain" });
  assert.equal(storage.data.has(fallbackKey), false);

  const denied = memoryStorage({ [fallbackKey]: "sk-fallback" });
  const readFailed = await config.loadApiKey(denied, async () => {
    throw new Error("keychain locked");
  });
  assert.deepEqual(readFailed, { value: "sk-fallback", source: "fallback" });

  const emptyKeychain = memoryStorage({ [fallbackKey]: "sk-fallback" });
  const nullKeychain = await config.loadApiKey(emptyKeychain, async () => null);
  assert.deepEqual(nullKeychain, { value: "sk-fallback", source: "fallback" });

  const none = await config.loadApiKey(memoryStorage(), async () => null);
  assert.deepEqual(none, { value: "", source: "none" });

  const writeStorage = memoryStorage();
  const saved = await config.saveApiKey(writeStorage, keychain.invoke, "  sk-new  ");
  assert.deepEqual(saved, { stored: "keychain" });
  assert.equal(writeStorage.data.has(fallbackKey), false);
  assert.ok(calls.some((call) => call.command === "speech_api_key_set" && call.args.value === "sk-new"));

  const failStorage = memoryStorage();
  const fallback = await config.saveApiKey(
    failStorage,
    async () => {
      throw new Error("keychain denied");
    },
    "sk-offline",
  );
  assert.deepEqual(fallback, { stored: "fallback" });
  assert.equal(failStorage.data.get(fallbackKey), "sk-offline");

  const clearStorage = memoryStorage({ [fallbackKey]: "sk-old" });
  const clearedCalls = [];
  const cleared = await config.saveApiKey(
    clearStorage,
    async (command) => {
      clearedCalls.push(command);
      if (command === "speech_api_key_delete") return null;
      throw new Error("unexpected");
    },
    "   ",
  );
  assert.deepEqual(cleared, { stored: "none" });
  assert.deepEqual(clearedCalls, ["speech_api_key_delete"]);
  assert.equal(clearStorage.data.has(fallbackKey), false);

  const deniedClear = memoryStorage({ [fallbackKey]: "sk-old" });
  const clearedDenied = await config.saveApiKey(
    deniedClear,
    async () => {
      throw new Error("denied");
    },
    "",
  );
  assert.deepEqual(clearedDenied, { stored: "none" });
  assert.equal(deniedClear.data.has(fallbackKey), false);
});

test("CosyVoice status states, progress/cache text and speech profiles are deterministic", () => {
  assert.equal(config.cosyViewState(cosyStatus({ supported: false })), "intel");
  assert.equal(
    config.cosyViewState(
      cosyStatus({
        download: { status: "downloading", done: 0, total: 100, percent: 22, phase: "正在下载 CosyVoice 3 模型…", error: "" },
      }),
    ),
    "downloading",
  );
  assert.equal(
    config.cosyViewState(
      cosyStatus({
        download: { status: "paused", done: 0, total: 100, percent: 58, phase: "", error: "已取消下载，已保留 58% 断点。" },
      }),
    ),
    "download-error",
  );
  assert.equal(config.cosyViewState(cosyStatus({ ready: true, model_dir: "/models" })), "ready");
  assert.equal(config.cosyViewState(cosyStatus({ model_dir: "/models", project_dir: null })), "missing-env");
  assert.equal(config.cosyViewState(cosyStatus({ model_dir: null, project_dir: "/project" })), "missing-model");

  const stats = config.downloadStats({ status: "downloading", done: 1331439862, total: 2365044611, percent: 56, phase: "", error: "" });
  assert.match(stats, /^56% · 1\.24 \/ 2\.20 GB$/);
  assert.equal(config.cacheDescription(142.8 * 1048576, true), "已用 142.8 MB（上限 256 MB）。");
  assert.equal(config.cacheDescription(142.8 * 1048576, false), "已关闭磁盘缓存（现有 142.8 MB）。");
  assert.equal(config.formatSpeedLabel("1"), "1.0×");
  assert.equal(config.formatSpeedLabel("1.15"), "1.15×");
  assert.equal(config.formatSpeedLabel("2"), "2.0×");

  const cosy = config.buildSpeechProfile({
    engine: "cosy",
    cosyModel: "cosyvoice3",
    cosyVoice: "grimm",
    cosyRevision: "fingerprint-1",
    custom: { base: "https://api.example.com/v1", model: "m", voice: "v", apiKey: "sk-secret" },
  });
  assert.deepEqual(cosy, {
    base: "http://127.0.0.1:7861/v1",
    model: "cosyvoice3",
    voice: "grimm",
    api_key: "",
    revision: "fingerprint-1",
  });
  const custom = config.buildSpeechProfile({
    engine: "custom",
    cosyModel: "cosyvoice3",
    cosyVoice: "grimm",
    cosyRevision: "fingerprint-1",
    custom: { base: " https://api.example.com/v1 ", model: " tts-1 ", voice: " nova ", apiKey: " sk-secret " },
  });
  assert.deepEqual(custom, {
    base: "https://api.example.com/v1",
    model: "tts-1",
    voice: "nova",
    api_key: "sk-secret",
    revision: "",
  });

  const base = {
    engine: "cosy",
    previewing: false,
    cosyReady: true,
    cosyVoices: 2,
    customCheck: config.validateEndpoint("https://api.example.com/v1"),
    customModel: "tts-1",
    customVoice: "nova",
  };
  assert.equal(config.previewDisabled(base), false);
  assert.equal(config.previewDisabled({ ...base, cosyReady: false }), true);
  assert.equal(config.previewDisabled({ ...base, cosyVoices: 0 }), true);
  assert.equal(config.previewDisabled({ ...base, previewing: true }), false);
  assert.equal(config.previewDisabled({ ...base, engine: "system", cosyReady: false }), false);
  assert.equal(config.previewDisabled({ ...base, engine: "custom", customModel: "" }), true);
  assert.equal(config.previewDisabled({ ...base, engine: "custom", customVoice: "" }), true);
  assert.equal(
    config.previewDisabled({
      ...base,
      engine: "custom",
      customCheck: config.validateEndpoint("http://api.example.com/v1"),
    }),
    true,
  );
});

test("system voice grouping filters novelty voices and sorts common voices first", () => {
  const input = [
    { name: "Tingting (Enhanced)", lang: "zh-CN", voiceURI: "tts-zh-enhanced", localService: true },
    { name: "Tingting", lang: "zh-CN", voiceURI: "tts-zh-compact", localService: true },
    { name: "Meijia", lang: "zh-TW", voiceURI: "tts-meijia", localService: true },
    { name: "Sinji", lang: "zh-HK", voiceURI: "tts-sinji", localService: true },
    { name: "Samantha", lang: "en-US", voiceURI: "tts-samantha", localService: true },
    { name: "Daniel", lang: "en-GB", voiceURI: "tts-daniel", localService: true },
    { name: "Bells", lang: "en-US", voiceURI: "tts-bells", localService: true },
    { name: "Boing", lang: "en-US", voiceURI: "tts-boing", localService: true },
    { name: "Eddy", lang: "zh-CN", voiceURI: "tts-eddy", localService: true },
    { name: "Flo", lang: "en-US", voiceURI: "tts-flo", localService: true },
    { name: "Amelie", lang: "fr-FR", voiceURI: "tts-amelie", localService: true },
    { name: "Remote", lang: "en-US", voiceURI: "tts-remote", localService: false },
    { name: "Tingting", lang: "zh-CN", voiceURI: "tts-zh-compact", localService: true },
  ];
  const groups = voices.groupSystemVoices(input);
  assert.deepEqual(groups.map((group) => group.label), [
    "中文（常用）",
    "英语（常用）",
    "其他语言与系统音效",
  ]);
  const zh = groups[0].voices;
  assert.equal(zh[0].value, "tts-zh-enhanced");
  assert.equal(zh[0].label, "Tingting（增强版） · 中文（中国大陆）");
  assert.equal(zh[1].value, "tts-zh-compact");
  assert.equal(zh[2].value, "tts-meijia");
  assert.equal(zh[2].label, "Meijia · 中文（台湾）");
  assert.equal(zh[3].label, "Sinji · 粤语（中国香港）");
  assert.equal(zh.filter((item) => item.value === "tts-zh-compact").length, 1);

  const en = groups[1].voices;
  assert.deepEqual(en.map((item) => item.value).sort(), ["tts-daniel", "tts-samantha"]);
  assert.equal(en.find((item) => item.value === "tts-daniel").label, "Daniel · English (UK)");

  const other = groups[2].voices.map((item) => item.value);
  for (const value of ["tts-bells", "tts-boing", "tts-eddy", "tts-flo", "tts-amelie"]) {
    assert.ok(other.includes(value), value);
  }
  assert.equal(other.includes("tts-remote"), false);
  assert.ok(![...zh, ...en].some((item) => item.value.startsWith("tts-bells")));

  assert.equal(voices.AUTO_SYSTEM_VOICE_LABEL, "自动匹配语言（推荐）");
  assert.equal(voices.cleanSystemVoiceName("Samantha (Premium)"), "Samantha（增强版）");
  assert.equal(voices.languageLabel("ja-JP"), "日本語");
  assert.equal(voices.languageLabel("xx-YY"), "xx-YY");
});

test("audio MIME sniffing supports WAV/MP3/OGG/FLAC/MP4 and defaults safely", () => {
  const bytes = (...values) => new Uint8Array(values);
  const wav = new Uint8Array(16);
  wav.set([0x52, 0x49, 0x46, 0x46], 0);
  wav.set([0x57, 0x41, 0x56, 0x45], 8);
  assert.equal(voices.audioMimeType(wav), "audio/wav");
  assert.equal(voices.audioMimeType(bytes(0x49, 0x44, 0x33, 0x04)), "audio/mpeg");
  assert.equal(voices.audioMimeType(bytes(0xff, 0xfb, 0x90, 0x00)), "audio/mpeg");
  assert.equal(voices.audioMimeType(bytes(0x4f, 0x67, 0x67, 0x53)), "audio/ogg");
  assert.equal(voices.audioMimeType(bytes(0x66, 0x4c, 0x61, 0x43)), "audio/flac");
  const mp4 = new Uint8Array(12);
  mp4.set([0x66, 0x74, 0x79, 0x70], 4);
  assert.equal(voices.audioMimeType(mp4), "audio/mp4");
  assert.equal(voices.audioMimeType(bytes(0x00, 0x01)), "audio/wav");
});

test("macOS listening settings markup matches the compact prototype contract", () => {
  const html = read("src/macos/listening-settings.html");
  assert.match(html, /<p class="sp-note">从当前段落或选中文字开始听，按书保存位置。<\/p>/);
  assert.match(html, /<option value="cosy">CosyVoice 3（默认）<\/option>/);
  assert.match(html, /<option value="custom">自定义 TTS<\/option>/);
  assert.match(html, /<option value="system">macOS 系统语音<\/option>/);
  for (const id of [
    "macEngine",
    "macSystemVoice",
    "macCosyCard",
    "macCosySetupRow",
    "macCosyVoice",
    "macCosyImport",
    "macCosyChangeFolder",
    "macCustomCard",
    "macSpeechBase",
    "macSpeechKey",
    "macSpeechModel",
    "macSpeechVoice",
    "macSpeechRate",
    "macSpeechStatus",
    "macFallbackSystem",
    "macSpeechPreview",
    "macQueueSettings",
    "macImportVoiceSheet",
    "macVoiceAuditSheet",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  for (const copy of ["正文只发往本机所选的语音引擎", "规格", "选择工程并启动"]) {
    assert.equal(html.includes(copy), false, `unexpected legacy copy: ${copy}`);
  }
  const css = read("src/macos/settings-mac.css");
  assert.match(css, /html\[data-platform="macos"\] #settingsBody \.sp-pane\[data-pane="listening"\] \.sp-text/);
  assert.match(css, /html\[data-platform="macos"\] #settingsBody \.mac-sheet-scrim/);
  assert.match(css, /html\[data-platform="macos"\] #settingsBody \.mac-combo-menu/);
});
