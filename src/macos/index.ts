import type { DesktopPlatform } from "../contracts";
import { createListening } from "./listening";
import settingsMacCss from "./settings-mac.css?inline";

// 大小写、空格和反斜杠都可能区分不同文件。
function sourceKey(path: string): string {
  return path;
}

export const macos: DesktopPlatform = {
  fallbackFonts: ["PingFang SC", "Songti SC", "Kaiti SC", "Georgia", "Helvetica Neue"],
  fullscreenShortcut: "⌃⌘F",
  createListening,
  sourceKey,

  bindWindow({ getWindow, beforeClose, fullscreenChanged }) {
    document.documentElement.dataset.platform = "macos";
    if (!document.getElementById("tauriview-mac-settings")) {
      const style = document.createElement("style");
      style.id = "tauriview-mac-settings";
      style.textContent = settingsMacCss;
      document.head.appendChild(style);
    }
    const hint = document.getElementById("noteMarkdownHint");
    if (hint) hint.textContent = hint.textContent?.replace("Ctrl+Enter", "⌘Enter") ?? "";
    void getWindow().then(async win => {
      if (!win) return;
      await win.onCloseRequested(() => beforeClose?.());
      // 系统菜单、绿色按钮和系统快捷键也会切换全屏。
      let timer: number;
      await win.onResized(() => {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          void win.isFullscreen().then(fullscreenChanged).catch(console.error);
        }, 150);
      });
    }).catch(console.error);
  },

  async bindMenu(actions) {
    const { listen } = await import("@tauri-apps/api/event");
    await listen<string>("reader-menu", ({ payload }) => {
      switch (payload) {
        case "open-book": void actions.open(); break;
        case "settings": actions.settings(); break;
        case "about": actions.about?.(); break;
        case "check-update": actions.checkUpdate?.(); break;
        case "find-book": actions.find(); break;
      }
    });
  },
};
