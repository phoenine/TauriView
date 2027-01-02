import { listBooks, upsertBook } from "./storage";
import type { EpubHandle, TocEntry } from "./reader/theme";
import { bindOutsideDismiss, closestTarget } from "./reader/overlay-dismiss";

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

const CARET_SVG = '<svg viewBox="0 0 24 24"><path d="M9 4.5 16.5 12 9 19.5l-1.4-1.4L13.7 12 7.6 5.9z"/></svg>';

const tocPanel = $<HTMLElement>("#tocPanel");
const tocList = $<HTMLElement>("#tocList");
const tocBtn = $<HTMLButtonElement>("#tocBtn");
const footCenter = $<HTMLElement>("#footCenter");

let ctx: TocCtx | null = null;
let tocCache: TocCrumb[] = [];
let currentChapter = "";
const openNodes = new Set<string>();
let wired = false;

export function clearTocCache(): void {
  tocCache = [];
}

/** 目录是树，把每条拍平成「父 › 子」的路径，给页脚中栏用 */
export function refreshTocCache(): void {
  const h = ctx?.handle();
  const entries: TocEntry[] = h && typeof h.toc === "function" ? h.toc() : [];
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
  const hit = tocCache.find((t) => {
    let href = t.href;
    try {
      href = decodeURIComponent(t.href);
    } catch {
      /* 保留原样 */
    }
    return href.split("#")[0].endsWith(file);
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

function renderTocNode(node: TocNode, ul: HTMLElement): void {
  const li = document.createElement("li");

  const row = document.createElement("div");
  row.className = "toc-row";
  const isCurrent = !!currentChapter && !!node.label && currentChapter.includes(node.label);
  if (isCurrent) row.classList.add("current");

  const caret = document.createElement("span");
  caret.className = "toc-caret" + (node.children.length ? "" : " empty");
  if (node.children.length) {
    caret.innerHTML = CARET_SVG;
    if (openNodes.has(node.href)) caret.classList.add("open");
    caret.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = openNodes.has(node.href);
      if (open) openNodes.delete(node.href);
      else openNodes.add(node.href);
      caret.classList.toggle("open", !open);
      childBox.hidden = open;
    });
  }
  row.appendChild(caret);

  const label = document.createElement("span");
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

export function renderToc(): void {
  const h = ctx?.handle();
  const entries: TocEntry[] = h && typeof h.toc === "function" ? h.toc() : [];
  tocList.innerHTML = "";
  currentChapter = footCenter.textContent ?? "";

  if (!entries.length) {
    const li = document.createElement("li");
    li.className = "toc-row";
    li.textContent = h ? "这本书没有目录" : "先打开一本书";
    tocList.appendChild(li);
    return;
  }

  // 展开当前章的祖先，其余保持折叠（和 Aquile 一样只给箭头）
  const tree = buildTocTree(entries);
  const walk = (nodes: TocNode[], trail: TocNode[]): boolean => {
    for (const n of nodes) {
      const next = [...trail, n];
      if (currentChapter && n.label && currentChapter === n.label) {
        for (const p of trail) openNodes.add(p.href);
        return true;
      }
      if (walk(n.children, next)) return true;
    }
    return false;
  };
  walk(tree, []);

  for (const node of tree) renderTocNode(node, tocList);

  // 打开时把当前章滚到中间，别让人自己找
  const cur = tocList.querySelector<HTMLElement>(".toc-row.current");
  const box = tocPanel.querySelector<HTMLElement>(".toc-scroll");
  if (cur && box) {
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

  $<HTMLElement>("#tocClose").addEventListener("click", (e) => {
    e.stopPropagation();
    tocPanel.hidden = true;
  });

  // 点目录外面关闭（Aquile 没有关闭按钮，靠这个）
  bindOutsideDismiss({
    isOpen: () => !tocPanel.hidden,
    contains: (target) => tocPanel.contains(target),
    ignore: (target) => Boolean(closestTarget(target, "#tocBtn, #moreMenu")),
    close: () => { tocPanel.hidden = true; },
  });
}
