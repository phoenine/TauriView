import { listBooks, upsertBook } from "./storage";
import type { EpubHandle, TocEntry } from "./reader/theme";

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

export interface TocCtx {
  bookId(): string | null;
  handle(): Partial<EpubHandle> | null;
  onOpen(): void;
}

interface TocCrumb {
  href: string;
  label: string;
  crumbs: string[];
}

interface TocNode {
  label: string;
  href: string;
  level: number;
  children: TocNode[];
}

const CARET_SVG = '<svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>';

const tocPanel = $<HTMLElement>("#tocPanel");
const tocList = $<HTMLElement>("#tocList");
const tocBtn = $<HTMLButtonElement>("#tocBtn");
const tocCountPill = document.getElementById("tocCountPill");
const tocExpandAll = document.getElementById("tocExpandAll") as HTMLButtonElement | null;
const tocEmpty = document.getElementById("tocEmpty");
const tocEmptyTitle = document.getElementById("tocEmptyTitle");
const tocEmptyDesc = document.getElementById("tocEmptyDesc");


let ctx: TocCtx | null = null;
let tocCache: TocCrumb[] = [];
let currentNode: TocNode | undefined;
const openNodes = new Set<string>();
let currentParentHrefs: string[] = [];
let wired = false;

export function clearTocCache(): void {
  tocCache = [];
  openNodes.clear();
}

/** 目录是树，把每条拍平成「父 › 子」的路径，给页脚中栏用 */
export function refreshTocCache(): void {
  const h = ctx?.handle();
  const entries: TocEntry[] = h && typeof h.toc === "function" ? h.toc() : [];
  if (!entries.length) openNodes.clear();
  const stack: string[] = [];
  tocCache = entries.map((e) => {
    stack.length = e.level;
    stack[e.level] = e.label || "";
    return { href: e.href, label: e.label ?? "", crumbs: stack.slice(0, e.level + 1).filter(Boolean) };
  });
}

/** 把当前书的目录映射写回元数据，批注列表里才能显示章节路径 */
export async function persistTocMap(): Promise<void> {
  const id = ctx?.bookId();
  if (!id || !tocCache.length) return;
  const meta = listBooks().find((b) => b.id === id);
  if (!meta) return;
  const map: Record<string, string> = {};
  for (const t of tocCache) {
    const file = (t.href || "").split("#")[0];
    if (!file) continue;
    let key = file;
    try {
      key = decodeURIComponent(file);
    } catch {
      /* 保留原样 */
    }
    map[key] = t.crumbs.length ? t.crumbs.join(" › ") : t.label;
  }
  const prev = meta.tocMap ?? {};
  const keys = Object.keys(map);
  if (keys.length === Object.keys(prev).length && keys.every((k) => prev[k] === map[k])) return;
  await upsertBook({ ...meta, tocMap: map });
}

export function chapterPath(label?: string): string {
  if (!label) return "";
  if (!tocCache.length) refreshTocCache();
  let clean = label;
  try {
    clean = decodeURIComponent(label);
  } catch {
    /* 保留原样 */
  }
  const file = clean.split("#")[0].split("/").pop() ?? clean;
  const hit = tocCache.find((t) => t.label === clean) ?? tocCache.find((t) => {
    let href = t.href;
    try {
      href = decodeURIComponent(t.href);
    } catch {
      /* 保留原样 */
    }
    return href.split("#")[0].split("/").pop() === file;
  });
  if (hit && hit.crumbs.length) return hit.crumbs.join(" › ");
  return file.replace(/\.x?html?$/i, "");
}

/** 把 level 拍平的目录还原成树，章节可以就地展开 */
function buildTocTree(entries: TocEntry[]): TocNode[] {
  const roots: TocNode[] = [];
  const stack: TocNode[] = [];
  for (const e of entries) {
    const node: TocNode = { label: e.label || e.href, href: e.href, level: e.level, children: [] };
    while (stack.length && stack[stack.length - 1].level >= e.level) stack.pop();
    if (stack.length) stack[stack.length - 1].children.push(node);
    else roots.push(node);
    stack.push(node);
  }
  return roots;
}

function collectParentHrefs(nodes: TocNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.children.length) {
      out.push(n.href);
      collectParentHrefs(n.children, out);
    }
  }
  return out;
}

function syncExpandAllBtn(): void {
  if (!tocExpandAll) return;
  tocExpandAll.hidden = currentParentHrefs.length === 0;
  const allOpen = currentParentHrefs.length > 0 && currentParentHrefs.every((href) => openNodes.has(href));
  tocExpandAll.classList.toggle("on", allOpen);
  tocExpandAll.title = allOpen ? "收起全部章节" : "展开全部章节";
  tocExpandAll.setAttribute("aria-label", tocExpandAll.title);
  tocExpandAll.setAttribute("aria-expanded", String(allOpen));
}

function renderTocNode(node: TocNode, ul: HTMLElement): void {
  const li = document.createElement("li");

  const row = document.createElement("div");
  row.className = "toc-row";
  if (node === currentNode) {
    row.classList.add("current");
    row.setAttribute("aria-current", "location");
  }

  const caret = document.createElement(node.children.length ? "button" : "span");
  caret.className = "toc-caret" + (node.children.length ? "" : " is-leaf");
  if (node.children.length) {
    caret.innerHTML = CARET_SVG;
    caret.setAttribute("aria-label", "展开或收起 " + node.label);
    caret.setAttribute("aria-expanded", String(openNodes.has(node.href)));
    if (openNodes.has(node.href)) caret.classList.add("open");
    caret.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = openNodes.has(node.href);
      if (open) openNodes.delete(node.href);
      else openNodes.add(node.href);
      caret.classList.toggle("open", !open);
      caret.setAttribute("aria-expanded", String(!open));
      childBox.hidden = open;
      syncExpandAllBtn();
    });
  }
  row.appendChild(caret);

  const label = document.createElement("button");
  label.className = "toc-label";
  label.textContent = node.label || node.href;
  row.appendChild(label);

  row.addEventListener("click", () => {
    ctx?.handle()?.display?.(node.href);
    tocPanel.hidden = true;
  });

  li.appendChild(row);

  const childBox = document.createElement("ul");
  childBox.hidden = node.children.length > 0 && !openNodes.has(node.href);
  if (!node.children.length) childBox.hidden = true;
  for (const child of node.children) renderTocNode(child, childBox);
  li.appendChild(childBox);

  ul.appendChild(li);
}

export function renderToc(revealCurrent = true): void {
  const h = ctx?.handle();
  const entries: TocEntry[] = h && typeof h.toc === "function" ? h.toc() : [];
  tocList.innerHTML = "";
  currentNode = undefined;
  currentParentHrefs = [];

  if (tocCountPill) {
    tocCountPill.textContent = `${entries.length} 节`;
    tocCountPill.hidden = entries.length === 0;
  }

  if (!entries.length) {
    tocList.hidden = true;
    if (tocEmpty) tocEmpty.hidden = false;
    if (tocEmptyTitle) tocEmptyTitle.textContent = h ? "这本书没有目录" : "先打开一本书";
    if (tocEmptyDesc) tocEmptyDesc.textContent = h ? "当前文件未包含可解析的章节目录结构。" : "打开电子书后即可浏览章节目录。";
    syncExpandAllBtn();
    return;
  }

  tocList.hidden = false;
  if (tocEmpty) tocEmpty.hidden = true;

  // 展开当前章的祖先，其余保持折叠
  const tree = buildTocTree(entries);
  currentParentHrefs = collectParentHrefs(tree);
  const chapter = h?.currentLabel?.();
  const findCurrent = (nodes: TocNode[]): boolean => {
    for (const n of nodes) {
      let file = n.href.split("#")[0].split("/").pop();
      try { file = decodeURIComponent(file ?? ""); } catch { /* 使用原文件名 */ }
      if (file === chapter || n.label === chapter) {
        currentNode = n;
        return true;
      }
      if (findCurrent(n.children)) {
        if (revealCurrent) openNodes.add(n.href);
        return true;
      }
    }
    return false;
  };
  if (chapter) findCurrent(tree);

  for (const node of tree) renderTocNode(node, tocList);
  syncExpandAllBtn();

  // 打开时把当前章滚到中间，别让人自己找
  const cur = tocList.querySelector<HTMLElement>(".toc-row.current");
  const box = tocPanel.querySelector<HTMLElement>(".toc-scroll");
  if (revealCurrent && cur && box) {
    const b = box.getBoundingClientRect();
    const r = cur.getBoundingClientRect();
    box.scrollTop += r.top - b.top - (box.clientHeight - r.height) / 2;
  }
}

export function toggleToc(): void {
  const next = tocPanel.hidden;
  if (next) ctx?.onOpen();
  tocPanel.hidden = !next;
  if (!tocPanel.hidden) {
    renderToc();
    tocPanel.focus?.({ preventScroll: true });
  }
}

export function initTocUI(context: TocCtx): void {
  ctx = context;
  if (wired) return;
  wired = true;

  tocBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleToc();
  });

  tocExpandAll?.addEventListener("click", (e) => {
    e.stopPropagation();
    const allOpen = currentParentHrefs.length > 0 && currentParentHrefs.every((href) => openNodes.has(href));
    if (allOpen) openNodes.clear();
    else for (const href of currentParentHrefs) openNodes.add(href);
    renderToc(false);
  });

  $<HTMLElement>("#tocClose").addEventListener("click", (e) => {
    e.stopPropagation();
    tocPanel.hidden = true;
  });

  // 点目录外面关闭
  document.addEventListener("mousedown", (e) => {
    const t = e.target as Node | null;
    if (tocPanel.hidden || !t) return;
    if (tocPanel.contains(t)) return;
    if (t instanceof Element && t.closest("#tocBtn, #moreMenu")) return;
    tocPanel.hidden = true;
  });
}
