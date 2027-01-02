import { defineConfig, normalizePath } from "vite";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { devListening } from "./scripts/tts-dev-bridge.mjs";

/**
 * 词典文件只作为 Tauri resources 打包（Rust 侧从 resource_dir 读），
 * 不再放进 public/ —— 否则 Vite 会打进 dist、再被嵌进 exe，等于同一份
 * 24 MB 数据装两遍。这里只给 dev 模式补一个静态转发，让浏览器的
 * 回退路径仍然能 fetch('/dictionaries/...')。
 */
function devDictionaries() {
  const root = join(process.cwd(), "resources", "dictionaries");
  const types: Record<string, string> = {
    ".json": "application/json",
    ".ifo": "text/plain; charset=utf-8",
    ".syn": "text/plain; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".gz": "application/gzip",
    ".dz": "application/octet-stream",
  };
  return {
    name: "tauriview-dev-dictionaries",
    apply: "serve" as const,
    configureServer(server: any) {
      server.middlewares.use("/dictionaries", (req: any, res: any, next: () => void) => {
        const rel = normalize(decodeURIComponent(String(req.url ?? "").split("?")[0])).replace(/^([/\\.]+)/, "");
        const file = join(root, rel);
        if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) return next();
        res.setHeader("Content-Type", types[extname(file)] ?? "application/octet-stream");
        res.setHeader("Content-Length", String(statSync(file).size));
        createReadStream(file).pipe(res);
      });
    },
  };
}

// Tauri 在 beforeBuildCommand/beforeDevCommand 中传入目标系统。
const target = process.env.TAURI_ENV_PLATFORM;
const desktop = target === "darwin" || target === "macos" ? "macos" :
  target === "windows" || target === "win32" ? "windows" : "browser";

const pkgVersion = (() => {
  try {
    const raw = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
    return typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : "0.1.0";
  } catch {
    return "0.1.0";
  }
})();

export default defineConfig({
  // 在解析模块前选择入口，桌面构建不读取另一端的 TS、模板和样式。
  resolve: {
    alias: {
      "@desktop": normalizePath(join(process.cwd(), "src", desktop === "browser" ? "browser.ts" : `${desktop}/index.ts`)),
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkgVersion),
  },
  plugins: [devDictionaries(), desktop !== "macos" && devListening()],
  clearScreen: false,
  server: {
    port: 5183,
    strictPort: true,
    host: "127.0.0.1",
    watch: {
      // 不能监听 Rust 构建产物：target/ 里有被编译器占用的 .exe，
      // 监听会抛 EBUSY 并让 vite 整个退出（顺带杀掉 tauri dev）
      ignored: [
        "**/src-tauri/**",
        "**/dist/**",
        "**/.archify/**",
        "**/node_modules/**",
        "**/.local-tts/**",
      ],
    },
  },
  build: {
    // 共用的转译基线兼容 WebView2 和 WKWebView。
    // 而且这台机器上 esbuild 对 2 MB 的整包做 minify 时会因临时文件删不掉报
    // "Access is denied"，所以降级交给 terser，esbuild 只做单文件转译。
    target: ["chrome105", "safari16"],
    minify: "terser",
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 4000,
  },
});
