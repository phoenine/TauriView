import type { EpubHandle, SearchHit } from "./reader/theme";
import { placeUnder } from "./window-chrome";

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

export interface SearchCtx {
  handle(): Partial<EpubHandle> | null;
  onOpen(): void;
}

const searchPanel = $<HTMLElement>("#searchPanel");
const searchInput = $<HTMLInputElement>("#searchInput");
const searchList = $<HTMLElement>("#searchList");
const searchStatus = $<HTMLElement>("#searchStatus");
const caseToggle = $<HTMLButtonElement>("#caseToggle");
const wordToggle = $<HTMLButtonElement>("#wordToggle");
const searchScope = $<HTMLSelectElement>("#searchScope");
const SEARCH_SIDE_KEY = "tauriview.searchSide";

let ctx: SearchCtx | null = null;
let searchCase = false;
let searchWord = false;
let searchHits: SearchHit[] = [];
let searchQuery = "";
let searchCursor = -1;
let searchTimer: number | undefined;
let searching = false;
let wired = false;

function sectionIndexNow(): number | undefined {
  const cfi = ctx?.handle()?.cfi?.() ?? "";
  const m = /^epubcfi\(\/(\d+)\/(\d+)/.exec(cfi);
  return m ? Math.max(0, parseInt(m[2], 10) / 2 - 1) : undefined;
}

function renderSearchResults(): void {
  searchList.innerHTML = "";
  if (!searchQuery) return;
  if (!searchHits.length) {
    const li = document.createElement("li");
    li.className = "sp-empty";
    li.textContent = "没有找到匹配的内容";
    searchList.appendChild(li);
    return;
  }
  searchHits.forEach((hit, i) => {
    const li = document.createElement("li");
    // 片段里的【命中】段落成 <mark>
    const parts = hit.snippet.split(/【|】/);
    parts.forEach((seg, idx) => {
      if (idx % 2 === 1) {
        const mark = document.createElement("mark");
        mark.textContent = seg;
        li.appendChild(mark);
      } else if (seg) {
        li.appendChild(document.createTextNode(seg));
      }
    });
    const where = document.createElement("span");
    where.className = "sp-where";
    where.textContent = hit.label || `第 ${hit.sectionIndex + 1} 节`;
    li.appendChild(where);
    li.addEventListener("click", () => {
      searchCursor = i;
      void ctx?.handle()?.revealHit?.(hit, searchQuery);
    });
    searchList.appendChild(li);
  });
}

async function runSearch(): Promise<void> {
  const q = searchInput.value.trim();
  searchQuery = q;
  searchHits = [];
  searchCursor = -1;
  searchList.innerHTML = "";
  if (!q) {
    searchStatus.textContent = "";
    return;
  }
  const h = ctx?.handle();
  if (!h || typeof h.search !== "function") {
    searchStatus.textContent = "先打开一本书";
    return;
  }
  if (searching) return;
  searching = true;
  searchStatus.textContent = "搜索中…";
  try {
    const hits = await h.search(
      q,
      (done, total) => {
        searchStatus.textContent = `建索引 ${done}/${total}`;
      },
      {
        caseSensitive: searchCase,
        wholeWord: searchWord,
        scopeIndex: searchScope.value === "chapter" ? sectionIndexNow() : undefined,
      },
    );
    searchHits = hits;
    searchStatus.textContent = hits.length ? `${hits.length} 处` : "没有结果";
    renderSearchResults();
    if (hits.length) {
      searchCursor = 0;
      void h.revealHit?.(hits[0], q);
    }
  } catch {
    searchStatus.textContent = "搜索失败";
  } finally {
    searching = false;
  }
}

function gotoNextHit(): void {
  if (!searchHits.length) return;
  searchCursor = (searchCursor + 1) % searchHits.length;
  const hit = searchHits[searchCursor];
  void ctx?.handle()?.revealHit?.(hit, searchQuery);
  const li = searchList.children[searchCursor] as HTMLElement | undefined;
  li?.scrollIntoView({ block: "nearest" });
}

export function toggleSearch(): void {
  if (!searchPanel.hidden) {
    searchPanel.hidden = true;
    return;
  }
  ctx?.onOpen();
  searchPanel.hidden = false;
  placeUnder(searchPanel, $<HTMLElement>("#searchBtn"));
  searchInput.focus();
  searchInput.select();
}

export function initSearchUI(context: SearchCtx): void {
  ctx = context;
  if (wired) return;
  wired = true;

  if (localStorage.getItem(SEARCH_SIDE_KEY) === "left") searchPanel.classList.add("side-left");

  $<HTMLElement>("#searchBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleSearch();
  });

  $<HTMLElement>("#searchClose").addEventListener("click", () => {
    searchPanel.hidden = true;
  });

  $<HTMLElement>("#searchSide").addEventListener("click", (e) => {
    e.stopPropagation();
    const toLeft = !searchPanel.classList.contains("side-left");
    searchPanel.classList.toggle("side-left", toLeft);
    try {
      localStorage.setItem(SEARCH_SIDE_KEY, toLeft ? "left" : "right");
    } catch {
      /* 存不下就只在本次生效 */
    }
    placeUnder(searchPanel, $<HTMLElement>("#searchBtn"));
  });

  searchInput.addEventListener("input", () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => void runSearch(), 280);
  });

  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (searchHits.length) gotoNextHit();
      else void runSearch();
    } else if (e.key === "Escape") {
      searchPanel.hidden = true;
    }
  });

  $<HTMLElement>("#searchNext").addEventListener("click", () => {
    if (searchHits.length) gotoNextHit();
    else void runSearch();
  });

  caseToggle.addEventListener("click", () => {
    searchCase = !searchCase;
    caseToggle.classList.toggle("on", searchCase);
    void runSearch();
  });

  wordToggle.addEventListener("click", () => {
    searchWord = !searchWord;
    wordToggle.classList.toggle("on", searchWord);
    void runSearch();
  });

  searchScope.addEventListener("change", () => void runSearch());
}
