import ePub, { Book, Rendition, EpubCFI, type Contents } from "epubjs";
import { readerHooks } from "../../platform";
import type { Highlight } from "../storage";
import { capturePassageContext, type ReadingContext } from "../ai/context";
import { speechSegments } from "../listening/segments";
import { attachHighlightLines, highlightMarkRects } from "./note-marker";
import { readingChapterEnd, readingTocTarget } from "./reading-chapter";
import { EarlierReadingIndex, readingBlocks } from "./reading-index";
import { openComic } from "./epub-comic";
import type { Anchor, ContentIdentity, Placement } from "../sync/schema";
import { normalizeForMatch, normalizeForChapterHash, sha256HexSync } from "../sync/text";
import { decidePlacement, type RelocationChapter, type SameEditionCfiCheck } from "../sync/relocate";
import {
  buildChapterTextIndex,
  captureAnchorFromRange,
  capturePointAnchor as capturePointAnchorAt,
  type BuiltChapterTextIndex,
} from "./anchor";
import {
  DEFAULT_TYPO,
  HIGHLIGHT_COLORS,
  READER_THEMES,
  highlightConflictColor,
  highlightHasNote,
  highlightUnderlineColor,
  SPREAD_MIN_WIDTH,
  resolveFont,
  signatureOf,
  turnAnimClass,
  type EpubHandle,
  type EpubLocateInfo,
  type EpubOptions,
  type EpubPagination,
  type SearchHit,
  type TocEntry,
  type Typography,
} from "./theme";

export {
  DEFAULT_TYPO,
  FONT_STACKS,
  HIGHLIGHT_COLORS,
  READER_THEMES,
  resolveFont,
  turnAnimClass,
  type EpubHandle,
  type EpubLocateInfo,
  type EpubOptions,
  type EpubPageMap,
  type EpubPagination,
  type FontKey,
  type ReaderTheme,
  type SearchHit,
  type TocEntry,
  type Typography,
} from "./theme";
export { extractEpubCover } from "./epub-cover";

/** 单次 await 的超时保护：个别章节卡住不能拖死整个索引 */
const withTimeoutMs = <T,>(p: Promise<T>, ms: number, fallback: T): Promise<T> =>
  Promise.race([p, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const TEXT_CSS = `
  width: 100%;
  box-sizing: border-box;
  color: #1d1d1f;
  background: #fbf9f4;
  padding: 0 8px;
`;

/** 判断是不是「一图一页」的漫画/画册 */
async function detectImageBook(book: Book): Promise<boolean> {
  const items: any[] = (book.spine as any).spineItems ?? [];
  let imageChapters = 0;
  let textChapters = 0;
  for (const item of items.slice(0, 6)) {
    try {
      const doc: any = await book.load(item.href);
      const body = doc?.body;
      if (!body) continue;
      const textLen = (body.textContent || "").trim().length;
      const imgCount = body.querySelectorAll("img, svg image, image").length;
      if (imgCount >= 1 && textLen < 200) imageChapters++;
      else textChapters++;
    } catch {
      /* 单章读不出不影响判断 */
    }
  }
  return imageChapters > textChapters;
}

async function measureSpine(book: Book, width: number, height: number, typo?: Typography): Promise<number[]> {
  const t = typo ?? DEFAULT_TYPO;
  const css = TEXT_CSS + `font: ${16 * t.fontSize / 100}px/${t.lineHeight} ${resolveFont(t.font)};`;
  const host = document.createElement("div");
  host.style.cssText = `position:fixed;left:-20000px;top:0;width:${width}px;height:${height}px;` +
    "overflow:hidden;visibility:hidden;pointer-events:none;contain:strict;";
  // 用 Shadow DOM 隔离样式，并剥离不可信章节里的脚本、样式表与外链资源，
  // 防止 EPUB 内容污染主文档样式或触发多余网络/媒体加载。
  const shadow = host.attachShadow({ mode: "open" });
  document.body.appendChild(host);

  const items: any[] = (book.spine as any).spineItems ?? [];
  const pages: number[] = [];
  const stripUnsafe = (root: ParentNode) => {
    root.querySelectorAll("script, style, link, meta, base, iframe, object, embed, audio, video, source, picture").forEach((n) => n.remove());
    root.querySelectorAll("*").forEach((el) => {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith("on") || name === "src" || name === "srcset" || name === "href" || name === "xlink:href") {
          el.removeAttribute(attr.name);
        }
      }
    });
  };
  try {
    for (let i = 0; i < items.length; i++) {
      try {
        const doc: any = await book.load(items[i].href);
        const box = document.createElement("div");
        box.style.cssText = css + `height:${height}px;overflow:hidden;`;
        if (doc?.body) {
          const cloned = document.importNode(doc.body, true);
          stripUnsafe(cloned);
          while (cloned.firstChild) box.appendChild(cloned.firstChild);
        } else {
          box.textContent = String(doc ?? "");
        }
        shadow.appendChild(box);
        pages.push(Math.max(1, Math.round(Math.max(box.scrollHeight, 1) / height)));
        shadow.removeChild(box);
      } catch {
        pages.push(1);
      }
      if (i % 4 === 3) await new Promise<void>((r) => setTimeout(r, 0));
    }
  } finally {
    host.remove();
  }
  return pages;
}

const sum = (a: number[]): number => a.reduce((x, y) => x + y, 0);
const idle = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * 根据当前定位与分页表计算全书页码与阅读百分比。
 * 双栏模式下 start 只指向左栏，因此必须结合 end 与 atEnd 才能在末页/末跨页准确落到 100%。
 */
export function resolveEpubProgress(params: {
  perSpine?: number[];
  sectionIndex: number;
  pageInSection: number;
  endSectionIndex?: number;
  endPageInSection?: number;
  spread: boolean;
  atEnd: boolean;
}): { globalPage: number; totalPages: number; percent: number } {
  const totalPages = params.perSpine ? sum(params.perSpine) : 0;
  if (params.atEnd) {
    return {
      globalPage: totalPages > 0 ? totalPages : 0,
      totalPages,
      percent: 1,
    };
  }
  if (!params.perSpine || totalPages <= 0) {
    return { globalPage: 0, totalPages, percent: 0 };
  }
  const before = sum(params.perSpine.slice(0, params.sectionIndex));
  const shownEnd =
    params.spread && params.endSectionIndex === params.sectionIndex && params.endPageInSection !== undefined
      ? Math.max(params.pageInSection, params.endPageInSection)
      : params.pageInSection;
  const globalPage = Math.min(totalPages, Math.max(1, before + shownEnd));
  return {
    globalPage,
    totalPages,
    percent: Math.min(1, globalPage / totalPages),
  };
}

/** 文字书：epub.js 分栏 + 分页缓存 */
async function openText(
  container: HTMLElement,
  book: Book,
  opts: EpubOptions,
): Promise<EpubHandle> {
  // 正文舞台：四边内缩 5%（Aquile 的 --aq-content-side-margin），页脚就落在底部 5% 的留白里
  const stage = document.createElement("div");
  stage.className = "epub-page";
  container.innerHTML = "";
  container.appendChild(stage);

  const rendition: Rendition = book.renderTo(stage, {
    width: "100%",
    height: "100%",
    flow: "paginated",
    spread: opts.singleColumn ? "none" : "auto",
    minSpreadWidth: SPREAD_MIN_WIDTH,
    gap: 60, // 双栏间距，对齐 Aquile 的 --aq-column-gap
    allowScriptedContent: false,
  } as any); // gap 是运行时设置，epub.js 的类型定义里没有

  let typo: Typography = { ...DEFAULT_TYPO, ...(opts.typography ?? {}) };
  let gone = false;
  const spineItems = (book.spine as unknown as { spineItems: { href: string; index: number }[] }).spineItems;
  const spineLength = spineItems.length;
  const earlier = new EarlierReadingIndex(spineLength, async index => {
    const section = book.spine.get(index);
    return section ? book.load(section.href) as Promise<Document> : null;
  }, opts.readingIndex?.bookId, opts.readingIndex?.signature);
  const tocEntries = (includeUnlinked = false): TocEntry[] => {
    const out: TocEntry[] = [];
    const walk = (items: any[], level: number) => {
      for (const it of items ?? []) {
        if (it && (it.href || includeUnlinked)) out.push({ label: String(it.label ?? "").trim(), href: it.href ?? "", level });
        if (it?.subitems?.length) walk(it.subitems, level + 1);
      }
    };
    walk((book.navigation as any)?.toc ?? [], 0);
    return out;
  };

  const spineByPath = new Map<string, number>();
  for (const item of spineItems) {
    const target = readingTocTarget(book.resolve(item.href, false), "");
    if (target) spineByPath.set(target.path, item.index);
  }
  const resolveTocTarget = (href: string) => {
    const nav = book.packaging?.navPath || book.packaging?.ncxPath;
    const target = readingTocTarget(href, nav ? book.resolve(nav, false) : book.path?.toString() ?? "");
    if (!target) return undefined;
    const section = spineByPath.get(target.path);
    return section === undefined ? undefined : { section, fragment: target.fragment };
  };
  let highlightSyncFrame = 0;
  const syncHighlights = () => {
    if (gone || highlightSyncFrame) return;
    highlightSyncFrame = window.requestAnimationFrame(() => {
      highlightSyncFrame = 0;
      if (gone || stage.getAnimations().some(animation => animation.playState === "running")) return;
      // Annotation injection precedes theme/font injection in epub.js. Re-entry can
      // therefore retain pre-layout rectangles; render the existing ranges again.
      rendition.views().forEach((view: any) => view.pane?.render());
    });
  };
  stage.addEventListener("animationend", syncHighlights);
  stage.addEventListener("animationcancel", syncHighlights);

  /** 滚轮翻页 / 听书高亮 / 选区上报：先占位，等后面再赋值；rendered 回调可能早于它们初始化（如带 startCfi 恢复进度时） */
  let onWheel: (e: WheelEvent) => void = () => {};
  let listenCfi: string | null = null;
  let listenEl: HTMLElement | null = null;
  let paintListen: (cfi: string, follow: boolean) => boolean = () => false;
  let reportSelection: (contents: any, knownCfi?: string) => void = () => {};
  const highlightMarks = new Map<string, SVGGElement>();
  let hoveredHighlightId: string | null = null;
  // 点击高亮时会主动清掉正文选区；由此触发的 selectionchange 不能把刚打开的 #hlBar 收起。
  let ignoreSelectionDeselectUntil = 0;
  const setHoveredHighlight = (id: string | null) => {
    if (hoveredHighlightId === id) return;
    hoveredHighlightId = id;
    for (const [key, element] of highlightMarks) {
      element.classList.toggle("is-hovered", key === id);
    }
  };

  /**
   * 主题不通过 themes.register / select 做：
   * epub.js 的命名主题是按 class 累积注入的，来回切换会残留上一个主题的规则，
   * 实测切回浅色后背景仍是深色。这里改成自己维护一张同名样式表，每次整表覆盖。
   */
  const themeCss = (t: Typography): string => {
    const th = READER_THEMES[t.theme];
    return [
      `html, body { background: ${th.bg} !important; color: ${th.fg} !important;` +
        ` font-family: ${resolveFont(t.font)} !important; }`,
      `a { color: ${th.link} !important; }`,
      `p { margin: 0 0 0.85em; }`,
      `img, svg { max-width: 100% !important; }`,
      `::selection { background: #00ada2 !important; color: #04241f !important; }`,
      // 听书：当前朗读的段落
      `.tv-flash { background: ${typo.theme === "dark" ? "rgba(0,173,162,.45)" : "rgba(0,173,162,.32)"} !important;` +
        ` border-radius: 3px; box-decoration-break: clone; transition: background .35s ease; }`,
      `.tv-listen { background: ${typo.theme === "dark" ? "rgba(0,173,162,.34)" : "rgba(0,173,162,.22)"} !important;` +
        ` border-radius: 3px; box-decoration-break: clone; -webkit-box-decoration-break: clone;` +
        ` transition: background .25s ease; }`,
    ].join("\n");
  };

  /** 把当前主题写进某个章节（不传则写进所有已渲染章节） */
  const paintTheme = (only?: any) => {
    const css = themeCss(typo);
    const list: any[] = only ? [only] : (rendition.getContents() as unknown as any[]);
    for (const c of list) {
      try {
        c.addStylesheetCss(css, "tv-theme");
      } catch {
        /* 章节还没就绪，等下一次 rendered 再写 */
      }
    }
  };

  /* ---------- 脚注 / 内链跳转 ---------- */

  /** 读过脚注后回到正文的位置栈（栈里是跳转前的 CFI） */
  const jumpStack: string[] = [];
  const notifyNav = () => opts.onNavBack?.(jumpStack.length > 0);

  const sectionHref = (): string => ((rendition.currentLocation?.() as any)?.start?.href as string | undefined) ?? "";

  const resolveHref = (base: string, rel: string): string => {
    const dir = base.includes("/") ? base.slice(0, base.lastIndexOf("/") + 1) : "";
    const out: string[] = [];
    for (const part of (dir + rel).split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") out.pop(); else out.push(part);
    }
    return out.join("/");
  };

  /** 在已渲染的章节里找锚点（id 优先，其次 <a name>） */
  const findFragment = (fragment: string): Element | null => {
    let id = fragment;
    try { id = decodeURIComponent(fragment); } catch { /* 保持原样 */ }
    for (const c of ((rendition.getContents() as unknown as any[]) ?? [])) {
      const doc: Document | undefined = c?.document;
      const node = doc?.getElementById(id) ?? doc?.querySelector(`a[name="${id.replace(/"/g, '\\"')}"]`);
      if (node) return node;
    }
    return null;
  };

  /** 章节异步排版，锚点可能晚一点才出现，轮询等它 */
  const waitForFragment = async (fragment: string, ms: number): Promise<Element | null> => {
    if (!fragment) return null;
    const until = Date.now() + ms;
    for (;;) {
      const node = findFragment(fragment);
      if (node) return node;
      if (Date.now() >= until) return null;
      await new Promise((r) => window.setTimeout(r, 120));
    }
  };

  /** 取锚点所在段落的正文（锚点本身常只是「〔1〕」这个回链标记） */
  const footnoteText = async (href: string, fragment: string): Promise<string> => {
    try {
      const doc = await book.load(href) as Document;
      const id = decodeURIComponent(fragment);
      const marker = doc.getElementById(id) ?? doc.querySelector(`a[name="${id.replace(/"/g, '\\"')}"]`);
      const block = (marker?.closest("p, li, dd, div, aside") ?? marker) as Element | null;
      let text = (block?.textContent ?? "").replace(/\s+/g, " ").trim()
        .replace(/^[〔\[（(]\s*\d+\s*[〕\]）)]\s*/, "");
      if (text.length < 12 && marker?.nextElementSibling) {
        text = (marker.nextElementSibling.textContent ?? "").replace(/\s+/g, " ").trim();
      }
      return text.slice(0, 1200);
    } catch { return ""; }
  };

  const flashTarget = (node: Element) => {
    // 锚点往往只是「〔1〕」两个字，高亮整段才有辨识度
    const block = (node.closest("p, li, dd, aside, h1, h2, h3, blockquote") ?? node) as Element;
    block.classList.add("tv-flash");
    window.setTimeout(() => block.classList.remove("tv-flash"), 1800);
  };

  /**
   * 拦下 iframe 内的链接：脚注不该让 iframe 自己滚动（那样翻页布局会乱、也回不来），
   * 改成在阅读器里定位到锚点所在页，并记下跳转前的位置。
   */
  async function followLink(event: MouseEvent, fallback: any): Promise<void> {
    if (gone) return;
    const anchor = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    const raw = (anchor.getAttribute("href") ?? "").trim();
    if (!raw || /^(?:https?:|mailto:|tel:|javascript:)/i.test(raw)) return;
    event.preventDefault();
    event.stopPropagation();
    const base = sectionHref();
    const here = ((rendition.currentLocation?.() as any)?.start?.cfi as string | undefined) ?? last.cfi;
    const hash = raw.indexOf("#");
    const file = hash >= 0 ? raw.slice(0, hash) : raw;
    const fragment = hash >= 0 ? raw.slice(hash + 1) : "";
    const href = resolveHref(base, file);
    const sameDoc = !file || (base !== "" && href === base);

    // 区分「注释」和普通内链（比如正文里指向别章的引用）：
    // 注释的锚点文字基本只是 [1]〔1〕① 这类标记，或者目标文件本身叫 note/注释
    const anchorText = (anchor.textContent ?? "").replace(/\s+/g, " ").trim();
    const markerLike = anchorText.length > 0 && anchorText.length <= 8 && !/[\u4e00-\u9fff]{2,}/.test(anchorText);
    const noteHref = /(?:^|[\/_.-])(?:note|notes|footnote|zhushi)/i.test(href) || /note|footnote/i.test(anchor.className);
    const isNote = fragment !== "" && (markerLike || noteHref);

    // 跳到某个锚点所在的页并闪一下
    const land = async (node: Element | null) => {
      if (!node) return;
      try {
        const contents = ((rendition.getContents() as unknown as any[]) ?? [])
          .find((c) => c?.document === node.ownerDocument) ?? fallback;
        const cfi = contents?.cfiFromNode?.(node, true);
        if (cfi) await rendition.display(cfi);
        flashTarget(node);
      } catch { /* 锚点异常就停在原处 */ }
    };

    if (!isNote) {
      // 普通内链：只翻页，不进返回栈（「返回正文」只服务注释）
      jumpStack.length = 0;
      notifyNav();
      try {
        await rendition.display(href);
        if (fragment) await land(await waitForFragment(fragment, 1600));
      } catch { /* 目标不可用就停在原处 */ }
      return;
    }

    // 注释：记下当前位置，跳完能一键回正文
    jumpStack.push(here);
    notifyNav();
    if (sameDoc) {
      await land(findFragment(fragment) ?? await waitForFragment(fragment, 800));
      return;
    }
    try {
      await rendition.display(href);
      const node = await waitForFragment(fragment, 2400);
      if (node) await land(node);
      else {
        // 锚点始终没渲染出来：退回浮层显示注释正文，别停在章节开头
        const text = await footnoteText(href, fragment);
        if (text) { jumpStack.pop(); notifyNav(); opts.onFootnote?.({ text, href }); }
      }
    } catch { /* 目标不可用就停在原处 */ }
  }

  const goBackToText = (): boolean => {
    const cfi = jumpStack.pop();
    if (!cfi) { notifyNav(); return false; }
    // 回到正文后立刻通知：栈空了按钮就该消失，不等翻页动画
    notifyNav();
    try {
      void rendition.display(cfi).then(() => { if (!gone) notifyNav(); }).catch(() => {});
    } catch { return false; }
    return true;
  };

  // 每次渲染新章节都要补一次主题（新增章节不会继承上一章的 style 标签）
  rendition.on("rendered", (_section: any, view: any) => {
    paintTheme(view?.contents);
    syncHighlights();
    void view?.contents?.document?.fonts?.ready.then(syncHighlights);
    // 翻页/重排后把朗读段落的高亮补回来
    if (listenCfi) { listenEl = null; paintListen(listenCfi, false); }

    // 脚注 / 内链：拦下 iframe 自身的导航，改成在阅读器里翻页定位
    const linkDoc: Document | undefined = view?.contents?.document;
    if (linkDoc && !(linkDoc as any).__tvLinkBound) {
      (linkDoc as any).__tvLinkBound = true;
      linkDoc.addEventListener("click", (event) => { void followLink(event as MouseEvent, view?.contents); }, true);
    }

    // 选区在 iframe 内部，外层收不到事件：在这里挂「选区被清空」和「点了别处」两种收起时机
    const doc: Document | undefined = view?.contents?.document;
    if (doc && !(doc as any).__tvDeselectBound) {
      (doc as any).__tvDeselectBound = true;
      let lastMoveMark = 0;
      const markIframeActivity = () => { if (!gone) opts.onActivity?.(); };
      doc.addEventListener("pointerdown", () => {
        markIframeActivity();
        opts.onSurfaceClick?.();
        opts.onDeselect?.();
      }, true);
      doc.addEventListener("wheel", (event) => {
        markIframeActivity();
        onWheel(event);
      }, { passive: false });
      // marks-pane 的 SVG 不接收指针事件，从正文命中实际的逐行高亮矩形。
      // 用 rAF 合并高频 mousemove，避免每像素同步触发布局回流。
      let hoverFrame = 0;
      let hoverClientX = 0;
      let hoverClientY = 0;
      const flushHover = () => {
        hoverFrame = 0;
        if (gone || !doc.getSelection()?.isCollapsed) {
          setHoveredHighlight(null);
          opts.onHighlightHover?.(null);
          return;
        }
        const highlights = Object.values(view.highlights ?? {}) as any[];
        if (!highlights.length) {
          setHoveredHighlight(null);
          opts.onHighlightHover?.(null);
          return;
        }
        const frame = view.iframe.getBoundingClientRect();
        const x = frame.left + hoverClientX;
        const y = frame.top + hoverClientY;
        for (const item of highlights) {
          for (const rect of highlightMarkRects(item.mark) as DOMRect[]) {
            if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
              setHoveredHighlight(item.element.dataset.id ?? null);
              opts.onHighlightHover?.({ id: item.element.dataset.id, rect: {
                left: rect.left, top: rect.top, width: rect.width, height: rect.height,
              } });
              return;
            }
          }
        }
        setHoveredHighlight(null);
        opts.onHighlightHover?.(null);
      };
      doc.addEventListener("mousemove", (event) => {
        const now = Date.now();
        if (now - lastMoveMark >= 1000) {
          lastMoveMark = now;
          markIframeActivity();
        }
        if (gone || event.buttons || !doc.getSelection()?.isCollapsed) {
          if (hoverFrame) { window.cancelAnimationFrame(hoverFrame); hoverFrame = 0; }
          setHoveredHighlight(null);
          opts.onHighlightHover?.(null);
          return;
        }
        hoverClientX = event.clientX;
        hoverClientY = event.clientY;
        if (!hoverFrame) hoverFrame = window.requestAnimationFrame(flushHover);
      });
      doc.addEventListener("mouseleave", () => {
        if (hoverFrame) { window.cancelAnimationFrame(hoverFrame); hoverFrame = 0; }
        setHoveredHighlight(null);
        opts.onHighlightHover?.(null);
      });
      // 双击高亮走真实 dblclick 事件，避免把两次独立单击误判成双击。
      doc.addEventListener("dblclick", (event) => {
        const highlights = Object.values(view.highlights ?? {}) as any[];
        if (!highlights.length) return;
        const frame = view.iframe.getBoundingClientRect();
        const x = frame.left + (event as MouseEvent).clientX;
        const y = frame.top + (event as MouseEvent).clientY;
        for (const item of highlights) {
          for (const rect of highlightMarkRects(item.mark)) {
            if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
              event.preventDefault();
              event.stopPropagation();
              opts.onHighlightDoubleClick?.(item.element.dataset.id);
              return;
            }
          }
        }
      });
      doc.addEventListener("keydown", (event) => {
        markIframeActivity();
        if (event.key === "F11") {
          event.preventDefault();
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "F11" }));
          return;
        }
        if (event.key === "Escape") {
          if (document.body.classList.contains("fullscreen")) {
            opts.onDeselect?.();
            const ev = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
            document.dispatchEvent(ev);
            if (!ev.defaultPrevented) window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
            return;
          }
          opts.onSurfaceClick?.();
          opts.onDeselect?.();
        }
      });
      // 松手就出字板：不等 epub.js 的 250ms 防抖
      doc.addEventListener("mouseup", () => reportSelection(view?.contents));
      doc.addEventListener("selectionchange", () => {
        const sel = doc.getSelection?.();
        if (!sel || sel.isCollapsed || !String(sel).trim()) {
          if (Date.now() < ignoreSelectionDeselectUntil) return;
          opts.onDeselect?.();
        }
      });
    }
  });

  /* ---------- 滚轮翻页 + 翻页动画 ---------- */

  const atFirstPage = () => last.atStart || (last.sectionIndex === 0 && last.pageInSection <= 1);
  const atLastPage = () => last.atEnd;

  let wheelLock = 0;
  const playTurn = (dir: number) => {
    if (gone) return;
    if (dir < 0 && atFirstPage()) return;
    if (dir > 0 && atLastPage()) return;
    const now = Date.now();
    if (now < wheelLock) return;
    wheelLock = now + 320;
    opts.onDeselect?.();
    stage.classList.remove("turn-next", "turn-prev", "turn-fade");
    const cls = turnAnimClass(dir, opts.transition ?? "slide");
    if (cls) {
      void stage.offsetWidth; // 强制重排，动画才能重播
      stage.classList.add(cls);
      window.setTimeout(() => stage.classList.remove(cls), 300);
    }
    if (dir > 0) void rendition.next();
    else void rendition.prev();
  };

  onWheel = (e: WheelEvent) => {
    if (gone) return;
    const d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (Math.abs(d) < 8) return;
    e.preventDefault();
    playTurn(d > 0 ? 1 : -1);
  };
  stage.addEventListener("wheel", onWheel, { passive: false });
  stage.addEventListener("pointerdown", (e) => {
    if (!gone && !(e.target instanceof Element && e.target.closest(".tv-highlight"))) opts.onSurfaceClick?.();
  });

  /** 应用排版：主题 + 字号 + 行距 */
  const applyTypography = (t: Typography) => {
    typo = { ...t };
    rendition.themes.fontSize(`${t.fontSize}%`);
    rendition.themes.override("line-height", String(t.lineHeight));
    paintTheme();
    // 外框也跟着换色，避免页面边缘露出旧底色
    container.style.background = READER_THEMES[t.theme].bg;
    syncHighlights();
  };
  applyTypography(typo);

  let spread = !opts.singleColumn && stage.clientWidth >= SPREAD_MIN_WIDTH;
  let signature = signatureOf(stage, spread, typo);
  let pagination: EpubPagination | null =
    opts.cachedPagination?.signature === signature && opts.cachedPagination.perSpine?.length
      ? { ...opts.cachedPagination }
      : null;

  let last: EpubLocateInfo = {
    cfi: opts.startCfi || "", percent: 0, atStart: false, atEnd: false,
    sectionIndex: 0, pageInSection: 1, pagesInSection: 1,
    globalPage: 0, totalPages: pagination ? sum(pagination.perSpine) : 0,
    imageBook: false, spread,
  };
  let lastEndSectionIndex = 0;
  let lastEndPageInSection = 1;

  // epub.js 的运行时返回数组，其声明文件误标为单个 Contents。
  const currentContents = () => rendition.getContents() as unknown as Contents[];
  let restoring = !!opts.startCfi && !!readerHooks.waitForLayout;
  rendition.on("relocated", (location: any) => {
    if (restoring || gone) return;
    syncHighlights();
    opts.onDeselect?.();
    const start = location?.start ?? {};
    const end = location?.end ?? {};
    const sectionIndex: number = start.index ?? 0;
    const endSectionIndex: number = end.index ?? sectionIndex;
    earlier.follow(sectionIndex);
    const displayed = start.displayed ?? {};
    const endDisplayed = end.displayed ?? {};
    const pageInSection: number = displayed.page ?? 1;
    const pagesInSection: number = displayed.total ?? 1;
    const endPageInSection: number = endDisplayed.page ?? pageInSection;
    const endPagesInSection: number = endDisplayed.total ?? pagesInSection;

    const mgr = (rendition as any)?.manager;
    const mgrContainer = mgr?.container as HTMLElement | undefined;
    const scrolledToEnd =
      !!mgrContainer &&
      mgr?.settings?.direction !== "rtl" &&
      mgrContainer.scrollWidth > 0 &&
      mgrContainer.scrollLeft + mgrContainer.clientWidth >= mgrContainer.scrollWidth - 2;
    const atEnd =
      !!location?.atEnd ||
      (spineLength > 0 &&
        endSectionIndex >= spineLength - 1 &&
        (endPageInSection >= endPagesInSection || scrolledToEnd));

    lastEndSectionIndex = endSectionIndex;
    lastEndPageInSection = endPageInSection;

    let refined = false;
    if (pagination && pagesInSection > 0 && pagination.perSpine[sectionIndex] !== pagesInSection) {
      pagination.perSpine[sectionIndex] = pagesInSection;
      refined = true;
    }

    const prog = resolveEpubProgress({
      perSpine: pagination?.perSpine,
      sectionIndex,
      pageInSection,
      endSectionIndex,
      endPageInSection,
      spread,
      atEnd,
    });
    const info: EpubLocateInfo = {
      cfi: start.cfi || "",
      percent: prog.percent,
      atStart: !!location?.atStart,
      atEnd,
      label: start.href ? decodeURIComponent(start.href).split("/").pop() : undefined,
      sectionIndex, pageInSection, pagesInSection,
      globalPage: prog.globalPage,
      totalPages: prog.totalPages,
      imageBook: false, spread,
    };
    last = info;
    opts.onRelocated(info);
    if (refined && pagination) opts.onPagination({ ...pagination, perSpine: [...pagination.perSpine] });
  });

  await rendition.display(opts.startCfi || undefined);
  if (restoring) {
    // 重排期间的临时位置不能覆盖上次保存的进度。
    await readerHooks.waitForLayout?.(currentContents());
    restoring = false;
    await rendition.display(opts.startCfi);
  }
  opts.onFirstPaint?.();
  earlier.start();

  /* ---------- 高亮 / 笔记 ---------- */

  /** 把 CFI 范围的首端提取出来，用于跳转 */
  const startCfiOf = (cfi: string): string => {
    const m = /^epubcfi\((.+)\)$/.exec(cfi.trim());
    if (!m) return cfi;
    const body = m[1];
    if (body.startsWith("(") && body.endsWith(")")) {
      const first = body.slice(1, -1).split(",")[0];
      return `epubcfi(${first})`;
    }
    return cfi;
  };

  /* ---------- 选区锚点 / 书签点锚点 / 后台重定位 ---------- */

  const editionFileHash = opts.editionFileHash ?? "";
  const contentIdentity: ContentIdentity | undefined = opts.contentIdentity;
  const selectionIndexCache = new WeakMap<Document, BuiltChapterTextIndex>();
  const fallbackChapterHashOf = (built: BuiltChapterTextIndex): string =>
    sha256HexSync(`tv:chapter-text:v1\n${normalizeForChapterHash(built.normalized)}`);
  const chapterInfoForIndex = (sectionIndex: number): {
    chapterHash?: string; chapterIndex: number; chapterHref?: string; chapterTitle?: string;
  } => {
    const byFind = contentIdentity?.chapters?.find((c) => c.index === sectionIndex);
    const byIndex = contentIdentity?.chapters?.[sectionIndex];
    const ch = byFind ?? byIndex;
    const spine: any = (spineItems as any[])[sectionIndex];
    const href = ch?.href ?? spine?.href;
    let title: string | undefined;
    try {
      const nav = (book.navigation as any)?.get?.(href);
      if (nav?.label) title = String(nav.label).trim() || undefined;
    } catch { /* ignore */ }
    return { chapterHash: ch?.textHash, chapterIndex: sectionIndex, chapterHref: href, chapterTitle: title };
  };
  const indexForDoc = (doc: Document): BuiltChapterTextIndex => {
    let built = selectionIndexCache.get(doc);
    if (!built) {
      built = buildChapterTextIndex(doc);
      selectionIndexCache.set(doc, built);
    }
    return built;
  };
  const sectionIndexForContents = (contents: any): number => {
    const section = contents?.section;
    if (typeof section?.index === "number") return section.index;
    if (section?.href) {
      const hit = (spineItems as any[]).findIndex((it: any) => it.href === section.href);
      if (hit >= 0) return hit;
    }
    return last.sectionIndex;
  };
  const anchorForSelection = (
    contents: any,
    doc: Document,
    range: Range,
    cfi: string,
  ): Anchor | undefined => {
    const sectionIndex = sectionIndexForContents(contents);
    const built = indexForDoc(doc);
    const info = chapterInfoForIndex(sectionIndex);
    const chapterHash = info.chapterHash ?? fallbackChapterHashOf(built);
    const anchor = captureAnchorFromRange({
      doc,
      range,
      fileHash: editionFileHash,
      chapterHash,
      chapterIndex: sectionIndex,
      chapterHref: info.chapterHref,
      chapterTitle: info.chapterTitle,
      cfi,
      percent: last.percent,
      index: built,
    });
    if (anchor && (!editionFileHash || !anchor.originFileHash)) delete anchor.originFileHash;
    return anchor;
  };

  const relocationCache = new Map<number, { chapter: RelocationChapter; built: BuiltChapterTextIndex; base: string }>();
  let relocationLoadPromise: Promise<Array<{ chapter: RelocationChapter; built: BuiltChapterTextIndex; base: string }>> | null = null;
  const loadRelocationChapter = async (index: number): Promise<{ chapter: RelocationChapter; built: BuiltChapterTextIndex; base: string } | undefined> => {
    if (relocationCache.has(index)) return relocationCache.get(index);
    const section: any = book.spine.get(index);
    if (!section) return undefined;
    let doc: Document;
    try {
      doc = await book.load(section.href) as Document;
    } catch {
      return undefined;
    }
    if (gone) return undefined;
    const built = indexForDoc(doc);
    const info = chapterInfoForIndex(index);
    const chapterHash = info.chapterHash ?? fallbackChapterHashOf(built);
    const base = section.cfiBase || `epubcfi(/6/${(index + 1) * 2}!/4/2)`;
    const entry = {
      chapter: {
        chapterIndex: index,
        chapterHash,
        chapterHref: info.chapterHref ?? section.href,
        chapterTitle: info.chapterTitle,
        index: { searchText: built.normalized, codePointCount: built.codePointCount },
      },
      built,
      base,
    };
    relocationCache.set(index, entry);
    return entry;
  };
  const loadAllRelocationChapters = async (): Promise<Array<{ chapter: RelocationChapter; built: BuiltChapterTextIndex; base: string }>> => {
    if (relocationLoadPromise) return relocationLoadPromise;
    relocationLoadPromise = (async () => {
      const indices = contentIdentity?.chapters?.length
        ? [...contentIdentity.chapters].map((c) => c.index).sort((a, b) => a - b)
        : Array.from({ length: spineLength }, (_, i) => i);
      const out: Array<{ chapter: RelocationChapter; built: BuiltChapterTextIndex; base: string }> = [];
      for (let i = 0; i < indices.length; i++) {
        if (gone) break;
        const entry = await loadRelocationChapter(indices[i]);
        if (entry) out.push(entry);
        if (i % 4 === 3) await new Promise((resolve) => window.setTimeout(resolve, 0));
      }
      return out;
    })();
    return relocationLoadPromise;
  };
  const percentForRelocationMatch = (chapterIndex: number, offset: number): number | undefined => {
    const chapters = contentIdentity?.chapters ?? [];
    const chapterLen = chapters.find((c) => c.index === chapterIndex)?.charCount ?? 1;
    const fraction = chapterLen > 0 ? Math.min(1, Math.max(0, offset / chapterLen)) : 0;
    if (pagination) {
      const total = sum(pagination.perSpine);
      if (total > 0) {
        const before = sum(pagination.perSpine.slice(0, chapterIndex));
        const pages = pagination.perSpine[chapterIndex] ?? 0;
        return Math.min(1, (before + pages * fraction) / total);
      }
    }
    const totalChapters = chapters.length || spineLength || 1;
    return Math.min(1, (chapterIndex + fraction) / totalChapters);
  };
  const pendingForCurrent = (reason: Placement["reason"]): Placement => ({
    editionFileHash,
    status: "pending",
    reason,
    hlc: { wall: 0, counter: 0 },
    deviceId: "",
    updatedAt: 0,
  });
  const relocateAnchor = async (anchor: Anchor): Promise<Placement> => {
    if (!editionFileHash) return pendingForCurrent("edition-missing");
    let sameEditionCfi: SameEditionCfiCheck | undefined;
    if (anchor.originFileHash === editionFileHash && anchor.originCfi) {
      let found = false;
      let textMatches = false;
      let spineIndex = anchor.chapterIndexHint;
      for (const c of (currentContents() as any[])) {
        try {
          const range = c?.range?.(anchor.originCfi) as Range | null;
          if (!range) continue;
          found = true;
          const expected = anchor.quoteNorm || normalizeForMatch(anchor.quote ?? "");
          if (expected === "") textMatches = true;
          else {
            const rangeDoc = range.startContainer.ownerDocument;
            if (rangeDoc) {
              try {
                const map = indexForDoc(rangeDoc).map;
                const start = map.offsetForDomPoint(range.startContainer, range.startOffset);
                const end = map.offsetForDomPoint(range.endContainer, range.endOffset);
                const mapped = map.chars.slice(start, end).join("").trim();
                textMatches = mapped === expected || normalizeForMatch(range.toString() ?? "") === expected;
              } catch {
                textMatches = normalizeForMatch(range.toString() ?? "") === expected;
              }
            } else {
              textMatches = normalizeForMatch(range.toString() ?? "") === expected;
            }
          }
          if (typeof c?.section?.index === "number") spineIndex = c.section.index;
          break;
        } catch { /* try next content */ }
      }
      if (found) {
        const info = chapterInfoForIndex(spineIndex ?? last.sectionIndex);
        sameEditionCfi = {
          valid: true,
          textMatches,
          spineIndex,
          chapterHash: anchor.chapterHash ?? info.chapterHash,
          chapterHref: info.chapterHref,
          chapterTitle: info.chapterTitle,
          cfi: anchor.originCfi,
          percent: last.percent,
        };
      } else {
        sameEditionCfi = { valid: false, textMatches: false };
      }
    }
    if (sameEditionCfi?.valid && sameEditionCfi.textMatches !== false) {
      const fast = decidePlacement({
        anchor,
        targetFileHash: editionFileHash,
        chapters: [],
        allowCrossChapter: opts.allowCrossChapter,
        sameEditionCfi,
        hlc: { wall: 0, counter: 0 },
        deviceId: "",
        updatedAt: 0,
      });
      if (fast.status !== "pending") return fast;
    }
    const loaded = await loadAllRelocationChapters();
    const chapters = loaded.map((entry) => entry.chapter);
    if (!chapters.length) return pendingForCurrent("chapter-unreadable");
    const makeCfi = (match: { chapterIndex: number; offset: number; charLength: number }): string | undefined => {
      const entry = relocationCache.get(match.chapterIndex);
      if (!entry) return undefined;
      const range = entry.built.map.rangeForSpan(match.offset, match.charLength);
      if (!range) return undefined;
      if (match.charLength > 0 && range.collapsed) return undefined;
      try {
        return new EpubCFI(range, entry.base).toString();
      } catch {
        return undefined;
      }
    };
    return decidePlacement({
      anchor,
      targetFileHash: editionFileHash,
      chapters,
      allowCrossChapter: opts.allowCrossChapter,
      sameEditionCfi,
      makeCfi,
      percentForMatch: percentForRelocationMatch,
      hlc: { wall: 0, counter: 0 },
      deviceId: "",
      updatedAt: 0,
    });
  };

  const applied = new Map<string, Highlight>();
  const highlightDecorations = new Map<string, () => void>();
  const removeHighlightDecoration = (cfi: string, id?: string) => {
    highlightDecorations.get(cfi)?.();
    highlightDecorations.delete(cfi);
    if (id) {
      highlightMarks.delete(id);
      if (hoveredHighlightId === id) setHoveredHighlight(null);
    }
  };
  /** 听书高亮：直接给段落加 class（epub.js 的 annotations.highlight 只接受范围 CFI，
      我们分段拿到的是点 CFI，传进去会被静默忽略） */

  const clearListen = () => {
    if (listenEl) { listenEl.classList.remove("tv-listen"); listenEl = null; }
    // 章节重渲染后旧引用失效，兜底清一遍
    for (const c of ((rendition.getContents() as unknown as any[]) ?? [])) {
      try { c.document?.querySelectorAll(".tv-listen").forEach((e: Element) => e.classList.remove("tv-listen")); }
      catch { /* 章节未就绪 */ }
    }
  };

  const followListen = (cfi: string) => {
    void rendition.display(cfi).then(() => {
      if (gone || listenCfi !== cfi) return;
      clearListen();
      paintListen(cfi, false);
    }).catch(() => { /* 章节已关闭或切换 */ });
  };

  /** 在当前渲染的章节里给该 CFI 所在段落打上 class；返回是否找到 */
  paintListen = (cfi: string, follow: boolean): boolean => {
    const contents = ((rendition.getContents() as unknown as any[]) ?? []);
    for (const c of contents) {
      let range: Range | null = null;
      try { range = c.range?.(cfi) ?? null; } catch { range = null; }
      if (!range) continue;
      const node = range.startContainer;
      const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
      // 只认段落级元素：加 div/td 会把整块容器染色
      const block = (el?.closest("p,li,blockquote,h1,h2,h3,h4,h5,h6,dd") ?? el) as HTMLElement | null;
      if (!block) continue;
      block.classList.add("tv-listen");
      listenEl = block;
      if (!follow) return true;
      // 长段落的边界会横跨多页；只检查当前朗读片段的 CFI 起点。
      // iframe 宽达整章，将局部坐标换算到外层正文舞台后判断是否可见。
      const point = range.cloneRange();
      point.collapse(true);
      const rect = point.getBoundingClientRect();
      const frame = (c.document?.defaultView?.frameElement ?? null) as HTMLElement | null;
      const fr = frame?.getBoundingClientRect();
      const viewport = stage.getBoundingClientRect();
      let offScreen: boolean;
      if (fr) {
        const left = fr.left + rect.left;
        const top = fr.top + rect.top;
        offScreen = left + rect.width < viewport.left - 1 || left > viewport.right + 1 || top + rect.height < viewport.top - 1 || top > viewport.bottom + 1;
      } else {
        const width = c.document?.documentElement?.clientWidth ?? window.innerWidth;
        offScreen = rect.right <= 1 || rect.left >= width - 1;
      }
      if (offScreen) {
        followListen(cfi);
      }
      return true;
    }
    return false;
  };

  const buildContextLoaders = (cfi: string, text: string, selectedRange: Range) => ({
    loadPassage: () => capturePassageContext(selectedRange, true),
    loadContext: async (signal: AbortSignal): Promise<ReadingContext> => {
      const empty: ReadingContext = { before: [], after: [] };
      const active = () => !gone && !signal.aborted;
      const doc = selectedRange.startContainer.ownerDocument;
      const index = new EpubCFI(cfi).spinePos;
      if (!active()) return empty;
      if (!doc?.body?.contains(selectedRange.startContainer)
        || !doc.body.contains(selectedRange.endContainer) || !Number.isInteger(index)
        || index < 0 || index >= spineLength || selectedRange.collapsed) throw new Error("无法定位 EPUB 选区");
      const end = readingChapterEnd(index, selectedRange, doc, tocEntries(true), resolveTocTarget);
      const prefix = doc.createRange();
      prefix.selectNodeContents(doc.body);
      prefix.setEnd(selectedRange.startContainer, selectedRange.startOffset);
      const suffix = doc.createRange();
      suffix.selectNodeContents(doc.body);
      suffix.setStart(selectedRange.endContainer, selectedRange.endOffset);
      if (end.marker) suffix.setEndBefore(end.marker);
      const [preceding, following] = await Promise.all([
        readingBlocks(prefix.cloneContents(), active),
        readingBlocks(suffix.cloneContents(), active),
      ]);
      if (!active()) return empty;
      const [before, after] = await Promise.all([
        earlier.lookup(index, text, preceding, signal),
        earlier.lookupFollowing(index, text, preceding, following, end, signal),
      ]);
      return active() ? { before, after } : empty;
    },
  });

  const highlightClickHit = (h: Highlight, mark: any, event?: MouseEvent) => {
    let rect: { left: number; top: number; width: number; height: number } | undefined;
    const rects = highlightMarkRects(mark);
    if (rects.length) {
      let chosen = rects[0];
      if (event && Number.isFinite(event.clientY)) {
        let best = Infinity;
        for (const r of rects) {
          const cy = r.top + r.height / 2;
          const dist = Math.abs(cy - event.clientY);
          if (dist < best) { best = dist; chosen = r; }
        }
      }
      rect = { left: chosen.left, top: chosen.top, width: chosen.width, height: chosen.height };
    } else if (event && Number.isFinite(event.clientX)) {
      rect = { left: event.clientX, top: event.clientY, width: 0, height: 0 };
    }
    let loaders: ReturnType<typeof buildContextLoaders> | undefined;
    for (const c of ((rendition.getContents() as unknown as any[]) ?? [])) {
      try {
        const range = c.range?.(h.cfi) as Range | null;
        if (range && !range.collapsed) {
          loaders = buildContextLoaders(h.cfi, h.text, range.cloneRange());
          break;
        }
      } catch { /* 章节未就绪 */ }
    }
    return { id: h.id, rect, ...(loaders ?? {}), ...(h.sync ? { sync: h.sync } : {}) };
  };

  const paintHighlight = (h: Highlight) => {
    if (!h.cfi || h.sync?.pending) return;
    const fill = HIGHLIGHT_COLORS[h.color] ?? HIGHLIGHT_COLORS["1"];
    const hasNote = highlightHasNote(h);
    const hasConflict = Boolean(h.sync?.conflict);
    const underline = highlightUnderlineColor(h.color, typo.theme);
    const conflictColor = highlightConflictColor(typo.theme);
    try {
      // 深色主题下 multiply 会把高亮压成黑块，改成 screen 提亮
      const blend = typo.theme === "dark" ? "screen" : "multiply";
      const annotation = rendition.annotations.highlight(
        h.cfi,
        { id: h.id },
        (event: MouseEvent) => {
          const directSvgClick = event?.target instanceof Element && Boolean(event.target.closest(".tv-highlight"));
          if (!directSvgClick) {
            const hasSelection = ((rendition.getContents() as unknown as any[]) ?? []).some((c) => {
              const sel = c?.window?.getSelection?.();
              return Boolean(sel && !sel.isCollapsed && String(sel).trim());
            });
            if (hasSelection) return;
          } else {
            event.stopPropagation();
            ignoreSelectionDeselectUntil = Date.now() + 500;
            for (const c of ((rendition.getContents() as unknown as any[]) ?? [])) {
              try { c?.window?.getSelection?.()?.removeAllRanges(); } catch { /* ignore */ }
            }
          }
          opts.onHighlightClick?.(highlightClickHit(h, annotation.mark, event));
        },
        "tv-highlight",
        { fill, "fill-opacity": typo.theme === "dark" ? "0.32" : "0.4", "mix-blend-mode": blend },
      ) as any;
      const attach = (mark: any) => {
        removeHighlightDecoration(h.cfi, h.id);
        if (!mark?.element) return;
        const cleanups: Array<() => void> = [];
        const group = mark.element as SVGGElement;
        group.classList.toggle("has-note", hasNote);
        group.classList.toggle("has-conflict", hasConflict);
        group.setAttribute("data-paper", typo.theme);
        group.style.setProperty("--tv-hl-bar", underline);
        group.style.setProperty("--tv-hl-conflict", conflictColor);
        highlightMarks.set(h.id, group);
        const onDoubleClick = (event: MouseEvent) => {
          if (!(event.target instanceof Element && event.target.closest(".tv-highlight"))) return;
          event.stopPropagation();
          event.preventDefault();
          opts.onHighlightDoubleClick?.(h.id);
        };
        group.addEventListener("dblclick", onDoubleClick);
        cleanups.push(() => group.removeEventListener("dblclick", onDoubleClick));
        cleanups.push(attachHighlightLines(mark, { underline: hasNote || hasConflict }));
        highlightDecorations.set(h.cfi, () => {
          for (const fn of cleanups) fn();
          group.classList.remove("is-hovered");
          if (highlightMarks.get(h.id) === group) highlightMarks.delete(h.id);
        });
      };
      annotation.on('attach', attach);
      annotation.on('detach', () => removeHighlightDecoration(h.cfi, h.id));
      attach(annotation.mark);
      applied.set(h.cfi, h);
      syncHighlights();
    } catch {
      /* 该 CFI 所在章节尚未渲染，忽略 */
    }
  };

  const unpaintHighlight = (h: Highlight) => {
    removeHighlightDecoration(h.cfi, h.id);
    try { rendition.annotations.remove(h.cfi, "highlight"); } catch { /* 未标注过 */ }
    applied.delete(h.cfi);
  };

  /** 重画所有高亮：尺寸/排版一变，epub.js 覆盖层里的坐标就旧了 */
  const repaintHighlights = () => {
    for (const h of [...applied.values()]) {
      unpaintHighlight(h);
      paintHighlight(h);
    }
  };

  for (const h of opts.highlights ?? []) paintHighlight(h);

  /**
   * 上报当前选区。epub.js 的 selected 事件自带 250ms 防抖（selectionchange 里 setTimeout 250），
   * 划完线要等这么久色板才出来，手感很钝；所以 mouseup 时自己算一次 CFI 立刻上报，
   * epub.js 的慢路径只留作兜底。
   */
  reportSelection = (contents: any, knownCfi?: string): void => {
    try {
      const sel = contents?.window?.getSelection?.();
      if (!sel || sel.isCollapsed) {
        opts.onDeselect?.();
        return;
      }
      const text = String(sel).trim();
      if (!text) {
        opts.onDeselect?.();
        return;
      }

      const range = sel.getRangeAt(0);
      let cfi = knownCfi ?? "";
      if (!cfi) {
        const base = (contents as any)?.cfiBase ?? (contents as any)?.section?.cfiBase;
        if (!base) return; // 拿不到 cfiBase 就交给 epub.js 的兜底路径
        cfi = new EpubCFI(range, base).toString();
      }

      const r = range.getBoundingClientRect();
      const selectedRange = range.cloneRange();
      const frame = contents?.document?.defaultView?.frameElement as HTMLElement | null;
      const base0 = frame ? frame.getBoundingClientRect() : ({ left: 0, top: 0 } as DOMRect);
      const doc: Document | undefined = contents?.document;
      const anchor = doc ? anchorForSelection(contents, doc, selectedRange, cfi) : undefined;
      opts.onSelectionAnchor?.(anchor);
      opts.onSelect?.({
        cfi,
        text,
        ...buildContextLoaders(cfi, text, selectedRange),
        rect: { left: base0.left + r.left, top: base0.top + r.top, width: r.width, height: r.height },
        anchor,
      });
    } catch {
      /* 选区读取失败就当作没有选中 */
    }
  };

  rendition.on("selected", (cfiRange: string, contents: any) => reportSelection(contents, cfiRange));

  const stopSelectionObserver = opts.onSelect ? readerHooks.observeSelection?.(
    currentContents,
    content => {
      opts.onActivity?.();
      reportSelection(content);
    },
    () => opts.onDeselect?.(),
  ) : undefined;

  /* ---------- 全文搜索 ---------- */

  interface IndexedSection {
    i: number;
    href: string;
    label: string;
    text: string;
  }

  let searchIndex: IndexedSection[] | null = null;
  let searchMarks: string[] = [];

  /** 建索引：逐章 load 后取纯文本，比每次搜索都重新解析便宜得多 */
  const buildSearchIndex = async (onProgress?: (done: number, total: number) => void): Promise<IndexedSection[]> => {
    if (searchIndex) return searchIndex;
    const items: any[] = (book.spine as any).spineItems ?? [];
    const out: IndexedSection[] = [];
    for (let i = 0; i < items.length; i++) {
      try {
        const doc: any = await withTimeoutMs(Promise.resolve(book.load(items[i].href)) as Promise<any>, 4000, null);
        const text = doc?.body ? String(doc.body.textContent ?? "") : "";
        const label = (items[i].href.split("/").pop() ?? "").replace(/\.x?html?$/i, "");
        out.push({ i, href: items[i].href, label, text });
      } catch {
        /* 单章读不出就跳过，不影响其余章节命中 */
      }
      onProgress?.(i + 1, items.length);
      if (i % 6 === 5) await idle();
    }
    searchIndex = out;
    return out;
  };

  const clearSearchMarks = () => {
    for (const cfiStr of searchMarks) {
      try { rendition.annotations.remove(cfiStr, "highlight"); } catch { /* 章节已卸载 */ }
    }
    searchMarks = [];
  };

  /** 把一串文本拼成章节内的「第几次命中」，跳转时据此在 DOM 里定位 */
  const search = async (
    query: string,
    onProgress?: (done: number, total: number) => void,
    opts?: { caseSensitive?: boolean; wholeWord?: boolean; scopeIndex?: number; limit?: number },
  ): Promise<SearchHit[]> => {
    const q = query.trim();
    if (!q) return [];
    const idx = await buildSearchIndex(onProgress);
    const limit = opts?.limit ?? 200;
    const needleRaw = q.replace(/\s+/g, " ");
    const hay = (s: string) => (opts?.caseSensitive ? s : s.toLowerCase()).replace(/\s+/g, " ");
    const needle = opts?.caseSensitive ? needleRaw : needleRaw.toLowerCase();
    const hits: SearchHit[] = [];

    for (const sec of idx) {
      if (typeof opts?.scopeIndex === "number" && sec.i !== opts.scopeIndex) continue;
      const text = hay(sec.text);
      let from = 0;
      let ordinal = 0;
      while (hits.length < limit) {
        const at = text.indexOf(needle, from);
        if (at < 0) break;
        const before = at > 0 ? text[at - 1] : " ";
        const after = at + needle.length < text.length ? text[at + needle.length] : " ";
        const wordy = opts?.wholeWord ? !/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after) : true;
        if (wordy) {
          const start = Math.max(0, at - 34);
          const end = Math.min(text.length, at + needle.length + 46);
          hits.push({
            sectionIndex: sec.i,
            href: sec.href,
            label: sec.label,
            snippet: `${start > 0 ? "…" : ""}${text.slice(start, at)}【${text.slice(at, at + needle.length)}】${text.slice(at + needle.length, end)}${end < text.length ? "…" : ""}`,
            ordinal: ordinal,
          });
          ordinal++;
        }
        from = at + Math.max(1, needle.length);
      }
      if (hits.length >= limit) break;
    }
    return hits;
  };

  /** 跳到某条结果，并把命中处标出来 */
  const revealHit = async (hit: SearchHit, query: string): Promise<void> => {
    clearSearchMarks();
    await rendition.display(hit.href);
    await new Promise<void>((r) => window.setTimeout(r, 150));

    const contents = (rendition.getContents() as unknown as any[])?.[0];
    const doc: Document | undefined = contents?.document;
    if (!doc?.body) return;

    // 拼接文本节点 → 与索引同样的空白归一化 → 找第 ordinal 次出现
    const nodes: Text[] = [];
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const t = walker.currentNode as Text;
      if (t.data) nodes.push(t);
    }
    const spans: { node: Text; start: number; end: number }[] = [];
    let concat = "";
    for (const n of nodes) {
      spans.push({ node: n, start: concat.length, end: concat.length + n.data.length });
      concat += n.data;
    }
    const pattern = query.trim().split(/\s+/).map(escapeRe).join("\\s+");
    let re: RegExp;
    try {
      re = new RegExp(pattern, "gi");
    } catch {
      return;
    }
    let m: RegExpExecArray | null = null;
    let seen = -1;
    for (let guard = 0; guard < 5000; guard++) {
      const next = re.exec(concat);
      if (!next) break;
      if (++seen === hit.ordinal) {
        m = next;
        break;
      }
      if (next.index === re.lastIndex) re.lastIndex++;
    }
    if (!m) return;

    const at = m.index;
    const posOf = (idx: number) => {
      const span = spans.find((s) => idx >= s.start && idx < s.end) ?? spans[spans.length - 1];
      return { node: span.node, offset: Math.max(0, Math.min(span.node.data.length, idx - span.start)) };
    };
    const startPos = posOf(at);
    const endPos = posOf(at + Math.max(0, m[0].length - 1));
    const range = doc.createRange();
    try {
      range.setStart(startPos.node, startPos.offset);
      range.setEnd(endPos.node, Math.min(endPos.node.data.length, endPos.offset + 1));
      const cfiRange = contents.cfiFromRange(range);
      rendition.annotations.highlight(cfiRange, { search: true }, () => {}, "tv-search-hit", {
        fill: "#ffb300",
        "fill-opacity": typo.theme === "dark" ? "0.34" : "0.45",
        "mix-blend-mode": typo.theme === "dark" ? "screen" : "multiply",
      });
      searchMarks.push(cfiRange);
    } catch {
      /* 标不出来也至少跳到了这一章 */
    }
    try {
      (startPos.node.parentElement ?? doc.body).scrollIntoView({ block: "center" });
    } catch {
      /* 个别视口不支持 */
    }
  };

  /**
   * 进/出全屏、拖窗口后要重画高亮：epub.js 只重排正文，
   * 覆盖层（SVG）里的坐标还是旧的。
   * 但重排是异步的 —— 立刻重画会被随后一次 re-render 打回旧位置，
   * 所以标记一个待重画标志，等布局稳定后再画。
   */
  let needRepaint = false;
  rendition.on("resized", () => {
    needRepaint = true;
    clearSearchMarks();
    window.setTimeout(() => {
      if (!needRepaint) return;
      repaintHighlights();
      needRepaint = false;
    }, 320);
  });

  // 重新分页/翻页结束后再兜一次，此时坐标才是最终的
  rendition.on("relocated", () => {
    if (!needRepaint) return;
    repaintHighlights();
    needRepaint = false;
  });

  let paginationJob = 0;
  const buildPagination = async () => {
    const job = ++paginationJob;
    const measuredSignature = signature;
    const perSpine = await measureSpine(book, stage.clientWidth, stage.clientHeight, typo);
    if (gone || job !== paginationJob || !perSpine.length) return;
    if (last.pagesInSection > 0 && last.sectionIndex >= 0 && last.sectionIndex < perSpine.length) {
      perSpine[last.sectionIndex] = last.pagesInSection;
    }
    pagination = { signature: measuredSignature, perSpine };
    opts.onPagination({ ...pagination });
    if (needRepaint) {
      repaintHighlights();
      needRepaint = false;
    }
    const prog = resolveEpubProgress({
      perSpine,
      sectionIndex: last.sectionIndex,
      pageInSection: last.pageInSection,
      endSectionIndex: lastEndSectionIndex,
      endPageInSection: lastEndPageInSection,
      spread,
      atEnd: last.atEnd,
    });
    last = { ...last, globalPage: prog.globalPage, totalPages: prog.totalPages, percent: prog.percent };
    opts.onRelocated(last);
  };

  if (!pagination) void buildPagination().catch(() => { /* 失败就退回章节名进度 */ });

  let resizeTimer: number | undefined;
  const onResize = () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      rendition.resize(stage.clientWidth, stage.clientHeight);
      const nextSpread = !opts.singleColumn && stage.clientWidth >= SPREAD_MIN_WIDTH;
      if (nextSpread !== spread) {
        spread = nextSpread;
        try { rendition.spread(spread ? "auto" : "none", SPREAD_MIN_WIDTH); } catch { /* 旧版忽略 */ }
      }
      const resized = signatureOf(stage, spread, typo);
      if (resized !== signature) {
        signature = resized;
        pagination = null;
        void buildPagination().catch(() => {});
      }
    }, 320);
  };
  window.addEventListener("resize", onResize);

  return {
    next: () => { if (atLastPage()) return; jumpStack.length = 0; notifyNav(); void rendition.next(); },
    prev: () => { if (atFirstPage()) return; jumpStack.length = 0; notifyNav(); void rendition.prev(); },
    percent: () => last.percent || 0,
    atStart: () => last.atStart,
    atEnd: () => last.atEnd,
    totalPages: () => (pagination ? sum(pagination.perSpine) : 0),
    globalPage: () => last.globalPage,
    pagination: () => pagination,
    addHighlight: (h: Highlight) => { unpaintHighlight(h); paintHighlight(h); },
    removeHighlight: (h: Highlight) => { unpaintHighlight(h); },
    setHighlightHover: (id: string | null) => { setHoveredHighlight(id); },
    highlightAtPoint: (clientX: number, clientY: number) => {
      try {
        const rawViews: any = rendition.views?.();
        const views: any[] = rawViews && typeof rawViews.all === "function"
          ? rawViews.all()
          : Array.isArray(rawViews) ? rawViews : [];
        for (const view of views) {
          const items = Object.values(view?.highlights ?? {}) as any[];
          for (const item of items) {
            const id = item?.element?.dataset?.id as string | undefined;
            if (!id) continue;
            for (const rect of highlightMarkRects(item.mark)) {
              if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) return id;
            }
          }
        }
      } catch { /* 章节尚未就绪 */ }
      return null;
    },
    canGoBack: () => jumpStack.length > 0,
    goBack: goBackToText,
    setListenHighlight: (cfi: string | null, follow = false) => {
      clearListen();
      listenCfi = cfi;
      if (!cfi) return true;
      if (paintListen(cfi, follow)) return true;
      // 不在当前章节：翻过去，等渲染完成后再画。
      if (follow) followListen(cfi);
      return false;
    },
    display: (cfi: string) => {
      const h = (opts.highlights ?? []).find((x) => x.id === cfi);
      if (h?.sync?.pending) return;
      if (!cfi) return;
      void rendition.display(startCfiOf(cfi));
    },
    capturePointAnchor: (): Anchor | undefined => {
      const cfi = last.cfi;
      if (!cfi) return undefined;
      let doc: Document | undefined;
      let range: Range | undefined;
      for (const c of (currentContents() as any[])) {
        try {
          const r = c?.range?.(cfi) as Range | null;
          if (r) {
            doc = c?.document ?? r.startContainer?.ownerDocument;
            range = r.cloneRange();
            try { range.collapse(true); } catch { /* keep range */ }
            break;
          }
        } catch { /* try next */ }
      }
      if (!doc || !range) return undefined;
      const built = indexForDoc(doc);
      const sectionIndex = last.sectionIndex;
      const info = chapterInfoForIndex(sectionIndex);
      const chapterHash = info.chapterHash ?? fallbackChapterHashOf(built);
      const anchor = capturePointAnchorAt({
        doc,
        range,
        fileHash: editionFileHash,
        chapterHash,
        chapterIndex: sectionIndex,
        chapterHref: info.chapterHref,
        chapterTitle: info.chapterTitle,
        cfi,
        percent: last.percent,
        index: built,
      });
      if (anchor && (!editionFileHash || !anchor.originFileHash)) delete anchor.originFileHash;
      return anchor;
    },
    relocateAnchor,
    currentLabel: () => last.label ?? "",
    speechChapter: async (options = {}) => {
      const anchor = options.cfi || last.cfi;
      const section = book.spine.get(anchor || last.sectionIndex);
      if (!section || gone) throw new Error("无法读取当前章节");
      // Read the unpaginated source, without highlight wrappers or layout-generated nodes.
      const doc = await book.load(section.href) as Document;
      if (gone) throw new Error("阅读位置已关闭，请重新选择");
      const compare = new EpubCFI().compare.bind(new EpubCFI());
      const segments = speechSegments(doc, range => new EpubCFI(range, section.cfiBase).toString(),
        anchor && !options.fromStart ? point => compare(point, anchor) : undefined);
      if (!segments.length) throw new Error("这一章没有可朗读的文字。");
      let startIndex = 0;
      if (anchor && !options.fromStart) {
        for (let i = 0; i < segments.length; i++) {
          if (compare(segments[i].cfi, anchor) <= 0) startIndex = i; else break;
        }
      }
      const label = (book.navigation as any)?.get(section.href)?.label?.trim() || doc.querySelector('h1,h2,h3')?.textContent?.trim() || last.label || "正文";
      return { href: section.href, label, segments, startIndex };
    },
    toc: () => tocEntries(),
    setTypography: (t: Typography) => {
      applyTypography(t);
      repaintHighlights();
      signature = signatureOf(stage, spread, typo);
      pagination = null;
      void buildPagination().catch(() => { /* 量不出来就退回章节名进度 */ });
      if (last.cfi) void rendition.display(last.cfi);
    },
    cfi: () => last.cfi,
    search: (q, onProgress, opts) => search(q, onProgress, opts),
    revealHit: (hit, q) => revealHit(hit, q),
    percentFor: (cfi: string) => {
      const m = /^epubcfi\(\/(\d+)\/(\d+)/.exec(cfi);
      if (!m) return 0;
      const spinePos = Math.max(0, parseInt(m[2], 10) / 2 - 1);
      if (!pagination) return spinePos / Math.max(1, (book.spine as any)?.length ?? 1);
      const total = sum(pagination.perSpine);
      if (!total) return 0;
      return Math.min(1, sum(pagination.perSpine.slice(0, spinePos)) / total);
    },
    destroy: () => {
      gone = true;
      earlier.stop();
      stopSelectionObserver?.();
      window.cancelAnimationFrame(highlightSyncFrame);
      stage.removeEventListener("animationend", syncHighlights);
      stage.removeEventListener("animationcancel", syncHighlights);
      for (const cleanup of highlightDecorations.values()) cleanup();
      highlightDecorations.clear();
      highlightMarks.clear();
      hoveredHighlightId = null;
      window.clearTimeout(resizeTimer);
      window.removeEventListener("resize", onResize);
      try { rendition.destroy(); } catch { /* 已销毁 */ }
      try { book.destroy(); } catch { /* 已销毁 */ }
    },
  };
}

/** 给可能永不落定的 Promise 加截止时间，超时抛可读错误 */
function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { window.clearTimeout(timer); resolve(value); },
      (error) => { window.clearTimeout(timer); reject(error); },
    );
  });
}

/** 打开 EPUB：自动判断文字书 / 图片书 */
export async function openEpub(
  container: HTMLElement,
  bytes: ArrayBuffer,
  opts: EpubOptions,
): Promise<EpubHandle> {
  container.innerHTML = "";
  const book: Book = ePub(bytes);
  // epub.js 的 book.ready 在包装/目录解析异常时会永远挂着（异常被吞进内部
  // Promise），界面就成了「点了没反应」。这里给它一个截止时间，失败时报出来。
  await withDeadline(Promise.resolve(book.ready), 20000,
    "打开超时：这本书的容器或目录结构解析失败（目录文件扩展名不规范时常见）");

  const meta: any = await withDeadline(Promise.resolve(book.loaded.metadata), 10000, "读取书目信息超时");
  opts.onReady({
    title: (meta?.title || "").trim(),
    author: (meta?.creator || "").trim() || "未知作者",
  });

  const imageBook = await detectImageBook(book);
  return imageBook ? openComic(container, book, opts) : openText(container, book, opts);
}

/** 只做分页测量（性能验证用） */
export async function measureEpubPages(
  bytes: ArrayBuffer,
  width: number,
  height: number,
): Promise<{ signature: string; perSpine: number[] }> {
  const book: Book = ePub(bytes);
  await book.ready;
  try {
    const imageBook = await detectImageBook(book);
    const items: any[] = (book.spine as any).spineItems ?? [];
    const perSpine = imageBook ? items.map(() => 1) : await measureSpine(book, width, height);
    return { signature: `${Math.round(width)}x${Math.round(height)}`, perSpine };
  } finally {
    try { book.destroy(); } catch { /* 已销毁 */ }
  }
}
