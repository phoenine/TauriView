const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const ts = require("typescript");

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
