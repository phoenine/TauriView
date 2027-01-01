import type { DesktopPlatform, ReaderHooks } from "./contracts";
import { macos } from "./macos";
import { webkit } from "./macos/webkit";
import { windows } from "./windows";
import { isTauri } from "./runtime";

export { isTauri };

// Tauri 构建使用目标平台。浏览器开发保留原有自绘标题栏和语音桥，
// 独立的 WKWebView 回归测试也需要真实的 WebKit 排版与选区处理。
const nativeMac = __DESKTOP_TARGET__ === "macos" ||
  (__DESKTOP_TARGET__ === "browser" && isTauri && navigator.platform.startsWith("Mac"));
export const platform: DesktopPlatform = nativeMac ? macos : windows;
export const readerHooks: ReaderHooks = nativeMac || (__DESKTOP_TARGET__ === "browser" &&
  /AppleWebKit/.test(navigator.userAgent) && !/(?:Chrome|Chromium|Edg)\//.test(navigator.userAgent))
  ? webkit : {};
