const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const ts = require("typescript");

const root = path.resolve(__dirname, "..");
const layers = ["shared", "windows", "macos"];

test("shared code and platform adapters respect the dependency boundaries", () => {
  for (const layer of layers) {
    const forbidden = ["windows", "macos"].filter(name => name !== layer);
    const folder = path.join(root, "src", layer);
    for (const file of fs.readdirSync(folder, { recursive: true }).filter(f => f.endsWith(".ts"))) {
      const source = fs.readFileSync(path.join(folder, file), "utf8");
      const imports = ts.preProcessFile(source, true, true).importedFiles;
      for (const { fileName } of imports) {
        if (!fileName.startsWith(".")) continue;
        const target = path.resolve(folder, path.dirname(file), fileName);
        const destination = path.relative(path.join(root, "src"), target).split(path.sep)[0];
        assert.ok(!forbidden.includes(destination), `${layer}/${file} imports ${fileName}`);
      }
      if (layer === "shared") {
        assert.doesNotMatch(source, /navigator\.(platform|userAgent)|\bisMac\b|\bisWebKit\b|\bisWindows\b/, file);
      }
    }
    const native = path.join(root, "src-tauri/src", layer);
    for (const file of fs.readdirSync(native, { recursive: true }).filter(f => f.endsWith(".rs"))) {
      const source = fs.readFileSync(path.join(native, file), "utf8");
      assert.doesNotMatch(source, new RegExp(`(?:crate|super)::(?:${forbidden.join("|")})::`), file);
      if (layer === "shared") assert.doesNotMatch(source, /#\[cfg\(.*(?:windows|target_os)/, file);
    }
  }
});

test("desktop builds remove the unselected platform's menu, window and speech code", async () => {
  const { build } = await import("vite");
  const original = process.env.TAURI_ENV_PLATFORM;
  try {
    for (const target of ["windows", "macos"]) {
      process.env.TAURI_ENV_PLATFORM = target;
      const other = target === "macos" ? "windows" : "macos";
      const { output } = await build({
        root, logLevel: "error", build: { write: false, minify: false },
        plugins: [{
          name: "check-platform-inputs",
          generateBundle() {
            const inputs = [...this.getModuleIds()].map(id => id.replaceAll("\\", "/"));
            assert.ok(inputs.some(id => id.endsWith(`/src/${target}/index.ts`)));
            assert.deepEqual(inputs.filter(id => id.includes(`/src/${other}/`)), [], target);
          },
        }],
      });
      const code = output.filter(asset => asset.type === "chunk").map(chunk => chunk.code).join("\n");
      const css = output
        .filter(asset => asset.type === "asset" && asset.fileName.endsWith(".css"))
        .map(asset => String(asset.source))
        .join("\n");
      const html = output.find(asset => asset.fileName === "index.html").source;
      const bundle = [html, css, code].join("\n");
      for (const marker of ["#titlebar", ".tb-btn-win", ".rz-nw", "Ctrl+Enter"]) {
        assert.equal(bundle.includes(marker), target === "windows", `${target}: ${marker}`);
      }
      for (const marker of ["macSidebarExpand", "macSidebarToggle", "macRailTop", "mac-back-label",
        "listenUseSystem", "改用系统朗读", "mac-speech-actions", "macSpeechService", "⌘,", "⌘Enter"]) {
        assert.equal(bundle.includes(marker), target === "macos", `${target}: ${marker}`);
      }
      for (const marker of ["winMin", "tts_request", "NVIDIA CUDA"]) {
        assert.equal(code.includes(marker), target === "windows", `${target}: ${marker}`);
      }
      for (const marker of [
        "reader-menu",
        "speechSynthesis",
        "tauriview.mac.voice",
        "tauriview.mac.appearance",
        "desktopChrome",
        "cosyvoice3-soft",
        "speech_wav",
        "--mac-sidebar-bg",
      ]) {
        assert.equal(code.includes(marker), target === "macos", `${target}: ${marker}`);
      }
      assert.equal(
        (code + "\n" + css).includes('data-desktop-chrome="macos"'),
        target === "macos",
        `${target}: macOS native CSS isolation`,
      );
      for (const macCssMarker of ["data-platform=\"macos\"", "data-platform=macos", "--mac-sidebar-bg", "tauriview-mac-settings"]) {
        assert.equal(css.includes(macCssMarker), false, `${target} css asset leaked: ${macCssMarker}`);
      }
      if (target === "windows") {
        for (const macLeak of ["data-platform=\"macos\"", "data-platform=macos", "--mac-sidebar-bg", "tauriview-mac-settings", 'data-desktop-chrome="macos"']) {
          assert.equal(code.includes(macLeak), false, `windows js chunk leaked: ${macLeak}`);
        }
      }
    }
  } finally {
    if (original === undefined) delete process.env.TAURI_ENV_PLATFORM;
    else process.env.TAURI_ENV_PLATFORM = original;
  }
});

const { loadTsModule } = require("./helpers/load-ts-module.cjs");
const { SpeechQueue } = loadTsModule("src/shared/listening/speech-queue.ts");
const parts = ["first", "second", "third", "fourth", "fifth"].map((text, i) => ({ text, cfi: String(i) }));

test("speech preloads only the requested range and shares in-flight clips with playback", async () => {
  const calls = [];
  const queue = new SpeechQueue(async text => { calls.push(text); return text; });
  await queue.preload(parts, 0, 0);
  assert.deepEqual(calls, []);
  const pending = queue.preload(parts, 0, 3);
  assert.equal(await queue.get(parts, 1), "second");
  await pending;
  assert.deepEqual(calls, ["second", "third", "fourth"]);
  await queue.preload(parts, 1, 3);
  assert.deepEqual(calls, ["second", "third", "fourth", "fifth"]);
});

test("seeking abandons old preloads without polluting a second book, and failures retry", async () => {
  let finish;
  const calls = [];
  const queue = new SpeechQueue(text => {
    calls.push(text);
    if (calls.length === 1) return new Promise(resolve => { finish = resolve; });
    if (calls.length === 2) throw new Error("offline");
    return Promise.resolve(text);
  });
  const old = queue.preload(parts, 0, 3);
  await Promise.resolve();
  queue.reset();
  const next = parts.map(p => ({...p, text: "new " + p.text}));
  const clip = queue.get(next, 1);
  finish("stale");
  await old;
  await assert.rejects(clip, /offline/);
  assert.equal(await queue.get(next, 1), "new second");
  assert.deepEqual(calls, ["second", "new second", "new second"]);
});
