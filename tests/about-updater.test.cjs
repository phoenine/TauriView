const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const ts = require("typescript");
const { createLoader } = require("./helpers/load-ts-module.cjs");

function loadTs(relPath) {
  const context = vm.createContext({ exports: {}, URL, URLSearchParams });
  const source = fs.readFileSync(path.join(__dirname, "..", relPath), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText;
  vm.runInContext(compiled, context);
  return context.exports;
}

const about = loadTs("src/shared/about/issue-template.ts");

test("index.html renames About Us to About Me everywhere", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  assert.doesNotMatch(html, /关于我们/);
  assert.match(html, />关于我</);
  assert.match(html, /title="关于我"/);
});

test("buildIssueUrl generates sanitized GitHub Issue link under 2000 chars", () => {
  const url = about.buildIssueUrl({
    version: "0.1.0",
    osLabel: "macOS 15.3 (Apple Silicon / aarch64)",
    engine: "WKWebView",
    updaterMode: "auto",
  });
  assert.ok(url.startsWith("https://github.com/phoenine/TauriView/issues/new?"));
  assert.ok(url.length <= 2000);
  assert.equal(about.isAllowedAboutUrl(url), true);

  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("labels"), "feedback");
  const body = parsed.searchParams.get("body") || "";
  assert.match(body, /TauriView 版本：v0\.1\.0/);
  assert.match(body, /操作系统：macOS 15\.3 \(Apple Silicon \/ aarch64\)/);
  assert.match(body, /渲染引擎：WKWebView/);
  assert.match(body, /更新通道：自动更新/);
});

test("isAllowedAboutUrl enforces strict GitHub repository allowlist", () => {
  for (const good of [
    "https://github.com/phoenine/TauriView",
    "https://github.com/phoenine/TauriView/releases",
    "https://github.com/phoenine/TauriView/releases/tag/v0.2.0",
    "https://github.com/phoenine/TauriView/issues/new?labels=feedback",
    "https://github.com/phoenine/TauriView/blob/main/LICENSE",
  ]) {
    assert.equal(about.isAllowedAboutUrl(good), true, `expected allow: ${good}`);
  }

  for (const bad of [
    "http://github.com/phoenine/TauriView",
    "https://github.com/phoenine/TauriViewEvil",
    "https://github.com/other/TauriView",
    "https://evil.example/phoenine/TauriView",
    "https://user:pass@github.com/phoenine/TauriView",
    "https://github.com:8443/phoenine/TauriView",
    "https://github.com/phoenine/TauriView/%2e%2e%2f%2e%2e%2fsettings",
    "https://github.com/phoenine/TauriView/%2E%2E/other",
    "https://github.com/phoenine/TauriView/%5c..%5csettings",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "",
  ]) {
    assert.equal(about.isAllowedAboutUrl(bad), false, `expected reject: ${bad}`);
  }
});

test("parseReleaseNotesLines strips markdown syntax safely", () => {
  const lines = about.parseReleaseNotesLines(
    [
      "## 更新亮点",
      "- 支持 **自动更新** 与 [查看文档](https://example.com)",
      "* 修复 `WKWebView` 双栏翻页",
      "<!-- comment -->",
      "Full Changelog: https://github.com/phoenine/TauriView/compare/v0.1.0...v0.2.0",
    ].join("\n"),
  );
  assert.deepEqual(Array.from(lines), [
    "更新亮点",
    "支持 自动更新 与 查看文档",
    "修复 WKWebView 双栏翻页",
  ]);
});

test("compareSemVer handles prefixes, multi-digit segments, and prereleases", () => {
  assert.equal(about.compareSemVer("v0.2.0", "0.1.0"), 1);
  assert.equal(about.compareSemVer("0.1.10", "0.1.9"), 1);
  assert.equal(about.compareSemVer("0.2.0", "0.2.0-beta.1"), 1);
  assert.equal(about.compareSemVer("0.2.0-beta.10", "0.2.0-beta.2"), 1);
  assert.equal(about.compareSemVer("0.2.0", "v0.2.0"), 0);
  assert.equal(about.compareSemVer("0.1.0", "0.2.0"), -1);
  assert.equal(about.compareSemVer("1abc", "0.1.0"), 0);
  assert.equal(about.compareSemVer("0.2x.0", "0.1.0"), 0);
  assert.equal(about.compareSemVer("0.1.0.1", "0.1.0"), 0);
});

test("build-latest-json.mjs merges macOS and Windows signed artifacts cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tauriview-latest-"));
  try {
    fs.writeFileSync(path.join(tmp, "TauriView_0.2.0_aarch64.app.tar.gz"), "mac-bytes");
    fs.writeFileSync(path.join(tmp, "TauriView_0.2.0_aarch64.app.tar.gz.sig"), "MAC_SIG_CONTENT\n");
    fs.writeFileSync(path.join(tmp, "TauriView_0.2.0_x64-setup.exe"), "win-bytes");
    fs.writeFileSync(path.join(tmp, "TauriView_0.2.0_x64-setup.exe.sig"), "WIN_SIG_CONTENT\n");

    const out = path.join(tmp, "latest.json");
    execFileSync(process.execPath, [
      path.join(__dirname, "..", "scripts", "build-latest-json.mjs"),
      "--version", "0.2.0",
      "--tag", "v0.2.0",
      "--repo", "phoenine/TauriView",
      "--dir", tmp,
      "--out", out,
    ]);

    const manifest = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.equal(manifest.version, "0.2.0");
    assert.equal(manifest.platforms["darwin-aarch64"].signature, "MAC_SIG_CONTENT");
    assert.equal(
      manifest.platforms["darwin-aarch64"].url,
      "https://github.com/phoenine/TauriView/releases/download/v0.2.0/TauriView_0.2.0_aarch64.app.tar.gz",
    );
    assert.equal(manifest.platforms["windows-x86_64"].signature, "WIN_SIG_CONTENT");
    assert.equal(
      manifest.platforms["windows-x86_64"].url,
      "https://github.com/phoenine/TauriView/releases/download/v0.2.0/TauriView_0.2.0_x64-setup.exe",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("build-latest-json.mjs skips cleanly when no .sig artifacts exist", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tauriview-unsigned-"));
  try {
    fs.writeFileSync(path.join(tmp, "TauriView_0.2.0_aarch64.dmg"), "dmg-bytes");
    const out = path.join(tmp, "latest.json");
    execFileSync(process.execPath, [
      path.join(__dirname, "..", "scripts", "build-latest-json.mjs"),
      "--version", "0.2.0",
      "--tag", "v0.2.0",
      "--repo", "phoenine/TauriView",
      "--dir", tmp,
      "--out", out,
    ]);
    assert.equal(fs.existsSync(out), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function createUpdaterHarness({ runtimeInfo, invokeImpl, updaterCheckImpl, relaunchImpl }) {
  const storage = new Map();
  const prevStorage = globalThis.localStorage;
  const prevVersion = globalThis.__APP_VERSION__;
  globalThis.__APP_VERSION__ = "0.1.0";
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
  };

  const platformAbs = path.resolve(__dirname, "..", "src/platform.ts");
  const loader = createLoader({
    mocks: {
      [platformAbs]: { isTauri: true },
      "@tauri-apps/api/core": {
        invoke: async (cmd, args) => {
          if (cmd === "get_app_runtime_info") return runtimeInfo;
          return invokeImpl(cmd, args);
        },
      },
      "@tauri-apps/api/app": {
        getVersion: async () => runtimeInfo.version,
      },
      "@tauri-apps/plugin-updater": {
        check: updaterCheckImpl ?? (async () => null),
      },
      "@tauri-apps/plugin-process": {
        relaunch: relaunchImpl ?? (async () => {}),
      },
    },
  });

  const updater = loader.load("src/shared/about/updater.ts");
  const cleanup = () => {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
    if (prevVersion === undefined) delete globalThis.__APP_VERSION__;
    else globalThis.__APP_VERSION__ = prevVersion;
  };
  return { updater, storage, cleanup };
}

test("updater manual/unsigned mode degrades cleanly to GitHub Releases API and external download", async () => {
  const openedUrls = [];
  const { updater, cleanup } = createUpdaterHarness({
    runtimeInfo: {
      version: "0.1.0",
      os: "macos",
      osVersion: "macOS 15.3",
      arch: "aarch64",
      osLabel: "macOS 15.3 (Apple Silicon / aarch64)",
      engine: "WKWebView",
      assetPlatform: "macos-arm64",
      repoUrl: "https://github.com/phoenine/TauriView",
      updaterMode: "manual",
      updaterReason: "unconfigured_pubkey",
      updaterHint: "未启用签名自动更新，将跳转 GitHub 下载。",
    },
    invokeImpl: async (cmd, args) => {
      if (cmd === "check_github_release") {
        return {
          status: "available",
          currentVersion: "0.1.0",
          latestVersion: "0.2.0",
          publishedAt: "2026-12-28T08:00:00Z",
          notes: "- 新增关于我与自动更新",
          releaseUrl: "https://github.com/phoenine/TauriView/releases/tag/v0.2.0",
          downloadUrl: "https://github.com/phoenine/TauriView/releases/download/v0.2.0/TauriView_0.2.0_aarch64.dmg",
          assetName: "TauriView_0.2.0_aarch64.dmg",
          assetSize: 24_200_000,
          etag: 'W/"abc123"',
        };
      }
      if (cmd === "open_about_url") {
        openedUrls.push(args.url);
        return;
      }
      throw new Error(`Unexpected command ${cmd}`);
    },
  });

  try {
    const states = [];
    updater.subscribeUpdater((s) => states.push(s.kind));
    const result = await updater.checkForUpdates({ force: true });
    assert.equal(result.kind, "available");
    assert.equal(result.mode, "manual");
    assert.equal(result.newVersion, "0.2.0");
    assert.ok(states.includes("checking"));
    assert.equal(states.at(-1), "available");

    await updater.startUpdateDownload();
    assert.deepEqual(openedUrls, [
      "https://github.com/phoenine/TauriView/releases/download/v0.2.0/TauriView_0.2.0_aarch64.dmg",
    ]);
  } finally {
    cleanup();
  }
});

test("updater auto mode streams progress and flushes storage strictly before install and relaunch", async () => {
  const sequence = [];
  const { updater, cleanup } = createUpdaterHarness({
    runtimeInfo: {
      version: "0.1.0",
      os: "macos",
      osVersion: "macOS 15.3",
      arch: "aarch64",
      osLabel: "macOS 15.3 (Apple Silicon / aarch64)",
      engine: "WKWebView",
      assetPlatform: "macos-arm64",
      repoUrl: "https://github.com/phoenine/TauriView",
      updaterMode: "auto",
      updaterReason: null,
      updaterHint: null,
    },
    invokeImpl: async () => {
      throw new Error("Should not hit fallback when auto check succeeds");
    },
    updaterCheckImpl: async () => ({
      version: "0.2.0",
      date: "2026-12-28T08:00:00Z",
      body: "- 自动更新闭环",
      async download(onEvent) {
        onEvent({ event: "Started", data: { contentLength: 1000 } });
        onEvent({ event: "Progress", data: { chunkLength: 600 } });
        onEvent({ event: "Progress", data: { chunkLength: 400 } });
        onEvent({ event: "Finished" });
      },
      async install() {
        sequence.push("updater:install");
      },
      async close() {},
    }),
    relaunchImpl: async () => {
      sequence.push("process:relaunch");
    },
  });

  try {
    const snapshots = [];
    updater.subscribeUpdater((s) => snapshots.push({ kind: s.kind, pct: s.percent, done: s.downloadedBytes }));

    const checked = await updater.checkForUpdates({ force: true });
    assert.equal(checked.kind, "available");
    assert.equal(checked.mode, "auto");

    await updater.startUpdateDownload();
    const afterDownload = updater.getUpdateSnapshot();
    assert.equal(afterDownload.kind, "ready");
    assert.equal(afterDownload.percent, 100);
    assert.ok(snapshots.some((s) => s.kind === "downloading" && s.done === 600));
    assert.ok(snapshots.some((s) => s.kind === "verifying"));

    await updater.applyReadyUpdate(async () => {
      sequence.push("prepare:flushStorage");
    });
    assert.deepEqual(sequence, ["prepare:flushStorage", "updater:install", "process:relaunch"]);
  } finally {
    cleanup();
  }
});

test("updater aborts install and relaunch when flushStorage throws before restart", async () => {
  let installed = false;
  let relaunched = false;
  const { updater, cleanup } = createUpdaterHarness({
    runtimeInfo: {
      version: "0.1.0",
      os: "windows",
      osVersion: "Windows",
      arch: "x86_64",
      osLabel: "Windows (x64 / x86_64)",
      engine: "WebView2",
      assetPlatform: "windows-x64",
      repoUrl: "https://github.com/phoenine/TauriView",
      updaterMode: "auto",
      updaterReason: null,
      updaterHint: null,
    },
    invokeImpl: async () => {
      throw new Error("unexpected fallback");
    },
    updaterCheckImpl: async () => ({
      version: "0.2.0",
      date: "2026-12-28T08:00:00Z",
      body: "- 安全更新",
      async download(onEvent) {
        onEvent({ event: "Started", data: { contentLength: 100 } });
        onEvent({ event: "Progress", data: { chunkLength: 100 } });
        onEvent({ event: "Finished" });
      },
      async install() {
        installed = true;
      },
      async close() {},
    }),
    relaunchImpl: async () => {
      relaunched = true;
    },
  });

  try {
    await updater.checkForUpdates({ force: true });
    await updater.startUpdateDownload();
    assert.equal(updater.getUpdateSnapshot().kind, "ready");

    await updater.applyReadyUpdate(async () => {
      throw new Error("disk flush failed");
    });
    assert.equal(installed, false);
    assert.equal(relaunched, false);
    const snap = updater.getUpdateSnapshot();
    assert.equal(snap.kind, "error");
    assert.equal(snap.isApplying, false);
    assert.match(snap.errorMessage || "", /disk flush failed/);
  } finally {
    cleanup();
  }
});

test("updater auto mode falls back to GitHub Releases API when latest.json is unavailable", async () => {
  const { updater, cleanup } = createUpdaterHarness({
    runtimeInfo: {
      version: "0.1.0",
      os: "windows",
      osVersion: "Windows",
      arch: "x86_64",
      osLabel: "Windows (x64 / x86_64)",
      engine: "WebView2",
      assetPlatform: "windows-x64",
      repoUrl: "https://github.com/phoenine/TauriView",
      updaterMode: "auto",
      updaterReason: null,
      updaterHint: null,
    },
    updaterCheckImpl: async () => {
      throw new Error("404 latest.json not found");
    },
    invokeImpl: async (cmd) => {
      assert.equal(cmd, "check_github_release");
      return {
        status: "no_releases",
        currentVersion: "0.1.0",
        latestVersion: null,
        publishedAt: null,
        notes: null,
        releaseUrl: "https://github.com/phoenine/TauriView/releases",
        downloadUrl: null,
        assetName: null,
        assetSize: null,
        etag: null,
      };
    },
  });

  try {
    const snap = await updater.checkForUpdates({ force: true });
    assert.equal(snap.kind, "up_to_date");
    assert.equal(snap.noReleases, true);
  } finally {
    cleanup();
  }
});

test("GitHub workflow YAML files are valid and only release.yml publishes on v* tags", () => {
  const root = path.resolve(__dirname, "..");
  const files = [
    ".github/workflows/build-macos.yml",
    ".github/workflows/build-windows.yml",
    ".github/workflows/release.yml",
  ];
  for (const rel of files) {
    const full = path.join(root, rel);
    assert.ok(fs.existsSync(full), `missing workflow ${rel}`);
    const content = fs.readFileSync(full, "utf8");
    assert.match(content, /^name:\s+\S+/m);
    assert.match(content, /^jobs:\s*$/m);
    if (rel === ".github/workflows/release.yml") {
      assert.match(content, /tags:\s*\n\s*-\s*"v\*"/);
      assert.match(content, /scripts\/build-latest-json\.mjs/);
      assert.match(content, /softprops\/action-gh-release@v2/);
    } else {
      assert.doesNotMatch(content, /softprops\/action-gh-release/, `${rel} should not publish releases directly`);
    }
  }
});
