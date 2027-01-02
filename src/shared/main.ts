import "./styles.css";
import { exportToObsidian } from "./obsidian-export";
import { renderNoteMarkdown } from "./note-markdown";
import { platform, isTauri } from "../platform";
import {
  flushDriveSyncBeforeClose,
  getDriveSyncEngine,
  initDriveSync,
} from "./drive-sync";
import {
  scheduleStartupUpdateCheck,
  triggerManualUpdateCheck,
} from "./about/ui";
import type { BookSyncStatus, SyncStatusSnapshot } from "./drive-sync/types";
import { initListeningUI, listenFrom, closeListeningMenu, isListeningActive, stopListening } from "./listening/ui";
import { initWindowChrome, setWindowTitle, isFullscreen, exitFullscreen, toggleFullscreen } from "./window-chrome";
import { openLibMenu, closeLibMenu, isLibMenuOpen } from "./lib-menu";
import { showInsightView, refreshInsightIfVisible } from "./insights-ui";
import {
  ANN_BATCH_SIZE,
  resolveExpandedAnnBook,
  toggleExpandedAnnBook,
  pickShortestColumn,
  nextAnnBatch,
  shortChapterLabel,
} from "./ann-layout";
import { initTocUI, refreshTocCache, persistTocMap, chapterPath, toggleToc } from "./toc-ui";
import { initSearchUI, toggleSearch, closeSearch } from "./search-ui";
import {
  initSettingsUI,
  showSettings,
  toggleSettings,
  syncSettings,
  applyChrome,
  applyPrefsToChrome,
  typo,
  prefs,
} from "./settings-ui";
import {
  BookMeta,
  Highlight,
  initStorage,
  flushStorage,
  lastRead,
  listBooks,
  upsertBook,
  removeBook,
  getBytes,
  putCover,
  getCoverUrl,
  setProgress,
  getProgress,
  progressAt,
  loadAnnotations,
  fileSignature,
  removeLocalBook,
  restoreLocalBook,
  deleteBookEverywhere,
  restoreBookEverywhere,
  confirmSameWork,
  unlinkSameWork,
  resetDeviceId,
  previewEpubImportFromPath,
  previewEpubImportFromBytes,
  commitEpubImport,
  discardEpubImport,
  importLegacyLocalBook,
  refreshAvailability as refreshStorageAvailability,
  findComponentByBookId,
  getBookComponents,
  listWorkLinks,
  loadBookSyncView,
  appendPlacementOnly,
  appendBookmarkPlacementOnly,
  setRelocationResolver,
  editAnnotation as editAnnotationById,
  deleteAnnotation as deleteAnnotationById,
  getDeviceId,
  type EpubImportPreview,
  type MigrationProgress,
  type StrongHintCandidate,
} from "./storage";
import { HIGHLIGHT_COLORS, type EpubHandle } from "./reader/theme";
import type { PdfHandle } from "./reader/pdf";
import {
  createReadingTracker,
  dayKey,
  formatReadingDuration,
  initStats,
  loadSeconds,
  streakDays,
} from "./stats";
import {
  AnnHandle,
  initAnnotationUI,
  annLoadFor,
  annClear,
  annOnSelect,
  annOnClick,
  annOnHover,
  annHideBar,
  annOpen,
  annClosePanel,
  annDismissPopups,
  annCurrentFilter,
} from "./annotations-ui";

// 按需懒加载 EPUB / PDF 阅读引擎，避免冷启动时解析全部重型依赖。
const openEpub: typeof import("./reader/epub").openEpub = async (...args) =>
  (await import("./reader/epub")).openEpub(...args);
const extractEpubCover: typeof import("./reader/epub-cover").extractEpubCover = async (...args) =>
  (await import("./reader/epub-cover")).extractEpubCover(...args);
const measureEpubPages: typeof import("./reader/epub").measureEpubPages = async (...args) =>
  (await import("./reader/epub")).measureEpubPages(...args);
const openPdf: typeof import("./reader/pdf").openPdf = async (...args) =>
  (await import("./reader/pdf")).openPdf(...args);
const extractPdfCover: typeof import("./reader/pdf").extractPdfCover = async (...args) =>
  (await import("./reader/pdf")).extractPdfCover(...args);

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

const grid = $<HTMLElement>("#grid");
const bookCount = $<HTMLElement>("#bookCount");
const continueSection = $<HTMLElement>("#continueSection");
const continueHero = $<HTMLButtonElement>("#continueHero");
const heroCover = $<HTMLElement>("#heroCover");
const heroTitle = $<HTMLElement>("#heroTitle");
const heroAuthor = $<HTMLElement>("#heroAuthor");
const heroFill = $<HTMLElement>("#heroFill");
const heroSub = $<HTMLElement>("#heroSub");
const emptyState = $<HTMLElement>("#emptyState");
const libraryView = $<HTMLElement>("#libraryView");
const readerView = $<HTMLElement>("#readerView");
const settingsView = $<HTMLElement>("#settingsView");
const insightView = $<HTMLElement>("#insightView");
const viewTitle = $<HTMLElement>("#viewTitle");
const topline = $<HTMLElement>("#topbar");

const docTitle = $<HTMLElement>("#docTitle");
const backToText = $<HTMLButtonElement>("#backToText");
const footnotePop = $<HTMLElement>("#footnotePop");
const footnoteText = $<HTMLElement>("#footnoteText");
const readerLoading = $<HTMLElement>("#readerLoading");
const readerLoadingText = $<HTMLElement>("#readerLoadingText");
const toast = $<HTMLElement>("#toast");
const toastText = $<HTMLElement>("#toastText");
const migrationOverlay = $<HTMLElement>("#migrationOverlay");
const migrationTitle = $<HTMLElement>("#migrationTitle");
const migrationPhase = $<HTMLElement>("#migrationPhase");
const migrationBar = $<HTMLElement>("#migrationBar");
const migrationBarFill = $<HTMLElement>("#migrationBarFill");
const viewer = $<HTMLElement>("#viewer");
const footLeft = $<HTMLElement>("#footLeft");
const footCenter = $<HTMLElement>("#footCenter");
const footRight = $<HTMLElement>("#footRight");
const progressFill = $<HTMLElement>("#progressFill");
const prevBtn = $<HTMLButtonElement>("#prev");
const nextBtn = $<HTMLButtonElement>("#next");
const backBtn = $<HTMLButtonElement>("#backToShelf");
const filePicker = $<HTMLInputElement>("#filePicker");
const tocPanel = $<HTMLElement>("#tocPanel");
const settingsPop = $<HTMLElement>("#settingsPop");
const searchPanel = $<HTMLElement>("#searchPanel");
const moreMenu = $<HTMLElement>("#moreMenu");

let currentId: string | null = null;
let handle: EpubHandle | PdfHandle | null = null;

/* ---------------- 阅读时长（给今日阅读与阅读见解用） ---------------- */

const readingTracker = createReadingTracker({
  isListening: () => isListeningActive(),
  onUpdate: () => {
    if (!libraryView.hidden && shelfView === "home") renderGoal();
    refreshInsightIfVisible();
  },
});

function beginSession(): void {
  readingTracker.start();
}

function flushSession(): void {
  readingTracker.stop();
}

function flushActiveSession(): void {
  readingTracker.flush(true);
}

function noteReadingActivity(): void {
  readingTracker.activity();
}

let lastActivityMark = 0;
function noteWindowActivity(): void {
  if (!currentId || readerView.hidden) return;
  const now = Date.now();
  if (now - lastActivityMark < 1000) return;
  lastActivityMark = now;
  readingTracker.activity();
}

document.addEventListener("visibilitychange", () => {
  readingTracker.visibilityChange();
  if (!document.hidden) {
    if (!libraryView.hidden && shelfView === "home") renderGoal();
    refreshInsightIfVisible();
  }
});
window.addEventListener("focus", () => {
  readingTracker.focusChange(true);
  if (!libraryView.hidden && shelfView === "home") renderGoal();
});
window.addEventListener("blur", () => readingTracker.focusChange(false));
window.addEventListener("pagehide", flushActiveSession);
window.addEventListener("beforeunload", flushActiveSession);
for (const ev of ["pointerdown", "keydown", "wheel"] as const) {
  window.addEventListener(ev, noteWindowActivity, { passive: true, capture: true });
}
window.addEventListener("scroll", noteWindowActivity, { passive: true, capture: true });

let readerSession = 0;
/** 最近一次定位的百分比，新建标注时记进去 */
let lastPercent = 0;

/** 只有 EPUB 文字书支持标注；PDF/漫画没有文字层 */
function annHandle(): AnnHandle | null {
  const h = handle as Partial<AnnHandle> | null;
  return h && typeof h.addHighlight === "function" ? (h as AnnHandle) : null;
}

function baseRevIdsForHighlight(h: Highlight): string[] {
  if (h.sync?.conflict?.heads?.length) return [...h.sync.conflict.heads];
  return (h.sync?.noteVersions ?? []).map((v) => v.revId);
}

function pendingReasonLabel(reason?: string): string {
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

/** 封面 objectURL 缓存，避免每次重排都重新读盘；in-flight 去重防并发泄漏 */
const coverCache = new Map<string, string>();
const coverPending = new Map<string, Promise<string | undefined>>();

function loadCachedCover(id: string): Promise<string | undefined> {
  const hit = coverCache.get(id);
  if (hit) return Promise.resolve(hit);
  let req = coverPending.get(id);
  if (!req) {
    req = getCoverUrl(id).then(
      (url) => {
        coverPending.delete(id);
        if (url) coverCache.set(id, url);
        return url;
      },
      () => {
        coverPending.delete(id);
        return undefined;
      },
    );
    coverPending.set(id, req);
  }
  return req;
}

function revokeCover(id: string): void {
  const old = coverCache.get(id);
  if (old) {
    URL.revokeObjectURL(old);
    coverCache.delete(id);
  }
  coverPending.delete(id);
}

/* ---------------- 书架 ---------------- */

function renderHero(): void {
  const recent = lastRead();
  const book = recent ? listBooks().find((b) => b.id === recent.id) : undefined;
  if (!recent || !book || recent.percent <= 0) {
    continueSection.hidden = true;
    return;
  }
  continueSection.hidden = false;
  const done = statusOf(recent.percent) === "done";
  heroTitle.textContent = book.title;
  heroAuthor.textContent = book.author || book.kind.toUpperCase();
  heroFill.style.width = done ? "100%" : `${Math.min(100, recent.percent * 100).toFixed(1)}%`;
  const when = new Date(recent.at);
  const dateText = `${when.getMonth() + 1}月${when.getDate()}日`;
  heroSub.textContent = done
    ? `已读完 · ${dateText}`
    : `上次读到 ${(recent.percent * 100).toFixed(1)}% · ${dateText}`;
  const heroCta = continueHero.querySelector?.<HTMLElement>(".hero-cta");
  if (heroCta) heroCta.textContent = done ? "再次阅读 →" : "继续阅读 →";

  heroCover.innerHTML = "";
  mountCoverImage(heroCover, book.id);
}

/**
 * 把封面图挂进容器；图一旦加载成功就移除书名占位，
 * 否则占位文字会压在封面上（漫画、深色封面尤其明显）。
 */
function mountCoverImage(container: HTMLElement, id: string): void {
  const apply = (url: string): void => {
    const img = document.createElement("img");
    img.alt = "";
    const clearFallback = (): void => {
      container.querySelector(".cover-fallback")?.remove();
    };
    img.addEventListener("load", clearFallback);
    img.src = url;
    if (img.complete) clearFallback();
    container.appendChild(img);
  };
  const cached = coverCache.get(id);
  if (cached) {
    apply(cached);
    return;
  }
  void loadCachedCover(id).then((url) => {
    if (!url || !container.isConnected) return;
    apply(url);
  });
}

/**
 * 早期版本用 epub.js 的 coverUrl() 取封面，部分书（漫画、国内 EPUB2）会失败，
 * 导致卡片只有书名占位。这里在启动后逐个补：读字节 → 重新抽封面 → 落盘 → 重绘。
 */
let coverBackfillStarted = false;

async function backfillCovers(): Promise<void> {
  if (coverBackfillStarted) return;
  coverBackfillStarted = true;
  for (const b of listBooks()) {
    if (b.kind !== "epub") continue;
    try {
      const url = await getCoverUrl(b.id);
      if (url) {
        URL.revokeObjectURL(url);
        continue;
      }
      const buf = await getBytes(b);
      if (!buf) continue;
      const cover = await extractEpubCover(buf);
      if (!cover) continue;
      await putCover(b.id, cover);
      revokeCover(b.id);
      renderShelf();
    } catch {
      /* 单本失败不影响其他 */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
}

/* ---------------- 全部图书：筛选 / 分组 / 分类 / 多选 ---------------- */

type ShelfView = "home" | "books";
type ShelfFilter = "all" | "fav" | "downloaded" | "cloud" | "reading" | "unstarted" | "done";
type GroupMode = "none" | "author" | "status" | "folder";
type SortMode = "recent" | "added" | "title" | "author" | "size";

const FILTER_LABEL: Record<ShelfFilter, string> = {
  all: "所有图书",
  fav: "收藏",
  downloaded: "下载",
  cloud: "云端书库",
  reading: "正在阅读",
  unstarted: "未开始",
  done: "完成",
};
const GROUP_LABEL: Record<GroupMode, string> = { none: "不分组", author: "按作者", status: "按阅读状态", folder: "按分组" };
const SORT_LABEL: Record<SortMode, string> = {
  recent: "最近阅读",
  added: "添加时间",
  title: "书名",
  author: "作者",
  size: "文件大小",
};
const STATUS_LABEL = { unstarted: "未开始", reading: "正在阅读", done: "完成" } as const;

let shelfView: ShelfView = "home";
let shelfFilter: ShelfFilter = "all";
let libQuery = "";
let groupMode: GroupMode = "none";
let sortMode: SortMode = "recent";
let multiMode = false;
const selectedIds = new Set<string>();
/** 文件是否还在本机：「下载」筛选 = 本地文件就绪 */
const fileOk = new Map<string, boolean>();

const filterBar = $<HTMLElement>("#libFilterBar");
const filterBtn = $<HTMLButtonElement>("#filterBtn");
const filterLabel = $<HTMLElement>("#filterLabel");
const libFilterSeg = document.getElementById("libFilterSeg");
const shelfHead = $<HTMLElement>("#shelfHeading").parentElement as HTMLElement;
const libActions = $<HTMLElement>("#libActions");
const homeActions = $<HTMLElement>("#homeActions");
const libSearchWrap = $<HTMLElement>("#libSearchWrap");
const libSearchInput = $<HTMLInputElement>("#libSearchInput");
const multiBar = $<HTMLElement>("#multiBar");
const multiCount = $<HTMLElement>("#multiCount");
const shelfHeading = $<HTMLElement>("#shelfHeading");
const moreBooks = $<HTMLButtonElement>("#moreBooks");

let latestSyncSnap: SyncStatusSnapshot | null = null;

function bookSyncStatusOf(b: BookMeta): BookSyncStatus | "pending_fingerprint" | null {
  const fromEngine = latestSyncSnap?.bookStatuses[b.id];
  if (fromEngine) return fromEngine;
  if (b.syncable) {
    if (!b.content && (b.editions?.length ?? 0) > 0) return "pending_fingerprint";
    if (fileOk.get(b.id) === false) return "cloud_only";
  }
  return null;
}

function isCloudBook(b: BookMeta): boolean {
  const st = bookSyncStatusOf(b);
  return st === "cloud_only" || st === "downloading" || fileOk.get(b.id) === false;
}

function syncRailCounts(): void {
  const all = listBooks();
  const setBadge = (id: string, count: number) => {
    const node = document.getElementById(id);
    if (node) node.textContent = String(count);
  };
  setBadge("railBooksCount", all.length);
  setBadge("smartReadingCount", all.filter((b) => statusOf(percentOf(b.id)) === "reading").length);
  setBadge("smartFavCount", all.filter((b) => b.fav).length);
  setBadge("smartCloudCount", all.filter((b) => isCloudBook(b)).length);
  setBadge("smartDoneCount", all.filter((b) => statusOf(percentOf(b.id)) === "done").length);
}

function syncFilterSegments(): void {
  if (!libFilterSeg) return;
  libFilterSeg.hidden = shelfView !== "books";
  for (const btn of Array.from(libFilterSeg.querySelectorAll<HTMLElement>("[data-filter]"))) {
    btn.classList.toggle("on", btn.dataset.filter === shelfFilter);
  }
}

function updateSidebarSyncPill(snap: SyncStatusSnapshot): void {
  const pill = document.getElementById("railSyncPill");
  const title = document.getElementById("railSyncTitle");
  const sub = document.getElementById("railSyncSub");
  if (!pill || !title || !sub) return;
  pill.dataset.state = snap.state;
  if (!snap.auth.connected) {
    title.textContent = "云同步未连接";
    sub.textContent = "点击配置 Google Drive";
    return;
  }
  if (snap.activeTransfer) {
    const pct = snap.activeTransfer.totalBytes > 0
      ? Math.min(100, Math.round((snap.activeTransfer.loadedBytes / snap.activeTransfer.totalBytes) * 100))
      : 0;
    const dir = snap.activeTransfer.direction === "upload" ? "上传中" : "下载中";
    title.textContent = `${dir} ${pct}%`;
    sub.textContent = snap.activeTransfer.title;
    return;
  }
  const labels: Record<SyncStatusSnapshot["state"], string> = {
    disabled: "云同步已关闭",
    signed_out: "云同步未连接",
    idle: "Google Drive 已同步",
    syncing: "正在同步…",
    paused_offline: "离线等待重连",
    paused_manual: "云同步已暂停",
    auth_expired: "授权已失效",
    quota_exceeded: "云端空间不足",
    disk_full: "本机磁盘不足",
    error: "同步异常",
  };
  title.textContent = labels[snap.state] ?? "Google Drive";
  if (snap.lastSyncedAt) {
    const mins = Math.max(0, Math.floor((Date.now() - snap.lastSyncedAt) / 60000));
    sub.textContent = mins < 1 ? "刚刚更新" : mins < 60 ? `${mins} 分钟前` : new Date(snap.lastSyncedAt).toLocaleTimeString();
  } else {
    sub.textContent = snap.auth.email ?? "已连接";
  }
}

function percentOf(id: string): number {
  return getProgress(id).percent ?? 0;
}

function statusOf(p: number): keyof typeof STATUS_LABEL {
  if (p >= 0.99) return "done";
  if (p > 0.001) return "reading";
  return "unstarted";
}

/** 对应 Aquile 的分类：最近阅读 / 添加时间 / 书名 / 作者 / 文件大小 */
function sortBooks(list: BookMeta[]): BookMeta[] {
  const out = [...list];
  switch (sortMode) {
    case "recent":
      out.sort((a, b) => progressAt(b.id) - progressAt(a.id) || b.addedAt - a.addedAt);
      break;
    case "added":
      out.sort((a, b) => b.addedAt - a.addedAt);
      break;
    case "title":
      out.sort((a, b) => a.title.localeCompare(b.title, "zh"));
      break;
    case "author":
      out.sort((a, b) => (a.author || "\uffff").localeCompare(b.author || "\uffff", "zh"));
      break;
    case "size":
      out.sort((a, b) => b.size - a.size);
      break;
  }
  return out;
}

function filterBooks(): BookMeta[] {
  let list = listBooks();
  if (shelfView === "books") {
    if (shelfFilter === "fav") list = list.filter((b) => b.fav);
    else if (shelfFilter === "downloaded") list = list.filter((b) => fileOk.get(b.id) !== false);
    else if (shelfFilter === "cloud") list = list.filter((b) => isCloudBook(b));
    else if (shelfFilter !== "all") list = list.filter((b) => statusOf(percentOf(b.id)) === shelfFilter);

    const q = libQuery.trim().toLowerCase();
    if (q) list = list.filter((b) => `${b.title} ${b.author} ${b.folder ?? ""}`.toLowerCase().includes(q));
  }
  return sortBooks(list);
}

function groupKeyOf(b: BookMeta): string {
  if (groupMode === "author") return b.author || "未知作者";
  if (groupMode === "status") return STATUS_LABEL[statusOf(percentOf(b.id))];
  if (groupMode === "folder") return b.folder || "未分组";
  return "";
}

async function setFavorite(id: string, fav: boolean): Promise<void> {
  const meta = listBooks().find((b) => b.id === id);
  if (!meta) return;
  await upsertBook({ ...meta, fav });
}

function buildCard(b: BookMeta): HTMLElement {
  const card = document.createElement("button");
  card.className = "book-card";
  card.type = "button";
  if (multiMode) card.classList.add("multi");
  if (selectedIds.has(b.id)) card.classList.add("selected");

  const frame = document.createElement("div");
  frame.className = "cover-frame";

  const fallback = document.createElement("div");
  fallback.className = "cover-fallback";
  fallback.textContent = b.title;
  frame.appendChild(fallback);

  mountCoverImage(frame, b.id);

  // 收藏星标（对应 Aquile 的 FavoriteBookList）
  const fav = document.createElement("button");
  fav.className = `cover-fav${b.fav ? " on" : ""}`;
  fav.type = "button";
  fav.title = b.fav ? "取消收藏" : "收藏";
  fav.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.5 6 .8-4.4 4.1 1.1 6-5.3-2.9-5.3 2.9 1.1-6L3.4 9.8l6-.8z"/></svg>';
  fav.addEventListener("click", async (e) => {
    e.stopPropagation();
    await setFavorite(b.id, !b.fav);
    renderShelf();
  });
  frame.appendChild(fav);

  const badge = document.createElement("span");
  badge.className = "cover-badge";
  badge.textContent = b.kind.toUpperCase();
  frame.appendChild(badge);

  const syncSt = bookSyncStatusOf(b);
  const transfer = latestSyncSnap?.activeTransfer;
  if (transfer && transfer.bookId === b.id) {
    const pct = transfer.totalBytes > 0
      ? Math.min(100, Math.round((transfer.loadedBytes / transfer.totalBytes) * 100))
      : 0;
    const prog = document.createElement("div");
    prog.className = "cover-sync-progress";
    prog.textContent = `${transfer.direction === "upload" ? "上传中" : "下载中"} ${pct}%`;
    const track = document.createElement("div");
    track.className = "cover-sync-progress-track";
    const barEl = document.createElement("i");
    barEl.style.width = `${pct}%`;
    track.appendChild(barEl);
    prog.appendChild(track);
    frame.appendChild(prog);
  } else if (syncSt === "cloud_only") {
    const syncBadge = document.createElement("span");
    syncBadge.className = "cover-sync-badge is-cloud";
    syncBadge.title = "云端仅元数据 · 点击按需下载";
    const mb = b.size > 0 ? `${(b.size / (1024 * 1024)).toFixed(b.size >= 10 * 1024 * 1024 ? 0 : 1)}M` : "云端";
    syncBadge.textContent = `☁ ${mb}`;
    frame.appendChild(syncBadge);
  } else if (syncSt === "pending_fingerprint") {
    const syncBadge = document.createElement("span");
    syncBadge.className = "cover-sync-badge is-warn";
    syncBadge.title = "待重试指纹";
    syncBadge.textContent = "待补指纹";
    frame.appendChild(syncBadge);
  } else if (syncSt === "error") {
    const syncBadge = document.createElement("span");
    syncBadge.className = "cover-sync-badge is-err";
    syncBadge.title = "同步异常，请在设置中查看";
    syncBadge.textContent = "同步异常";
    frame.appendChild(syncBadge);
  }

  if (multiMode) {
    const check = document.createElement("span");
    check.className = "cover-check";
    frame.appendChild(check);
  }

  const del = document.createElement("button");
  del.className = "cover-del";
  del.title = "从书架移除";
  del.textContent = "×";
  del.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (prefs.confirmRemove && !window.confirm(`从书架移除《${b.title}》？本机副本会被删除。`)) return;
    if (currentId === b.id) closeReader();
    await removeBook(b.id);
    revokeCover(b.id);
    selectedIds.delete(b.id);
    renderShelf();
  });
  frame.appendChild(del);

  const meta = document.createElement("div");
  meta.className = "card-meta";
  const t = document.createElement("span");
  t.className = "card-title";
  t.textContent = b.title;
  const sub = document.createElement("span");
  sub.className = "card-sub";
  const pct = percentOf(b.id);
  const done = statusOf(pct) === "done";
  const bits: string[] = [];
  if (b.author) bits.push(b.author);
  if (b.folder) bits.push(`· ${b.folder}`);
  if (!b.author && !b.folder) bits.push(done ? "已读完" : pct > 0 ? `读到 ${Math.round(pct * 100)}%` : "未知作者");
  sub.textContent = bits.join(" ");
  meta.append(t, sub);

  // 进度条始终占位：未读的书也留出同样的高度，一排卡片底边才能对齐
  const bar = document.createElement("span");
  bar.className = "card-progress";
  if (pct > 0) {
    const fill = document.createElement("span");
    fill.style.width = `${done ? 100 : Math.min(100, Math.round(pct * 100))}%`;
    bar.appendChild(fill);
  } else {
    bar.style.visibility = "hidden";
  }
  meta.appendChild(bar);

  card.append(frame, meta);
  card.addEventListener("click", () => {
    if (multiMode) {
      if (selectedIds.has(b.id)) selectedIds.delete(b.id);
      else selectedIds.add(b.id);
      card.classList.toggle("selected");
      syncMultiBar();
      return;
    }
    void openBook(b.id);
  });
  card.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    openCardContextMenu(b, card, { x: e.clientX, y: e.clientY });
  });
  return card;
}

/**
 * 首页书架按视口高度自适应展示 1～2 排：
 * 宽屏/全屏时保留 2 排填满首屏空间，矮窗口保留 1 排，并按行尾对齐避免残缺行。
 */
function trimHomeRows(): void {
  const cards = Array.from(grid.children) as HTMLElement[];
  if (!cards.length) {
    moreBooks.hidden = true;
    return;
  }
  const maxRows = window.innerHeight >= 800 ? 2 : 1;
  const rowTops: number[] = [];
  let keep = 0;
  for (let i = 0; i < cards.length; i++) {
    const top = cards[i].offsetTop;
    const prevTop = rowTops[rowTops.length - 1];
    if (prevTop === undefined || Math.abs(top - prevTop) > 2) {
      if (rowTops.length >= maxRows) break;
      rowTops.push(top);
    }
    keep++;
  }
  for (let i = keep; i < cards.length; i++) cards[i].remove();
  const hidden = cards.length - keep;
  moreBooks.hidden = hidden <= 0;
  moreBooks.textContent = hidden > 0 ? `查看全部 ${cards.length} 本 →` : "查看更多 →";
}

let homeResizeTimer: number | undefined;
window.addEventListener("resize", () => {
  if (libraryView.hidden || shelfView !== "home") return;
  window.clearTimeout(homeResizeTimer);
  homeResizeTimer = window.setTimeout(() => {
    if (!libraryView.hidden && shelfView === "home") renderShelf();
  }, 150);
});

function syncMultiBar(): void {
  multiBar.hidden = !multiMode;
  multiCount.textContent = `已选 ${selectedIds.size} 本`;
  $<HTMLElement>("#libMultiBtn").classList.toggle("on", multiMode);
}

/* ---------- 首页：今日阅读 + 每日目标 ---------- */

const goalCard = $<HTMLElement>("#goalCard");
const goalArc = document.getElementById("goalArc") as unknown as SVGCircleElement;
const goalValue = $<HTMLElement>("#goalValue");
const goalUnit = $<HTMLElement>("#goalUnit");
const goalSub = $<HTMLElement>("#goalSub");
const goalBadge = document.getElementById("goalBadge");
const goalWeek = document.getElementById("goalWeek");
const goalMonth = document.getElementById("goalMonth");
const RING_LEN = 2 * Math.PI * 52; // 与 CSS 里的 dasharray 对应
const WEEK_LABELS = ["一", "二", "三", "四", "五", "六", "日"];

/** 今日 / 本周 / 连续达标都从同一份按日账本算 */
function renderGoal(): void {
  const log = loadSeconds();
  const now = new Date();
  const todayKey = dayKey(now);
  const todaySec = log[todayKey] ?? 0;
  const todayMin = Math.floor(todaySec / 60);
  const subMinute = todaySec > 0 && todaySec < 60;
  const goal = prefs.dailyGoal;

  goalCard.classList.toggle("no-goal", goal <= 0);
  goalCard.classList.toggle("empty", todaySec <= 0);
  goalArc.style.strokeDasharray = String(RING_LEN);
  goalCard.title = todaySec > 0
    ? `今日已读 ${formatReadingDuration(todaySec)} · 点击查看阅读见解`
    : "今日暂无阅读记录 · 点击查看阅读见解";
  if (goalBadge) goalBadge.textContent = goal > 0 ? `目标 ${goal} 分钟` : "未设目标";

  // 本月累计时长
  if (goalMonth) {
    const monthPrefix = todayKey.slice(0, 7);
    let monthSec = 0;
    for (const [k, v] of Object.entries(log)) if (k.startsWith(monthPrefix)) monthSec += v;
    goalMonth.textContent = monthSec >= 3600
      ? `本月累计 ${(monthSec / 3600).toFixed(1)} 小时`
      : monthSec > 0
        ? `本月累计 ${formatReadingDuration(monthSec)}`
        : "本月刚开始记录";
  }

  const met = new Set<string>();
  if (goal > 0) {
    for (const [k, v] of Object.entries(log)) if (v >= goal * 60) met.add(k);
  }

  // 本周（周一起算）每日状态与达标天数
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  let weekMet = 0;
  const weekNodes: HTMLElement[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
    const k = dayKey(d);
    const sec = log[k] ?? 0;
    const isToday = k === todayKey;
    const ok = goal > 0 ? met.has(k) : sec >= 60;
    if (ok) weekMet++;
    if (goalWeek) {
      const cell = document.createElement("div");
      cell.className = `goal-day${ok ? " ok" : ""}${isToday ? " today" : ""}${!ok && sec > 0 ? " partial" : ""}`;
      cell.title = `${d.getMonth() + 1}月${d.getDate()}日 · ${sec > 0 ? formatReadingDuration(sec) : "未阅读"}`;
      const dot = document.createElement("span");
      dot.className = "goal-day-dot";
      dot.textContent = ok ? "✓" : "";
      const lbl = document.createElement("span");
      lbl.className = "goal-day-lbl";
      lbl.textContent = WEEK_LABELS[i];
      cell.append(dot, lbl);
      weekNodes.push(cell);
    }
  }
  if (goalWeek) goalWeek.replaceChildren(...weekNodes);

  if (goal <= 0) {
    goalValue.textContent = String(subMinute ? todaySec : todayMin);
    goalUnit.textContent = subMinute ? "秒" : "分钟";
    goalSub.textContent = todaySec > 0 ? "在设置里设定每日目标" : "今天还没开始读";
    goalCard.classList.remove("done");
    goalArc.style.strokeDashoffset = String(RING_LEN);
    return;
  }

  const rawRatio = Math.min(1, todaySec / (goal * 60));
  const visualRatio = todaySec > 0 ? Math.max(rawRatio, 0.02) : 0;
  const done = todaySec >= goal * 60;
  goalArc.style.strokeDashoffset = String(RING_LEN * (1 - visualRatio));
  // 环里放两行：大号数值 + 小号单位；不足 1 分钟直接显示秒数，避免刚读完仍显示 0
  goalValue.textContent = String(subMinute ? todaySec : todayMin);
  goalUnit.textContent = subMinute ? `秒 / ${goal} 分钟` : `/ ${goal} 分钟`;
  goalCard.classList.toggle("done", done);

  const streak = streakDays(met);

  const bits: string[] = [];
  if (done) {
    bits.push("今日已达标");
    if (streak > 0) bits.push(`连续 ${streak} 天`);
    bits.push(`本周 ${weekMet}/7`);
  } else if (todaySec > 0) {
    const remainMin = Math.max(1, Math.ceil((goal * 60 - todaySec) / 60));
    bits.push(`还差 ${remainMin} 分钟`);
    bits.push(streak > 0 ? `连续 ${streak} 天` : `本周 ${weekMet}/7`);
  } else {
    bits.push(streak > 0 ? `连续达标 ${streak} 天` : "还没有达标记录");
    bits.push(`本周 ${weekMet}/7`);
  }
  goalSub.textContent = bits.join(" · ");
}

goalCard.addEventListener("click", () => showInsightView());

function renderShelf(): void {
  const books = filterBooks();
  const inBooks = shelfView === "books";

  renderHero();
  if (inBooks) continueSection.hidden = true;
  else renderGoal();

  viewTitle.textContent = inBooks ? "全部图书" : "最近阅读";
  viewTitle.hidden = !inBooks;
  shelfHeading.textContent = inBooks ? FILTER_LABEL[shelfFilter] : "我的书架";
  bookCount.textContent = `${books.length} 本`;
  shelfHead.hidden = inBooks && !libQuery.trim();

  grid.innerHTML = "";
  emptyState.hidden = books.length > 0;
  if (!books.length) {
    const title = emptyState.querySelector(".empty-title");
    const hint = emptyState.querySelector(".hint");
    if (title) title.textContent = inBooks ? `${FILTER_LABEL[shelfFilter]}里还没有书` : "书架是空的";
    if (hint) {
      hint.textContent = inBooks
        ? libQuery
          ? "换个关键词，或清除搜索"
          : "换个分类看看"
        : "点右上角的 + 导入 EPUB 或 PDF";
    }
  }

  if (inBooks) moreBooks.hidden = true;

  if (groupMode === "none") {
    for (const b of books) grid.appendChild(buildCard(b));
    if (!inBooks) trimHomeRows();
  } else {
    const groups = new Map<string, BookMeta[]>();
    for (const b of books) {
      const key = groupKeyOf(b);
      const arr = groups.get(key);
      if (arr) arr.push(b);
      else groups.set(key, [b]);
    }
    const keys = [...groups.keys()].sort((a, b) => a.localeCompare(b, "zh"));
    for (const key of keys) {
      const items = groups.get(key)!;
      const head = document.createElement("h3");
      head.className = "group-row";
      head.textContent = `${key} · ${items.length}`;
      grid.appendChild(head);
      for (const b of items) grid.appendChild(buildCard(b));
    }
  }

  syncMultiBar();
  syncRailCounts();
  syncFilterSegments();
}

/* ---------------- 批注视图（仿 Aquile 的批注列表） ---------------- */

const annView = $<HTMLElement>("#annView");
const annBulkList = $<HTMLElement>("#annBulkList");
const annBookBtn = $<HTMLButtonElement>("#annBookBtn");
const annBookLabel = $<HTMLElement>("#annBookLabel");
const annKindBtn = $<HTMLButtonElement>("#annKindBtn");
const annKindLabel = $<HTMLElement>("#annKindLabel");
const annFavOnly = $<HTMLInputElement>("#annFavOnly");
const annExport = $<HTMLButtonElement>("#annExport");

annExport.addEventListener("click", async () => {
  if (annExport.disabled) return;
  annExport.disabled = true;
  annExport.setAttribute("aria-busy", "true");
  try {
    const message = await exportToObsidian(await collectAnnGroups(), chapterLabelOf);
    if (message) showExportFeedback(message, false);
  } catch (error) {
    showExportFeedback(error instanceof Error ? error.message : String(error), true);
  } finally {
    annExport.disabled = false;
    annExport.removeAttribute("aria-busy");
  }
});

function showExportFeedback(message: string, error: boolean): void {
  const box = $<HTMLElement>("#annExportStatus");
  box.hidden = false;
  box.classList.toggle("is-error", error);
  $("#annExportSettings").hidden = !error;
  box.querySelector<HTMLElement>(".export-feedback-icon")!.textContent = error ? "!" : "✓";
  $<HTMLElement>("#annExportStatusTitle").textContent = error ? "导出未完成" : "导出完成";
  $<HTMLElement>("#annExportStatusText").textContent = message;
}

$("#annExportDismiss").addEventListener("click", () => { $("#annExportStatus").hidden = true; });
$("#annExportSettings").addEventListener("click", () => showSettings("export"));

let annFilterBook = "";
let annFilterKind: "all" | "hl" | "note" = "all";
let annOnlyFav = false;
/** 手风琴展开态：undefined 表示首次进入按默认规则展开最近读的书，null 表示全部折叠 */
let annExpandedBookId: string | null | undefined = undefined;
/** 当前批注视图挂载的 IntersectionObserver / ResizeObserver 清理回调 */
let annCleanupFns: Array<() => void> = [];
/** 从批注列表进的书，退出阅读时回批注列表 */
let lastListView: "library" | "ann" = "library";

function cleanupAnnObservers(): void {
  for (const fn of annCleanupFns) {
    try { fn(); } catch { /* ignore */ }
  }
  annCleanupFns = [];
}

function fmtTime(ts?: number): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

function fmtDate(ts?: number): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${two(d.getMonth() + 1)}/${two(d.getDate())}`;
}

interface AnnGroup {
  book: BookMeta;
  items: Highlight[];
}

async function collectAnnGroups(): Promise<AnnGroup[]> {
  const candidates = listBooks().filter((b) => !annFilterBook || b.id === annFilterBook);
  const loaded = await Promise.all(
    candidates.map(async (b) => {
      let items = await loadAnnotations(b.id);
      // 「只显示收藏夹」筛的是这条批注本身，不是书
      if (annOnlyFav) items = items.filter((a) => a.fav);
      const hasNote = (a: Highlight) => Boolean(a.note?.trim())
        || a.sync?.conflict?.kind === "note-diverged"
        || Boolean(a.sync?.noteVersions?.some((v) => v.note?.trim()));
      if (annFilterKind === "note") items = items.filter(hasNote);
      if (annFilterKind === "hl") items = items.filter((a) => !hasNote(a));
      if (!items.length) return null;
      items.sort((x, y) => y.createdAt - x.createdAt);
      return { book: b, items } as AnnGroup;
    }),
  );
  const out = loaded.filter((g): g is AnnGroup => g !== null);
  out.sort((a, b) => (b.items[0]?.createdAt ?? 0) - (a.items[0]?.createdAt ?? 0));
  return out;
}

let annBookChoices: Array<{ id: string; title: string }> = [];

function syncAnnBookSelect(groups: AnnGroup[]): void {
  const books = listBooks();
  const current = annFilterBook;
  annBookChoices = books.map((b) => ({ id: b.id, title: b.title }));
  if (!annBookChoices.some((b) => b.id === current)) annFilterBook = "";
  const shown = annBookChoices.find((b) => b.id === annFilterBook);
  annBookLabel.textContent = shown ? shown.title : "全部";
  annBookBtn.hidden = books.length === 0 && groups.length === 0;
}

/** 章节展示：优先用已存的目录映射，退回落盘文件名 */
function chapterLabelOf(book: BookMeta, a: Highlight): string {
  const raw = (a.chapter ?? "").trim();
  if (!raw) return "";
  if (!/\.x?html?($|#)/i.test(raw)) return raw;
  let key = raw.split("#")[0];
  try {
    key = decodeURIComponent(key);
  } catch {
    /* 保留原样 */
  }
  const map = book.tocMap ?? {};
  if (map[key]) return map[key];
  const hit = Object.keys(map).find((k) => k.split("/").pop() === key.split("/").pop());
  if (hit) return map[hit];
  return key.split("/").pop()!.replace(/\.x?html?$/i, "");
}

/** 收藏 / 取消收藏某条批注（写回该书的 annotations 文件） */
async function toggleAnnFav(book: BookMeta, ann: Highlight): Promise<void> {
  try {
    await editAnnotationById(book.id, ann.id, { fav: !ann.fav }, baseRevIdsForHighlight(ann));
  } catch (error) {
    alert(`保存失败：${error instanceof Error ? error.message : String(error)}`);
  }
  void renderAnnView();
}

/** 删除一条高亮/批注：从该书的 annotations 文件里去掉，正文里同步撤掉 */
async function deleteAnnotation(book: BookMeta, ann: Highlight): Promise<void> {
  if (ann.sync?.conflict && !window.confirm("这条批注存在冲突，确定要删除并覆盖所有版本吗？")) return;
  if (ann.note?.trim() && !window.confirm("这条批注带笔记，删除后无法恢复。仍要删除？")) return;
  try {
    await deleteAnnotationById(book.id, ann.id, baseRevIdsForHighlight(ann));
  } catch (error) {
    alert(`删除失败：${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (currentId === book.id) {
    const h = annHandle();
    if (h) {
      try { h.removeHighlight(ann); } catch { /* 该书没打开或未绘制 */ }
    }
  }
  void renderAnnView();
}

function annIcon(color: string, isNote: boolean): HTMLElement {
  const ico = document.createElement("span");
  ico.className = `ann-ico${isNote ? " has-note" : ""}`;
  ico.style.setProperty("--dot-c", HIGHLIGHT_COLORS[color] ?? HIGHLIGHT_COLORS["1"]);
  return ico;
}

function buildAnnRow(book: BookMeta, a: Highlight): HTMLElement {
  const hasNote = Boolean(a.note?.trim()) || Boolean(a.sync?.conflict);
  const row = document.createElement("div");
  row.className = `ann-row${hasNote ? " has-note" : " no-note"}`;
  row.dataset.color = a.color || "1";
  row.style.setProperty("--dot-c", HIGHLIGHT_COLORS[a.color] ?? HIGHLIGHT_COLORS["1"]);
  row.appendChild(annIcon(a.color, !!a.note));

  const content = document.createElement("div");
  content.className = "ann-content";

  const rowHead = document.createElement("div");
  rowHead.className = "ann-row-head";

  const path = document.createElement("div");
  path.className = "ann-path";
  const badges: string[] = [];
  if (a.sync?.pending) badges.push(`待定位·${pendingReasonLabel(a.sync.pendingReason)}`);
  if (a.sync?.conflict) badges.push(a.sync.conflict.kind === "delete-vs-edit" ? "删除冲突" : "笔记冲突");
  else if ((a.sync?.noteVersions?.length ?? 0) > 1) badges.push(`${a.sync!.noteVersions!.length} 个版本`);
  const fullChapter = chapterLabelOf(book, a) || `${Math.round((a.percent ?? 0) * 100)}%`;
  const leafChapter = shortChapterLabel(fullChapter) || fullChapter;
  const suffix = badges.length ? ` · ${badges.join(" / ")}` : "";
  path.textContent = `${leafChapter}${suffix}`;
  path.title = `${fullChapter}${suffix}`;

  const rowMeta = document.createElement("div");
  rowMeta.className = "ann-row-meta";

  const ts = a.updatedAt ?? a.createdAt;
  const time = document.createElement("span");
  time.className = "ann-time";
  time.textContent = fmtDate(ts);
  time.title = fmtTime(ts);

  const actions = document.createElement("div");
  actions.className = "ann-actions";

  const star = document.createElement("button");
  star.className = `ann-star${a.fav ? " on" : ""}`;
  star.type = "button";
  star.title = a.fav ? "取消收藏" : "收藏这条批注";
  star.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.5 6 .8-4.4 4.1 1.1 6-5.3-2.9-5.3 2.9 1.1-6L3.4 9.8l6-.8z"/></svg>';
  star.addEventListener("click", (e) => {
    e.stopPropagation();
    void toggleAnnFav(book, a);
  });

  const del = document.createElement("button");
  del.className = "ann-del";
  del.type = "button";
  del.title = "删除这条批注";
  del.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12 19 6.4 17.6 5 12 10.6z"/></svg>';
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    void deleteAnnotation(book, a);
  });

  actions.append(star, del);
  rowMeta.append(time, actions);
  rowHead.append(path, rowMeta);

  const text = document.createElement("div");
  text.className = "ann-text";
  text.textContent = a.text;
  content.append(rowHead, text);

  if (a.sync?.conflict) {
    const conflictBox = document.createElement("div");
    conflictBox.className = "ann-note ann-note-conflict";
    const label = document.createElement("b");
    label.textContent = a.sync.conflict.kind === "delete-vs-edit" ? "冲突：另一端已删除，仍保留本端修改" : "冲突：笔记存在多个版本";
    conflictBox.appendChild(label);
    for (const v of a.sync.noteVersions ?? []) {
      const line = document.createElement("div");
      line.textContent = v.note && v.note.trim() ? v.note : "（无笔记）";
      conflictBox.appendChild(line);
    }
    content.appendChild(conflictBox);
  } else if (a.note?.trim()) {
    const note = document.createElement("div");
    note.className = "ann-note";
    const label = document.createElement("b");
    label.textContent = "批注笔记";
    const md = document.createElement("div");
    renderNoteMarkdown(md, a.note.trim());
    note.append(label, md);
    content.appendChild(note);
  }

  row.appendChild(content);

  row.addEventListener("click", () => {
    lastListView = "ann";
    if (a.sync?.pending) void openBook(book.id);
    else void openBook(book.id, a.cfi);
  });
  return row;
}

function targetAnnMasonryCols(bodyEl: HTMLElement): number {
  const raw = parseInt(getComputedStyle(bodyEl).getPropertyValue("--ann-masonry-cols").trim(), 10);
  if (raw >= 2 && (bodyEl.clientWidth === 0 || bodyEl.clientWidth >= 700)) return 2;
  return 1;
}

async function renderAnnView(): Promise<void> {
  cleanupAnnObservers();
  const groups = await collectAnnGroups();
  syncAnnBookSelect(groups);

  annBulkList.innerHTML = "";
  if (!groups.length) {
    const empty = document.createElement("div");
    empty.className = "ann-empty";
    empty.textContent = annOnlyFav
      ? "还没有收藏的批注：把鼠标移到某条批注上，点右侧的星标"
      : annFilterKind === "note"
        ? "还没有写过笔记：选中正文后点铅笔图标即可"
        : "还没有批注：阅读时选中正文即可划线或写批注";
    annBulkList.appendChild(empty);
    return;
  }

  const activeBookId = resolveExpandedAnnBook({
    groupIds: groups.map((g) => g.book.id),
    filterBookId: annFilterBook,
    recentReadBookId: lastRead()?.id ?? null,
    selectedBookId: annExpandedBookId,
  });
  annExpandedBookId = activeBookId;

  const controllers: Array<{ bookId: string; setExpanded: (expanded: boolean) => void }> = [];
  const activateGroup = (bookId: string) => {
    const next = toggleExpandedAnnBook(annExpandedBookId ?? null, bookId);
    annExpandedBookId = next;
    for (const ctrl of controllers) {
      ctrl.setExpanded(ctrl.bookId === next);
    }
  };

  for (const { book, items } of groups) {
    const initiallyExpanded = book.id === activeBookId;
    const card = document.createElement("div");
    card.className = `ann-book${initiallyExpanded ? "" : " collapsed"}`;
    card.dataset.bookId = book.id;

    const head = document.createElement("div");
    head.className = "ann-book-head";
    head.setAttribute("role", "button");
    head.tabIndex = 0;
    head.setAttribute("aria-expanded", String(initiallyExpanded));

    const cover = document.createElement("div");
    cover.className = "ab-cover";
    const coverFallback = document.createElement("span");
    coverFallback.className = "ab-cover-text";
    coverFallback.textContent = book.title.slice(0, 12);
    cover.appendChild(coverFallback);
    void loadCachedCover(book.id).then((url) => {
      if (!url || !cover.isConnected) return;
      const img = document.createElement("img");
      img.alt = "";
      img.src = url;
      cover.replaceChildren(img);
    });

    const meta = document.createElement("div");
    meta.className = "ab-meta";
    const titleRow = document.createElement("div");
    titleRow.className = "ab-title-row";
    const title = document.createElement("span");
    title.className = "ab-title";
    title.textContent = book.title;
    titleRow.appendChild(title);
    if (book.author) {
      const au = document.createElement("span");
      au.className = "ab-author";
      au.textContent = book.author;
      titleRow.appendChild(au);
    }
    const dates = document.createElement("div");
    dates.className = "ab-dates";
    const latestAnn = items.reduce((m, a) => Math.max(m, a.updatedAt ?? a.createdAt ?? 0), 0);
    const latestAt = latestAnn || progressAt(book.id) || book.addedAt;
    dates.textContent = `${items.length} 条批注 · 最近更新 ${fmtTime(latestAt)}`;
    meta.append(titleRow, dates);

    const toggle = document.createElement("span");
    toggle.className = "ab-toggle";
    toggle.setAttribute("aria-hidden", "true");
    toggle.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.4 14.6 12 10l4.6 4.6 1.4-1.4-6-6-6 6z"/></svg>';

    head.append(cover, meta, toggle);
    head.addEventListener("click", () => activateGroup(book.id));
    head.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activateGroup(book.id);
      }
    });

    const body = document.createElement("div");
    body.className = "ab-body";

    let renderedCount = 0;
    const renderedRows: HTMLElement[] = [];
    let colsWrap: HTMLElement | null = null;
    let colEls: HTMLElement[] = [];
    let currentCols = 0;
    let moreWrap: HTMLElement | null = null;
    let io: IntersectionObserver | null = null;
    let ro: ResizeObserver | null = null;

    const disconnectGroupObservers = () => {
      io?.disconnect();
      io = null;
      ro?.disconnect();
      ro = null;
    };

    const appendRowToShortestCol = (row: HTMLElement) => {
      const idx = pickShortestColumn(colEls.map((c) => c.offsetHeight));
      colEls[idx].appendChild(row);
    };

    const rebuildColumns = (colsCount: number) => {
      currentCols = colsCount;
      if (!colsWrap) {
        colsWrap = document.createElement("div");
        colsWrap.className = "ann-masonry-cols";
        body.prepend(colsWrap);
      }
      colsWrap.dataset.cols = String(colsCount);
      colEls = Array.from({ length: colsCount }, () => {
        const col = document.createElement("div");
        col.className = "ann-masonry-col";
        return col;
      });
      colsWrap.replaceChildren(...colEls);
      for (const row of renderedRows) {
        appendRowToShortestCol(row);
      }
    };

    const updateMoreControl = () => {
      const remaining = items.length - renderedCount;
      if (remaining <= 0) {
        io?.disconnect();
        io = null;
        moreWrap?.remove();
        moreWrap = null;
        return;
      }
      if (!moreWrap) {
        moreWrap = document.createElement("div");
        moreWrap.className = "ann-load-more";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ann-more-btn";
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          appendNextBatch();
        });
        moreWrap.appendChild(btn);
        body.appendChild(moreWrap);
      }
      const btn = moreWrap.querySelector<HTMLButtonElement>(".ann-more-btn");
      if (btn) btn.textContent = `加载更多（剩余 ${remaining} 条）`;
      if (!io && typeof IntersectionObserver !== "undefined") {
        io = new IntersectionObserver(
          (entries) => {
            if (entries.some((entry) => entry.isIntersecting)) {
              appendNextBatch();
            }
          },
          { root: annView, rootMargin: "260px 0px" },
        );
        io.observe(moreWrap);
      }
    };

    const appendNextBatch = () => {
      const { batch, nextRendered } = nextAnnBatch(items, renderedCount, ANN_BATCH_SIZE);
      if (!batch.length) {
        updateMoreControl();
        return;
      }
      for (const item of batch) {
        const row = buildAnnRow(book, item);
        renderedRows.push(row);
        appendRowToShortestCol(row);
      }
      renderedCount = nextRendered;
      updateMoreControl();
    };

    const ensureExpandedMounted = () => {
      const wantCols = targetAnnMasonryCols(body);
      if (!colsWrap) {
        rebuildColumns(wantCols);
        appendNextBatch();
      } else if (wantCols !== currentCols) {
        rebuildColumns(wantCols);
        updateMoreControl();
      } else {
        updateMoreControl();
      }
      if (!ro && typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(() => {
          if (card.classList.contains("collapsed") || !colsWrap) return;
          const nextCols = targetAnnMasonryCols(body);
          if (nextCols !== currentCols) rebuildColumns(nextCols);
        });
        ro.observe(body);
      }
    };

    const setExpanded = (expanded: boolean) => {
      card.classList.toggle("collapsed", !expanded);
      head.setAttribute("aria-expanded", String(expanded));
      if (expanded) ensureExpandedMounted();
      else disconnectGroupObservers();
    };

    annCleanupFns.push(disconnectGroupObservers);
    controllers.push({ bookId: book.id, setExpanded });

    card.append(head, body);
    annBulkList.appendChild(card);
    if (initiallyExpanded) ensureExpandedMounted();
  }
}

function showAnnView(): void {
  topline.hidden = false;
  shelfView = "home";
  for (const b of Array.from(document.querySelectorAll<HTMLElement>("#rail .rail-btn"))) b.classList.remove("active");
  $<HTMLElement>("#railNotes").classList.add("active");
  libraryView.hidden = true;
  settingsView.hidden = true;
  insightView.hidden = true;
  annView.hidden = false;
  libActions.hidden = true;
  homeActions.hidden = true;
  filterBar.hidden = true;
  if (libFilterSeg) libFilterSeg.hidden = true;
  viewTitle.hidden = false;
  viewTitle.textContent = "批注";
  void setWindowTitle("TauriView");
  void renderAnnView();
}

const ANN_KIND_LABEL: Record<"all" | "hl" | "note", string> = { all: "全部", hl: "高亮", note: "笔记" };

annBookBtn.addEventListener("click", () => {
  openLibMenu(annBookBtn, [
    { label: "全部", on: annFilterBook === "", run: () => { annFilterBook = ""; void renderAnnView(); } },
    ...annBookChoices.map((b) => ({
      label: b.title,
      on: annFilterBook === b.id,
      run: () => { annFilterBook = b.id; void renderAnnView(); },
    })),
  ]);
});

annKindBtn.addEventListener("click", () => {
  openLibMenu(
    annKindBtn,
    (["all", "hl", "note"] as const).map((k) => ({
      label: ANN_KIND_LABEL[k],
      on: annFilterKind === k,
      run: () => {
        annFilterKind = k;
        annKindLabel.textContent = ANN_KIND_LABEL[k];
        void renderAnnView();
      },
    })),
  );
});
annFavOnly.addEventListener("change", () => {
  annOnlyFav = annFavOnly.checked;
  void renderAnnView();
});
$<HTMLElement>("#railNotes").addEventListener("click", () => showAnnView());

/* ---------------- 视图 / 筛选 切换 ---------------- */

function showShelfView(view: ShelfView): void {
  shelfView = view;
  viewTitle.hidden = false;
  lastListView = "library";
  annView.hidden = true;
  settingsView.hidden = true;
  insightView.hidden = true;
  libraryView.hidden = false;
  for (const b of Array.from(document.querySelectorAll<HTMLElement>("#rail .rail-btn"))) b.classList.remove("active");
  $<HTMLElement>("#railHome").classList.toggle("active", view === "home");
  $<HTMLElement>("#railBooks").classList.toggle("active", view === "books");
  libActions.hidden = view !== "books";
  homeActions.hidden = view !== "home";
  filterBar.hidden = view !== "books";
  if (libFilterSeg) libFilterSeg.hidden = view !== "books";
  if (view !== "books") {
    libSearchWrap.hidden = true;
    libQuery = "";
    libSearchInput.value = "";
    multiMode = false;
    selectedIds.clear();
  }
  renderShelf();
}

function setFilter(f: ShelfFilter): void {
  shelfFilter = f;
  filterLabel.textContent = FILTER_LABEL[f];
  renderShelf();
}

/* ---------------- 视图切换 ---------------- */

function showLibrary(): void {
  flushSession();
  if (isFullscreen()) void exitFullscreen();
  ++readerSession;
  handle?.destroy();
  handle = null;
  setRelocationResolver(null);
  viewer.replaceChildren();
  refreshTocCache();
  currentId = null;
  annClear();
  tocPanel.hidden = true;
  settingsPop.hidden = true;
  closeSearch(true);
  readerView.hidden = true;
  libraryView.hidden = false;
  topline.hidden = false;
  document.body.classList.remove("reading");
  moreMenu.hidden = true;
  lastListView = "library";
  void setWindowTitle("TauriView");
  showShelfView("home");
}

function closeReader(): void {
  flushSession();
  if (isFullscreen()) void exitFullscreen();
  ++readerSession;
  handle?.destroy();
  handle = null;
  setRelocationResolver(null);
  viewer.replaceChildren();
  refreshTocCache();
  currentId = null;
  annClear();
  tocPanel.hidden = true;
  settingsPop.hidden = true;
  moreMenu.hidden = true;
  closeSearch(true);
  backToText.hidden = true;
  footnotePop.hidden = true;
  readerView.hidden = true;
  document.body.classList.remove("reading");
  if (lastListView === "ann") {
    topline.hidden = false;
    annView.hidden = false;
    libraryView.hidden = true;
    void setWindowTitle("TauriView");
    void renderAnnView();
    return;
  }
  libraryView.hidden = false;
  topline.hidden = false;
  void setWindowTitle("TauriView");
  renderShelf();
}

/* ---------------- 打开书 ---------------- */

async function runBackgroundRelocation(bookId: string, editionHash: string | undefined, active: () => boolean): Promise<void> {
  if (!editionHash) return;
  const h = handle as Partial<EpubHandle> | null;
  if (!h || typeof h.relocateAnchor !== "function") return;
  let view;
  try { view = await loadBookSyncView(bookId); } catch { return; }
  if (!active()) return;
  const canonical = view.component.canonicalBookId;
  for (const ann of view.annotations) {
    if (!active()) return;
    if (ann.placements?.[editionHash]) continue;
    try {
      const placement = await h.relocateAnchor(ann.anchor);
      if (!placement || !active()) continue;
      placement.editionFileHash = editionHash;
      await appendPlacementOnly(ann.homeBookId ?? canonical, ann.id, { [editionHash]: placement });
    } catch (error) {
      console.warn("后台重定位批注失败", error);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  for (const bm of (view.bookmarks as any[])) {
    if (!active()) return;
    if (bm.placements?.[editionHash]) continue;
    try {
      const placement = await h.relocateAnchor(bm.anchor);
      if (!placement || !active()) continue;
      placement.editionFileHash = editionHash;
      await appendBookmarkPlacementOnly(bm.homeBookId ?? canonical, bm.id, { [editionHash]: placement });
    } catch (error) {
      console.warn("后台重定位书签失败", error);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (active()) {
    await annLoadFor(bookId).catch(() => {});
  }
}

// 双击卡片会连发两次 openBook（两次读大文件/两次解析），这里做同书去抖
let lastOpenAt = 0;
let lastOpenId = "";

async function openBook(id: string, startCfi?: string, prefetchedBytes?: ArrayBuffer): Promise<void> {
  const now = Date.now();
  if (!startCfi && id === lastOpenId && now - lastOpenAt < 500) return;
  lastOpenAt = now;
  lastOpenId = id;

  const meta = listBooks().find((b) => b.id === id);
  if (!meta) return;
  const foundComponent = findComponentByBookId(id);
  const component = foundComponent && "memberBookIds" in foundComponent ? foundComponent : undefined;
  const allowCrossChapter = Boolean(meta.kind === "epub" && (
    (meta.editions?.length ?? 0) > 1
    || (component?.memberBookIds.length ?? 0) > 1
    || component?.reasons.includes("confirmed-link")
  ));

  const session = ++readerSession;
  const active = () => session === readerSession;
  handle?.destroy();
  handle = null;
  closeReaderSheets();
  closeSearch(true);
  annClear();
  refreshTocCache();
  currentId = id;
  beginSession();

  libraryView.hidden = true;
  annView.hidden = true;
  settingsView.hidden = true;
  insightView.hidden = true;
  topline.hidden = true;
  readerView.hidden = false;
  readerLoading.hidden = false;
  readerLoadingText.textContent = `正在打开《${meta.title}》…`;
  document.body.classList.add("reading");
  void setWindowTitle(meta.title);
  docTitle.textContent = meta.title;
  docTitle.title = meta.title;
  viewer.innerHTML = "";
  // 每次打开使用独立容器，过期的引擎只能修改已移除的容器。
  const mount = document.createElement("div");
  mount.style.cssText = "width:100%;height:100%;min-width:0;min-height:0;";
  viewer.appendChild(mount);
  setProgressBar(0);
  footLeft.textContent = "…";
  footCenter.textContent = "";
  footRight.textContent = "";

  const prog = getProgress(id);
  lastPercent = prog.percent ?? 0;
  const from = startCfi ?? prog.loc;

  try {
    let bytes = prefetchedBytes ?? (await getBytes(meta));
    if (!active()) return;
    if (!bytes && meta.syncable) {
      const driveEngine = getDriveSyncEngine();
      const driveSnap = driveEngine?.getSnapshot();
      if (driveEngine && driveSnap?.auth.connected && driveEngine.getConfig().enabled) {
        readerLoadingText.textContent = `正在从 Google Drive 下载《${meta.title}》…`;
        await driveEngine.requestPriorityDownload(id);
        if (!active()) return;
        const refreshedMeta = listBooks().find((b) => b.id === id) ?? meta;
        bytes = await getBytes(refreshedMeta);
        if (!active()) return;
      }
    }
    if (!bytes) throw new Error("读不到文件；如果它尚未从云端下载或已被移动，请检查云同步连接或重新导入。");
    let opened: EpubHandle | PdfHandle;
    if (meta.kind === "epub") {
      let persistTimer: number | undefined;
      const openedAt = performance.now();
      const saved = await annLoadFor(id);
      if (!active()) return;
      const pageMapSig = await fileSignature(meta);
      if (!active()) return;
      opened = await openEpub(mount, bytes, {
        startCfi: from,
        readingIndex: { bookId: id, signature: pageMapSig },
        highlights: saved,
        editionFileHash: meta.activeEditionHash,
        contentIdentity: meta.content,
        allowCrossChapter,
        onSelect: (selection) => { if (active()) { noteReadingActivity(); annOnSelect(selection); } },
        onHighlightClick: (highlightId) => { if (active()) { noteReadingActivity(); annOnClick(highlightId); } },
        onHighlightHover: (hit) => { if (active()) annOnHover(hit); },
        onDeselect: () => { if (active()) annHideBar(); },
        onSurfaceClick: () => { if (active()) { noteReadingActivity(); closeReaderPopups(); } },
        onActivity: () => { if (active()) noteReadingActivity(); },
        cachedPagination: meta.pagination,
        cachedPageMap: meta.pageMap,
        pageMapSig,
        typography: typo,
        transition: prefs.transition,
        singleColumn: prefs.spread === "single",
        onNavBack: (canBack: boolean) => {
          if (!active()) return;
          backToText.hidden = !canBack;
        },
        onFootnote: ({ text }: { text: string; href: string }) => {
          if (!active()) return;
          footnoteText.textContent = text.length > 800 ? `${text.slice(0, 800)}…` : text;
          footnoteText.scrollTop = 0;
          footnotePop.hidden = false;
        },
        onFirstPaint: () => {
          if (!active()) return;
          readerLoading.hidden = true;
          (window as any).__paintMs = Math.round(performance.now() - openedAt);
        },
        onReady: async ({ title, author }) => {
          if (!active()) return;
          const latest = listBooks().find((b) => b.id === id);
          if (!latest) return;
          const nextTitle = latest.titleEdited ? latest.title : title || meta.title;
          await upsertBook({ ...latest, title: nextTitle, author: author || meta.author });
          if (!active()) return;
          docTitle.textContent = nextTitle;
          docTitle.title = nextTitle;
        },
        onPageMap: (m) => {
          if (!active()) return;
          const latest = listBooks().find((b) => b.id === id);
          if (!latest) return;
          (window as any).__pageMapMs = Math.round(performance.now() - openedAt);
          void upsertBook({ ...latest, pageMap: m });
        },
        onRelocated: ({ cfi, percent, label, globalPage, totalPages, atStart, atEnd }) => {
          if (!active()) return;
          noteReadingActivity();
          prevBtn.disabled = atStart;
          nextBtn.disabled = atEnd;
          footLeft.textContent = totalPages > 0 ? `${globalPage}/${totalPages}` : "—";
          const ch = chapterPath(label);
          const bookTitle = (docTitle.textContent || meta.title || "").trim();
          const shortTitle = bookTitle.replace(/[（(][^（()）]{4,}[）)]$/, "").trim() || bookTitle;
          footCenter.textContent = ch && shortTitle && !ch.includes(shortTitle) ? `${shortTitle} · ${ch}` : (ch || shortTitle);
          footCenter.title = footCenter.textContent;
          footRight.textContent = `${(percent * 100).toFixed(2)}%`;
          setProgressBar(percent);
          lastPercent = percent;
          footnotePop.hidden = true;
          annHideBar();
          void setProgress(id, cfi, percent);
        },
        onPagination: (p) => {
          if (!active()) return;
          refreshTocCache();
          window.clearTimeout(persistTimer);
          persistTimer = window.setTimeout(() => {
            if (!active()) return;
            const latest = listBooks().find((b) => b.id === id);
            if (!latest) return;
            void upsertBook({ ...latest, pagination: p });
          }, 400);
        },
      });
    } else {
      const parsed = prog.loc ? Number(prog.loc) : 1;
      opened = await openPdf(mount, bytes, {
        startPage: Number.isFinite(parsed) ? parsed : 1,
        onRendered: ({ page, pageCount, percent }) => {
          if (!active()) return;
          noteReadingActivity();
          readerLoading.hidden = true;
          prevBtn.disabled = page <= 1;
          nextBtn.disabled = page >= pageCount;
          footLeft.textContent = `${page}/${pageCount}`;
          footCenter.textContent = meta.title;
          footRight.textContent = `${(percent * 100).toFixed(2)}%`;
          setProgressBar(percent);
          lastPercent = percent;
          void setProgress(id, String(page), percent);
        },
      });
    }
    if (!active()) {
      opened.destroy();
      return;
    }
    handle = opened;
    if (meta.kind === "epub") {
      const openedEditionHash = meta.activeEditionHash;
      setRelocationResolver({
        locate: async (bookId, annotationId, editionFileHash) => {
          const h = handle as Partial<EpubHandle> | null;
          if (!h || typeof h.relocateAnchor !== "function") throw new Error("当前阅读器不支持重定位");
          const latestMeta = listBooks().find((b) => b.id === currentId) ?? meta;
          if (editionFileHash && latestMeta.activeEditionHash && editionFileHash !== latestMeta.activeEditionHash) {
            throw new Error("请先打开目标版本再重试重定位。");
          }
          const view = await loadBookSyncView(bookId);
          const ann = view.annotations.find((a) => a.id === annotationId || (a.aliases ?? []).includes(annotationId));
          if (!ann) throw new Error("未找到批注");
          return await h.relocateAnchor(ann.anchor);
        },
      });
      void runBackgroundRelocation(id, openedEditionHash, active).catch(() => {});
    }
    refreshTocCache();
    if (meta.kind === "epub") await persistTocMap();
  } catch (error) {
    if (!active()) return;
    readerLoading.hidden = true;
    hideToast();
    closeReader();
    alert(`打开《${meta.title}》失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

function setProgressBar(ratio: number): void {
  progressFill.style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
}

/* 导入/后台操作的轻提示 */
function showToast(text: string): void {
  toastText.textContent = text;
  toast.hidden = false;
}
function hideToast(): void {
  toast.hidden = true;
}

/* ---------------- 导入 ---------------- */

function detectKind(name: string): "epub" | "pdf" | null {
  const ext = name.toLowerCase().split(".").pop();
  if (ext === "epub") return "epub";
  if (ext === "pdf") return "pdf";
  return null;
}

async function finalizeImportedBook(bookId: string, kind: "epub" | "pdf", fallbackBytes?: ArrayBuffer): Promise<void> {
  let bytes = fallbackBytes;
  if (!bytes) {
    const meta = listBooks().find((b) => b.id === bookId);
    if (meta) {
      try { bytes = await getBytes(meta); } catch { bytes = undefined; }
    }
  }
  if (bytes) {
    try {
      const cover = kind === "epub" ? await extractEpubCover(bytes) : await extractPdfCover(bytes);
      if (cover) await putCover(bookId, cover);
    } catch { /* 没封面就退回占位卡片 */ }
  }
  renderShelf();
  hideToast();
  if (kind === "epub") {
    if (!(currentId === bookId && !readerView.hidden)) await openBook(bookId, undefined, bytes);
  } else if (!(currentId === bookId && !readerView.hidden)) {
    await openBook(bookId);
  }
}

async function handleOrdinaryImport(
  preview: EpubImportPreview,
  opts: { originalPath?: string; sourcePath?: string; mtime?: number } = {},
): Promise<{ canonicalBookId: string } | null> {
  try {
    if (preview.classification === "deleted-component") {
      const comp = preview.component;
      const title = preview.identity.hints?.title || "该书";
      if (!comp || !window.confirm(`《${title}》已从所有设备删除。\n是否恢复整个组件并继续导入？`)) {
        await discardEpubImport(preview).catch(() => {});
        return null;
      }
      await restoreBookEverywhere(comp.canonicalBookId);
    }
    if (preview.classification === "existing-edition" || preview.classification === "existing-book") {
      const result = await commitEpubImport(preview, opts);
      await discardEpubImport(preview).catch(() => {});
      return { canonicalBookId: result.canonicalBookId };
    }
    let joinTarget: StrongHintCandidate | undefined;
    const candidates = preview.strongHintCandidates ?? [];
    if (candidates.length && !preview.digestMatchesDeletedComponent) {
      if (candidates.length === 1) {
        const target = candidates[0];
        const join = window.confirm(
          `可能是《${target.title}》的另一版本（依据：${target.reasons.join("、")}）。\n点“确定”加入目标书；点“取消”可选择作为独立新书导入。`,
        );
        if (join) joinTarget = target;
        else {
          const keepNew = window.confirm("作为独立新书导入吗？\n点“确定”独立导入，点“取消”放弃本次导入。");
          if (!keepNew) {
            await discardEpubImport(preview).catch(() => {});
            return null;
          }
        }
      } else {
        const listText = candidates
          .map((c, i) => `${i + 1}. ${c.title}${c.author ? `（${c.author}）` : ""} [${c.reasons.join("、")}]`)
          .join("\n");
        const choice = window.prompt(
          `可能是以下书籍的另一版本：\n${listText}\n输入序号加入目标书（1-${candidates.length}）；输入 0 作为独立新书；留空取消导入。`,
          "1",
        );
        if (choice === null || choice.trim() === "") {
          await discardEpubImport(preview).catch(() => {});
          return null;
        }
        const idx = Number(choice.trim());
        if (Number.isInteger(idx) && idx >= 1 && idx <= candidates.length) {
          joinTarget = candidates[idx - 1];
        } else if (idx !== 0) {
          await discardEpubImport(preview).catch(() => {});
          return null;
        }
      }
    }
    const result = await commitEpubImport(preview, opts);
    await discardEpubImport(preview).catch(() => {});
    if (joinTarget && result.canonicalBookId !== joinTarget.canonicalBookId) {
      try {
        await confirmSameWork(result.canonicalBookId, joinTarget.canonicalBookId, "hint-prompt");
      } catch (error) {
        alert(`确认同书失败：${error instanceof Error ? error.message : String(error)}`);
      }
      const comp = findComponentByBookId(result.canonicalBookId);
      const canonical = comp && "canonicalBookId" in comp ? comp.canonicalBookId : result.canonicalBookId;
      return { canonicalBookId: canonical };
    }
    return { canonicalBookId: result.canonicalBookId };
  } catch (error) {
    await discardEpubImport(preview).catch(() => {});
    throw error;
  }
}

async function importBytes(name: string, bytes: ArrayBuffer, originalPath?: string): Promise<void> {
  const kind = detectKind(name);
  if (!kind) {
    alert(`不支持的文件类型：${name}（目前只吃 .epub / .pdf）`);
    return;
  }
  const title = name.replace(/\.(epub|pdf)$/i, "");
  showToast(`正在导入《${title}》…`);
  try {
    if (kind === "pdf") {
      const meta = await importLegacyLocalBook({ kind: "pdf", title, author: "", bytes, originalPath });
      await finalizeImportedBook(meta.id, "pdf", bytes);
      return;
    }
    const preview = await previewEpubImportFromBytes(name, bytes);
    const result = await handleOrdinaryImport(preview, { originalPath });
    if (result) await finalizeImportedBook(result.canonicalBookId, "epub", bytes);
    else { hideToast(); renderShelf(); }
  } catch (error) {
    hideToast();
    renderShelf();
    alert(`导入失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

async function pickNative(): Promise<void> {
  const dialog: any = await import("@tauri-apps/plugin-dialog");
  const picked = await dialog.open({
    multiple: true,
    title: "选择 EPUB 或 PDF",
    filters: [{ name: "电子书", extensions: ["epub", "pdf"] }],
  });
  const paths: string[] = Array.isArray(picked) ? picked : picked ? [picked] : [];
  for (const p of paths) await enqueueImport(p);
}

/** 书库里已经导入过这个源文件的那本书（没有则 undefined） */
function findBySource(src: string): BookMeta | undefined {
  const key = platform.sourceKey(src);
  return listBooks().find((b) => b.sourcePath && platform.sourceKey(b.sourcePath) === key);
}

/**
 * 导入串行队列：双击同一本书会连发两次导入，
 * 并行的两个 import 在落盘前都查不到对方，就会各复制一份。
 */
let importQueue: Promise<void> = Promise.resolve();
function enqueueImport(src: string): Promise<void> {
  const run = importQueue.then(() => importNativePath(src));
  importQueue = run.catch(() => {});
  return run;
}

/**
 * Tauri 导入：v2 走 StoragePort 的 Rust inspect/install 指纹命令（或浏览器 fallback）。
 * 普通导入一律独立评估身份：已删组件只提示恢复、同 fileHash/bookId 活跃复用、
 * 仅指纹不同才新书评估并按强提示确认。
 */
async function importNativePath(src: string): Promise<void> {
  const known = findBySource(src);
  if (known) {
    hideToast();
    renderShelf();
    if (!(currentId === known.id && !readerView.hidden)) await openBook(known.id);
    return;
  }

  const name = src.split(/[\\/]/).pop() || "book.epub";
  const kind = detectKind(name);
  if (!kind) {
    alert(`不支持的文件类型：${name}（目前只吃 .epub / .pdf）`);
    return;
  }
  const title = name.replace(/\.(epub|pdf)$/i, "");
  showToast(`正在导入《${title}》…`);
  try {
    if (kind === "pdf") {
      const meta = await importLegacyLocalBook({ kind: "pdf", title, author: "", sourcePath: src, originalPath: src });
      await finalizeImportedBook(meta.id, "pdf");
      return;
    }
    const preview = await previewEpubImportFromPath(src);
    const result = await handleOrdinaryImport(preview, { originalPath: src, sourcePath: src });
    if (result) await finalizeImportedBook(result.canonicalBookId, "epub");
    else { hideToast(); renderShelf(); }
  } catch (error) {
    hideToast();
    renderShelf();
    alert(`导入失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

/* ---------------- 同书链接 / 另一版本 / 组件删除入口 ---------------- */

async function chooseEpubSourceForAdd(): Promise<{ src?: string; name?: string; bytes?: ArrayBuffer } | null> {
  if (isTauri) {
    const dialog: any = await import("@tauri-apps/plugin-dialog");
    const picked = await dialog.open({
      multiple: false,
      title: "选择 EPUB 文件",
      filters: [{ name: "EPUB", extensions: ["epub"] }],
    });
    if (!picked) return null;
    const src = Array.isArray(picked) ? picked[0] : picked;
    return src ? { src, name: String(src).split(/[\\/]/).pop() } : null;
  }
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".epub";
  const file = await new Promise<File | null>((resolve) => {
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.click();
  });
  if (!file) return null;
  return { name: file.name, bytes: await file.arrayBuffer() };
}

async function addAsAnotherVersion(
  targetBookId: string,
  source?: { src?: string; name?: string; bytes?: ArrayBuffer },
): Promise<void> {
  const targetResolved = findComponentByBookId(targetBookId);
  const targetComp = targetResolved && "memberBookIds" in targetResolved ? targetResolved : undefined;
  if (!targetComp) { alert("未找到目标书籍。"); return; }
  if (targetComp.deleted) { alert("已从所有设备删除的组件需先恢复，才能添加另一版本。"); return; }
  const targetCanonical = targetComp.canonicalBookId;
  const all = listBooks();
  const targetMeta = all.find((b) => b.id === targetBookId)
    ?? all.find((b) => targetComp.memberBookIds.includes(b.id))
    ?? all.find((b) => b.id === targetCanonical);
  const targetTitle = targetMeta?.title ?? "目标书";
  try {
    const chosen = source ?? await chooseEpubSourceForAdd();
    if (!chosen) return;
    showToast(`正在检查《${chosen.name ?? "所选文件"}》…`);
    const preview = chosen.bytes && chosen.name
      ? await previewEpubImportFromBytes(chosen.name, chosen.bytes)
      : await previewEpubImportFromPath(chosen.src!);
    if (preview.classification === "deleted-component") {
      alert("该文件属于已从所有设备删除的组件，请先恢复整个组件后再导入。");
      await discardEpubImport(preview).catch(() => {});
      hideToast();
      return;
    }
    const opts = chosen.src ? { originalPath: chosen.src, sourcePath: chosen.src } : { sourcePath: preview.sourcePath };
    if (preview.classification === "existing-edition" || preview.classification === "existing-book") {
      const res = await commitEpubImport(preview, opts);
      await discardEpubImport(preview).catch(() => {});
      const currentComp = findComponentByBookId(res.canonicalBookId);
      const already = currentComp && "memberBookIds" in currentComp && currentComp.memberBookIds.includes(targetCanonical);
      if (!already) {
        if (window.confirm(`《${targetTitle}》与所选文件已是不同的书，是否将其视为同一本书？`)) {
          await confirmSameWork(res.canonicalBookId, targetCanonical, "explicit-add-edition");
        }
      }
      renderShelf();
      hideToast();
      return;
    }
    const fileLabel = preview.identity.hints?.title || chosen.name || "所选文件";
    if (!window.confirm(`将文件《${fileLabel}》添加为《${targetTitle}》的另一版本？`)) {
      await discardEpubImport(preview).catch(() => {});
      hideToast();
      return;
    }
    const res = await commitEpubImport(preview, opts);
    await discardEpubImport(preview).catch(() => {});
    await confirmSameWork(res.canonicalBookId, targetCanonical, "explicit-add-edition");
    renderShelf();
    hideToast();
  } catch (error) {
    hideToast();
    renderShelf();
    alert(`添加版本失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

async function pickAndConfirmSameWork(bookId: string): Promise<void> {
  const resolved = findComponentByBookId(bookId);
  const comp = resolved && "memberBookIds" in resolved ? resolved : undefined;
  if (!comp) { alert("未找到书籍。"); return; }
  if (comp.deleted) { alert("已从所有设备删除的组件需先恢复，才能与其它书合并。"); return; }
  const self = new Set(comp.memberBookIds);
  const selfMeta = listBooks().find((b) => b.id === bookId) ?? listBooks().find((b) => self.has(b.id));
  const candidates = listBooks().filter((b) => {
    if (self.has(b.id)) return false;
    const other = findComponentByBookId(b.id);
    return !(other && "deleted" in other && other.deleted);
  });
  if (!candidates.length) { alert("没有其他可合并的书籍。"); return; }
  for (const cand of candidates) {
    if (!window.confirm(`将《${cand.title}》与《${selfMeta?.title ?? "本书"}》视为同一本书吗？`)) continue;
    try {
      await confirmSameWork(bookId, cand.id, "explicit-add-edition");
      renderShelf();
      void runBackgroundRelocation(bookId, selfMeta?.activeEditionHash, () => true);
    } catch (error) {
      alert(`合并失败：${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }
}

async function unlinkComponentLinks(bookId: string): Promise<void> {
  const resolved = findComponentByBookId(bookId);
  const comp = resolved && "memberBookIds" in resolved ? resolved : undefined;
  if (!comp) return;
  if (comp.deleted) { alert("已从所有设备删除的组件需先恢复，才能取消同书合并。"); return; }
  const links = listWorkLinks(bookId);
  if (!links.length) { alert("当前组件没有可撤销的同书链接。"); return; }
  if (!window.confirm(`取消该组件的 ${links.length} 条“同一本”链接？`)) return;
  for (const link of links) {
    try { await unlinkSameWork(link.bookIdA, link.bookIdB); }
    catch (error) { alert(`取消合并失败：${error instanceof Error ? error.message : String(error)}`); return; }
  }
  renderShelf();
}

function openCardContextMenu(book: BookMeta, anchorEl: HTMLElement, point?: { x: number; y: number }): void {
  const items = [
    {
      label: isCloudBook(book) ? "下载到本机并阅读" : "打开阅读",
      on: false,
      run: () => { void openBook(book.id); },
    },
    {
      label: "编辑书名…",
      on: false,
      run: () => { openRename(book.id); },
    },
    {
      label: book.fav ? "取消收藏" : "收藏",
      on: false,
      run: () => {
        void setFavorite(book.id, !book.fav).then(() => renderShelf()).catch((err) => alert(String(err)));
      },
    },
    {
      label: "与其他书视为同一本…",
      on: false,
      separatorBefore: true,
      run: () => { void pickAndConfirmSameWork(book.id); },
    },
    {
      label: "取消视为同一本",
      on: false,
      run: () => { void unlinkComponentLinks(book.id); },
    },
    {
      label: "移除本机副本",
      on: false,
      separatorBefore: true,
      run: () => {
        if (prefs.confirmRemove && !window.confirm(`从本机移除《${book.title}》？本机副本会被删除。`)) return;
        void (async () => {
          if (currentId === book.id) closeReader();
          await removeLocalBook(book.id);
          revokeCover(book.id);
          selectedIds.delete(book.id);
          renderShelf();
        })();
      },
    },
    {
      label: "从所有设备删除（保留批注）",
      on: false,
      danger: true,
      run: () => {
        if (!window.confirm(`从所有设备删除《${book.title}》？\n所有设备都会隐藏这本书，批注与进度默认保留。`)) return;
        void (async () => {
          try {
            const resolved = findComponentByBookId(book.id);
            const comp = resolved && "memberBookIds" in resolved ? resolved : undefined;
            if (comp && currentId && comp.memberBookIds.includes(currentId)) closeReader();
            await deleteBookEverywhere(book.id);
            for (const id of comp?.memberBookIds ?? [book.id]) revokeCover(id);
            selectedIds.delete(book.id);
            renderShelf();
          } catch (error) {
            alert(`删除失败：${error instanceof Error ? error.message : String(error)}`);
          }
        })();
      },
    },
  ];
  openLibMenu(anchorEl, items, point ? { point } : undefined);
}

filePicker.addEventListener("change", async () => {
  const file = filePicker.files?.[0];
  if (!file) return;
  await importBytes(file.name, await file.arrayBuffer());
  filePicker.value = "";
});

$("#openFile").addEventListener("click", () => {
  if (isTauri) void pickNative();
  else filePicker.click();
});
$("#railStats").addEventListener("click", () => showInsightView());
moreBooks.addEventListener("click", () => showShelfView("books"));

/* ---------------- 全部图书：接线 ---------------- */

$<HTMLElement>("#railHome").addEventListener("click", () => showShelfView("home"));
$<HTMLElement>("#railBooks").addEventListener("click", () => {
  shelfFilter = "all";
  filterLabel.textContent = FILTER_LABEL.all;
  showShelfView("books");
});
$<HTMLElement>("#railAbout").addEventListener("click", () => showSettings("about"));
document.getElementById("railSyncPill")?.addEventListener("click", () => showSettings("sync"));

for (const btn of Array.from(document.querySelectorAll<HTMLElement>("#rail [data-smart-filter]"))) {
  btn.addEventListener("click", () => {
    const target = (btn.dataset.smartFilter ?? "all") as ShelfFilter;
    shelfFilter = target;
    filterLabel.textContent = FILTER_LABEL[target] ?? FILTER_LABEL.all;
    showShelfView("books");
    for (const b of Array.from(document.querySelectorAll<HTMLElement>("#rail .rail-btn"))) b.classList.remove("active");
    btn.classList.add("active");
  });
}

if (libFilterSeg) {
  for (const btn of Array.from(libFilterSeg.querySelectorAll<HTMLElement>("[data-filter]"))) {
    btn.addEventListener("click", () => {
      const target = (btn.dataset.filter ?? "all") as ShelfFilter;
      setFilter(target);
    });
  }
}

filterBtn.addEventListener("click", () => {
  openLibMenu(
    filterBtn,
    (Object.keys(FILTER_LABEL) as ShelfFilter[]).map((k) => ({
      label: FILTER_LABEL[k],
      on: shelfFilter === k,
      run: () => setFilter(k),
    })),
  );
});

$<HTMLElement>("#libSearchBtn").addEventListener("click", () => {
  libSearchWrap.hidden = !libSearchWrap.hidden;
  if (libSearchWrap.hidden) {
    libQuery = "";
    libSearchInput.value = "";
    renderShelf();
  } else {
    libSearchInput.focus();
  }
});

libSearchInput.addEventListener("input", () => {
  libQuery = libSearchInput.value;
  renderShelf();
});

$<HTMLElement>("#libSearchClear").addEventListener("click", () => {
  libQuery = "";
  libSearchInput.value = "";
  libSearchInput.focus();
  renderShelf();
});

$<HTMLElement>("#libGroupBtn").addEventListener("click", (e) => {
  const btn = e.currentTarget as HTMLElement;
  openLibMenu(
    btn,
    (Object.keys(GROUP_LABEL) as GroupMode[]).map((k) => ({
      label: GROUP_LABEL[k],
      on: groupMode === k,
      run: () => {
        groupMode = k;
        renderShelf();
      },
    })),
  );
});

$<HTMLElement>("#libSortBtn").addEventListener("click", (e) => {
  const btn = e.currentTarget as HTMLElement;
  openLibMenu(
    btn,
    (Object.keys(SORT_LABEL) as SortMode[]).map((k) => ({
      label: SORT_LABEL[k],
      on: sortMode === k,
      run: () => {
        sortMode = k;
        renderShelf();
      },
    })),
  );
});

$<HTMLElement>("#libAddBtn").addEventListener("click", () => $<HTMLElement>("#openFile").click());

$<HTMLElement>("#libMultiBtn").addEventListener("click", () => {
  multiMode = !multiMode;
  if (!multiMode) selectedIds.clear();
  renderShelf();
});

$<HTMLElement>("#multiDone").addEventListener("click", () => {
  multiMode = false;
  selectedIds.clear();
  renderShelf();
});

$<HTMLElement>("#multiAll").addEventListener("click", () => {
  const ids = filterBooks().map((b) => b.id);
  const allOn = ids.length > 0 && ids.every((id) => selectedIds.has(id));
  for (const id of ids) {
    if (allOn) selectedIds.delete(id);
    else selectedIds.add(id);
  }
  renderShelf();
});

$<HTMLElement>("#multiFav").addEventListener("click", () => void batchFavorite(true));
$<HTMLElement>("#multiFavOff").addEventListener("click", () => void batchFavorite(false));
$<HTMLElement>("#multiGroup").addEventListener("click", () => void batchGroup());
$<HTMLElement>("#multiRemove").addEventListener("click", () => void batchRemove());

async function batchFavorite(fav: boolean): Promise<void> {
  for (const id of [...selectedIds]) await setFavorite(id, fav);
  renderShelf();
}

async function batchGroup(): Promise<void> {
  if (!selectedIds.size) return;
  const name = window.prompt("分组名（留空 = 移出分组）", "");
  if (name === null) return;
  const folder = name.trim();
  for (const id of [...selectedIds]) {
    const meta = listBooks().find((b) => b.id === id);
    if (meta) await upsertBook({ ...meta, folder: folder || undefined });
  }
  renderShelf();
}

async function batchRemove(): Promise<void> {
  if (!selectedIds.size) return;
  if (!window.confirm(`从书架移除选中的 ${selectedIds.size} 本？只删本机副本，原文件不动。`)) return;
  for (const id of [...selectedIds]) {
    await removeBook(id);
    revokeCover(id);
  }
  selectedIds.clear();
  renderShelf();
}

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (isLibMenuOpen()) {
    closeLibMenu();
    return;
  }
  if (multiMode) {
    multiMode = false;
    selectedIds.clear();
    renderShelf();
  }
});

/* ---------------- 翻页 ---------------- */

prevBtn.addEventListener("click", () => handle?.prev());
nextBtn.addEventListener("click", () => handle?.next());
backBtn.addEventListener("click", closeReader);

backToText.addEventListener("click", (e) => {
  e.stopPropagation();
  if (!handle) return;
  handle.goBack?.();
  backToText.hidden = !handle.canGoBack?.();
});

$<HTMLElement>("#footnoteClose").addEventListener("click", (e) => {
  e.stopPropagation();
  footnotePop.hidden = true;
});
for (const btn of [nextBtn, prevBtn]) {
  btn.addEventListener("click", () => { footnotePop.hidden = true; });
}

window.addEventListener("keydown", (e) => {
  if (readerView.hidden) return;
  const tag = (e.target as HTMLElement)?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA") return;
  if (e.key === "Escape") {
    if (isFullscreen()) {
      void exitFullscreen();
      return;
    }
    closeReader();
    return;
  }
  if (!handle || tag === "SELECT" || (tag === "BUTTON" && e.key === " ")) return;
  if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") {
    e.preventDefault();
    handle.next();
  } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
    e.preventDefault();
    handle.prev();
  }
});

function annPanelVisible(): boolean {
  return !$<HTMLElement>("#annPanel").hidden;
}

/** 互斥收起阅读页其他侧卡 / 菜单，避免多个浮层叠在一起 */
function closeReaderSheets(except?: HTMLElement): void {
  if (except !== tocPanel) tocPanel.hidden = true;
  if (except !== settingsPop) settingsPop.hidden = true;
  if (except !== moreMenu) moreMenu.hidden = true;
  if (except !== searchPanel) closeSearch();
  if (except !== $<HTMLElement>("#annPanel")) annClosePanel();
}

/** 点击正文空白处（包括 EPUB iframe 内）或按 Esc 时自动收起所有阅读浮层 */
function closeReaderPopups(): void {
  tocPanel.hidden = true;
  settingsPop.hidden = true;
  moreMenu.hidden = true;
  closeSearch();
  footnotePop.hidden = true;
  closeListeningMenu();
  annDismissPopups();
}

document.addEventListener("mousedown", (e) => {
  const t = e.target as Node | null;
  if (!t) return;
  if (!searchPanel.hidden && !searchPanel.contains(t) && !(t instanceof Element && t.closest("#searchBtn"))) {
    closeSearch();
  }
  if (!footnotePop.hidden && !footnotePop.contains(t)) {
    footnotePop.hidden = true;
  }
  if (!moreMenu.hidden && !moreMenu.contains(t) && !(t instanceof Element && t.closest("#moreBtn"))) {
    moreMenu.hidden = true;
  }
});

// 阅读态按 Esc 优先逐层收起打开的浮层/菜单，全部收起后再退回书架
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape") return;
    if (!renameWrap.hidden) {
      closeRename();
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (readerView.hidden) return;
    const closers: Array<[HTMLElement, () => void]> = [
      [moreMenu, () => { moreMenu.hidden = true; }],
      [settingsPop, () => { settingsPop.hidden = true; }],
      [tocPanel, () => { tocPanel.hidden = true; }],
      [searchPanel, () => { closeSearch(); }],
      [footnotePop, () => { footnotePop.hidden = true; }],
    ];
    for (const [el, close] of closers) {
      if (!el.hidden) {
        close();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }
  },
  true,
);

/** 同步阅读浮层打开状态与顶栏按钮激活态：打开时让正文 iframe 透传点击，保证 WKWebView 点正文即可关闭侧栏/浮层 */
function watchReaderSheets(): void {
  const annPanelEl = document.getElementById("annPanel");
  const listenPlayerEl = document.getElementById("listenPlayer");
  const listenPillEl = document.getElementById("listenPill");
  const sheets = [
    tocPanel,
    annPanelEl,
    settingsPop,
    searchPanel,
    moreMenu,
    footnotePop,
  ].filter((el): el is HTMLElement => Boolean(el));
  const setBtnState = (id: string, active: boolean) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-expanded", String(active));
  };
  const sync = () => {
    const open = sheets.some((el) => !el.hidden);
    readerView.classList.toggle("reader-sheet-open", open);
    const annOpenNow = Boolean(annPanelEl && !annPanelEl.hidden);
    const annIsBm = annOpenNow && annPanelEl?.dataset.scope === "bm";
    setBtnState("tocBtn", !tocPanel.hidden);
    setBtnState("bmBtn", annIsBm);
    setBtnState("annBtn", annOpenNow && !annIsBm);
    setBtnState("searchBtn", !searchPanel.hidden);
    setBtnState("readerSettings", !settingsPop.hidden);
    setBtnState("moreBtn", !moreMenu.hidden);
    setBtnState("listenBtn", Boolean((listenPlayerEl && !listenPlayerEl.hidden) || (listenPillEl && !listenPillEl.hidden)));
  };
  sync();
  const observer = new MutationObserver(sync);
  for (const el of sheets) {
    observer.observe(el, { attributes: true, attributeFilter: ["hidden", "data-scope"] });
  }
  for (const el of [listenPlayerEl, listenPillEl]) {
    if (el) observer.observe(el, { attributes: true, attributeFilter: ["hidden"] });
  }
  // 顶栏空白区域带 data-tauri-drag-region 时 Tauri 会在冒泡阶段拦截 mousedown；在捕获阶段先关闭浮层。
  document.getElementById("readerBar")?.addEventListener("mousedown", (e) => {
    if (!readerView.classList.contains("reader-sheet-open")) return;
    const t = e.target;
    if (t instanceof Element && t.closest("button, input, select, a, [role='button']")) return;
    closeReaderSheets();
    footnotePop.hidden = true;
  }, true);
}

/* ---------------- 更多菜单 / 编辑书名 ---------------- */

function toggleMore(): void {
  const next = moreMenu.hidden;
  if (next) {
    closeReaderSheets(moreMenu);
    $("#readerShortcuts").hidden = true;
    moreMenu.querySelector('[data-act="shortcuts"]')?.setAttribute("aria-expanded", "false");
  }
  moreMenu.hidden = !next;
  if (!moreMenu.hidden) moreMenu.focus?.({ preventScroll: true });
}

$<HTMLElement>("#moreBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  toggleMore();
});

const renameWrap = $<HTMLElement>("#renameWrap");
const renameInput = $<HTMLInputElement>("#renameInput");
let renameTargetId: string | null = null;

function openRename(targetId?: string): void {
  const id = targetId ?? currentId;
  const meta = listBooks().find((b) => b.id === id);
  if (!meta) return;
  renameTargetId = meta.id;
  renameInput.value = meta.title;
  renameWrap.hidden = false;
  renameInput.focus();
  renameInput.select();
}

function closeRename(): void {
  renameWrap.hidden = true;
  renameTargetId = null;
}

async function applyRename(title: string, edited: boolean): Promise<void> {
  const id = renameTargetId ?? currentId;
  const meta = listBooks().find((b) => b.id === id);
  if (!meta) return;
  const original = meta.originalTitle ?? meta.title;
  await upsertBook({ ...meta, title, titleEdited: edited, originalTitle: original });
  if (currentId === meta.id) {
    docTitle.textContent = title;
    docTitle.title = title;
    void setWindowTitle(title);
  }
  closeRename();
  renderShelf();
}

$<HTMLElement>("#renameCancel").addEventListener("click", () => closeRename());
$<HTMLElement>("#renameSave").addEventListener("click", () => {
  const value = renameInput.value.trim();
  if (!value) { renameInput.focus(); return; }
  void applyRename(value, true);
});
$<HTMLElement>("#renameReset").addEventListener("click", () => {
  const id = renameTargetId ?? currentId;
  const meta = listBooks().find((b) => b.id === id);
  if (!meta) return;
  const original = meta.originalTitle ?? meta.title;
  void applyRename(original, false);
});
renameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); $<HTMLElement>("#renameSave").click(); }
  else if (e.key === "Escape") { e.preventDefault(); closeRename(); }
});
renameWrap.addEventListener("mousedown", (e) => {
  if (e.target === renameWrap) closeRename();
});

moreMenu.addEventListener("click", (e) => {
  e.stopPropagation();
  const btn = (e.target as HTMLElement).closest("button");
  const act = btn?.dataset.act;
  if (!act) return;
  if (act === "shortcuts") {
    const shortcuts = $("#readerShortcuts");
    shortcuts.hidden = !shortcuts.hidden;
    btn.setAttribute("aria-expanded", String(!shortcuts.hidden));
    return;
  }
  moreMenu.hidden = true;
  if (act === "rename") {
    openRename();
  } else if (act === "export") {
    if (!currentId || !listBooks().some((book) => book.id === currentId)) return;
    annFilterBook = currentId;
    annOnlyFav = annFavOnly.checked = false;
    annFilterKind = "all";
    annKindLabel.textContent = ANN_KIND_LABEL.all;
    closeReader();
    showAnnView();
    annExport.click();
  } else if (act === "fullscreen") {
    void toggleFullscreen();
  }
});

/* ---------------- 启动 ---------------- */

/** 「下载」= 本机 edition 文件还在；文件被外部删掉时这里会标 false */
async function refreshAvailability(): Promise<void> {
  try { await refreshStorageAvailability(); } catch { /* 存储未就绪时保留旧状态 */ }
  for (const b of listBooks()) {
    if (b.syncable) {
      fileOk.set(b.id, Boolean((b.editions ?? []).some((e) => e.availability === "local")));
    } else if (b.filePath && isTauri) {
      try {
        const fs: any = await import("@tauri-apps/plugin-fs");
        fileOk.set(b.id, await fs.exists(b.filePath));
      } catch {
        fileOk.set(b.id, false);
      }
    } else {
      fileOk.set(b.id, true);
    }
  }
}

let migrationOverlayTimer: number | undefined;

function migrationPhaseLabel(info: MigrationProgress): string {
  switch (info.phase) {
    case "recover":
      return info.done >= info.total && info.total > 0 ? "已完成恢复，正在载入书库…" : "正在从中断中恢复书库…";
    case "backup":
      return info.total > 0
        ? `正在检查并备份旧书库（${Math.min(info.done, info.total)} / ${info.total}）`
        : "正在检查并备份旧书库…";
    case "upgrade":
      return info.total > 0
        ? `正在升级书库与计算书籍指纹（${Math.min(info.done, info.total)} / ${info.total}）`
        : "正在升级书库与计算书籍指纹…";
    case "commit":
      return "正在写入新格式书库…";
    case "rollback":
      return info.done >= info.total && info.total > 0
        ? "已安全回滚到原书库，正在报告问题…"
        : "迁移遇到问题，正在安全回滚到原书库…";
    default:
      return "正在准备书库…";
  }
}

function updateMigrationProgress(info: MigrationProgress): void {
  if (!migrationOverlay) return;
  if (migrationOverlayTimer !== undefined) {
    clearTimeout(migrationOverlayTimer);
    migrationOverlayTimer = undefined;
  }
  migrationOverlay.classList.remove("is-leaving");
  migrationOverlay.hidden = false;
  if (migrationTitle) {
    migrationTitle.textContent = info.phase === "recover"
      ? "正在恢复书库…"
      : info.phase === "rollback"
        ? "正在安全回滚书库…"
        : "正在升级书库…";
  }
  if (migrationPhase) migrationPhase.textContent = migrationPhaseLabel(info);
  const determinate = info.total > 0
    && (info.phase === "upgrade" || info.phase === "backup" || info.phase === "commit");
  if (migrationBar) {
    migrationBar.classList.toggle("is-indeterminate", !determinate);
    if (determinate) {
      const percent = Math.max(0, Math.min(100, Math.round((info.done / info.total) * 100)));
      migrationBar.setAttribute("aria-valuenow", String(percent));
      if (migrationBarFill) migrationBarFill.style.width = `${percent}%`;
    } else {
      migrationBar.removeAttribute("aria-valuenow");
      if (migrationBarFill) migrationBarFill.style.width = "";
    }
  }
}

function hideMigrationOverlay(immediate = false): void {
  if (!migrationOverlay || migrationOverlay.hidden) return;
  if (migrationOverlayTimer !== undefined) {
    clearTimeout(migrationOverlayTimer);
    migrationOverlayTimer = undefined;
  }
  if (immediate) {
    migrationOverlay.hidden = true;
    migrationOverlay.classList.remove("is-leaving");
    return;
  }
  migrationOverlay.classList.add("is-leaving");
  migrationOverlayTimer = window.setTimeout(() => {
    migrationOverlayTimer = undefined;
    migrationOverlay.hidden = true;
    migrationOverlay.classList.remove("is-leaving");
  }, 260);
}

async function boot(): Promise<void> {
  // 提前同步纸色浮层变量，迁移遮罩在首帧就使用当前主题配色
  applyChrome();
  const prepareBeforeCloseOrRestart = async (): Promise<void> => {
    await stopListening().catch(() => {});
    flushActiveSession();
    await flushStorage();
    await flushDriveSyncBeforeClose();
  };
  initWindowChrome({ onBeforeClose: prepareBeforeCloseOrRestart });
  watchReaderSheets();
  initTocUI({
    bookId: () => currentId,
    handle: () => handle as Partial<EpubHandle> | null,
    onOpen: () => closeReaderSheets(tocPanel),
  });
  initSearchUI({
    handle: () => handle as Partial<EpubHandle> | null,
    onOpen: () => closeReaderSheets(searchPanel),
  });
  initSettingsUI({
    handle: () => handle as Partial<EpubHandle> | null,
    onPopoverOpen: () => closeReaderSheets(settingsPop),
    onGoalChange: () => renderGoal(),
    prepareBeforeRestart: prepareBeforeCloseOrRestart,
  });

  let migrationProgressShown = false;
  try {
    await initStorage({
      onProgress: (info) => {
        migrationProgressShown = true;
        updateMigrationProgress(info);
      },
    });
  } catch (error) {
    hideMigrationOverlay(true);
    throw error;
  }
  await initStats();
  await refreshAvailability();
  applyPrefsToChrome();
  renderShelf();
  if (prefs.startView === "books") showShelfView("books");
  if (migrationProgressShown) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    hideMigrationOverlay();
  }
  void backfillCovers();
  syncSettings();
  applyChrome();
  initAnnotationUI({
    listenFrom: (cfi) => { void listenFrom(cfi); },
    openDictionarySettings: () => { closeReader(); showSettings("dictionary"); },
    openAiSettings: () => { closeReader(); showSettings("ai"); },
    onPanelOpen: () => closeReaderSheets($<HTMLElement>("#annPanel")),
    bookId: () => currentId,
    handle: annHandle,
    percent: () => lastPercent,
    chapterPath: (label) => chapterPath(label),
    editionFileHash: () => listBooks().find((b) => b.id === currentId)?.activeEditionHash
      ?? listBooks().find((b) => b.id === currentId)?.editions?.[0]?.fileHash
      ?? null,
  });
  initListeningUI({
    current: () => {
      const book = listBooks().find((b) => b.id === currentId);
      return book && handle ? { book, reader: handle as EpubHandle } : null;
    },
    getBytes,
    settings: () => { closeReader(); showSettings("listening"); },
  });
  $<HTMLElement>("#annBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    if (annPanelVisible() && annCurrentFilter() !== "bm") {
      $<HTMLElement>("#annPanel").hidden = true;
    } else {
      annOpen("all");
    }
  });
  $<HTMLElement>("#bmBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    if (annPanelVisible() && annCurrentFilter() === "bm") {
      $<HTMLElement>("#annPanel").hidden = true;
    } else {
      annOpen("bm");
    }
  });
  continueHero.addEventListener("click", () => {
    const recent = lastRead();
    if (recent) void openBook(recent.id);
  });
  const resetDeviceBtn = document.getElementById("setResetDevice") as HTMLButtonElement | null;
  const deviceIdLabel = document.getElementById("setDeviceIdValue");
  const syncDeviceLabel = () => {
    if (deviceIdLabel) deviceIdLabel.textContent = `当前设备标识：${getDeviceId() ?? "未初始化"}`;
  };
  syncDeviceLabel();
  resetDeviceBtn?.addEventListener("click", () => {
    void (async () => {
      if (!window.confirm("重置设备标识？\n旧设备的分片与统计会保留并继续合并，之后本机写入使用新设备标识。")) return;
      const id = await resetDeviceId();
      await initStats();
      await refreshAvailability();
      renderShelf();
      syncDeviceLabel();
      alert(`设备标识已重置：${id}`);
    })().catch((error) => alert(`重置失败：${error instanceof Error ? error.message : String(error)}`));
  });
  (window as any).__tauriview = {
    importBytes, openBook, listBooks, showLibrary, measureEpubPages, getBookComponents,
    loadBookSyncView, removeLocalBook, restoreLocalBook, deleteBookEverywhere,
    restoreBookEverywhere, confirmSameWork, unlinkSameWork, resetDeviceId, getDeviceId,
    addAsAnotherVersion, flushStorage, getDriveSyncEngine,
  };

  // 首屏渲染后延迟 1.5s 初始化 Google Drive 同步，避免阻塞冷启动
  setTimeout(() => {
    void initDriveSync({
      onRemoteDataMaterialized: async () => {
        await initStats().catch(() => {});
        await refreshAvailability().catch(() => {});
        renderShelf();
        renderGoal();
        refreshInsightIfVisible();
        void backfillCovers();
        if (currentId) void annLoadFor(currentId).catch(() => {});
      },
    }).then((engine) => {
      if (!engine) return;
      let shelfRefreshTimer: number | undefined;
      engine.subscribeStatus((snap) => {
        latestSyncSnap = snap;
        updateSidebarSyncPill(snap);
        if (!libraryView.hidden) {
          window.clearTimeout(shelfRefreshTimer);
          shelfRefreshTimer = window.setTimeout(() => {
            if (!libraryView.hidden) renderShelf();
          }, snap.activeTransfer ? 180 : 30);
        }
      });
    }).catch((err) => {
      console.warn("初始化 Google Drive 同步失败", err);
    });
  }, 1500);

  window.addEventListener("focus", () => {
    void getDriveSyncEngine()?.onWindowFocus();
  });

  // 先订阅，再取出冷启动期间到达的文件。Finder 一次可以交给应用多本书。
  if (isTauri) {
    const { listen } = await import("@tauri-apps/api/event");
    const { invoke } = await import("@tauri-apps/api/core");
    const drain = async () => {
      const files = await invoke<string[]>("take_pending_files");
      for (const path of files) {
        void enqueueImport(path).catch(error => alert(`打开失败：${error}`));
      }
    };
    await listen("open-file", drain);
    await platform.bindMenu?.({
      open: pickNative,
      exportObsidian() {
        if (!readerView.hidden) closeReader();
        showAnnView();
        annExport.click();
      },
      settings() {
        if (!readerView.hidden) closeReader();
        showSettings();
      },
      about() {
        if (!readerView.hidden) closeReader();
        showSettings("about");
      },
      checkUpdate() {
        if (!readerView.hidden) closeReader();
        showSettings("about");
        triggerManualUpdateCheck();
      },
      find() {
        if (!readerView.hidden && handle && "search" in handle) {
          if (searchPanel.hidden) toggleSearch();
          else $<HTMLInputElement>("#searchInput").select();
        } else if (!libraryView.hidden) {
          showShelfView("books");
          libSearchWrap.hidden = false;
          libSearchInput.focus();
          libSearchInput.select();
        }
      },
      toggleSidebar() {
        if (readerView.hidden) platform.toggleSidebar?.();
      },
      toggleAppearance() {
        platform.appearance?.toggle();
      },
      backToShelf() {
        if (!readerView.hidden) closeReader();
      },
      toggleToc() {
        if (!readerView.hidden) toggleToc();
      },
      toggleAnnotations() {
        if (!readerView.hidden) $<HTMLElement>("#annBtn").click();
      },
      toggleTypography() {
        if (!readerView.hidden) toggleSettings($<HTMLElement>("#readerSettings"));
      },
      adjustFontSize(delta) {
        if (readerView.hidden) return;
        const btn = settingsPop.querySelector<HTMLButtonElement>(delta > 0 ? '[data-act="fs+"]' : '[data-act="fs-"]');
        btn?.click();
      },
      toggleListening() {
        if (!readerView.hidden) $<HTMLElement>("#listenBtn").click();
      },
      toggleBookmark() {
        if (!readerView.hidden) {
          if (annPanelVisible() && annCurrentFilter() === "bm") {
            $<HTMLElement>("#marksAdd").click();
          } else {
            annOpen("bm");
          }
        }
      },
    });
    await drain();
  }

  scheduleStartupUpdateCheck(() => prefs.autoCheckUpdate);
}

void boot().catch(error => {
  hideMigrationOverlay(true);
  console.error(error);
  alert(`启动失败：${error instanceof Error ? error.message : String(error)}`);
});
