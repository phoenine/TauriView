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
      const { output } = await build({ root, logLevel: "error", build: { write: false, minify: false } });
      const code = output.filter(asset => asset.type === "chunk").map(chunk => chunk.code).join("\n");
      for (const marker of ["winMin", "tts_request", "NVIDIA CUDA"]) {
        assert.equal(code.includes(marker), target === "windows", `${target}: ${marker}`);
      }
      for (const marker of ["reader-menu", "speechSynthesis", "tauriview.mac.voice", "tauriview.mac.appearance", "desktopChrome"]) {
        assert.equal(code.includes(marker), target === "macos", `${target}: ${marker}`);
      }
    }
  } finally {
    if (original === undefined) delete process.env.TAURI_ENV_PLATFORM;
    else process.env.TAURI_ENV_PLATFORM = original;
  }
});
