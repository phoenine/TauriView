import type { Book } from "epubjs";
import {
  SPREAD_MIN_WIDTH,
  signatureOf,
  turnAnimClass,
  type EpubHandle,
  type EpubLocateInfo,
  type EpubOptions,
} from "./theme";

const MIN_PAGE_WIDTH = 420;
/** blob 缓存上限：当前跨页前后各留几张 */
const BLOB_CACHE_MAX = 8;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const idle = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * 图片书（漫画/画册）：自排单页/双页 + 懒取图 + blob LRU。
 *  1. 页数 = spine 长度，打开瞬间就确定，不需要先解析全书
 *  2. 图片路径「章节 → zip 内路径」懒解析：先解析当前跨页，其余后台补
 *  3. blob 只在需要时创建，LRU 保留最近 8 张（约 5 MB），不再为全书建 blob
 *  4. 解析结果（路径表）持久化，二次打开直接命中
 */
export async function openComic(
  container: HTMLElement,
  book: Book,
  opts: EpubOptions,
): Promise<EpubHandle> {
  const items: any[] = (book.spine as any).spineItems ?? [];
  const total = items.length;

  // 路径表：null 表示还没解析
  const sig = opts.pageMapSig ?? "";
  const cached = opts.cachedPageMap && opts.cachedPageMap.sig === sig ? opts.cachedPageMap : undefined;
  const paths: (string | null)[] =
    cached && cached.paths.length === total ? [...cached.paths] : new Array(total).fill(null);
  const multi = new Set<number>(cached?.multi ?? []);
  let remaining = paths.filter((p) => p === null).length;

  // zip 索引查询（不解压，只查是否存在）；不可用时退回 createUrl 校验
  let canQueryZip = false;
  try {
    const z = (book as any).archive?.zip;
    canQueryZip = !!(z && typeof z.file === "function");
  } catch {
    canQueryZip = false;
  }
  const zipHas = (p: string): boolean => {
    if (!canQueryZip || !p) return false;
    try {
      const f = (book as any).archive.zip.file(p);
      // JSZip 对目录也返回对象，必须排除目录项
      return !!(f && f.dir === false);
    } catch {
      return false;
    }
  };

  /** 规范化路径：消掉 ./ 与 ../，去掉前导斜杠 */
  const normalize = (p: string): string => {
    const out: string[] = [];
    for (const seg of p.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") { out.pop(); continue; }
      out.push(seg);
    }
    return out.join("/");
  };

  /** 单章解析超时保护：某章卡住不能拖死整个枚举 */
  const withTimeout = <T,>(p: Promise<T>, ms: number, fallback: T): Promise<T> =>
    Promise.race([p, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);

  /** 解析某一章的图片路径（优先用 zip 索引校验，避免为校验而解压图片） */
  const resolvePath = async (i: number): Promise<string | null> => {
    const item = items[i];
    if (!item) return null;
    try {
      const doc: any = await withTimeout(Promise.resolve(book.load(item.href)) as Promise<any>, 4000, null);
      if (!doc) { paths[i] = ""; return ""; }
      const body = doc?.body;
      const els = body ? Array.from(body.querySelectorAll("img, svg image, image")) as Element[] : [];
      if (!els.length) { paths[i] = ""; return ""; }

      // 一章多图：记下来（当前仍按 1 页处理，先暴露事实）
      if (els.length > 1) multi.add(i);

      const el: any = els[0];
      const raw: string =
        el.getAttribute?.("src") || el.getAttribute?.("xlink:href") || el.getAttribute?.("href") || "";
      if (!raw) { paths[i] = ""; return ""; }

      const dir = item.href.includes("/") ? item.href.slice(0, item.href.lastIndexOf("/")) : "";
      const joined = raw.startsWith("/") ? raw.slice(1) : dir ? `${dir}/${raw}` : raw;
      const root: string = (book as any).path?.directory || "";

      // 统一规范化：zip 里的键既不带前导斜杠，也不含 .. 段
      const candidates = Array.from(new Set([
        normalize(root + joined),
        normalize(joined),
        normalize(raw),
        normalize(root + raw),
      ])).filter(Boolean);
      let picked = "";
      if (canQueryZip) {
        for (const cand of candidates) {
          if (cand && zipHas(cand)) { picked = cand; break; }
        }
      }
      // zip 索引不可用（或索引里没命中）时，用 createUrl 试一次；它可能挂起，必须加超时
      if (!picked && !canQueryZip) {
        for (const cand of candidates) {
          if (!cand) continue;
          try {
            const url = await withTimeout(
              (book.archive as any).createUrl(cand, { base64: false }) as Promise<string>,
              1500,
              "",
            );
            if (url && String(url).startsWith("blob:")) {
              picked = cand;
              URL.revokeObjectURL(url);
              break;
            }
          } catch { /* 试下一个候选 */ }
        }
      }
      paths[i] = picked;
      return picked;
    } catch {
      paths[i] = "";
      return "";
    }
  };

  // blob LRU：直接读 zip 条目字节（不经过 epub.js 的 archive，后者在本类 EPUB 上会误报找不到文件）
  const blobs = new Map<number, string>();

  const readAsObjectUrl = async (path: string): Promise<string | undefined> => {
    const zip = (book as any).archive?.zip;
    if (zip && typeof zip.file === "function") {
      try {
        const entry = zip.file(path);
        if (entry && entry.dir === false) {
          const blob: Blob = await entry.async("blob");
          return URL.createObjectURL(blob);
        }
      } catch {
        /* 落到 epub.js 退路 */
      }
    }
    try {
      const url = await withTimeout(
        (book.archive as any).createUrl(path, { base64: false }) as Promise<string>,
        1500,
        "",
      );
      return url ? String(url) : undefined;
    } catch {
      return undefined;
    }
  };

  const getBlob = async (i: number): Promise<string | undefined> => {
    const hit = blobs.get(i);
    if (hit) { blobs.delete(i); blobs.set(i, hit); return hit; }
    if (!paths[i]) await resolvePath(i);
    const p = paths[i];
    if (!p) return undefined;
    const url = await readAsObjectUrl(p);
    if (!url) return undefined;
    blobs.set(i, url);
    while (blobs.size > BLOB_CACHE_MAX) {
      const first = blobs.entries().next().value as [number, string] | undefined;
      if (!first) break;
      blobs.delete(first[0]);
      URL.revokeObjectURL(first[1]);
    }
    return url;
  };

  let index = 0;
  const saved = opts.startCfi?.match(/^page-(\d+)$/);
  if (saved) index = Math.min(Math.max(parseInt(saved[1], 10), 0), Math.max(total - 1, 0));

  const stage = document.createElement("div");
  stage.className = "comic-stage";
  stage.style.cssText =
    "position:absolute;inset:0;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);" +
    "grid-template-rows:minmax(0,1fr);" +
    "gap:6px;background:#12161b;padding:6px;box-sizing:border-box;overflow:hidden;";
  container.innerHTML = "";
  container.appendChild(stage);

  let spread = false;
  let firstPaintDone = false;
  let enumerating = false;
  let paused = false;
  let disposed = false;

  const decideSpread = () => {
    spread = !opts.singleColumn && container.clientWidth >= SPREAD_MIN_WIDTH && container.clientWidth / 2 >= MIN_PAGE_WIDTH;
  };

  const emit = () => {
    const shown = spread ? 2 : 1;
    const info: EpubLocateInfo = {
      cfi: `page-${index}`,
      percent: total ? Math.min(1, (index + shown) / total) : 0,
      atStart: index <= 0,
      atEnd: index + shown >= total,
      label: `第 ${index + 1}${shown > 1 ? `-${Math.min(index + 2, total)}` : ""} 页`,
      sectionIndex: index,
      pageInSection: 1,
      pagesInSection: shown,
      globalPage: index + 1,
      totalPages: total,
      imageBook: true,
      spread,
    };
    opts.onRelocated(info);
  };

  let wheelLock = 0;
  const onWheel = (e: WheelEvent) => {
    if (disposed) return;
    const d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (Math.abs(d) < 8) return;
    e.preventDefault();
    const delta = d > 0 ? (spread ? 2 : 1) : -(spread ? 2 : 1);
    const nextIndex = Math.min(Math.max(index + delta, 0), Math.max(total - 1, 0));
    if (nextIndex === index || (d > 0 && index + (spread ? 2 : 1) >= total)) return;
    const now = Date.now();
    if (now < wheelLock) return;
    wheelLock = now + 320;
    stage.classList.remove("turn-next", "turn-prev", "turn-fade");
    const comicCls = turnAnimClass(d > 0 ? 1 : -1, opts.transition ?? "slide");
    if (comicCls) {
      void stage.offsetWidth;
      stage.classList.add(comicCls);
      window.setTimeout(() => stage.classList.remove(comicCls), 300);
    }
    index = nextIndex;
    void paint();
  };
  stage.addEventListener("wheel", (e) => {
    if (!disposed) opts.onActivity?.();
    onWheel(e);
  }, { passive: false });
  stage.addEventListener("pointerdown", () => {
    if (!disposed) {
      opts.onActivity?.();
      opts.onSurfaceClick?.();
    }
  });

  const paint = async () => {
    if (disposed) return;
    paused = true;
    decideSpread();
    const shown = spread ? 2 : 1;
    stage.innerHTML = "";
    const cells: { box: HTMLElement; slot: HTMLElement }[] = [];

    for (let k = 0; k < shown; k++) {
      const cell = document.createElement("div");
      cell.style.cssText =
        "min-width:0;min-height:0;display:flex;align-items:center;justify-content:center;overflow:hidden;";
      const slot = document.createElement("div");
      slot.style.cssText = "color:#7b8698;font-size:12px;";
      slot.textContent = "载入中…";
      cell.appendChild(slot);
      stage.appendChild(cell);
      cells.push({ box: cell, slot });
    }

    emit();

    for (let k = 0; k < shown; k++) {
      const idx = index + k;
      if (idx >= total) break;
      const url = await getBlob(idx);
      if (disposed) return;
      const cell = cells[k];
      if (!cell.box.isConnected) continue;
      if (!url) {
        cell.slot.textContent = "";
        continue;
      }
      const img = document.createElement("img");
      img.src = url;
      img.alt = "";
      img.style.cssText = "max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;display:block;";
      cell.box.replaceChildren(img);
      if (!firstPaintDone) {
        firstPaintDone = true;
        opts.onFirstPaint?.();
      }
    }

    paused = false;

    // 空闲预取下一跨页，连翻时几乎零等待
    const ahead = index + (spread ? 2 : 1);
    for (let k = 0; k < (spread ? 2 : 1); k++) {
      const idx = ahead + k;
      if (idx < total) {
        window.setTimeout(() => { if (!disposed) void getBlob(idx); }, 200);
      }
    }
  };

  /** 后台补全路径表（可被翻页暂停） */
  const enumerate = async () => {
    if (enumerating || !remaining) return;
    enumerating = true;
    for (let i = 0; i < total; i++) {
      if (disposed) break;
      if (paths[i] === null) {
        while (paused) await sleep(60); // 用户翻页时让路
        await resolvePath(i);
        remaining--;
      }
      if (i % 8 === 7) await idle();
    }
    enumerating = false;
    // 无论是否有极个别章节解析失败，都把当前结果落盘（失败项记为 ""）
    if (!disposed) {
      opts.onPageMap?.({
        sig,
        paths: paths.map((p) => p ?? ""),
        multi: Array.from(multi).sort((a, b) => a - b),
      });
    }
  };

  void paint();
  // 首屏就绪后再开始后台枚举，避免和首屏抢资源
  window.setTimeout(() => { void enumerate(); }, 600);

  const step = (dir: 1 | -1) => {
    const delta = (spread ? 2 : 1) * dir;
    const next = Math.min(Math.max(index + delta, 0), Math.max(total - 1, 0));
    if (next === index) return;
    index = next;
    void paint();
  };

  let resizeTimer: number | undefined;
  const onResize = () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => { void paint(); }, 220);
  };
  window.addEventListener("resize", onResize);

  return {
    next: () => step(1),
    prev: () => step(-1),
    percent: () => (total ? Math.min(1, (index + (spread ? 2 : 1)) / total) : 0),
    atStart: () => index <= 0,
    atEnd: () => index + (spread ? 2 : 1) >= total,
    totalPages: () => total,
    globalPage: () => index + 1,
    pagination: () => ({ signature: signatureOf(container, spread), perSpine: paths.map(() => 1) }),
    addHighlight: () => { /* 漫画为整页图，暂不支持文字高亮 */ },
    removeHighlight: () => { /* 同上 */ },
    setListenHighlight: () => false, /* 漫画没有可高亮的正文 */
    canGoBack: () => false,
    goBack: () => false,
    display: (cfi: string) => {
      const m = /^page-(\d+)$/.exec(cfi);
      if (!m) return;
      index = Math.min(Math.max(parseInt(m[1], 10), 0), Math.max(total - 1, 0));
      void paint();
    },
    currentLabel: () => `第 ${index + 1} 页`,
    cfi: () => `page-${index}`,
    search: async () => [],
    revealHit: async () => { /* 图片书没有可搜的文本 */ },
    toc: () => [],
    setTypography: () => { /* 漫画整页图，无排版参数 */ },
    percentFor: (cfi: string) => {
      const m = /^page-(\d+)$/.exec(cfi);
      const n = m ? parseInt(m[1], 10) : index;
      return total > 0 ? Math.min(1, (n + 1) / total) : 0;
    },
    destroy: () => {
      disposed = true;
      window.clearTimeout(resizeTimer);
      window.removeEventListener("resize", onResize);
      for (const url of blobs.values()) URL.revokeObjectURL(url);
      blobs.clear();
      stage.innerHTML = "";
      try { book.destroy(); } catch { /* 已销毁 */ }
    },
  };
}
