import type { DesktopPlatform, ReaderHooks } from "../contracts";
import { createListening } from "./listening";
import titlebar from "./titlebar.html?raw";
import "./titlebar.css";

function sourceKey(path: string): string {
  if (path.startsWith("/") && !path.startsWith("//")) return path;
  return path.trim().replace(/[\\/]+/g, "\\").replace(/\\+$/, "").toLowerCase();
}

export const readerHooks: ReaderHooks = {};

export const platform: DesktopPlatform = {
  fallbackFonts: ["Segoe UI", "Microsoft YaHei", "SimSun", "SimHei", "KaiTi", "Georgia", "Arial"],
  fullscreenShortcut: "F11",
  saveNoteShortcut: "Ctrl+Enter",
  createListening,
  sourceKey,

  updateTitle(text) {
    const label = document.getElementById("winTitle");
    if (label) label.textContent = text;
  },

  bindWindow({ getWindow, beforeClose }) {
    document.body.insertAdjacentHTML("afterbegin", titlebar);
    const toggleMaximize = async () => (await getWindow())?.toggleMaximize();
    document.getElementById("winMin")!.onclick = async () => (await getWindow())?.minimize();
    document.getElementById("winMax")!.onclick = toggleMaximize;
    document.getElementById("winClose")!.onclick = async () => {
      await beforeClose?.();
      await (await getWindow())?.close();
    };
    document.getElementById("titlebar")!.ondblclick = event => {
      if (!(event.target as Element).closest(".tb-controls")) void toggleMaximize();
    };

    // 无边框窗口需要显式转发边缘拖动。
    for (const handle of document.querySelectorAll<HTMLElement>(".rz")) {
      handle.onmousedown = async event => {
        if (event.button !== 0) return;
        event.preventDefault();
        const win = await getWindow();
        if (!win) return;
        const direction = handle.dataset.rz as Parameters<typeof win.startResizeDragging>[0];
        await win.startResizeDragging(direction);
      };
    }
  },
};
