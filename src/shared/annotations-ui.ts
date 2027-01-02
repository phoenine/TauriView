/** 阅读器左侧书签与右侧标注浮卡，选区工具栏独立于面板。 */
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
const noteBox = $<HTMLElement>("#noteBox");
const noteQuote = $<HTMLElement>("#noteQuote");
const noteInput = $<HTMLTextAreaElement>("#noteInput");
const notePreview = $<HTMLElement>("#notePreview");
const notePreviewText = $<HTMLElement>("#notePreviewText");
let previewId: string | null = null;
let previewShowTimer: number | undefined;
let previewHideTimer: number | undefined;

function hidePreview(): void {
  window.clearTimeout(previewShowTimer);
  window.clearTimeout(previewHideTimer);
  previewShowTimer = previewHideTimer = undefined;
  previewId = null;
  notePreview.hidden = true;
}

function leavePreview(): void {
  window.clearTimeout(previewShowTimer);
  previewShowTimer = undefined;
  if (notePreview.matches(":hover") || notePreview.contains(document.activeElement)) return;
  if (previewHideTimer === undefined) previewHideTimer = window.setTimeout(hidePreview, 200);
}

/** 悬停只预览已有备注；留出短延时，避免经过高亮时打断阅读。 */
export function annOnHover(hit: { id: string; rect: { left: number; top: number; width: number; height: number } } | null): void {
  const h = hit ? highlights.find((item) => item.id === hit.id) : undefined;
  const note = h?.note;
  if (!hit || !h || !note?.trim() || !noteBox.hidden || !hlBar.hidden) {
    leavePreview();
    return;
  }
  const rect = hit.rect;
  window.clearTimeout(previewHideTimer);
  previewHideTimer = undefined;
  if (previewId === h.id && (previewShowTimer !== undefined || !notePreview.hidden)) return;
  hidePreview();
  previewId = h.id;
  previewShowTimer = window.setTimeout(() => {
    previewShowTimer = undefined;
    if (previewId !== h.id || !noteBox.hidden || !hlBar.hidden) return;
    renderNoteMarkdown(notePreviewText, note);
    notePreview.style.setProperty("--note-color", HIGHLIGHT_COLORS[h.color] ?? HIGHLIGHT_COLORS["1"]);
    notePreview.hidden = false;
    const width = notePreview.offsetWidth;
    const height = notePreview.offsetHeight;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const below = rect.top + rect.height + 8;
    const top = below + height <= window.innerHeight - 12 ? below : rect.top - height - 8;
    notePreview.style.left = `${left}px`;
    notePreview.style.top = `${Math.max(12, Math.min(top, window.innerHeight - height - 12))}px`;
  }, 300);
}
const panel = $<HTMLElement>("#annPanel");
const list = $<HTMLElement>("#annList");
const emptyBox = $<HTMLElement>("#marksEmpty");
const emptyTitle = document.getElementById("marksEmptyTitle");
const emptyText = $<HTMLElement>("#marksEmptyText");
const emptyAddBtn = document.getElementById("marksEmptyAdd") as HTMLButtonElement | null;
const filterLabel = $<HTMLElement>("#marksFilterLabel");
const countPill = document.getElementById("marksCountPill");
const substrip = document.getElementById("marksSubstrip");
const marksSeg = document.getElementById("marksSeg");
const annCount = $<HTMLElement>("#annCount");
const bmCount = $<HTMLElement>("#bmCount");

const FILTER_TEXT: Record<Filter, string> = { all: "标注与笔记", hl: "标注与笔记", note: "标注与笔记", bm: "书签" };
/** 面板有两种入口：标注（右侧浮卡）与书签（左侧浮卡），两者不混排 */
type PanelScope = "marks" | "bm";
let scope: PanelScope = "marks";
let inlineEditId: string | null = null;
let inlineEditColor = "1";

function hasCurrentBookmark(): boolean {
  const cfi = ctx?.handle()?.cfi?.();
  if (!cfi) return false;
  return bookmarks.some((b) => !b.sync?.pending && b.cfi === cfi);
}

/** 同步头部按钮、分段筛选和左右停靠 */
function syncFilterMenu(): void {
  panel.dataset.scope = scope;
  const sort = $("#marksSort");
  const alternate = scope === "bm" ? sortBookmarksByProgress : !sortDesc;
  sort.classList.toggle("on", alternate);
  sort.setAttribute("aria-pressed", String(alternate));
  sort.title = scope === "bm"
    ? (alternate ? "按添加时间排序" : "按阅读进度排序")
    : (alternate ? "最新在前" : "最早在前");
  panel.setAttribute("aria-label", scope === "bm" ? "书签" : "标注与笔记");
  if (substrip) substrip.hidden = scope !== "marks";
  if (marksSeg) {
    for (const btn of Array.from(marksSeg.querySelectorAll<HTMLButtonElement>("button"))) {
      const on = btn.dataset.filter === filter;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-selected", String(on));
    }
  }
  const favBtn = document.getElementById("marksFav");
  const addBtn = document.getElementById("marksAdd");
  if (favBtn) {
    favBtn.hidden = scope !== "marks";
    favBtn.classList.toggle("on", favOnly);
    favBtn.classList.toggle("star-on", favOnly);
    favBtn.setAttribute("aria-pressed", String(favOnly));
  }
  if (addBtn) {
    addBtn.hidden = scope !== "bm";
    if (scope === "bm") {
      const saved = hasCurrentBookmark();
      addBtn.classList.toggle("is-saved", saved);
      addBtn.textContent = saved ? "✓ 已标记" : "+ 记书签";
      addBtn.title = saved ? "移除当前页书签" : "在当前位置加书签";
    }
  }
}

let ctx: AnnCtx | null = null;
let bookId: string | null = null;
let highlights: Highlight[] = [];
let bookmarks: Bookmark[] = [];
let filter: Filter = "all";
/** 标注视图：只看收藏的条目（星标按钮切换） */
let favOnly = false;
let sortDesc = true;
let sortBookmarksByProgress = false;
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
  hidePreview();
  closeReadingAi();
  closeDictionary();
  bookId = null;
  highlights = [];
  bookmarks = [];
  pending = null;
  activeHighlightId = null;
  editing = null;
  hideBar();
  hideNote();
  panel.hidden = true;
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
  favOnly = false;
  inlineEditId = null;
  filterLabel.textContent = FILTER_TEXT[filter];
  ctx?.onPanelOpen?.();
  panel.hidden = false;
  render();
  panel.focus?.({ preventScroll: true });
}

export function annClosePanel(): void {
  inlineEditId = null;
  panel.hidden = true;
}

/** 自动关闭阅读内所有标注/查词/AI 浮层与弹窗（点击正文或切页时调用） */
export function annDismissPopups(): void {
  hideBar();
  hidePreview();
  if (!noteBox.hidden) {
    hideNote();
    editing = null;
  }
  inlineEditId = null;
  panel.hidden = true;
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
  if (noteBtn) noteBtn.title = existing?.note ? "编辑批注" : "添加批注";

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
  hidePreview();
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
    openNote(h);
    return;
  }
  hidePreview();
  closeReadingAi();
  closeDictionary();
  if (!noteBox.hidden) hideNote();
  editing = null;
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
  hidePreview();
}

/* ---------------- 内部 ---------------- */

function hideBar(): void {
  hlBar.hidden = true;
  activeHighlightId = null;
}

function hideNote(): void {
  noteBox.hidden = true;
  inlineEditId = null;
}

function renderCount(): void {
  // 标注按钮只数高亮/笔记，书签按钮单独数；超 99 简写 99+ 保持克制
  const annTotal = highlights.length;
  const bmTotal = bookmarks.length;
  annCount.textContent = annTotal > 99 ? "99+" : String(annTotal);
  annCount.hidden = annTotal === 0;
  document.getElementById("annBtn")?.classList.toggle("has-count", annTotal > 0);
  const annBtnEl = document.getElementById("annBtn");
  if (annBtnEl) annBtnEl.title = annTotal > 0 ? `标注与笔记（${annTotal}）` : "标注与笔记";

  bmCount.textContent = bmTotal > 99 ? "99+" : String(bmTotal);
  bmCount.hidden = bmTotal === 0;
  document.getElementById("bmBtn")?.classList.toggle("has-count", bmTotal > 0);
  const bmBtnEl = document.getElementById("bmBtn");
  if (bmBtnEl) bmBtnEl.title = bmTotal > 0 ? `书签（${bmTotal}）` : "书签";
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
  const owner = bookId;
  const exist = bookmarks.find((b) => !b.sync?.pending && b.cfi === cfi);
  try {
    if (exist) {
      await removeBookmark(owner, exist.id, []);
      if (bookId !== owner) return;
      bookmarks = bookmarks.filter((b) => b.id !== exist.id);
    } else {
      const anchor = handle.capturePointAnchor?.();
      if (!anchor) {
        showActionError(new Error("无法采集当前书签锚点，请稍后重试。"));
        return;
      }
      const added = await addBookmark(owner, anchor);
      if (bookId !== owner) return;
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

function openNote(h: Highlight): void {
  hidePreview();
  closeReadingAi();
  closeDictionary();
  editing = h.id;
  pending = null;
  noteBox.style.setProperty("--note-color", HIGHLIGHT_COLORS[h.color] ?? HIGHLIGHT_COLORS["1"]);
  noteQuote.textContent = h.text;
  noteQuote.scrollTop = 0;
  noteInput.value = h.sync?.conflict
    ? (h.sync.noteVersions ?? []).map((v) => v.note ?? "").filter((n) => n.trim().length > 0).join("\n\n")
    : (h.note ?? "");
  noteInput.scrollTop = 0;
  $<HTMLElement>("#noteDelete").hidden = false;
  noteBox.hidden = false;
  noteInput.focus();
  hideBar();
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
  highlight: '<path d="m14.5 5.5 4 4L9 19H5v-4l9.5-9.5zM12.5 7.5l4 4"/>',
  note: '<path d="M5.5 4.5h13a1.5 1.5 0 0 1 1.5 1.5v9.5a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 3.2V17A1.5 1.5 0 0 1 4 15.5V6a1.5 1.5 0 0 1 1.5-1.5z"/><path d="M8.5 9.2h7M8.5 12.6h4.8"/>',
  bookmark: '<path d="M6.5 4.5h11a1 1 0 0 1 1 1V20l-6.5-3.8L5.5 20V5.5a1 1 0 0 1 1-1z"/>',
  all: '<path d="M5.5 4.5h13a1.5 1.5 0 0 1 1.5 1.5v9.5a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 3.2V17A1.5 1.5 0 0 1 4 15.5V6a1.5 1.5 0 0 1 1.5-1.5z"/><path d="M8.5 9.2h7M8.5 12.6h4.8"/>',
};

const ICON = {
  edit: '<svg viewBox="0 0 24 24"><path d="m15.2 5.2 3.6 3.6L9.4 18.2 5 19l.8-4.4 9.4-9.4z"/></svg>',
  star: '<svg viewBox="0 0 24 24"><path d="m12 4 2.4 5 5.5.8-4 3.8.9 5.5L12 16.5l-4.8 2.6.9-5.5-4-3.8 5.5-.8z"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24"><path d="M6.5 4.5h11a1 1 0 0 1 1 1V20l-6.5-3.8L5.5 20V5.5a1 1 0 0 1 1-1z"/></svg>',
};

/** 列表里的时间用日期（2026/10/22） */
function ymd(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function render(): void {
  syncFilterMenu();
  const draft = inlineEditId ? list.querySelector<HTMLTextAreaElement>(".mark-editor textarea") : null;
  list.innerHTML = "";
  const rows: { at: number; build: () => HTMLElement }[] = [];

  // 标注视图（全部/高亮/笔记）里不放书签；书签只在书签视图出现
  if (filter === "bm") {
    for (const b of bookmarks) {
      const at = sortBookmarksByProgress ? percentOf(b.cfi, b.percent) : -b.createdAt;
      rows.push({ at, build: () => bookmarkRow(b) });
    }
  } else {
    for (const h of highlights) {
      const isNote = Boolean(h.note) || h.sync?.conflict?.kind === "note-diverged"
        || Boolean(h.sync?.noteVersions?.some((v) => v.note));
      if (filter === "note" && !isNote) continue;
      if (filter === "hl" && isNote) continue;
      if (favOnly && !h.fav) continue;
      rows.push({ at: h.createdAt, build: () => highlightRow(h) });
    }
  }

  rows.sort((a, b) => filter !== "bm" && sortDesc ? b.at - a.at : a.at - b.at);
  for (const r of rows) list.appendChild(r.build());
  const editor = list.querySelector<HTMLTextAreaElement>(".mark-editor textarea");
  if (!editor) inlineEditId = null;
  if (editor) {
    if (draft && draft.dataset.id === editor.dataset.id) editor.value = draft.value;
    const resize = () => {
      editor.style.height = "auto";
      editor.style.height = (editor.scrollHeight + 2) + "px";
    };
    resize();
    editor.addEventListener("input", resize);
  }

  if (countPill) {
    const total = filter === "bm" ? bookmarks.length : rows.length;
    countPill.textContent = String(total);
    countPill.hidden = total === 0;
  }

  emptyBox.hidden = rows.length > 0;
  const emptyIcon = emptyBox.querySelector("svg");
  if (emptyIcon) emptyIcon.innerHTML = filter === "bm" ? ICON_PATH.bookmark : filter === "note" ? ICON_PATH.note : filter === "hl" ? ICON_PATH.highlight : ICON_PATH.all;
  if (emptyTitle) {
    emptyTitle.textContent = favOnly
      ? "还没有收藏的标注"
      : filter === "bm"
        ? "还没有书签"
        : filter === "note"
          ? "还没有笔记"
          : filter === "hl"
            ? "还没有高亮"
            : "还没有标注";
  }
  emptyText.textContent =
    favOnly
      ? "点击标注卡片右上角的星标即可加入收藏。"
      : filter === "bm"
        ? "点击下方按钮，随时标记当前阅读位置。"
        : filter === "note"
          ? "在正文中选中文字并点击「添加批注」，写下你的思考。"
          : filter === "hl"
            ? "在正文中选中文字并选择颜色，即可添加高亮。"
            : "在正文中选中文字，即可添加多色高亮或写下你的想法。";
  if (emptyAddBtn) emptyAddBtn.hidden = filter !== "bm";
}

function highlightRow(h: Highlight): HTMLElement {
  const isEditing = inlineEditId === h.id && !h.sync?.conflict;
  const li = document.createElement("li");
  li.className = `mark-row is-annotation${h.sync?.conflict ? " has-conflict" : ""}${h.sync?.pending ? " is-pending" : ""}${isEditing ? " is-editing" : ""}`;
  li.dataset.color = h.color || "1";

  const stop = (fn: () => void) => (e: MouseEvent) => { e.stopPropagation(); fn(); };

  /* 顶部独立标题与右上角操作组（绝不挤压摘录与批注宽度） */
  const head = document.createElement("div");
  head.className = "mark-head";

  const fullChapter = ctx?.chapterPath(h.chapter) || "";
  const chapWrap = document.createElement("span");
  chapWrap.className = "mark-head-chap";
  const dot = document.createElement("span");
  dot.className = "mark-head-dot";
  dot.setAttribute("aria-hidden", "true");
  const chap = document.createElement("span");
  chap.className = "mark-chap";
  chap.textContent = fullChapter || "正文";
  chapWrap.append(dot, chap);

  const actGroup = document.createElement("div");
  actGroup.className = "mark-actions";

  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = `mark-act edit${isEditing ? " is-on" : ""}`;
  editBtn.title = isEditing ? "取消编辑" : "编辑批注";
  editBtn.setAttribute("aria-label", isEditing ? "取消编辑" : "编辑批注");
  editBtn.innerHTML = ICON.edit;
  editBtn.addEventListener("click", stop(() => {
    if (h.sync?.conflict) {
      openNote(h);
      return;
    }
    if (inlineEditId === h.id) {
      inlineEditId = null;
    } else {
      inlineEditId = h.id;
      inlineEditColor = h.color || "1";
    }
    render();
    if (inlineEditId === h.id) {
      const ta = list.querySelector<HTMLTextAreaElement>(".mark-editor textarea");
      ta?.focus();
    }
  }));

  const star = document.createElement("button");
  star.type = "button";
  star.className = `mark-act star mark-star${h.fav ? " on is-fav" : ""}`;
  star.title = h.fav ? "取消收藏" : "收藏这条标注";
  star.setAttribute("aria-label", h.fav ? "取消收藏" : "收藏这条标注");
  star.innerHTML = ICON.star;
  // 收藏写入也是一条修订，冲突未解决时不能隐式合并多个版本。
  star.disabled = Boolean(h.sync?.conflict) || isEditing;
  star.setAttribute("aria-pressed", String(Boolean(h.fav)));
  star.addEventListener("click", stop(() => {
    if (!bookId) return;
    const target = highlights.find((x) => x.id === h.id);
    if (!target || target.sync?.conflict || star.disabled) return;
    star.disabled = true;
    const owner = bookId;
    const nextFav = !target.fav;
    void editAnnotation(bookId, target.id, { fav: nextFav }, baseRevIdsFor(target)).then((updated) => {
      if (bookId !== owner) return;
      replaceHighlight(updated, target.id);
      ctx?.handle()?.addHighlight(updated);
      if (!panel.hidden) render();
    }).catch(showActionError).finally(() => { star.disabled = false; });
  }));

  const del = document.createElement("button");
  del.type = "button";
  del.className = "mark-act danger mark-del";
  del.title = "删除标注";
  del.setAttribute("aria-label", "删除标注");
  del.innerHTML = ICON.close;
  del.addEventListener("click", stop(() => {
    if (!bookId) return;
    if (h.sync?.conflict && !window.confirm("这条批注存在冲突，确定要删除并覆盖所有版本吗？")) return;
    const owner = bookId;
    void deleteAnnotation(owner, h.id, baseRevIdsFor(h)).then(() => {
      if (bookId !== owner) return;
      if (inlineEditId === h.id) inlineEditId = null;
      highlights = highlights.filter((x) => x.id !== h.id);
      ctx?.handle()?.removeHighlight(h);
      renderCount();
      if (!panel.hidden) render();
    }).catch(showActionError);
  }));

  actGroup.append(editBtn, star, del);
  head.append(chapWrap, actGroup);
  li.appendChild(head);

  /* 摘录正文：左侧 3px 色条 + 全宽完整摘录（绝不省略） */
  const bar = document.createElement("span");
  bar.className = "mark-bar";
  bar.setAttribute("aria-hidden", "true");
  const text = document.createElement("div");
  text.className = "mark-text";
  text.textContent = h.text;
  li.append(bar, text);

  /* 完整 Markdown 批注（非内联编辑态显示） */
  if (h.note && !isEditing) {
    const note = document.createElement("div");
    note.className = "mark-note";
    const noteBody = document.createElement("div");
    noteBody.className = "mark-note-body";
    renderNoteMarkdown(noteBody, h.note);
    note.appendChild(noteBody);
    note.title = "点击编辑批注";
    note.addEventListener("click", stop(() => {
      editBtn.click();
    }));
    li.appendChild(note);
  }

  /* 卡片内联编辑区 */
  if (isEditing) {
    const editor = document.createElement("div");
    editor.className = "mark-editor";
    editor.addEventListener("click", (e) => e.stopPropagation());

    const ta = document.createElement("textarea");
    ta.dataset.id = h.id;
    ta.setAttribute("aria-label", "编辑批注");
    ta.placeholder = "写下你的想法（支持 Markdown）…";
    ta.value = h.note ?? "";

    const saveInline = () => {
      if (!bookId || saveBtn.disabled) return;
      const owner = bookId;
      saveBtn.disabled = true;
      const value = ta.value.trim() || undefined;
      const nextColor = inlineEditColor || h.color;
      const targetId = h.id;
      const base = baseRevIdsFor(h);
      void editAnnotation(owner, targetId, { note: value, color: nextColor }, base).then((updated) => {
        if (bookId !== owner) return;
        if (inlineEditId === targetId) inlineEditId = null;
        replaceHighlight(updated, targetId);
        ctx?.handle()?.addHighlight(updated);
        renderCount();
        if (!panel.hidden) render();
      }).catch(showActionError).finally(() => { saveBtn.disabled = false; });
    };

    ta.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        saveInline();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        inlineEditId = null;
        render();
      }
    });

    const barRow = document.createElement("div");
    barRow.className = "mark-editor-bar";
    const dots = document.createElement("div");
    dots.className = "color-dots";
    for (const [cid, hex] of Object.entries(HIGHLIGHT_COLORS)) {
      const cbtn = document.createElement("button");
      cbtn.type = "button";
      cbtn.className = `color-dot${inlineEditColor === cid ? " on" : ""}`;
      cbtn.style.background = hex;
      cbtn.title = "切换高亮颜色 " + cid;
      cbtn.setAttribute("aria-pressed", String(inlineEditColor === cid));
      cbtn.addEventListener("click", () => {
        inlineEditColor = cid;
        li.dataset.color = cid;
        for (const d of dots.querySelectorAll("button")) {
          d.classList.toggle("on", d === cbtn);
          d.setAttribute("aria-pressed", String(d === cbtn));
        }
      });
      dots.appendChild(cbtn);
    }

    const btns = document.createElement("div");
    btns.className = "mark-editor-btns";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn-sm";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => {
      inlineEditId = null;
      render();
    });
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "btn-sm primary";
    saveBtn.textContent = "保存";
    saveBtn.addEventListener("click", saveInline);
    btns.append(cancelBtn, saveBtn);

    barRow.append(dots, btns);
    editor.append(ta, barRow);
    li.appendChild(editor);
  }

  /* 跨设备同步冲突 */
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
          renderCount();
          if (!panel.hidden) render();
        }).catch(showActionError);
      }, "danger");
    } else {
      addAction("合并编辑", () => openNote(h), "primary");
      addAction("确认删除", () => {
        if (!bookId) return;
        void confirmDeleteConflict(bookId, h.id, "delete").then(async () => {
          ctx?.handle()?.removeHighlight(h);
          if (!bookId) return;
          highlights = await loadAnnotations(bookId);
          renderCount();
          if (!panel.hidden) render();
        }).catch(showActionError);
      }, "danger");
    }
    box.appendChild(actions);
    li.appendChild(box);
  }

  /* 跨版本待重定位 */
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
      addAction("稍后再说", () => hideNote());
    }
    box.appendChild(actions);
    li.appendChild(box);
  }

  /* 安静底栏：仅日期 + 进度百分比 */
  const foot = document.createElement("div");
  foot.className = "mark-foot";
  const time = document.createElement("span");
  time.className = "mark-time";
  time.textContent = ymd(h.createdAt);
  const pct = document.createElement("span");
  pct.className = "mark-pct";
  pct.textContent = `${Math.round(percentOf(h.cfi, h.percent) * 100)}%`;
  foot.append(time, pct);
  li.appendChild(foot);

  li.addEventListener("click", () => {
    if (isEditing) return;
    if (h.sync?.pending || h.sync?.conflict) {
      openNote(h);
      return;
    }
    if (!h.cfi) return;
    ctx?.handle()?.display(h.cfi);
    panel.hidden = true;
  });
  return li;
}

function bookmarkRow(b: Bookmark): HTMLElement {
  const li = document.createElement("li");
  li.className = "mark-row is-bookmark";

  const pctValue = Math.round(percentOf(b.cfi, b.percent) * 100);
  const fullChapter = ctx?.chapterPath(b.chapter) || "此处书签";

  const head = document.createElement("div");
  head.className = "bm-head";

  const headLeft = document.createElement("div");
  headLeft.className = "bm-head-left";
  const ico = document.createElement("span");
  ico.className = "bm-ico";
  ico.setAttribute("aria-hidden", "true");
  ico.innerHTML = ICON.bookmark;
  const title = document.createElement("span");
  title.className = "bm-title";
  title.textContent = fullChapter;
  headLeft.append(ico, title);

  const del = document.createElement("button");
  del.type = "button";
  del.className = "bm-del mark-del";
  del.title = "删除书签";
  del.setAttribute("aria-label", "删除书签");
  del.innerHTML = ICON.close;
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!bookId) return;
    const owner = bookId;
    void removeBookmark(owner, b.id, []).then(() => {
      if (bookId !== owner) return;
      bookmarks = bookmarks.filter((x) => x.id !== b.id);
      renderCount();
      if (!panel.hidden) render();
    }).catch(showActionError);
  });

  head.append(headLeft, del);
  li.appendChild(head);

  const preview = b.sync?.anchor.contextAfter?.trim();
  if (preview) {
    const excerpt = document.createElement("div");
    excerpt.className = "bm-preview";
    excerpt.textContent = preview;
    li.appendChild(excerpt);
  }

  if (b.sync?.deleteConflict) {
    const warn = document.createElement("div");
    warn.className = "mark-conflict";
    warn.textContent = "另一设备曾删除这个书签，已保留。再次删除将覆盖该删除记录。";
    li.appendChild(warn);
  }

  const foot = document.createElement("div");
  foot.className = "bm-foot";
  const sub = document.createElement("span");
  sub.textContent = b.sync?.pending
    ? `待定位 · ${reasonLabel(b.sync.pendingReason)}`
    : `读到 ${pctValue}%`;
  const time = document.createElement("span");
  time.textContent = ymd(b.createdAt);
  foot.append(sub, time);
  li.appendChild(foot);

  li.addEventListener("click", () => {
    if (b.sync?.pending || !b.cfi) return;
    ctx?.handle()?.display(b.cfi);
    panel.hidden = true;
  });
  return li;
}

function wireOnce(): void {
  if (wired) return;
  wired = true;
  notePreview.addEventListener("click", (e) => {
    e.stopPropagation();
    const h = previewId ? highlights.find((x) => x.id === previewId) : undefined;
    if (h) openNote(h);
  });
  notePreview.addEventListener("mouseenter", () => {
    window.clearTimeout(previewHideTimer);
    previewHideTimer = undefined;
  });
  notePreview.addEventListener("mouseleave", leavePreview);
  notePreview.addEventListener("focusin", () => {
    window.clearTimeout(previewHideTimer);
    previewHideTimer = undefined;
  });
  notePreview.addEventListener("focusout", () => window.setTimeout(leavePreview, 0));
  window.addEventListener("resize", hidePreview);
  window.addEventListener("blur", hidePreview);
  document.addEventListener("scroll", (event) => {
    if (!(event.target instanceof Node) || !notePreview.contains(event.target)) hidePreview();
  }, true);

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
      if (h) openNote(h);
      return;
    }
    if (!pending) return;
    hideBar();
    clearSelection();
    void createHighlight("1").then((h) => {
      if (!h) return;
      closeReadingAi();
      closeDictionary();
      editing = h.id;
      noteBox.style.setProperty("--note-color", HIGHLIGHT_COLORS[h.color] ?? HIGHLIGHT_COLORS["1"]);
      noteQuote.textContent = h.text;
      noteQuote.scrollTop = 0;
      noteInput.value = "";
      noteInput.scrollTop = 0;
      $<HTMLElement>("#noteDelete").hidden = false;
      noteBox.hidden = false;
      noteInput.focus();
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
        renderCount();
        if (!panel.hidden) render();
      }).catch(showActionError);
    }
    pending = null;
    hideBar();
  });

  noteInput.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      $<HTMLElement>("#noteSave").click();
    }
  });

  $<HTMLElement>("#noteSave").addEventListener("click", () => {
    const value = noteInput.value.trim() || undefined;
    if (editing && bookId) {
      const h = highlights.find((x) => x.id === editing);
      if (h) {
        const targetId = h.id;
        const base = baseRevIdsFor(h);
        const promise = h.sync?.conflict
          ? mergeAnnotationVersions(bookId, targetId, { note: value ?? "", color: h.color, fav: Boolean(h.fav) }, base)
          : editAnnotation(bookId, targetId, { note: value }, base);
        void promise.then((updated) => {
          replaceHighlight(updated, targetId);
          ctx?.handle()?.addHighlight(updated);
          renderCount();
          if (!panel.hidden) render();
        }).catch(showActionError);
      }
    }
    hideNote();
    editing = null;
  });

  $<HTMLElement>("#noteCancel").addEventListener("click", () => {
    hideNote();
    editing = null;
  });

  $<HTMLElement>("#noteDelete").addEventListener("click", () => {
    if (!editing) return;
    const h = highlights.find((x) => x.id === editing);
    if (h && bookId) {
      const targetId = h.id;
      if (!h.sync?.conflict || window.confirm("这条批注存在冲突，确定要删除并覆盖所有版本吗？")) {
        void deleteAnnotation(bookId, targetId, baseRevIdsFor(h)).then(() => {
          highlights = highlights.filter((x) => x.id !== targetId);
          ctx?.handle()?.removeHighlight(h);
          renderCount();
          if (!panel.hidden) render();
        }).catch(showActionError);
      }
    }
    hideNote();
    editing = null;
  });

  /* 面板头部与分段筛选 */
  marksSeg?.addEventListener("click", (e) => {
    e.stopPropagation();
    const btn = (e.target as HTMLElement).closest("button") as HTMLButtonElement | null;
    const f = btn?.dataset.filter as Filter | undefined;
    if (!f || f === "bm") return;
    filter = f;
    inlineEditId = null;
    render();
  });

  $<HTMLElement>("#marksSort").addEventListener("click", (e) => {
    e.stopPropagation();
    if (scope === "bm") sortBookmarksByProgress = !sortBookmarksByProgress;
    else sortDesc = !sortDesc;
    render();
  });

  $<HTMLElement>("#marksAdd").addEventListener("click", (e) => {
    e.stopPropagation();
    void toggleBookmarkHere();
  });

  emptyAddBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    void toggleBookmarkHere();
  });

  $<HTMLElement>("#marksFav").addEventListener("click", (e) => {
    e.stopPropagation();
    favOnly = !favOnly;
    render();
  });

  $<HTMLElement>("#annClose").addEventListener("click", (e) => {
    e.stopPropagation();
    inlineEditId = null;
    panel.hidden = true;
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
    if (!noteBox.hidden) { hideNote(); editing = null; }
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
    if (!noteBox.hidden) { hideNote(); editing = null; }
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
    if (t && !notePreview.contains(t)) hidePreview();
    if (!hlBar.hidden && t && !hlBar.contains(t)) hideBar();
    if (!noteBox.hidden && t && !noteBox.contains(t)) {
      hideNote();
      editing = null;
    }
    if (!panel.hidden && t && !panel.contains(t) && !(t instanceof Element && t.closest("#annBtn, #bmBtn, #moreMenu"))) {
      inlineEditId = null;
      panel.hidden = true;
    }
  });

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape") return;
      const previewOpen = !notePreview.hidden || previewShowTimer !== undefined;
      hidePreview();
      const boxOpen = !noteBox.hidden;
      const barOpen = !hlBar.hidden;
      const panelOpen = !panel.hidden;
      if (!boxOpen && !barOpen && !previewOpen && !panelOpen) return;
      e.stopPropagation();
      hideBar();
      if (boxOpen) {
        hideNote();
        editing = null;
        e.preventDefault();
        return;
      }
      if (panelOpen && inlineEditId) {
        inlineEditId = null;
        render();
        e.preventDefault();
        return;
      }
      if (panelOpen) {
        panel.hidden = true;
        e.preventDefault();
      }
    },
    true,
  );
}
