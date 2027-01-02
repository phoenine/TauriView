import type { EpubHandle, SearchHit } from "./reader/theme";
import { shortChapterLabel } from "./ann-layout";
import { placeUnder } from "./window-chrome";

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

export interface SearchCtx {
  handle(): Partial<EpubHandle> | null;
  onOpen(): void;
}

const searchPanel = $<HTMLElement>("#searchPanel");
const searchInput = $<HTMLInputElement>("#searchInput");
const searchClear = document.getElementById("searchClear") as HTMLButtonElement | null;
const searchList = $<HTMLElement>("#searchList");
const searchStatus = $<HTMLElement>("#searchStatus");
const caseToggle = $<HTMLButtonElement>("#caseToggle");
const wordToggle = $<HTMLButtonElement>("#wordToggle");
const searchScope = $<HTMLSelectElement>("#searchScope");
const searchScopeSeg = document.getElementById("searchScopeSeg");
const searchPrev = document.getElementById("searchPrev") as HTMLButtonElement | null;
const searchNext = document.getElementById("searchNext") as HTMLButtonElement | null;
const searchProgress = document.getElementById("searchProgress");
const searchProgressFill = document.getElementById("searchProgressFill");
const searchEmpty = document.getElementById("searchEmpty");
const searchEmptyTitle = document.getElementById("searchEmptyTitle");
const searchEmptyDesc = document.getElementById("searchEmptyDesc");
const searchFallbackBtn = document.getElementById("searchFallbackBtn") as HTMLButtonElement | null;
const searchHintBar = document.getElementById("searchHintBar");
const SEARCH_SIDE_KEY = "tauriview.searchSide";

let ctx: SearchCtx | null = null;
let searchCase = false;
let searchWord = false;
let searchHits: SearchHit[] = [];
let searchQuery = "";
let searchCursor = -1;
let searchTimer: number | undefined;
let searchEpoch = 0;
let lastFailed = false;
let wired = false;

function sectionIndexNow(): number | undefined {
  const cfi = ctx?.handle()?.cfi?.() ?? "";
  const m = /^epubcfi\(\/(\d+)\/(\d+)/.exec(cfi);
  return m ? Math.max(0, parseInt(m[2], 10) / 2 - 1) : undefined;
}

function syncNavAndStatus(): void {
  const hasHits = searchHits.length > 0;
  if (searchPrev) searchPrev.disabled = !hasHits;
  if (searchNext) searchNext.disabled = !hasHits;
  if (hasHits) {
    const cur = searchCursor >= 0 ? searchCursor + 1 : 1;
    searchStatus.textContent = `${cur} / ${searchHits.length} 处`;
  }
  const items = Array.from(searchList.children) as HTMLElement[];
  items.forEach((el, idx) => el.classList.toggle("is-current", idx === searchCursor));
}

function syncScopeButtons(scope: "book" | "chapter"): void {
  searchScope.value = scope;
  if (!searchScopeSeg) return;
  for (const btn of Array.from(searchScopeSeg.querySelectorAll<HTMLButtonElement>("button"))) {
    const on = btn.dataset.scope === scope;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-checked", String(on));
  }
}

function invalidateSearch(): void {
  window.clearTimeout(searchTimer);
  searchEpoch++;
  searchQuery = "";
  searchHits = [];
  searchCursor = -1;
  lastFailed = false;
  ctx?.handle()?.clearSearchMarks?.();
  showIdleState();
}

export function closeSearch(reset = false): void {
  if (searchPanel.hidden && !reset) return;
  searchPanel.hidden = true;
  if (reset) {
    searchInput.value = "";
    invalidateSearch();
  } else {
    window.clearTimeout(searchTimer);
    searchEpoch++;
    ctx?.handle()?.clearSearchMarks?.();
    if (searchProgress && !searchProgress.hidden) showIdleState();
  }
}

function showIdleState(): void {
  searchList.innerHTML = "";
  searchList.hidden = true;
  if (searchEmpty) searchEmpty.hidden = true;
  if (searchProgress) searchProgress.hidden = true;
  if (searchHintBar) searchHintBar.hidden = false;
  searchStatus.textContent = "";
  if (searchPrev) searchPrev.disabled = true;
  if (searchNext) searchNext.disabled = true;
}

function showEmptyState(title: string, desc: string, actionLabel?: string): void {
  searchList.innerHTML = "";
  searchList.hidden = true;
  if (searchHintBar) searchHintBar.hidden = true;
  if (searchEmpty) searchEmpty.hidden = false;
  if (searchEmptyTitle) searchEmptyTitle.textContent = title;
  if (searchEmptyDesc) searchEmptyDesc.textContent = desc;
  if (searchFallbackBtn) {
    searchFallbackBtn.hidden = !actionLabel;
    if (actionLabel) searchFallbackBtn.textContent = actionLabel;
  }
}

async function revealResult(hit: SearchHit): Promise<void> {
  const token = searchEpoch;
  try {
    await ctx?.handle()?.revealHit?.(hit, searchQuery);
  } catch {
    if (token !== searchEpoch || searchHits[searchCursor] !== hit) return;
    invalidateSearch();
    lastFailed = true;
    searchStatus.textContent = "定位失败";
    showEmptyState("无法打开匹配章节", "请重新查找后再试。", "重试");
  }
}

function renderSearchResults(): void {
  searchList.innerHTML = "";
  if (!searchQuery) {
    showIdleState();
    return;
  }
  if (!searchHits.length) {
    const inChapter = searchScope.value === "chapter";
    showEmptyState(
      `未找到「${searchQuery}」`,
      inChapter ? "当前章节内没有匹配项，可尝试在整本书中查找。" : "试试更换关键词，或关闭大小写/整词限制。",
      inChapter ? "在整本书中查找" : undefined,
    );
    syncNavAndStatus();
    return;
  }
  if (searchEmpty) searchEmpty.hidden = true;
  if (searchHintBar) searchHintBar.hidden = true;
  searchList.hidden = false;

  searchHits.forEach((hit, i) => {
    const li = document.createElement("li");
    li.className = "search-hit" + (i === searchCursor ? " is-current" : "");
    // 片段里的【命中】段落成 <mark>
    const snippet = document.createElement("div");
    snippet.className = "search-hit-text";
    const parts = hit.snippet.split(/【|】/);
    parts.forEach((seg, idx) => {
      if (idx % 2 === 1) {
        const mark = document.createElement("mark");
        mark.textContent = seg;
        snippet.appendChild(mark);
      } else if (seg) {
        snippet.appendChild(document.createTextNode(seg));
      }
    });
    li.appendChild(snippet);

    const where = document.createElement("div");
    where.className = "sp-where search-hit-where";
    const fullLabel = hit.label || `第 ${hit.sectionIndex + 1} 节`;
    const chap = document.createElement("span");
    chap.textContent = shortChapterLabel(fullLabel) || fullLabel;
    chap.title = fullLabel;
    const ord = document.createElement("span");
    ord.textContent = `#${i + 1}`;
    where.append(chap, ord);
    li.appendChild(where);

    li.tabIndex = 0;
    li.setAttribute("role", "button");
    li.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        li.click();
      }
    });
    li.addEventListener("click", () => {
      searchCursor = i;
      syncNavAndStatus();
      void revealResult(hit);
    });
    searchList.appendChild(li);
  });
  syncNavAndStatus();
}

async function runSearch(): Promise<void> {
  if (searchPanel.hidden) return;
  invalidateSearch();
  const token = searchEpoch;
  const q = searchInput.value.trim();
  searchQuery = q;
  if (searchClear) searchClear.hidden = searchInput.value.length === 0;

  if (!q) {
    showIdleState();
    return;
  }
  const h = ctx?.handle();
  if (!h || typeof h.search !== "function") {
    searchStatus.textContent = "不可用";
    showEmptyState("当前文档不支持全文查找", "打开文字 EPUB 后即可搜索正文内容。");
    return;
  }
  if (searchEmpty) searchEmpty.hidden = true;
  if (searchHintBar) searchHintBar.hidden = true;
  if (searchProgress) searchProgress.hidden = false;
  if (searchProgressFill) searchProgressFill.style.width = "0%";
  searchStatus.textContent = "搜索中…";
  if (searchPrev) searchPrev.disabled = true;
  if (searchNext) searchNext.disabled = true;

  try {
    const scopeIndex = searchScope.value === "chapter" ? sectionIndexNow() : undefined;
    if (searchScope.value === "chapter" && scopeIndex === undefined) {
      if (searchProgress) searchProgress.hidden = true;
      searchStatus.textContent = "无法定位";
      showEmptyState("当前章节尚未就绪", "可稍后重试或扩大范围。", "在整本书中查找");
      return;
    }
    const hits = await h.search(
      q,
      (done, total) => {
        if (token !== searchEpoch) return;
        searchStatus.textContent = `建索引 ${done}/${total}`;
        if (searchProgressFill && total > 0) {
          searchProgressFill.style.width = `${Math.max(8, Math.min(100, Math.round((done / total) * 100)))}%`;
        }
      },
      {
        caseSensitive: searchCase,
        wholeWord: searchWord,
        scopeIndex,
      },
    );
    if (token !== searchEpoch) return;
    if (searchProgress) searchProgress.hidden = true;
    searchHits = hits;
    if (hits.length) {
      searchCursor = 0;
      renderSearchResults();
      void revealResult(hits[0]);
    } else {
      searchStatus.textContent = "0 处";
      renderSearchResults();
    }
  } catch {
    if (token !== searchEpoch) return;
    if (searchProgress) searchProgress.hidden = true;
    lastFailed = true;
    searchStatus.textContent = "搜索失败";
    showEmptyState("搜索遇到问题", "索引或章节读取失败，请点击重试。", "重试");
  }
}

function stepHit(delta: number): void {
  if (!searchHits.length) return;
  const total = searchHits.length;
  searchCursor = searchCursor < 0 ? 0 : (searchCursor + delta + total) % total;
  syncNavAndStatus();
  const hit = searchHits[searchCursor];
  void revealResult(hit);
  const li = searchList.children[searchCursor] as HTMLElement | undefined;
  li?.scrollIntoView({ block: "nearest" });
}

export function toggleSearch(): void {
  if (!searchPanel.hidden) {
    closeSearch();
    return;
  }
  ctx?.onOpen();
  searchPanel.hidden = false;
  placeUnder(searchPanel, $<HTMLElement>("#searchBtn"), 10);
  if (searchClear) searchClear.hidden = searchInput.value.length === 0;
  if (!searchInput.value.trim()) showIdleState();
  searchInput.focus();
  searchInput.select();
}

export function initSearchUI(context: SearchCtx): void {
  ctx = context;
  if (wired) return;
  wired = true;

  const dock = $("#searchSide");
  const syncDock = (left: boolean) => {
    searchPanel.classList.toggle("side-left", left);
    dock.title = left ? "停靠到右侧" : "停靠到左侧";
    dock.setAttribute("aria-label", dock.title);
  };
  try { syncDock(localStorage.getItem(SEARCH_SIDE_KEY) === "left"); } catch { syncDock(false); }
  syncScopeButtons(searchScope.value === "chapter" ? "chapter" : "book");

  $<HTMLElement>("#searchBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleSearch();
  });

  $<HTMLElement>("#searchClose").addEventListener("click", () => {
    closeSearch();
  });

  $<HTMLElement>("#searchSide").addEventListener("click", (e) => {
    e.stopPropagation();
    const toLeft = !searchPanel.classList.contains("side-left");
    syncDock(toLeft);
    try {
      localStorage.setItem(SEARCH_SIDE_KEY, toLeft ? "left" : "right");
    } catch {
      /* 存不下就只在本次生效 */
    }
    placeUnder(searchPanel, $<HTMLElement>("#searchBtn"), 10);
  });

  searchClear?.addEventListener("click", (e) => {
    e.stopPropagation();
    searchInput.value = "";
    searchClear.hidden = true;
    invalidateSearch();
    searchInput.focus();
  });

  searchInput.addEventListener("input", () => {
    if (searchClear) searchClear.hidden = searchInput.value.length === 0;
    invalidateSearch();
    if (searchInput.value.trim()) searchTimer = window.setTimeout(() => void runSearch(), 240);
  });

  searchInput.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (searchHits.length) stepHit(e.shiftKey ? -1 : 1);
      else void runSearch();
    } else if (e.key === "Escape") {
      closeSearch();
    }
  });

  searchPrev?.addEventListener("click", () => {
    if (searchHits.length) stepHit(-1);
  });

  searchNext?.addEventListener("click", () => {
    if (searchHits.length) stepHit(1);
    else void runSearch();
  });

  caseToggle.addEventListener("click", () => {
    searchCase = !searchCase;
    caseToggle.classList.toggle("on", searchCase);
    caseToggle.setAttribute("aria-pressed", String(searchCase));
    if (searchInput.value.trim()) void runSearch();
  });

  wordToggle.addEventListener("click", () => {
    searchWord = !searchWord;
    wordToggle.classList.toggle("on", searchWord);
    wordToggle.setAttribute("aria-pressed", String(searchWord));
    if (searchInput.value.trim()) void runSearch();
  });

  searchScopeSeg?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest("button") as HTMLButtonElement | null;
    const scope = btn?.dataset.scope === "chapter" ? "chapter" : btn?.dataset.scope === "book" ? "book" : null;
    if (!scope || scope === searchScope.value) return;
    syncScopeButtons(scope);
    if (searchInput.value.trim()) void runSearch();
  });

  searchScope.addEventListener("change", () => {
    syncScopeButtons(searchScope.value === "chapter" ? "chapter" : "book");
    if (searchInput.value.trim()) void runSearch();
  });

  searchFallbackBtn?.addEventListener("click", () => {
    if (lastFailed) {
      void runSearch();
    } else if (searchScope.value === "chapter") {
      syncScopeButtons("book");
      void runSearch();
    }
  });
}
