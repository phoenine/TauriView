import { platform, isTauri } from "../platform";

const APP_NAME = "TauriView";
const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

const ICON_ENTER_FS = '<svg viewBox="0 0 24 24"><path d="M5 9.5V5h4.5M19 9.5V5h-4.5M5 14.5V19h4.5M19 14.5V19h-4.5"/></svg>';
const ICON_EXIT_FS = '<svg viewBox="0 0 24 24"><path d="M9.5 5v4.5H5M14.5 5v4.5H19M9.5 19v-4.5H5M14.5 19v-4.5H19"/></svg>';

let fullscreenActive = false;
let fsHideTimer: number | undefined;

async function tauriWindow(): Promise<import("@tauri-apps/api/window").Window | null> {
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
  platform.updateTitle?.(text);
  if (!isTauri) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTitle(text);
  } catch {
    /* 标题设置失败不影响阅读 */
  }
}

function hasOpenReaderSheet(): boolean {
  for (const id of ["tocPanel", "annPanel", "settingsPop", "searchPanel", "moreMenu"]) {
    const el = document.getElementById(id);
    if (el && !el.hidden) return true;
  }
  return false;
}

function setFullscreenBarVisible(show: boolean): void {
  window.clearTimeout(fsHideTimer);
  fsHideTimer = undefined;
  if (!fullscreenActive) {
    document.body.classList.remove("fs-bar-show");
    return;
  }
  document.body.classList.toggle("fs-bar-show", show);
}

function scheduleHideFullscreenBar(delay = 420): void {
  window.clearTimeout(fsHideTimer);
  fsHideTimer = window.setTimeout(() => {
    fsHideTimer = undefined;
    if (!fullscreenActive || hasOpenReaderSheet()) return;
    const bar = document.getElementById("readerBar");
    if (bar?.matches(":hover")) return;
    document.body.classList.remove("fs-bar-show");
  }, delay);
}

function applyFullscreenUi(active: boolean): void {
  fullscreenActive = active;
  document.body.classList.toggle("fullscreen", active);
  if (!active) setFullscreenBarVisible(false);
  const btn = document.getElementById("fullBtn");
  if (btn) {
    btn.innerHTML = active ? ICON_EXIT_FS : ICON_ENTER_FS;
    const shortcut = platform.fullscreenShortcut;
    btn.title = active ? `退出全屏（${shortcut} / Esc）` : `全屏（${shortcut}）`;
    btn.setAttribute("aria-label", active ? "退出全屏" : "全屏");
    btn.classList.toggle("on", active);
  }
}

export function isFullscreen(): boolean {
  return fullscreenActive;
}

export async function setFullscreen(next: boolean): Promise<boolean> {
  if (isTauri) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const actual = await invoke<boolean>("set_fullscreen_mode", { fullscreen: next });
      applyFullscreenUi(actual);
      return actual;
    } catch {
      // 兼容旧版后端：退回到 window API
      try {
        const win = await tauriWindow();
        if (win) {
          await win.setFullscreen(next);
          applyFullscreenUi(next);
          return next;
        }
      } catch {
        /* 退到浏览器全屏 */
      }
    }
  }
  try {
    if (!next) {
      if (document.fullscreenElement) await document.exitFullscreen();
      applyFullscreenUi(false);
      return false;
    }
    if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
    applyFullscreenUi(true);
    return true;
  } catch {
    /* 用户环境不允许全屏 */
    return fullscreenActive;
  }
}

export async function toggleFullscreen(): Promise<boolean> {
  let current = fullscreenActive;
  if (isTauri) {
    try {
      const win = await tauriWindow();
      if (win) current = await win.isFullscreen();
    } catch {
      /* 沿用内存态 */
    }
  } else {
    current = !!document.fullscreenElement;
  }
  return setFullscreen(!current);
}

export async function exitFullscreen(): Promise<void> {
  if (!fullscreenActive && !document.fullscreenElement) return;
  await setFullscreen(false);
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
  onBeforeClose?: () => void | Promise<void>;
}

/** 连接系统窗口并初始化阅读器的全屏工具栏。 */
export function initWindowChrome(opts?: WindowChromeOptions): void {
  if (chromeWired) return;
  chromeWired = true;
  $("#saveNoteShortcut").textContent = platform.saveNoteShortcut;
  const shortcuts = $("#readerShortcuts");
  for (const [label, keys] of [
    ["翻页", "← / →"], ["下一处匹配", "Enter"], ["上一处匹配", "Shift + Enter"],
    ["保存批注", platform.saveNoteShortcut], ["全屏", platform.fullscreenShortcut], ["关闭浮层 / 返回", "Esc"],
  ]) {
    const term = document.createElement("dt");
    const value = document.createElement("dd");
    term.textContent = label;
    value.textContent = keys;
    shortcuts.append(term, value);
  }
  platform.bindWindow({
    getWindow: tauriWindow,
    beforeClose: opts?.onBeforeClose,
    fullscreenChanged: applyFullscreenUi,
  });
  applyFullscreenUi(false);
  if (isTauri) {
    void tauriWindow().then(async win => {
      if (win) applyFullscreenUi(await win.isFullscreen());
    }).catch(console.error);
  }

  document.addEventListener("fullscreenchange", () => {
    if (!isTauri) applyFullscreenUi(!!document.fullscreenElement);
  });

  // 全屏态：鼠标移到屏幕顶部热区自动滑出阅读顶栏，离开后自动收起（有浮层打开时保持显示）
  const topZone = document.getElementById("fsTopZone");
  const readerBar = document.getElementById("readerBar");
  topZone?.addEventListener("mouseenter", () => setFullscreenBarVisible(true));
  readerBar?.addEventListener("mouseenter", () => setFullscreenBarVisible(true));
  readerBar?.addEventListener("mouseleave", () => scheduleHideFullscreenBar());
  window.addEventListener("mousemove", (e) => {
    if (!fullscreenActive) return;
    if (e.clientY <= 12) setFullscreenBarVisible(true);
    else if (e.clientY > 68 && document.body.classList.contains("fs-bar-show") && !hasOpenReaderSheet()) {
      scheduleHideFullscreenBar(260);
    }
  }, { passive: true });

  // F11 快捷切换全屏（阅读页支持进出全屏，其他页仅允许退出全屏）
  window.addEventListener("keydown", (e) => {
    if (e.key !== "F11") return;
    const readerView = document.getElementById("readerView");
    if (!fullscreenActive && readerView?.hidden) return;
    e.preventDefault();
    void toggleFullscreen();
  });

  $<HTMLElement>("#fullBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    void toggleFullscreen();
  });
}
