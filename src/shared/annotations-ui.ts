/**
 * 标注 / 书签面板（仿 Aquile）
 *
 * 同一张浅色纸卡承载高亮、笔记、书签三类：顶部可筛选、可切时间排序，
 * 右上「+」在当前阅读位置加书签。选中文字后的浮动色板逻辑保持独立。
 */
import {
  Highlight,
  Bookmark,
  loadAnnotations,
  loadBookmarks,
  listBooks,
  createAnnotation,
  editAnnotation,
  deleteAnnotation,
  mergeAnnotationVersions,
  confirmDeleteConflict,
  addBookmark,
  removeBookmark,
  retryRelocation,
  setManualPlacement,
} from "./storage";
import type { Anchor } from "./sync/schema";
import { HIGHLIGHT_COLORS, type HighlightClickHit } from "./reader/theme";
import { renderNoteMarkdown } from "./note-markdown";
import type { ReadingAnchor } from "./ai/context";
import { initReadingAi, openReadingAi, closeReadingAi } from "./ai/ui";
import { initDictionary, openDictionary, closeDictionary, type DictionarySnapshot } from "./dictionary/ui";

export interface AnnHandle {
  addHighlight(h: Highlight): void;
  removeHighlight(h: Highlight): void;
  setHighlightHover?(id: string | null): void;
  display(cfi: string): void;
  currentLabel(): string;
  cfi(): string;
  percentFor?(cfi: string): number;
  capturePointAnchor?(): Anchor | undefined;
}

export interface AnnCtx {
  listenFrom?(cfi: string): void;
  openAiSettings(): void;
  openDictionarySettings(): void;
  onPanelOpen?(): void;
  bookId(): string | null;
  handle(): AnnHandle | null;
  percent(): number;
  /** 目录面包屑（「第2章 他不是懒孩子 › 疯狂的麦卡锡」） */
  chapterPath(label?: string): string;
  /** 当前打开的 edition fileHash（用于待定位重试/手动定位） */
  editionFileHash?(): string | null;
}

type Filter = "all" | "hl" | "note" | "bm";

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

const hlBar = $<HTMLElement>("#hlBar");
let hoverId: string | null = null;

function isNoteHighlight(h: Highlight): boolean {
  return Boolean(h.note?.trim()) || h.sync?.conflict?.kind === "note-diverged"
    || Boolean(h.sync?.noteVersions?.some((version) => version.note?.trim()));
}

function editorInitialNote(h: Highlight): string {
  if (h.sync?.conflict) {
    return (h.sync.noteVersions ?? []).map((version) => version.note ?? "")
      .filter((note) => note.trim().length > 0).join("\n\n");
  }
  return h.note ?? "";
}

function applyHover(id: string | null): void {
  if (hoverId === id) return;
  hoverId = id;
  ctx?.handle()?.setHighlightHover?.(id);
  if (panel.hidden) return;
  for (const row of Array.from(list.querySelectorAll<HTMLElement>(".mark-row"))) {
    row.classList.toggle("is-hover-linked", Boolean(id && row.dataset.id === id));
  }
}

/** 悬停高亮只做正文加深与侧栏卡片联动，绝不在正文上弹出遮挡浮层。 */
export function annOnHover(hit: { id: string; rect: { left: number; top: number; width: number; height: number } } | null): void {
  applyHover(hit?.id ?? null);
}
const panel = $<HTMLElement>("#annPanel");
const list = $<HTMLElement>("#annList");
const emptyBox = $<HTMLElement>("#marksEmpty");
const emptyText = $<HTMLElement>("#marksEmptyText");
const filterLabel = $<HTMLElement>("#marksFilterLabel");
const filterMenu = $<HTMLElement>("#marksMenu");
const annCount = $<HTMLElement>("#annCount");
const bmCount = $<HTMLElement>("#bmCount");

const FILTER_TEXT: Record<Filter, string> = { all: "标注与笔记", hl: "只看高亮", note: "只看笔记", bm: "书签" };
/** 面板有两种入口：标注（高亮+笔记）与书签，两者不混排、菜单也不互通 */
type PanelScope = "marks" | "bm";
let scope: PanelScope = "marks";

/** 筛选菜单只列出当前入口对应的选项 */
function syncFilterMenu(): void {
  for (const btn of Array.from(filterMenu.querySelectorAll<HTMLElement>("button"))) {
    btn.hidden = btn.dataset.scope !== scope;
  }
  // 标注入口给「只看收藏」，书签入口给「加书签」，两者不共存
  const favBtn = document.getElementById("marksFav");
  const addBtn = document.getElementById("marksAdd");
  if (favBtn) favBtn.hidden = scope !== "marks";
  if (addBtn) addBtn.hidden = scope !== "bm";
  if (favBtn) favBtn.classList.toggle("on", favOnly);
}

let ctx: AnnCtx | null = null;
let bookId: string | null = null;
let highlights: Highlight[] = [];
let bookmarks: Bookmark[] = [];
let filter: Filter = "all";
/** 标注视图：只看收藏的条目（星标按钮切换） */
let favOnly = false;
let sortDesc = true;
type PendingSelection = Pick<ReadingAnchor, "cfi" | "text" | "passage" | "loadPassage" | "loadContext"> & { anchor?: Anchor };
let pending: PendingSelection | null = null;
/** 浮动工具栏当前对应的已有高亮 id（点击已有高亮时有值，新选区时为 null） */
let activeHighlightId: string | null = null;
let editing: string | null = null;
let wired = false;
let loadVersion = 0;

export function initAnnotationUI(context: AnnCtx): void {
  ctx = context;
  wireOnce();
}

export async function annLoadFor(id: string): Promise<Highlight[]> {
  const version = ++loadVersion;
  const [loadedHighlights, loadedBookmarks] = await Promise.all([
    loadAnnotations(id), loadBookmarks(id),
  ]);
  if (version !== loadVersion) return [];
  bookId = id;
  highlights = loadedHighlights;
  bookmarks = loadedBookmarks;
  renderCount();
  if (!panel.hidden) render();
  return highlights;
}

export function annClear(): void {
  ++loadVersion;
  closeReadingAi();
  closeDictionary();
  bookId = null;
  highlights = [];
  bookmarks = [];
  pending = null;
  activeHighlightId = null;
  editing = null;
  hoverId = null;
  hideBar();
  panel.hidden = true;
  filterMenu.hidden = true;
  renderCount();
}

/** 打开面板，可指定初始筛选（书签按钮传 bm） */
/** 当前筛选（主进程用它决定按钮是「收起」还是「切换」） */
export function annCurrentFilter(): Filter {
  return filter;
}

export function annOpen(next?: Filter): void {
  if (next) filter = next;
  scope = filter === "bm" ? "bm" : "marks";
  if (scope === "marks") favOnly = false;
  editing = null;
  filterLabel.textContent = FILTER_TEXT[filter];
  syncFilterMenu();
  ctx?.onPanelOpen?.();
  panel.hidden = false;
  render();
  panel.focus?.({ preventScroll: true });
}

export function annClosePanel(): void {
  panel.hidden = true;
  filterMenu.hidden = true;
  editing = null;
}

/** 从正文双击高亮或 hlBar「编辑批注」进入右侧边栏原地编辑（不遮挡正文） */
export function annEditInline(id: string): void {
  const h = highlights.find((item) => item.id === id);
  if (h) startInlineEdit(h);
}

/** 自动关闭阅读内所有标注/查词/AI 浮层与弹窗（点击正文或切页时调用） */
export function annDismissPopups(): void {
  hideBar();
  editing = null;
  panel.hidden = true;
  filterMenu.hidden = true;
  ctx?.handle()?.setHighlightHover?.(null);
  closeReadingAi();
  closeDictionary();
}

/* ---------------- 选中文字 / 点击已有高亮 → 浮动工具栏 ---------------- */

function showBarAt(rect: { left: number; top: number; width: number; height: number }, currentColor?: string): void {
  const isExisting = activeHighlightId !== null;
  const delSep = document.getElementById("hlDeleteSep");
  const delBtn = document.getElementById("hlDelete");
  if (delSep) delSep.hidden = !isExisting;
  if (delBtn) delBtn.hidden = !isExisting;

  const existing = isExisting ? highlights.find((x) => x.id === activeHighlightId) : undefined;
  const noteBtn = document.getElementById("hlNote");
  const hasNote = Boolean(existing && isNoteHighlight(existing));
  if (noteBtn) noteBtn.title = hasNote ? "编辑批注" : "添加批注";
  const noteLabel = document.getElementById("hlNoteLabel");
  if (noteLabel) noteLabel.textContent = hasNote ? "编辑批注" : "添加批注";
  const noteDot = document.getElementById("hlNoteDot");
  if (noteDot) noteDot.hidden = !hasNote;

  hlBar.querySelectorAll<HTMLButtonElement>(".hl-dot").forEach((dot) => {
    dot.classList.toggle("active", Boolean(currentColor && dot.dataset.color === currentColor));
  });

  hlBar.hidden = false;
  const barW = hlBar.offsetWidth || (isExisting ? 296 : 260);
  const left = Math.min(Math.max(rect.left + rect.width / 2, barW / 2 + 8), window.innerWidth - barW / 2 - 8);
  const top = Math.max(rect.top - 10, 52);
  hlBar.style.left = `${left}px`;
  hlBar.style.top = `${top}px`;
}

export function annOnSelect(sel: PendingSelection & { rect: { left: number; top: number; width: number; height: number } }): void {
  if (!sel.cfi || !sel.text) return;
  pending = { cfi: sel.cfi, text: sel.text, passage: sel.passage, loadPassage: sel.loadPassage, loadContext: sel.loadContext, anchor: sel.anchor };
  activeHighlightId = null;
  editing = null;
  showBarAt(sel.rect);
}

export function annOnClick(hit: string | HighlightClickHit): void {
  const payload: HighlightClickHit = typeof hit === "string" ? { id: hit } : hit;
  const h = highlights.find((x) => x.id === payload.id);
  if (!h) return;
  if (payload.openNote || !payload.rect) {
    startInlineEdit(h);
    return;
  }
  closeReadingAi();
  closeDictionary();
  if (editing !== null) {
    editing = null;
    if (!panel.hidden) render();
  }
  activeHighlightId = h.id;
  pending = {
    cfi: h.cfi,
    text: h.text,
    loadPassage: payload.loadPassage,
    loadContext: payload.loadContext,
    anchor: h.sync?.anchor,
  };
  showBarAt(payload.rect, h.color);
}

export function annHideBar(): void {
  hideBar();
}

/* ---------------- 内部 ---------------- */

function hideBar(): void {
  hlBar.hidden = true;
  activeHighlightId = null;
}

function renderCount(): void {
  // 标注按钮只数高亮/笔记，书签按钮单独数
  annCount.textContent = String(highlights.length);
  annCount.hidden = highlights.length === 0;
  bmCount.textContent = String(bookmarks.length);
  bmCount.hidden = bookmarks.length === 0;
}

function baseRevIdsFor(h: Highlight): string[] {
  if (h.sync?.conflict?.heads?.length) return [...h.sync.conflict.heads];
  return (h.sync?.noteVersions ?? []).map((v) => v.revId);
}

function replaceHighlight(updated: Highlight, oldId?: string): void {
  let index = highlights.findIndex((h) => h.id === updated.id);
  if (index < 0 && oldId) index = highlights.findIndex((h) => h.id === oldId);
  if (index < 0) {
    index = highlights.findIndex((h) =>
      (updated.sync?.aliases ?? []).includes(h.id) || (h.sync?.aliases ?? []).includes(updated.id));
  }
  if (index >= 0) highlights[index] = updated;
  else highlights.push(updated);
}

function showActionError(error: unknown): void {
  console.error(error);
  try { window.alert(error instanceof Error ? error.message : String(error)); } catch { /* ignore */ }
}

function reasonLabel(reason?: string): string {
  switch (reason) {
    case "edition-missing": return "等待文件下载";
    case "chapter-missing": return "目标版本没有对应章节";
    case "chapter-unreadable": return "章节无法读取";
    case "invalid-cfi": return "原位置 CFI 失效";
    case "text-not-found": return "原文未找到";
    case "ambiguous-context": return "上下文无法唯一确定";
    case "ambiguous-occurrence": return "原文出现多次无法消歧";
    case "insufficient-anchor": return "锚点信息不足";
    default: return "无法定位";
  }
}

function percentOf(cfi: string, fallback?: number): number {
  const live = ctx?.handle()?.percentFor?.(cfi);
  return typeof live === "number" && live > 0 ? live : (fallback ?? 0);
}

async function createHighlight(color: string, note?: string): Promise<Highlight | null> {
  if (!pending || !bookId) return null;
  const captured = pending;
  if (!captured.anchor) {
    showActionError(new Error("无法创建同步批注：选区锚点采集失败，请重新选择文本。"));
    return null;
  }
  try {
    const created = await createAnnotation(bookId, {
      anchor: captured.anchor,
      color,
      note: note?.trim() || undefined,
      fav: false,
    });
    highlights.push(created);
    ctx?.handle()?.addHighlight(created);
    renderCount();
    if (!panel.hidden) render();
    pending = null;
    return created;
  } catch (error) {
    showActionError(error);
    return null;
  }
}

/** 在当前位置加/取消书签（显式 revision API） */
async function toggleBookmarkHere(): Promise<void> {
  const handle = ctx?.handle();
  if (!handle || !bookId) return;
  const cfi = handle.cfi();
  if (!cfi) return;
  const exist = bookmarks.find((b) => !b.sync?.pending && b.cfi === cfi);
  try {
    if (exist) {
      await removeBookmark(bookId, exist.id, []);
      bookmarks = bookmarks.filter((b) => b.id !== exist.id);
    } else {
      const anchor = handle.capturePointAnchor?.();
      if (!anchor) {
        showActionError(new Error("无法采集当前书签锚点，请稍后重试。"));
        return;
      }
      const added = await addBookmark(bookId, anchor);
      const idx = bookmarks.findIndex((b) => b.id === added.id);
      if (idx >= 0) bookmarks[idx] = added;
      else bookmarks.push(added);
    }
    renderCount();
    render();
  } catch (error) {
    showActionError(error);
  }
}

function startInlineEdit(h: Highlight): void {
  closeReadingAi();
  closeDictionary();
  activeHighlightId = null;
  pending = null;
  hideBar();
  // 内联编辑必须能看到目标卡片：切回标注视图并清除会隐藏它的筛选。
  filter = "all";
  scope = "marks";
  favOnly = false;
  filterLabel.textContent = FILTER_TEXT[filter];
  syncFilterMenu();
  ctx?.onPanelOpen?.();
  panel.hidden = false;
  editing = h.id;
  render();
  requestAnimationFrame(() => {
    const card = Array.from(list.querySelectorAll<HTMLElement>(".mark-row"))
      .find((row) => row.dataset.id === h.id);
    if (!card) return;
    const reduced = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    card.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
    const textarea = card.querySelector<HTMLTextAreaElement>(".ie-textarea");
    if (textarea) {
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      textarea.scrollTop = 0;
    }
  });
}

function cancelInlineEdit(): void {
  if (editing === null) return;
  editing = null;
  if (!panel.hidden) render();
}

function clearSelection(): void {
  try {
    window.getSelection()?.removeAllRanges();
  } catch {
    /* ignore */
  }
  for (const frame of Array.from(document.querySelectorAll<HTMLIFrameElement>("#viewer iframe"))) {
    try {
      frame.contentWindow?.getSelection?.()?.removeAllRanges();
    } catch {
      /* ignore */
    }
  }
}

const ICON_PATH = {
  highlight: '<path d="M4 17.5 12.2 9.3l2.5 2.5L6.5 20H4zM15.4 6.1l2.5 2.5-1.6 1.6-2.5-2.5z"/>',
  note: '<path d="M4 4h16v12l-4 4H4zm2 2v10h8l3-3V6z"/>',
  bookmark: '<path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.2L5 21V4a1 1 0 0 1 1-1z"/>',
  all: '<path d="M5 4h14v3H5zm0 6h14v3H5zm0 6h9v3H5z"/>',
};

const ICON = {
  highlight: '<svg viewBox="0 0 24 24"><path d="M4 17.5 12.2 9.3l2.5 2.5L6.5 20H4zM15.4 6.1l2.5 2.5-1.6 1.6-2.5-2.5z"/></svg>',
  note: '<svg viewBox="0 0 24 24"><path d="M4 4h16v12l-4 4H4zm2 2v10h8l3-3V6z"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24"><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.2L5 21V4a1 1 0 0 1 1-1z"/></svg>',
};

/** 列表里的时间用日期（Aquile 的写法：2026/10/22） */
function ymd(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function render(): void {
  list.innerHTML = "";
  const rows: { at: number; build: () => HTMLElement }[] = [];

  // 标注视图（全部/高亮/笔记）里不放书签；书签只在书签视图出现
  if (filter === "bm") {
    for (const b of bookmarks) rows.push({ at: b.createdAt, build: () => bookmarkRow(b) });
  } else {
    for (const h of highlights) {
      const isNote = isNoteHighlight(h);
      if (filter === "note" && !isNote) continue;
      if (filter === "hl" && isNote) continue;
      if (favOnly && !h.fav) continue;
      rows.push({ at: h.createdAt, build: () => highlightRow(h, isNote) });
    }
  }

  rows.sort((a, b) => (sortDesc ? b.at - a.at : a.at - b.at));
  for (const r of rows) list.appendChild(r.build());

  emptyBox.hidden = rows.length > 0;
  // 空状态图标跟着筛选走，别让「笔记」也显示一枚书签
  const emptyIcon = emptyBox.querySelector("svg");
  if (emptyIcon) emptyIcon.innerHTML = filter === "bm" ? ICON_PATH.bookmark : filter === "note" ? ICON_PATH.note : filter === "hl" ? ICON_PATH.highlight : ICON_PATH.all;
  emptyText.textContent =
    favOnly
      ? "还没有收藏的标注"
      : filter === "bm"
      ? "在此处查找书签"
      : filter === "note"
        ? "还没有笔记"
        : filter === "hl"
          ? "还没有高亮"
          : "还没有标注。选中文字即可高亮或写笔记。";
}

function saveInlineEdit(h: Highlight, rawValue: string): void {
  const targetId = h.id;
  if (!bookId) {
    editing = null;
    if (!panel.hidden) render();
    return;
  }
  const live = highlights.find((item) => item.id === targetId) ?? h;
  const value = rawValue.trim() || undefined;
  const base = baseRevIdsFor(live);
  const promise = live.sync?.conflict
    ? mergeAnnotationVersions(bookId, targetId, { note: value ?? "", color: live.color, fav: Boolean(live.fav) }, base)
    : editAnnotation(bookId, targetId, { note: value }, base);
  editing = null;
  if (!panel.hidden) render();
  void promise.then((updated) => {
    replaceHighlight(updated, targetId);
    ctx?.handle()?.addHighlight(updated);
    renderCount();
    if (!panel.hidden) render();
  }).catch(showActionError);
}

function buildInlineEditor(h: Highlight): HTMLElement {
  const editor = document.createElement("div");
  editor.className = "inline-editor";
  editor.addEventListener("click", (event) => event.stopPropagation());

  const toolbar = document.createElement("div");
  toolbar.className = "ie-toolbar";
  const colors = document.createElement("div");
  colors.className = "ie-colors";
  const colorNames: Record<string, string> = { "1": "暖黄", "2": "鼠尾草绿", "3": "静谧蓝", "4": "柔樱粉", "5": "薰衣紫" };
  for (const [colorId, color] of Object.entries(HIGHLIGHT_COLORS)) {
    const dot = document.createElement("button");
    dot.type = "button";
    dot.className = `ed-dot${String(h.color || "1") === colorId ? " active" : ""}`;
    dot.dataset.color = colorId;
    dot.style.setProperty("--c", color);
    dot.title = colorNames[colorId] ?? "高亮颜色";
    dot.setAttribute("aria-label", `改为${colorNames[colorId] ?? "高亮"}颜色`);
    dot.addEventListener("click", () => {
      if (!bookId) return;
      const live = highlights.find((item) => item.id === h.id);
      if (!live || live.color === colorId) return;
      void editAnnotation(bookId, h.id, { color: colorId }, baseRevIdsFor(live)).then((updated) => {
        replaceHighlight(updated, h.id);
        ctx?.handle()?.addHighlight(updated);
        for (const btn of Array.from(colors.querySelectorAll<HTMLButtonElement>(".ed-dot"))) {
          btn.classList.toggle("active", btn.dataset.color === String(updated.color || "1"));
        }
        const card = editor.closest<HTMLElement>(".mark-row");
        if (card) {
          card.dataset.color = updated.color || "1";
          card.style.setProperty("--mark-c", HIGHLIGHT_COLORS[updated.color] ?? HIGHLIGHT_COLORS["1"]);
        }
      }).catch(showActionError);
    });
    colors.appendChild(dot);
  }
  const spacer = document.createElement("span");
  spacer.className = "ie-spacer";
  const fav = document.createElement("button");
  fav.type = "button";
  fav.className = `mark-act mark-star${h.fav ? " on" : ""}`;
  fav.dataset.act = "fav";
  fav.title = h.fav ? "取消收藏" : "收藏";
  fav.setAttribute("aria-label", fav.title);
  fav.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.5 6 .8-4.4 4.1 1.1 6-5.3-2.9-5.3 2.9 1.1-6L3.4 9.8l6-.8z"/></svg>';
  fav.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!bookId) return;
    const live = highlights.find((item) => item.id === h.id);
    if (!live) return;
    const nextFav = !live.fav;
    void editAnnotation(bookId, live.id, { fav: nextFav }, baseRevIdsFor(live)).then((updated) => {
      replaceHighlight(updated, live.id);
      ctx?.handle()?.addHighlight(updated);
      fav.classList.toggle("on", Boolean(updated.fav));
      fav.title = updated.fav ? "取消收藏" : "收藏";
    }).catch(showActionError);
  });
  toolbar.append(colors, spacer, fav);
  editor.appendChild(toolbar);

  const textarea = document.createElement("textarea");
  textarea.className = "ie-textarea";
  textarea.placeholder = "写下你的批注…（支持 **加粗** 与 - 列表，留空保存仅保留纯高亮）";
  textarea.setAttribute("aria-label", "笔记内容");
  textarea.value = editorInitialNote(h);
  const autoResize = () => {
    const maxHeight = Math.max(96, Math.floor(window.innerHeight * 0.45));
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(maxHeight, Math.max(96, textarea.scrollHeight + 2))}px`;
  };
  textarea.addEventListener("input", autoResize);
  textarea.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      saveInlineEdit(h, textarea.value);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelInlineEdit();
    }
  });
  requestAnimationFrame(autoResize);
  editor.appendChild(textarea);

  const hint = document.createElement("div");
  hint.className = "ie-hint";
  const hintLeft = document.createElement("span");
  hintLeft.textContent = "支持 Markdown · 左侧正文无遮挡";
  const hintRight = document.createElement("span");
  hintRight.textContent = "Ctrl/⌘ + Enter 保存";
  hint.append(hintLeft, hintRight);
  editor.appendChild(hint);

  const actions = document.createElement("div");
  actions.className = "ie-actions";
  const del = document.createElement("button");
  del.type = "button";
  del.className = "btn danger";
  del.dataset.act = "del";
  del.textContent = "删除高亮";
  del.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!bookId) return;
    if (h.sync?.conflict && !window.confirm("这条批注存在冲突，确定要删除并覆盖所有版本吗？")) return;
    void deleteAnnotation(bookId, h.id, baseRevIdsFor(h)).then(() => {
      highlights = highlights.filter((item) => item.id !== h.id);
      ctx?.handle()?.removeHighlight(h);
      if (editing === h.id) editing = null;
      renderCount();
      if (!panel.hidden) render();
    }).catch(showActionError);
  });
  const actionSpacer = document.createElement("span");
  actionSpacer.className = "ie-spacer";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn";
  cancel.dataset.act = "cancel";
  cancel.textContent = "取消";
  cancel.addEventListener("click", (event) => {
    event.stopPropagation();
    cancelInlineEdit();
  });
  const save = document.createElement("button");
  save.type = "button";
  save.className = "btn accent";
  save.dataset.act = "save";
  save.textContent = "保存";
  save.addEventListener("click", (event) => {
    event.stopPropagation();
    saveInlineEdit(h, textarea.value);
  });
  actions.append(del, actionSpacer, cancel, save);
  editor.appendChild(actions);
  return editor;
}

function highlightRow(h: Highlight, isNote: boolean): HTMLElement {
  const li = document.createElement("li");
  const editingRow = editing === h.id;
  li.className = `mark-row${h.sync?.conflict ? " has-conflict" : ""}${h.sync?.pending ? " is-pending" : ""}${editingRow ? " is-editing" : ""}${hoverId === h.id ? " is-hover-linked" : ""}`;
  li.dataset.id = h.id;
  li.dataset.color = h.color || "1";
  li.style.setProperty("--mark-c", HIGHLIGHT_COLORS[h.color] ?? HIGHLIGHT_COLORS["1"]);

  const badge = document.createElement("span");
  badge.className = "mark-badge";
  badge.style.setProperty("--c", isNote ? "#ffd54a" : HIGHLIGHT_COLORS[h.color] ?? HIGHLIGHT_COLORS["1"]);
  badge.innerHTML = isNote ? ICON.note : ICON.highlight;

  const body = document.createElement("div");
  body.className = "mark-body";

  const text = document.createElement("div");
  text.className = "mark-text";
  text.textContent = h.text;
  body.appendChild(text);

  const stop = (fn: () => void) => (e: MouseEvent) => { e.stopPropagation(); fn(); };

  if (h.sync?.conflict) {
    const conflict = h.sync.conflict;
    const box = document.createElement("div");
    box.className = "mark-conflict";
    const label = document.createElement("b");
    label.textContent = conflict.kind === "delete-vs-edit"
      ? "冲突：另一端已删除，这条批注仍被修改"
      : "笔记分歧：请选择版本或手动合并";
    box.appendChild(label);
    const versions = h.sync.noteVersions ?? [];
    for (const version of versions) {
      const hasText = Boolean(version.note && version.note.trim().length > 0);
      const row = document.createElement("div");
      row.className = `mark-version${hasText ? "" : " is-empty"}`;
      const content = document.createElement("span");
      content.textContent = hasText ? version.note! : "无笔记内容";
      row.appendChild(content);
      if (conflict.kind === "note-diverged" && bookId) {
        const pick = document.createElement("button");
        pick.type = "button";
        pick.className = "mark-btn-primary";
        pick.textContent = "选用此版本";
        pick.addEventListener("click", stop(() => {
          if (!bookId) return;
          void mergeAnnotationVersions(bookId, h.id, {
            note: version.note ?? "",
            color: h.color,
            fav: Boolean(h.fav),
          }, conflict.heads).then((updated) => {
            replaceHighlight(updated, h.id);
            ctx?.handle()?.addHighlight(updated);
            renderCount();
            if (!panel.hidden) render();
          }).catch(showActionError);
        }));
        row.appendChild(pick);
      }
      box.appendChild(row);
    }
    const actions = document.createElement("div");
    actions.className = "mark-conflict-actions";
    const addAction = (labelText: string, fn: () => void, variant?: "primary" | "danger") => {
      const b = document.createElement("button");
      b.type = "button";
      if (variant) b.className = `mark-btn-${variant}`;
      b.textContent = labelText;
      b.addEventListener("click", stop(fn));
      actions.appendChild(b);
    };
    if (conflict.kind === "delete-vs-edit") {
      addAction("保留修改", () => {
        if (!bookId) return;
        void confirmDeleteConflict(bookId, h.id, "keep-edit").then(async () => {
          if (!bookId) return;
          highlights = await loadAnnotations(bookId);
          renderCount();
          if (!panel.hidden) render();
        }).catch(showActionError);
      }, "primary");
      addAction("确认删除", () => {
        if (!bookId) return;
        void confirmDeleteConflict(bookId, h.id, "delete").then(async () => {
          ctx?.handle()?.removeHighlight(h);
          if (!bookId) return;
          highlights = await loadAnnotations(bookId);
          if (editing === h.id) editing = null;
          renderCount();
          if (!panel.hidden) render();
        }).catch(showActionError);
      }, "danger");
    } else {
      addAction("合并编辑", () => startInlineEdit(h), "primary");
      addAction("确认删除", () => {
        if (!bookId) return;
        void confirmDeleteConflict(bookId, h.id, "delete").then(async () => {
          ctx?.handle()?.removeHighlight(h);
          if (!bookId) return;
          highlights = await loadAnnotations(bookId);
          if (editing === h.id) editing = null;
          renderCount();
          if (!panel.hidden) render();
        }).catch(showActionError);
      }, "danger");
    }
    box.appendChild(actions);
    body.appendChild(box);
  }

  if (h.sync?.pending) {
    const box = document.createElement("div");
    box.className = "mark-pending";
    const label = document.createElement("b");
    label.textContent = `待定位 · ${reasonLabel(h.sync.pendingReason)}`;
    box.appendChild(label);
    const anchor = h.sync.anchor;
    const ctxText = document.createElement("div");
    ctxText.className = "mark-pending-context";
    const context = [anchor.contextBefore, `[${anchor.quote || "点"} ]`, anchor.contextAfter].filter(Boolean).join(" ");
    ctxText.textContent = context;
    box.appendChild(ctxText);
    const actions = document.createElement("div");
    actions.className = "mark-conflict-actions";
    const edition = ctx?.editionFileHash?.() ?? Object.keys(h.sync.placements ?? {})[0] ?? null;
    const addAction = (labelText: string, fn: () => void, variant?: "primary") => {
      const b = document.createElement("button");
      b.type = "button";
      if (variant) b.className = `mark-btn-${variant}`;
      b.textContent = labelText;
      b.addEventListener("click", stop(fn));
      actions.appendChild(b);
    };
    if (bookId && edition) {
      addAction("重新定位", () => {
        if (!bookId || !edition) return;
        void retryRelocation(bookId, h.id, edition).then(async () => {
          if (!bookId) return;
          highlights = await loadAnnotations(bookId);
          renderCount();
          if (!panel.hidden) render();
        }).catch(showActionError);
      }, "primary");
      addAction("手动定位", () => {
        if (!bookId || !edition) return;
        let cfi: string | null = null;
        try { cfi = window.prompt("输入手动定位 CFI", anchor.originCfi ?? ""); } catch { cfi = null; }
        if (!cfi || !cfi.trim()) return;
        void setManualPlacement(bookId, h.id, edition, cfi.trim()).then(async () => {
          if (!bookId) return;
          highlights = await loadAnnotations(bookId);
          renderCount();
          if (!panel.hidden) render();
        }).catch(showActionError);
      });
    } else {
      addAction("稍后再说", () => { if (editing === h.id) cancelInlineEdit(); });
    }
    box.appendChild(actions);
    body.appendChild(box);
  }

  if (editingRow) {
    body.appendChild(buildInlineEditor(h));
  } else {
    if (h.note?.trim()) {
      const note = document.createElement("div");
      note.className = "mark-note";
      note.title = "点击原地编辑批注";
      const content = document.createElement("div");
      content.className = "mark-note-content";
      renderNoteMarkdown(content, h.note);
      note.appendChild(content);
      note.addEventListener("click", (e) => { e.stopPropagation(); startInlineEdit(h); });
      body.appendChild(note);
    }

    const foot = document.createElement("div");
    foot.className = "mark-foot";
    const meta = document.createElement("div");
    meta.className = "mark-meta";
    const sub = document.createElement("div");
    sub.className = "mark-sub";
    sub.textContent = ctx?.chapterPath(h.chapter) || "—";
    const metaLine = document.createElement("div");
    metaLine.className = "mark-meta-line";
    const time = document.createElement("div");
    time.className = "mark-time";
    time.textContent = ymd(h.createdAt);
    const pct = document.createElement("span");
    pct.className = "mark-pct";
    pct.textContent = `${Math.round(percentOf(h.cfi, h.percent) * 100)} %`;
    metaLine.append(time, pct);
    meta.append(sub, metaLine);

    const actions = document.createElement("div");
    actions.className = "mark-actions";

    const star = document.createElement("button");
    star.type = "button";
    star.className = `mark-act mark-star${h.fav ? " on" : ""}`;
    star.title = h.fav ? "取消收藏" : "收藏这条标注";
    star.setAttribute("aria-label", star.title);
    star.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.5 6 .8-4.4 4.1 1.1 6-5.3-2.9-5.3 2.9 1.1-6L3.4 9.8l6-.8z"/></svg>';
    star.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!bookId) return;
      const target = highlights.find((x) => x.id === h.id);
      if (!target) return;
      const nextFav = !target.fav;
      void editAnnotation(bookId, target.id, { fav: nextFav }, baseRevIdsFor(target)).then((updated) => {
        replaceHighlight(updated, target.id);
        ctx?.handle()?.addHighlight(updated);
        if (favOnly) { if (!panel.hidden) render(); return; }
        star.classList.toggle("on", Boolean(updated.fav));
        star.title = updated.fav ? "取消收藏" : "收藏这条标注";
      }).catch(showActionError);
    });

    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "mark-act mark-edit";
    edit.title = h.note?.trim() ? "编辑批注" : "添加批注";
    edit.setAttribute("aria-label", edit.title);
    edit.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 17.2 15.3 5.9a2 2 0 0 1 2.8 0l.9.9a2 2 0 0 1 0 2.8L7.7 20.9 4 21z"/></svg>';
    edit.addEventListener("click", (e) => { e.stopPropagation(); startInlineEdit(h); });

    const del = document.createElement("button");
    del.type = "button";
    del.className = "mark-act mark-del";
    del.title = "删除";
    del.setAttribute("aria-label", "删除");
    del.textContent = "✕";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!bookId) return;
      if (h.sync?.conflict && !window.confirm("这条批注存在冲突，确定要删除并覆盖所有版本吗？")) return;
      void deleteAnnotation(bookId, h.id, baseRevIdsFor(h)).then(() => {
        highlights = highlights.filter((x) => x.id !== h.id);
        ctx?.handle()?.removeHighlight(h);
        if (editing === h.id) editing = null;
        renderCount();
        if (!panel.hidden) render();
      }).catch(showActionError);
    });

    actions.append(star, edit, del);
    foot.append(meta, actions);
    body.appendChild(foot);
  }

  li.append(badge, body);
  li.addEventListener("mouseenter", () => {
    if (editingRow) return;
    applyHover(h.id);
  });
  li.addEventListener("mouseleave", () => {
    if (hoverId === h.id) applyHover(null);
  });
  li.addEventListener("click", () => {
    if (editingRow) return;
    if (h.sync?.pending || h.sync?.conflict) {
      startInlineEdit(h);
      return;
    }
    if (!h.cfi) return;
    ctx?.handle()?.display(h.cfi);
    panel.hidden = true;
    filterMenu.hidden = true;
    editing = null;
  });
  return li;
}

function bookmarkRow(b: Bookmark): HTMLElement {
  const li = document.createElement("li");
  li.className = "mark-row";
  li.dataset.id = b.id;

  const badge = document.createElement("span");
  badge.className = "mark-badge";
  badge.style.setProperty("--c", "#1a73e8");
  badge.innerHTML = ICON.bookmark;

  const body = document.createElement("div");
  body.className = "mark-body";

  const pctValue = Math.round(percentOf(b.cfi, b.percent) * 100);

  const text = document.createElement("div");
  text.className = "mark-text";
  text.textContent = ctx?.chapterPath(b.chapter) || "此处书签";
  body.appendChild(text);

  if (b.sync?.deleteConflict) {
    const warn = document.createElement("div");
    warn.className = "mark-conflict";
    warn.textContent = "另一设备曾删除这个书签，已保留。再次删除将覆盖该删除记录。";
    body.appendChild(warn);
  }

  const foot = document.createElement("div");
  foot.className = "mark-foot";
  const meta = document.createElement("div");
  meta.className = "mark-meta";
  const sub = document.createElement("div");
  sub.className = "mark-sub";
  sub.textContent = b.sync?.pending
    ? `待定位 · ${reasonLabel(b.sync.pendingReason)}`
    : `读到 ${pctValue}%`;
  const metaLine = document.createElement("div");
  metaLine.className = "mark-meta-line";
  const time = document.createElement("div");
  time.className = "mark-time";
  time.textContent = ymd(b.createdAt);
  metaLine.append(time);
  meta.append(sub, metaLine);

  const actions = document.createElement("div");
  actions.className = "mark-actions";
  const del = document.createElement("button");
  del.type = "button";
  del.className = "mark-act mark-del";
  del.title = "删除书签";
  del.setAttribute("aria-label", "删除书签");
  del.textContent = "✕";
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!bookId) return;
    void removeBookmark(bookId, b.id, []).then(() => {
      bookmarks = bookmarks.filter((x) => x.id !== b.id);
      renderCount();
      if (!panel.hidden) render();
    }).catch(showActionError);
  });
  actions.append(del);
  foot.append(meta, actions);
  body.appendChild(foot);

  li.append(badge, body);
  li.addEventListener("click", () => {
    if (b.sync?.pending || !b.cfi) return;
    ctx?.handle()?.display(b.cfi);
    panel.hidden = true;
    filterMenu.hidden = true;
    editing = null;
  });
  return li;
}

function wireOnce(): void {
  if (wired) return;
  wired = true;

  hlBar.querySelectorAll<HTMLButtonElement>(".hl-dot").forEach((dot) => {
    dot.addEventListener("click", (e) => {
      e.stopPropagation();
      const color = dot.dataset.color || "1";
      if (activeHighlightId) {
        const h = highlights.find((x) => x.id === activeHighlightId);
        if (h && h.color !== color && bookId) {
          const targetId = h.id;
          void editAnnotation(bookId, targetId, { color }, baseRevIdsFor(h)).then((updated) => {
            replaceHighlight(updated, targetId);
            ctx?.handle()?.addHighlight(updated);
            if (!panel.hidden) render();
          }).catch(showActionError);
        }
        hideBar();
        pending = null;
        return;
      }
      void createHighlight(color);
      hideBar();
      clearSelection();
    });
  });

  $<HTMLElement>("#hlNote").addEventListener("click", (e) => {
    e.stopPropagation();
    if (activeHighlightId) {
      const h = highlights.find((x) => x.id === activeHighlightId);
      hideBar();
      if (h) startInlineEdit(h);
      return;
    }
    if (!pending) return;
    hideBar();
    clearSelection();
    void createHighlight("1").then((h) => {
      if (!h) return;
      closeReadingAi();
      closeDictionary();
      startInlineEdit(h);
    });
  });

  document.getElementById("hlDelete")?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!activeHighlightId) return;
    const h = highlights.find((x) => x.id === activeHighlightId);
    if (h && bookId) {
      const targetId = h.id;
      void deleteAnnotation(bookId, targetId, baseRevIdsFor(h)).then(() => {
        highlights = highlights.filter((x) => x.id !== targetId);
        ctx?.handle()?.removeHighlight(h);
        if (editing === targetId) editing = null;
        renderCount();
        if (!panel.hidden) render();
      }).catch(showActionError);
    }
    pending = null;
    hideBar();
  });

  /* 面板头部 */
  $<HTMLElement>("#marksFilter").addEventListener("click", (e) => {
    e.stopPropagation();
    filterMenu.hidden = !filterMenu.hidden;
  });

  filterMenu.addEventListener("click", (e) => {
    e.stopPropagation();
    const btn = (e.target as HTMLElement).closest("button") as HTMLElement | null;
    const f = btn?.dataset.filter as Filter | undefined;
    if (btn && btn.dataset.scope !== scope) return;
    filterMenu.hidden = true;
    if (!f) return;
    filter = f;
    editing = null;
    filterLabel.textContent = FILTER_TEXT[f];
    render();
  });

  $<HTMLElement>("#marksSort").addEventListener("click", (e) => {
    e.stopPropagation();
    sortDesc = !sortDesc;
    render();
  });

  $<HTMLElement>("#marksAdd").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleBookmarkHere();
  });

  // 收藏筛选：标注视图里替代了原来的「加书签」
  $<HTMLElement>("#marksFav").addEventListener("click", (e) => {
    e.stopPropagation();
    favOnly = !favOnly;
    editing = null;
    $<HTMLElement>("#marksFav").classList.toggle("on", favOnly);
    render();
  });

  $<HTMLElement>("#annClose").addEventListener("click", (e) => {
    e.stopPropagation();
    annClosePanel();
  });

  /* AI 理解：原选区快照独立于之后的选择和翻页。 */
  const savePassageNote = async (selection: ReadingAnchor, output: string, label: string, dictionary?: DictionarySnapshot) => {
    if (bookId !== selection.bookId || ctx?.bookId() !== selection.bookId) {
      throw new Error("已切换图书，请回到原书后重试。");
    }
    const version = loadVersion;
    const selectionAnchor = (selection as any).anchor as Anchor | undefined;
    const existing = highlights.find((h) => h.cfi === selection.cfi || Boolean(selectionAnchor && h.sync?.anchor
      && h.sync.anchor.chapterHash === selectionAnchor.chapterHash
      && h.sync.anchor.quoteHash === selectionAnchor.quoteHash
      && JSON.stringify(h.sync.anchor.position) === JSON.stringify(selectionAnchor.position)));
    const suffix = `${label}：\n` + output;
    if (existing) {
      const nextNote = existing.note ? existing.note + "\n\n" + suffix : suffix;
      const updated = await editAnnotation(selection.bookId, existing.id, {
        note: nextNote,
        ...(dictionary ? { dictionary } : {}),
      }, baseRevIdsFor(existing));
      if (version !== loadVersion) return;
      replaceHighlight(updated, existing.id);
      ctx?.handle()?.addHighlight(updated);
    } else {
      if (!selectionAnchor) throw new Error("无法保存同步批注：选区锚点缺失，请重新选择文本。");
      const created = await createAnnotation(selection.bookId, {
        anchor: selectionAnchor,
        color: "1",
        note: suffix,
        ...(dictionary ? { dictionary } : {}),
      });
      if (version !== loadVersion) return;
      highlights.push(created);
      ctx?.handle()?.addHighlight(created);
    }
    renderCount();
    if (!panel.hidden) render();
  };
  initReadingAi((selection, output) => savePassageNote(selection, output, "AI 理解"), () => ctx?.openAiSettings());
  initDictionary((selection, dictionary) => savePassageNote(selection,
    `${dictionary.word}\n${dictionary.pronunciation}\n${dictionary.definition}\n来源：${dictionary.name}${dictionary.version ? " · " + dictionary.version : ""}${dictionary.pronunciationSource ? "；拼音：" + dictionary.pronunciationSource : ""}`,
    "词典", dictionary), () => ctx?.openDictionarySettings());
  $("#hlAi").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!pending || !bookId) return;
    const meta = listBooks().find((b) => b.id === bookId);
    if (!meta) return;
    if (editing !== null) cancelInlineEdit();
    openReadingAi({
      ...pending, bookId, title: meta.title, author: meta.author,
      chapter: ctx?.chapterPath(ctx?.handle()?.currentLabel()) || "",
      percent: ctx?.percent() ?? 0,
    });
    closeDictionary();
    hideBar(); clearSelection();
  });
  $("#hlDictionary").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!pending || !bookId) return;
    const meta = listBooks().find((b) => b.id === bookId);
    if (!meta) return;
    if (editing !== null) cancelInlineEdit();
    void openDictionary({ ...pending, bookId, title: meta.title, author: meta.author,
      chapter: ctx?.chapterPath(ctx?.handle()?.currentLabel()) || "", percent: ctx?.percent() ?? 0 });
    hideBar(); clearSelection();
  });
  $("#hlListen").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!pending || !bookId) return;
    const cfi = pending.cfi;
    ctx?.listenFrom?.(cfi);
    hideBar(); clearSelection();
  });

  document.addEventListener("mousedown", (e) => {
    const t = e.target as Node | null;
    if (!hlBar.hidden && t && !hlBar.contains(t)) hideBar();
    if (!filterMenu.hidden && t && !filterMenu.contains(t) && !(t instanceof Element && t.closest("#marksFilter"))) {
      filterMenu.hidden = true;
    }
    if (!panel.hidden && t && !panel.contains(t) && !(t instanceof Element && t.closest("#annBtn, #bmBtn, #moreMenu"))) {
      panel.hidden = true;
      filterMenu.hidden = true;
      editing = null;
      ctx?.handle()?.setHighlightHover?.(null);
    }
  });

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape") return;
      const barOpen = !hlBar.hidden;
      const editingOpen = editing !== null;
      const panelOpen = !panel.hidden;
      if (!barOpen && !editingOpen && !panelOpen) return;
      e.stopPropagation();
      if (barOpen) {
        hideBar();
        e.preventDefault();
        return;
      }
      if (editingOpen) {
        cancelInlineEdit();
        e.preventDefault();
        return;
      }
      if (panelOpen) {
        panel.hidden = true;
        filterMenu.hidden = true;
        editing = null;
        e.preventDefault();
      }
    },
    true,
  );
}
