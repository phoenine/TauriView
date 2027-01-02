import type { AppearanceController, AppearanceMode } from "../contracts";
import { isTauri } from "../runtime";
import nativeCss from "./native.css?raw";

const APPEARANCE_KEY = "tauriview.mac.appearance";
const SIDEBAR_KEY = "tauriview.mac.sidebarCollapsed";

let currentMode: AppearanceMode = "system";
let sidebarCollapsed = false;
let initialized = false;
let mediaQuery: MediaQueryList | null = null;

function readStoredAppearance(): AppearanceMode {
  try {
    const raw = localStorage.getItem(APPEARANCE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    /* ignore storage failures */
  }
  return "system";
}

function readStoredSidebar(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === "1";
  } catch {
    return false;
  }
}

export function resolveAppearance(mode: AppearanceMode, systemDark: boolean): "light" | "dark" {
  if (mode === "light" || mode === "dark") return mode;
  return systemDark ? "dark" : "light";
}

function applyAppearance(mode: AppearanceMode): void {
  currentMode = mode;
  const dark = Boolean(mediaQuery?.matches);
  const resolved = resolveAppearance(mode, dark);
  document.documentElement.dataset.appearance = resolved;
  document.documentElement.dataset.appearanceMode = mode;
  document.documentElement.style.colorScheme = resolved;
  window.dispatchEvent(new CustomEvent("tauriview-appearance-change", { detail: { mode, resolved } }));
}

function syncSidebarDom(): void {
  document.body.classList.toggle("mac-sidebar-collapsed", sidebarCollapsed);
  const expandBtn = document.getElementById("macSidebarExpand");
  if (expandBtn) {
    expandBtn.hidden = !sidebarCollapsed;
    expandBtn.setAttribute("aria-expanded", String(!sidebarCollapsed));
  }
  const toggleBtn = document.getElementById("macSidebarToggle");
  if (toggleBtn) toggleBtn.setAttribute("aria-expanded", String(!sidebarCollapsed));
}

export function toggleMacSidebar(): boolean {
  sidebarCollapsed = !sidebarCollapsed;
  try {
    localStorage.setItem(SIDEBAR_KEY, sidebarCollapsed ? "1" : "0");
  } catch {
    /* ignore */
  }
  syncSidebarDom();
  return sidebarCollapsed;
}

export const macAppearance: AppearanceController = {
  get(): AppearanceMode {
    return currentMode;
  },
  set(mode: AppearanceMode): void {
    try {
      localStorage.setItem(APPEARANCE_KEY, mode);
    } catch {
      /* ignore */
    }
    applyAppearance(mode);
  },
  toggle(): AppearanceMode {
    const resolved = document.documentElement.dataset.appearance === "dark" ? "dark" : "light";
    const next: AppearanceMode = resolved === "dark" ? "light" : "dark";
    this.set(next);
    return next;
  },
};

export function attachDragRegions(doc: Document = document): void {
  for (const id of ["topbar", "readerBar", "macRailTop"]) {
    const el = doc.getElementById(id);
    if (el) el.setAttribute("data-tauri-drag-region", "deep");
  }
  for (const id of ["libSearchWrap", "libFilterSeg", "libQuickCleanBtn", "macSidebarToggle", "macSidebarExpand"]) {
    const el = doc.getElementById(id);
    if (el) el.setAttribute("data-tauri-drag-region", "false");
  }
}

function wireScrollEdgeEffect(): void {
  const topbar = document.getElementById("topbar");
  if (!topbar) return;
  const update = (target?: HTMLElement | null) => {
    const active = target ?? (["libraryView", "annView", "insightView"]
      .map((id) => document.getElementById(id))
      .find((el) => el && !el.hidden) ?? null);
    topbar.classList.toggle("is-scrolled", Boolean(active && active.scrollTop > 4));
  };
  for (const id of ["libraryView", "annView", "insightView"]) {
    const el = document.getElementById(id);
    el?.addEventListener("scroll", () => update(el), { passive: true });
  }
  const rail = document.getElementById("rail");
  rail?.addEventListener("click", () => window.requestAnimationFrame(() => update()));
}

export function initMacChrome(): void {
  if (initialized) return;
  initialized = true;

  if (!document.getElementById("macNativeCss")) {
    const style = document.createElement("style");
    style.id = "macNativeCss";
    style.textContent = nativeCss;
    document.head.appendChild(style);
  }
  document.documentElement.dataset.desktopChrome = "macos";
  mediaQuery = typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;
  mediaQuery?.addEventListener?.("change", () => {
    if (currentMode === "system") applyAppearance("system");
  });

  applyAppearance(readStoredAppearance());
  sidebarCollapsed = readStoredSidebar();
  syncSidebarDom();
  attachDragRegions();
  wireScrollEdgeEffect();

  document.getElementById("macSidebarToggle")?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMacSidebar();
  });
  document.getElementById("macSidebarExpand")?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMacSidebar();
  });

  if (!isTauri) {
    // In Tauri desktop builds, the native macOS View menu accelerator (Cmd+Alt+S)
    // dispatches "toggle-sidebar" directly; keep keydown fallback only for browser dev.
    window.addEventListener("keydown", (e) => {
      if (e.metaKey && e.altKey && e.code === "KeyS" && !document.body.classList.contains("reading")) {
        e.preventDefault();
        toggleMacSidebar();
      }
    });
  }
}
