import { isTauri } from "./platform";

const APP_NAME = "TauriView";
const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

async function tauriWindow(): Promise<any | null> {
  if (!isTauri) return null;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    return getCurrentWindow();
  } catch {
    return null;
  }
}

/**
 * 窗口标题永远带软件名：切到设置 / 批注 / 见解时只显示 "TauriView"，
 * 读书时显示 "书名 — TauriView"。自绘标题栏里的文字同步更新。
 */
export async function setWindowTitle(title: string): Promise<void> {
  const text = !title || title === APP_NAME ? APP_NAME : `${title} — ${APP_NAME}`;
  const label = document.querySelector("#winTitle");
  if (label) label.textContent = text;
  if (!isTauri) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTitle(text);
  } catch {
    /* 标题设置失败不影响阅读 */
  }
}

export async function toggleFullscreen(): Promise<void> {
  if (isTauri) {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      const next = !(await win.isFullscreen());
      await win.setFullscreen(next);
      return;
    } catch {
      /* 权限或平台不支持就退到浏览器全屏 */
    }
  }
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
  } catch {
    /* 用户环境不允许全屏 */
  }
}

/**
 * 浮层贴到触发按钮下方：右边对齐整组图标的右缘，顶部对齐工具栏底边 + 间距。
 * 用工具栏底边而不是按钮底边，免得按钮在栏内垂直居中时浮层压到栏上。
 */
export function placeUnder(panel: HTMLElement, btn: HTMLElement, gap = 8): void {
  const bar = (btn.closest("#readerBar") ?? btn).getBoundingClientRect();
  const anchor = (btn.closest(".rb-group") as HTMLElement | null) ?? btn;
  const r = anchor.getBoundingClientRect();
  panel.style.top = `${Math.round(bar.bottom + gap)}px`;
  panel.style.bottom = "auto";
  if (panel.classList.contains("side-left")) {
    panel.style.left = "12px";
    panel.style.right = "auto";
  } else {
    panel.style.left = "auto";
    panel.style.right = `${Math.max(8, Math.round(window.innerWidth - r.right))}px`;
  }
}

let chromeWired = false;

export interface WindowChromeOptions {
  /** 窗口关闭前同步落盘（如阅读时长），避免 Tauri 直接关窗跳过 beforeunload */
  onBeforeClose?: () => void;
}

/** 初始化自绘标题栏控制按钮、双击最大化、8 向无边框缩放热区与全屏按钮。 */
export function initWindowChrome(opts?: WindowChromeOptions): void {
  if (chromeWired) return;
  chromeWired = true;

  if (isTauri) {
    void tauriWindow().then((w) => {
      try {
        void w?.onCloseRequested?.(() => {
          opts?.onBeforeClose?.();
        });
      } catch {
        /* 忽略 */
      }
    });
  }

  $<HTMLElement>("#winMin").addEventListener("click", async () => {
    const w = await tauriWindow();
    try { await w?.minimize(); } catch { /* 浏览器模式忽略 */ }
  });

  $<HTMLElement>("#winMax").addEventListener("click", async () => {
    const w = await tauriWindow();
    try { await w?.toggleMaximize(); } catch { /* 浏览器模式忽略 */ }
  });

  $<HTMLElement>("#winClose").addEventListener("click", async () => {
    opts?.onBeforeClose?.();
    const w = await tauriWindow();
    try { await w?.close(); } catch { /* 浏览器模式忽略 */ }
  });

  // 双击标题栏空白处 = 最大化 / 还原
  $<HTMLElement>("#titlebar").addEventListener("dblclick", async (e) => {
    if ((e.target as Element)?.closest(".tb-controls")) return;
    const w = await tauriWindow();
    try { await w?.toggleMaximize(); } catch { /* 忽略 */ }
  });

  // 8 个缩放热区：无边框窗口要自己转发给系统
  for (const handle of Array.from(document.querySelectorAll<HTMLElement>(".rz"))) {
    handle.addEventListener("mousedown", async (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const w = await tauriWindow();
      try { await w?.startResizeDragging(handle.dataset.rz); } catch { /* 浏览器模式忽略 */ }
    });
  }

  $<HTMLElement>("#fullBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    void toggleFullscreen();
  });
}
