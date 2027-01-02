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
      "tauriview.mac.tts.apiKey": "sk-legacy-ignored",
      "tauriview.mac.tts.cosyVoice": "soft",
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
  assert.equal(legacy.cosyVoice, "soft");
  assert.equal(legacy.systemVoice, "com.apple.voice.compact.zh-CN.Tingting");
  assert.equal("apiKeyFallback" in legacy, false);
  assert.equal(JSON.stringify(legacy).includes("sk-legacy-ignored"), false);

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

test("custom TTS endpoint validation allows loopback/public HTTPS and rejects unsafe hosts", () => {
  for (const [address, remote] of [
    ["http://127.0.0.1:7861/v1/", false],
    ["http://localhost:9000/v1", false],
    ["http://[::1]:8001/v1", false],
    ["https://api.openai.com/v1", true],
    ["https://tts.example.com/custom/v1/", true],
    ["https://8.8.8.8/v1", true],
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
    // SSRF protections: private, link-local, metadata and local network hosts.
    ["https://10.0.0.1/v1", "公网"],
    ["https://172.16.0.1/v1", "公网"],
    ["https://192.168.1.10/v1", "公网"],
    ["https://169.254.169.254/latest", "公网"],
    ["https://100.64.0.1/v1", "公网"],
    ["https://0.0.0.0/v1", "公网"],
    ["https://224.0.0.1/v1", "公网"],
    ["https://[fc00::1]/v1", "公网"],
    ["https://[fe80::1]/v1", "公网"],
    ["https://[::ffff:192.168.1.1]/v1", "公网"],
    ["https://metadata.google.internal/computeMetadata/v1", "公网"],
    ["https://instance-data/latest", "公网"],
    ["https://tts/v1", "公网"],
  ]) {
    const check = config.validateEndpoint(address);
    assert.equal(check.ok, false, address);
    assert.ok(check.msg.includes(message), `${address} -> ${check.msg}`);
  }
  assert.equal(config.isForbiddenPrivateHost("127.0.0.1"), true);
  assert.equal(config.isForbiddenPrivateHost("api.openai.com"), false);
  assert.equal(config.isForbiddenPrivateHost("8.8.8.8"), false);
  assert.equal(config.isForbiddenPrivateHost("[2001:4860:4860::8888]"), false);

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

test("API Key status is bound to a canonical base and never reads the secret back", async () => {
  assert.equal(config.canonicalBase("https://api.openai.com/v1/"), "https://api.openai.com/v1");
  assert.equal(
    config.canonicalBase("HTTPS://API.OpenAI.com:443/v1/"),
    "https://api.openai.com/v1",
  );
  assert.equal(config.canonicalBase("http://127.0.0.1:7861/v1"), "http://127.0.0.1:7861/v1");
  assert.equal(config.canonicalBase("http://example.com/v1"), null);
  assert.equal(config.canonicalBase("https://api.openai.com/v1/audio/speech"), null);
  assert.equal(config.canonicalBase("https://api.openai.com/v1?x=1"), null);
  assert.equal(config.canonicalBase(""), null);

  const calls = [];
  const invoke = async (command, args) => {
    calls.push({ command, args });
    if (command === "speech_api_key_status")
      return { configured: true, storage: "keychain", base: "https://api.openai.com/v1/" };
    if (command === "speech_api_key_set") {
      if (args.value.includes("fail")) throw new Error("keychain denied");
      if (args.value.includes("wrong-base"))
        return { configured: true, storage: "fallback", base: "https://other.example/v1" };
      return { configured: true, storage: "fallback", base: args.base };
    }
    if (command === "speech_api_key_delete") {
      return { configured: false, storage: "none", base: null };
    }
    throw new Error("unexpected " + command);
  };

  const status = await config.loadApiKeyStatus(invoke);
  assert.deepEqual(status, {
    configured: true,
    storage: "keychain",
    base: "https://api.openai.com/v1",
  });
  assert.match(config.apiKeyHint(status), /已保存在钥匙串并绑定当前接口地址/);

  const fallback = await config.loadApiKeyStatus(async () => ({
    configured: true,
    storage: "fallback",
    base: "https://api.openai.com/v1",
  }));
  assert.equal(fallback.storage, "fallback");
  assert.match(config.apiKeyHint(fallback), /仅保存在本机并绑定当前接口地址/);
  assert.equal(
    config.apiKeyHint({ configured: false, storage: "none", base: null }),
    "云端服务填写密钥，本机服务留空。",
  );

  const denied = await config.fetchApiKeyStatus(async () => {
    throw new Error("keychain locked");
  });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /keychain locked/);
  assert.deepEqual(denied.status, { configured: false, storage: "none", base: null });
  assert.deepEqual(await config.loadApiKeyStatus(async () => ({})), {
    configured: false,
    storage: "none",
    base: null,
  });
  assert.deepEqual(
    await config.loadApiKeyStatus(async () => ({ configured: true, storage: "keychain" })),
    { configured: false, storage: "none", base: null },
  );

  const saved = await config.saveApiKey(invoke, "  sk-new  ", "https://api.openai.com/v1/");
  assert.deepEqual(saved, {
    ok: true,
    status: { configured: true, storage: "fallback", base: "https://api.openai.com/v1" },
  });
  assert.ok(
    calls.some(
      (call) =>
        call.command === "speech_api_key_set" &&
        call.args.value === "sk-new" &&
        call.args.base === "https://api.openai.com/v1",
    ),
  );
  assert.ok(calls.every((call) => call.command !== "speech_api_key_get"));

  const failed = await config.saveApiKey(invoke, "sk-fail", "https://api.openai.com/v1");
  assert.equal(failed.ok, false);
  assert.match(failed.error, /keychain denied/);
  const wrongBase = await config.saveApiKey(
    invoke,
    "sk-wrong-base",
    "https://api.openai.com/v1",
  );
  assert.equal(wrongBase.ok, false);

  const noBase = await config.saveApiKey(invoke, "sk-nobase", "");
  assert.equal(noBase.ok, false);
  assert.match(noBase.error, /接口地址/);

  const cleared = await config.saveApiKey(invoke, "   ", "https://api.openai.com/v1");
  assert.deepEqual(cleared, {
    ok: true,
    status: { configured: false, storage: "none", base: null },
  });
  assert.equal(calls.at(-1).command, "speech_api_key_delete");
  const badDelete = await config.saveApiKey(
    async () => ({ configured: true, storage: "keychain", base: "https://x.example/v1" }),
    "",
    "https://x.example/v1",
  );
  assert.equal(badDelete.ok, false);
});

test("legacy localStorage API Key migration is conditional, single-flight and removed immediately", async () => {
  const legacyKey = "tauriview.mac.tts.apiKey";
  const base = "https://api.openai.com/v1";

  const immediate = memoryStorage({ [legacyKey]: " sk-legacy " });
  assert.equal(config.takeLegacyApiKey(immediate), "sk-legacy");
  assert.equal(immediate.data.has(legacyKey), false);
  assert.equal(config.takeLegacyApiKey(immediate), null);

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [];
  const storage = memoryStorage({ [legacyKey]: " sk-legacy " });
  const invoke = async (command, args) => {
    calls.push({ command, args });
    if (command === "speech_api_key_migrate") {
      await gate;
      return {
        outcome: "migrated",
        status: { configured: true, storage: "keychain", base: args.base },
      };
    }
    if (command === "speech_api_key_status") {
      return { configured: true, storage: "keychain", base };
    }
    throw new Error("unexpected " + command);
  };
  const state = config.createKeySyncState();
  const first = config.syncLegacyApiKey(storage, invoke, `${base}/`, state);
  assert.equal(storage.data.has(legacyKey), false);
  const second = config.syncLegacyApiKey(storage, invoke, `${base}/`, state);
  release();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.hadLegacy, true);
  assert.equal(one.migrated, true);
  assert.equal(one.status.base, base);
  assert.deepEqual(two, one);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "speech_api_key_migrate");
  assert.deepEqual(calls[0].args, { value: "sk-legacy", base });
  assert.equal(calls.some((call) => call.command === "speech_api_key_set"), false);

  const later = await config.syncLegacyApiKey(storage, invoke, base, state);
  assert.equal(later.hadLegacy, false);
  assert.equal(later.status.base, base);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].command, "speech_api_key_status");

  // Migration is conditional in Rust: already_present never overwrites the key.
  const already = await config.syncLegacyApiKey(
    memoryStorage({ [legacyKey]: "sk-stale" }),
    async (command, args) => {
      assert.equal(command, "speech_api_key_migrate");
      assert.deepEqual(args, { value: "sk-stale", base });
      return {
        outcome: "already_present",
        status: { configured: true, storage: "fallback", base },
      };
    },
    base,
    config.createKeySyncState(),
  );
  assert.equal(already.hadLegacy, true);
  assert.equal(already.migrated, false);
  assert.equal(already.status.storage, "fallback");

  // Migration failure still deletes the old renderer-readable key and surfaces
  // the error instead of treating the failure as "unconfigured".
  const failedStorage = memoryStorage({ [legacyKey]: "sk-legacy" });
  const failed = await config.syncLegacyApiKey(
    failedStorage,
    async (command) => {
      if (command === "speech_api_key_migrate") throw new Error("keychain read failed");
      if (command === "speech_api_key_status") throw new Error("keychain read failed");
      throw new Error("unexpected " + command);
    },
    base,
    config.createKeySyncState(),
  );
  assert.equal(failed.hadLegacy, true);
  assert.equal(failed.migrated, false);
  assert.match(failed.error, /keychain read failed/);
  assert.deepEqual(failed.status, { configured: false, storage: "none", base: null });
  assert.equal(failedStorage.data.has(legacyKey), false);

  // Unbound legacy key without a valid base is deleted and asks for re-entry.
  const noBaseStorage = memoryStorage({ [legacyKey]: "sk-legacy" });
  const noBaseCalls = [];
  const noBase = await config.syncLegacyApiKey(
    noBaseStorage,
    async (command) => {
      noBaseCalls.push(command);
      if (command === "speech_api_key_status")
        return { configured: false, storage: "none", base: null };
      throw new Error("unexpected " + command);
    },
    "",
    config.createKeySyncState(),
  );
  assert.equal(noBase.hadLegacy, true);
  assert.match(noBase.error, /接口地址/);
  assert.equal(noBaseStorage.data.has(legacyKey), false);
  assert.deepEqual(noBaseCalls, ["speech_api_key_status"]);

  // Stale results from refreshes started before a user edit are discarded.
  assert.equal(config.shouldApplyApiKeyResult(1, 1, false), true);
  assert.equal(config.shouldApplyApiKeyResult(1, 2, false), false);
  assert.equal(config.shouldApplyApiKeyResult(1, 1, true), false);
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
  assert.equal(config.cosyViewState(cosyStatus({ ready: true, model_dir: "/models", project_dir: "/project" })), "ready");
  assert.equal(config.cosyViewState(cosyStatus({ model_dir: "/models", project_dir: null })), "missing-project");
  assert.equal(config.cosyViewState(cosyStatus({ model_dir: null, project_dir: "/project" })), "missing-model");
  assert.equal(config.cosyViewState(cosyStatus({ model_dir: null, project_dir: null })), "missing-all");

  const stats = config.downloadStats({ status: "downloading", done: 1331439862, total: 2365044611, percent: 56, phase: "", error: "" });
  assert.match(stats, /^56% · 1\.24 \/ 2\.20 GB$/);
  assert.equal(config.cacheDescription(142.8 * 1048576, true), "已用 142.8 MB（上限 256 MB）。");
  assert.equal(config.cacheDescription(142.8 * 1048576, false), "已关闭磁盘缓存（现有 142.8 MB）。");
  assert.equal(config.formatSpeedLabel("1"), "1.0×");
  assert.equal(config.formatSpeedLabel("1.15"), "1.15×");
  assert.equal(config.formatSpeedLabel("2"), "2.0×");

  const cosy = config.buildSpeechProfile({
    engine: "cosy",
    serviceMode: "multi",
    cosyModel: "cosyvoice3",
    cosyVoice: "grimm",
    cosyRevision: "fingerprint-1",
    custom: { base: "https://api.example.com/v1", model: "m", voice: "v" },
  });
  assert.deepEqual(cosy, {
    base: "http://127.0.0.1:7861/v1",
    model: "cosyvoice3",
    voice: "grimm",
    revision: "fingerprint-1",
  });
  const legacy = config.buildSpeechProfile({
    engine: "cosy",
    serviceMode: "legacy",
    cosyModel: "cosyvoice3",
    cosyVoice: "grimm",
    cosyRevision: "",
    custom: { base: "https://api.example.com/v1", model: "m", voice: "v" },
  });
  assert.deepEqual(legacy, {
    base: "http://127.0.0.1:7861/v1",
    model: "cosyvoice3-soft",
    voice: "soft",
    revision: "legacy-try-soft-voice",
  });
  const custom = config.buildSpeechProfile({
    engine: "custom",
    cosyModel: "cosyvoice3",
    cosyVoice: "grimm",
    cosyRevision: "fingerprint-1",
    custom: { base: " https://api.example.com/v1 ", model: " tts-1 ", voice: " nova " },
  });
  assert.deepEqual(custom, {
    base: "https://api.example.com/v1",
    model: "tts-1",
    voice: "nova",
    revision: "",
  });
  assert.equal("api_key" in custom, false);

  const scanned = [
    { id: "soft", name: "轻声女声 · soft", mode: "Zero-Shot", source: "runtime/soft-voice", ref_path: "", ref_text: "", tempo: 1.15, fingerprint: "fp-soft" },
    { id: "grimm", name: "格林童话", mode: "Zero-Shot", source: "runtime/grimm/voice.json", ref_path: "", ref_text: "", tempo: 1, fingerprint: "fp-grimm" },
  ];
  assert.equal(config.visibleCosyVoices(scanned, "multi").length, 2);
  assert.deepEqual(config.visibleCosyVoices(scanned, "legacy").map((voice) => voice.id), ["soft"]);
  const synthetic = config.visibleCosyVoices([], "legacy");
  assert.equal(synthetic.length, 1);
  assert.equal(synthetic[0].id, "soft");
  assert.equal(synthetic[0].fingerprint, "legacy-try-soft-voice");

  const base = {
    engine: "cosy",
    previewing: false,
    cosyReady: true,
    cosyVoices: 2,
    cosyServiceMode: "multi",
    customCheck: config.validateEndpoint("https://api.example.com/v1"),
    customModel: "tts-1",
    customVoice: "nova",
  };
  assert.equal(config.previewDisabled(base), false);
  assert.equal(config.previewDisabled({ ...base, cosyReady: false }), true);
  assert.equal(config.previewDisabled({ ...base, cosyVoices: 0 }), true);
  assert.equal(config.previewDisabled({ ...base, previewing: true }), false);
  assert.equal(config.previewDisabled({ ...base, engine: "system", cosyReady: false }), false);
  assert.equal(config.previewDisabled({ ...base, cosyServiceMode: "foreign" }), true);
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

test("macOS listening settings markup matches the bf66578 compact prototype contract", () => {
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
    "macCosyProjectRow",
    "macCosyProjectDesc",
    "macCosyAudit",
    "macCosyForget",
    "macCosyChangeProject",
    "macCustomCard",
    "macSpeechBase",
    "macSpeechKey",
    "macSpeechKeyHint",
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
  for (const copy of [
    "本地工程",
    "音色详情",
    "取消授权",
    "更换工程",
    "导入音色…",
  ]) {
    assert.ok(html.includes(copy), `missing prototype copy: ${copy}`);
  }
  for (const legacy of [
    "正文只发往本机所选的语音引擎",
    "选择工程并启动",
    "模型位置",
    "更换文件夹…",
    "清除模型路径",
    "规格",
  ]) {
    assert.equal(html.includes(legacy), false, `unexpected legacy copy: ${legacy}`);
  }
  const script = read("src/macos/speech-settings.ts");
  for (const copy of [
    "尚未配置 CosyVoice 3",
    "选择本机 mlx-audio-plus 工程，或先下载模型权重。",
    "已检测到 CosyVoice 3 模型",
    "选择本机 mlx-audio-plus 工程即可启用。",
    "缺少 CosyVoice 3 模型权重",
    "模型与分词器约 2.2 GB，下载后离线使用。",
    "已授权按需启动",
    "旧版单音色 try-soft-voice.py 服务",
  ]) {
    assert.ok(script.includes(copy), `missing prototype state copy: ${copy}`);
  }
  const css = read("src/macos/settings-mac.css");
  assert.match(css, /html\[data-platform="macos"\] #settingsBody \.sp-pane\[data-pane="listening"\] \.sp-text/);
  assert.match(css, /html\[data-platform="macos"\] #settingsBody \.mac-sheet-scrim/);
  assert.match(css, /html\[data-platform="macos"\] #settingsBody \.mac-combo-menu/);
});
