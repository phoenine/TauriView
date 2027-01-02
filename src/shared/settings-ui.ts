import { platform, isTauri } from "../platform";
import type { AppearanceMode } from "../contracts";
import { initAboutSettings, refreshAboutSettings } from "./about/ui";
import { initAiSettings } from "./ai/settings";
import { initDictionarySettings, refreshDictionarySettings } from "./dictionary/settings";
import { initDriveSyncSettings, refreshDriveSyncSettings } from "./drive-sync/ui";
import { refreshListeningSettings } from "./listening/ui";
import { initObsidianSettings } from "./obsidian-settings";
import { DEFAULT_TYPO, READER_THEMES, type EpubHandle, type Typography } from "./reader/theme";
import { placeUnder, setWindowTitle } from "./window-chrome";

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

export interface Prefs {
  transition: "slide" | "fade" | "none";
  spread: "auto" | "single";
  unifiedMargin: boolean;
  startView: "home" | "books";
  confirmRemove: boolean;
  /** 每日阅读目标（分钟），0 = 关闭 */
  dailyGoal: number;
  /** 应用启动后是否静默检查更新（24 小时冷却） */
  autoCheckUpdate: boolean;
}

export interface SettingsCtx {
  handle(): Partial<EpubHandle> | null;
  onPopoverOpen(): void;
  onGoalChange(): void;
  prepareBeforeRestart(): Promise<void>;
}

const TYPO_KEY = "tauriview.typography";
const PREFS_KEY = "tauriview.prefs";
export function loadTypo(): Typography {
  try {
    const raw = localStorage.getItem(TYPO_KEY);
    if (!raw) return { ...DEFAULT_TYPO };
    const merged = { ...DEFAULT_TYPO, ...JSON.parse(raw) } as Typography;
    // 早期版本存的是 system/serif/sans/kai 这类 key，统一归到「系统默认」
    if (["system", "serif", "sans", "kai"].includes(merged.font)) merged.font = "";
    if (!(merged.theme in READER_THEMES)) merged.theme = "light";
    return merged;
  } catch {
    return { ...DEFAULT_TYPO };
  }
}

export function loadPrefs(): Prefs {
  const base: Prefs = {
    transition: "slide",
    spread: "auto",
    unifiedMargin: true,
    startView: "home",
    confirmRemove: false,
    dailyGoal: 0,
    autoCheckUpdate: true,
  };
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return raw ? { ...base, ...(JSON.parse(raw) as Partial<Prefs>) } : base;
  } catch {
    return base;
  }
}

const readerView = $<HTMLElement>("#readerView");
const settingsView = $<HTMLElement>("#settingsView");
const settingsPop = $<HTMLElement>("#settingsPop");
const fontSelect = $<HTMLSelectElement>("#fontSelect");
const fsVal = $<HTMLElement>("#fsVal");
const railSettings = $<HTMLButtonElement>("#railSettings");

const setFontSize = $<HTMLSelectElement>("#setFontSize");
const setLineHeight = $<HTMLSelectElement>("#setLineHeight");
const setFont = $<HTMLSelectElement>("#setFont");
const setTheme = $<HTMLSelectElement>("#setTheme");
const setTransition = $<HTMLSelectElement>("#setTransition");
const setSpread = $<HTMLSelectElement>("#setSpread");
const setStartView = $<HTMLSelectElement>("#setStartView");
const setGoal = $<HTMLSelectElement>("#setGoal");

export let typo: Typography = loadTypo();
export const prefs: Prefs = loadPrefs();

let ctx: SettingsCtx | null = null;
let fontList: string[] | null = null;
let settingsPageReady = false;
let wired = false;

function savePrefs(): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* 存不下就只在本次生效 */
  }
}

export function applyPrefsToChrome(): void {
  document.body.classList.toggle("narrow-margin", !prefs.unifiedMargin);
}

/** 页脚、翻页按钮、目录卡、标注卡都跟随纸色主题 */
export function applyChrome(): void {
  const th = READER_THEMES[typo.theme] ?? READER_THEMES.light;
  const dark = typo.theme === "dark";
  const sepia = typo.theme === "sepia";
  const sage = typo.theme === "sage";
  readerView.style.setProperty("--foot-fg", th.fg);
  readerView.style.setProperty(
    "--foot-track",
    dark ? "rgba(255, 255, 255, .10)"
      : sepia ? "rgba(94, 72, 40, .14)"
        : sage ? "rgba(34, 58, 38, .12)"
          : "rgba(0, 0, 0, .09)",
  );
  readerView.style.setProperty("--page-btn-fg", th.fg);
  readerView.style.setProperty("--page-btn-bg", dark ? "rgba(255, 255, 255, .10)" : "rgba(0, 0, 0, .10)");
  readerView.style.setProperty("--page-btn-border", dark ? "rgba(255, 255, 255, .10)" : "rgba(0, 0, 0, .10)");

  // 浮层跟随阅读纸色：暖白、护眼米色、护眼绿、深灰。
  const root = document.documentElement.style;
  const sheet = dark
    ? { bg: "#23262c", fg: "#e7eaf0", sub: "#9aa4b4", time: "#7f8899", line: "rgba(255,255,255,.08)", hover: "rgba(255,255,255,.07)", danger: "#ffaaa4", shadow: "0 12px 32px rgba(0,0,0,.38)" }
    : sepia
      ? { bg: "#f7efdf", fg: "#493e2e", sub: "#74654e", time: "#8b7a62", line: "rgba(94,72,40,.14)", hover: "rgba(98,75,43,.07)", danger: "#9c392b", shadow: "0 12px 32px rgba(74,55,28,.18)" }
      : sage
        ? { bg: "#eef5ec", fg: "#1e2c20", sub: "#526655", time: "#6d8070", line: "rgba(34,58,38,.12)", hover: "rgba(34,58,38,.06)", danger: "#a63228", shadow: "0 12px 32px rgba(24,44,28,.16)" }
        : { bg: "#faf8f3", fg: "#14161a", sub: "#6b6b6b", time: "#8d8d8d", line: "rgba(0,0,0,.06)", hover: "rgba(0,0,0,.05)", danger: "#b42318", shadow: "0 12px 32px rgba(39,32,20,.16)" };
  root.setProperty("--note-ink", dark ? "#ea9487" : "#a83d2d");
  root.setProperty("--sheet-bg", sheet.bg);
  root.setProperty("--sheet-fg", sheet.fg);
  root.setProperty("--sheet-sub", sheet.sub);
  root.setProperty("--sheet-time", sheet.time);
  root.setProperty("--sheet-line", sheet.line);
  root.setProperty("--sheet-hover", sheet.hover);
  root.setProperty("--sheet-danger", sheet.danger);
  root.setProperty("--sheet-shadow", sheet.shadow);
  root.setProperty("--sheet-scheme", dark ? "dark" : "light");
}

async function ensureFontList(): Promise<string[]> {
  if (fontList) return fontList;
  let names: string[] = [];
  if (isTauri) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      names = await invoke<string[]>("list_fonts");
    } catch {
      names = [];
    }
  }
  fontList = names.length ? names : platform.fallbackFonts;
  return fontList;
}

/** 把字体列表铺进下拉框（第一项永远是「系统默认」） */
function renderFontOptions(): void {
  if (fontSelect.dataset.filled === "1" || !fontList) return;
  const head = document.createElement("option");
  head.value = "";
  head.textContent = "系统默认";
  fontSelect.replaceChildren(head);
  for (const name of fontList) {
    const o = document.createElement("option");
    o.value = name;
    o.textContent = name;
    fontSelect.appendChild(o);
  }
  fontSelect.dataset.filled = "1";
}

/** 回填当前字体；旧配置里的字体栈不在列表时临时插一项，避免选中态丢失 */
function syncFontSelect(): void {
  renderFontOptions();
  const current = typo.font || "";
  if (current && !Array.from(fontSelect.options).some((o) => o.value === current)) {
    const o = document.createElement("option");
    o.value = current;
    o.textContent = current.length > 22 ? `${current.slice(0, 22)}…` : current;
    fontSelect.appendChild(o);
  }
  fontSelect.value = current;
}

async function fillFontSelect(): Promise<void> {
  if (!fontList) {
    fontList = await ensureFontList();
    fontSelect.dataset.filled = "";
  }
  syncFontSelect();
}

export function syncSettings(): void {
  fsVal.textContent = `${typo.fontSize}%`;
  settingsPop.querySelectorAll<HTMLElement>("[data-lh]").forEach((b) => {
    b.classList.toggle("on", Number(b.dataset.lh) === typo.lineHeight);
  });
  settingsPop.querySelectorAll<HTMLElement>("[data-theme]").forEach((b) => {
    b.classList.toggle("on", b.dataset.theme === typo.theme);
  });
  syncFontSelect();
}

function applyTypo(next: Typography): void {
  typo = next;
  try {
    localStorage.setItem(TYPO_KEY, JSON.stringify(typo));
  } catch {
    /* 存不下就只在本次生效 */
  }
  syncSettings();
  applyChrome();
  const h = ctx?.handle();
  if (h && typeof h.setTypography === "function") h.setTypography(typo);
}

function opt(value: string, label: string): HTMLOptionElement {
  const o = document.createElement("option");
  o.value = value;
  o.textContent = label;
  return o;
}

async function buildSettingsPage(): Promise<void> {
  if (settingsPageReady) return;
  settingsPageReady = true;

  for (const v of [80, 90, 100, 110, 120, 130, 140, 160]) setFontSize.appendChild(opt(String(v), `${v}%`));
  for (const v of [1.4, 1.55, 1.7, 1.85, 2]) setLineHeight.appendChild(opt(String(v), v.toFixed(2)));

  const fonts = await ensureFontList();
  setFont.appendChild(opt("", "系统默认"));
  for (const name of fonts) setFont.appendChild(opt(name, name));

  syncSettingsPage();
}

function syncSettingsPage(): void {
  setFontSize.value = String(typo.fontSize);
  setLineHeight.value = String(typo.lineHeight);
  const cur = typo.font || "";
  if (!Array.from(setFont.options).some((o) => o.value === cur)) setFont.appendChild(opt(cur, cur || "系统默认"));
  setFont.value = cur;
  setTheme.value = typo.theme;
  setTransition.value = prefs.transition;
  setSpread.value = prefs.spread;
  setStartView.value = prefs.startView;
  setGoal.value = String(prefs.dailyGoal);
  for (const sw of Array.from(settingsView.querySelectorAll<HTMLElement>(".sp-switch[data-pref]"))) {
    const key = sw.dataset.pref as "unifiedMargin" | "confirmRemove";
    sw.setAttribute("aria-pressed", String(!!prefs[key]));
  }
}

export function selectSettingsPane(pane: string): void {
  if (pane === "dictionary") {
    initDictionarySettings();
    void refreshDictionarySettings();
  }
  if (pane === "sync") {
    void refreshDriveSyncSettings();
  }
  if (pane === "about") {
    void refreshAboutSettings();
  }
  for (const item of Array.from(settingsView.querySelectorAll<HTMLElement>(".sn-item"))) {
    item.classList.toggle("on", item.dataset.pane === pane);
  }
  for (const p of Array.from(settingsView.querySelectorAll<HTMLElement>(".sp-pane"))) {
    p.hidden = p.dataset.pane !== pane;
  }
  if (pane === "listening") void refreshListeningSettings();
}

export function showSettings(pane = "general"): void {
  $<HTMLElement>("#libraryView").hidden = true;
  $<HTMLElement>("#annView").hidden = true;
  readerView.hidden = true;
  $<HTMLElement>("#insightView").hidden = true;
  settingsView.hidden = false;
  // 设置页自带「设置」标题，顶栏那条再去显示就重复了
  $<HTMLElement>("#topbar").hidden = true;
  $<HTMLElement>("#libActions").hidden = true;
  $<HTMLElement>("#homeActions").hidden = true;
  $<HTMLElement>("#libFilterBar").hidden = true;
  const seg = document.getElementById("libFilterSeg");
  if (seg) seg.hidden = true;
  $<HTMLElement>("#viewTitle").textContent = "设置";
  void setWindowTitle("TauriView");
  for (const b of Array.from(document.querySelectorAll<HTMLElement>("#rail .rail-btn"))) b.classList.remove("active");
  railSettings.classList.add("active");
  document.body.classList.remove("reading");
  selectSettingsPane(pane);
  void buildSettingsPage();
}

export function toggleSettings(from?: HTMLElement): void {
  const next = settingsPop.hidden;
  if (next) ctx?.onPopoverOpen();
  settingsPop.hidden = !next;
  if (settingsPop.hidden) return;
  syncSettings();
  void fillFontSelect();
  // 阅读态的齿轮在工具栏上，贴着它弹；书架态仍用 CSS 的左下角定位
  if (document.body.classList.contains("reading")) {
    placeUnder(settingsPop, from ?? $<HTMLElement>("#readerSettings"));
  } else {
    settingsPop.style.top = "";
    settingsPop.style.right = "";
    settingsPop.style.left = "";
    settingsPop.style.bottom = "";
  }
  settingsPop.focus?.({ preventScroll: true });
}

export function initSettingsUI(context: SettingsCtx): void {
  ctx = context;
  if (wired) return;
  wired = true;

  initObsidianSettings();
  initDriveSyncSettings();
  initAboutSettings({
    getAutoCheckUpdate: () => prefs.autoCheckUpdate,
    setAutoCheckUpdate: (enabled) => {
      prefs.autoCheckUpdate = enabled;
      savePrefs();
    },
    prepareBeforeRestart: () => context.prepareBeforeRestart(),
  });

  fontSelect.addEventListener("change", () => {
    applyTypo({ ...typo, font: fontSelect.value });
  });

  initAiSettings();

  for (const item of Array.from(settingsView.querySelectorAll<HTMLElement>(".sn-item"))) {
    item.addEventListener("click", () => selectSettingsPane(item.dataset.pane ?? "general"));
  }

  const appearanceRow = document.getElementById("setAppearanceRow");
  const appearanceSel = document.getElementById("setAppearance") as HTMLSelectElement | null;
  if (platform.appearance && appearanceRow && appearanceSel) {
    appearanceRow.hidden = false;
    appearanceSel.value = platform.appearance.get();
    appearanceSel.addEventListener("change", () => {
      platform.appearance?.set(appearanceSel.value as AppearanceMode);
    });
    window.addEventListener("tauriview-appearance-change", () => {
      if (platform.appearance) appearanceSel.value = platform.appearance.get();
    });
  }

  setFontSize.addEventListener("change", () => applyTypo({ ...typo, fontSize: Number(setFontSize.value) }));
  setLineHeight.addEventListener("change", () => applyTypo({ ...typo, lineHeight: Number(setLineHeight.value) }));
  setFont.addEventListener("change", () => applyTypo({ ...typo, font: setFont.value }));
  setTheme.addEventListener("change", () => {
    applyTypo({ ...typo, theme: setTheme.value as Typography["theme"] });
    syncSettingsPage();
  });
  setTransition.addEventListener("change", () => {
    prefs.transition = setTransition.value as Prefs["transition"];
    savePrefs();
    syncSettingsPage();
  });
  setSpread.addEventListener("change", () => {
    prefs.spread = setSpread.value as Prefs["spread"];
    savePrefs();
    syncSettingsPage();
  });
  setStartView.addEventListener("change", () => {
    prefs.startView = setStartView.value as Prefs["startView"];
    savePrefs();
  });
  setGoal.addEventListener("change", () => {
    prefs.dailyGoal = Number(setGoal.value) || 0;
    savePrefs();
    ctx?.onGoalChange();
  });

  for (const sw of Array.from(settingsView.querySelectorAll<HTMLElement>(".sp-switch[data-pref]"))) {
    sw.addEventListener("click", () => {
      const key = sw.dataset.pref as "unifiedMargin" | "confirmRemove";
      prefs[key] = !prefs[key];
      savePrefs();
      applyPrefsToChrome();
      syncSettingsPage();
    });
  }

  railSettings.addEventListener("click", (e) => {
    e.stopPropagation();
    settingsPop.hidden = true;
    if (document.body.classList.contains("reading")) toggleSettings(railSettings);
    else showSettings("general");
  });

  $<HTMLElement>("#readerSettings").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleSettings($<HTMLElement>("#readerSettings"));
  });

  settingsPop.addEventListener("click", (e) => {
    e.stopPropagation();
    const t = e.target as HTMLElement;
    if (t.dataset.act === "fs-") applyTypo({ ...typo, fontSize: Math.max(80, typo.fontSize - 10) });
    else if (t.dataset.act === "fs+") applyTypo({ ...typo, fontSize: Math.min(180, typo.fontSize + 10) });
    else if (t.dataset.lh) applyTypo({ ...typo, lineHeight: Number(t.dataset.lh) });
    else if (t.dataset.theme) applyTypo({ ...typo, theme: t.dataset.theme as Typography["theme"] });
  });

  document.addEventListener("mousedown", (e) => {
    const t = e.target as Node | null;
    const settingsBtn = t instanceof Element ? t.closest("#railSettings, #readerSettings") : null;
    if (!settingsPop.hidden && t && !settingsPop.contains(t) && !settingsBtn) settingsPop.hidden = true;
  });
}
