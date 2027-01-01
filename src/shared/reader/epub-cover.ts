import ePub, { Book } from "epubjs";

/**
 * 从 EPUB 内取封面图字节。
 *
 * 不用 epub.js 的 coverUrl()：它要靠 archive.createUrl 建 blob URL，
 * 遇到部分书（例如漫画）会报 File not found，封面就空了。
 * 这里直接读 zip：container.xml → OPF → 按 5 条规则挑封面 →
 * 取该条目字节，全程不解压整包。
 */
export async function extractEpubCover(bytes: ArrayBuffer): Promise<Uint8Array | undefined> {
  let book: Book | undefined;
  try {
    book = ePub(bytes);
    await book.ready;
    const zip: any = (book as any).archive?.zip;
    if (!zip || typeof zip.file !== "function") return undefined;

    /** 规范化路径：消掉 ./ 与 ../，去掉前导斜杠 */
    const norm = (p: string): string => {
      const out: string[] = [];
      for (const seg of p.split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") { out.pop(); continue; }
        out.push(seg);
      }
      return out.join("/");
    };
    const join = (base: string, href: string): string => {
      let h = href.trim();
      try { h = decodeURIComponent(h); } catch { /* 原样用 */ }
      return norm(h.startsWith("/") ? h.slice(1) : base + h);
    };
    const readText = async (p: string): Promise<string> => {
      const f = zip.file(p);
      return f && f.dir === false ? ((await f.async("string")) as string) : "";
    };
    /** 封面页（xhtml）里的第一张图 */
    const imagesInPage = async (pagePath: string): Promise<string[]> => {
      const html = await readText(pagePath);
      if (!html) return [];
      const dir = pagePath.includes("/") ? pagePath.slice(0, pagePath.lastIndexOf("/") + 1) : "";
      const out: string[] = [];
      for (const m of html.matchAll(/<img[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) out.push(join(dir, m[1]));
      for (const m of html.matchAll(/<image[^>]*\bxlink:href\s*=\s*["']([^"']+)["']/gi)) out.push(join(dir, m[1]));
      return out;
    };

    const container = await readText("META-INF/container.xml");
    const opfPathMatch = /<rootfile[^>]*full-path\s*=\s*["']([^"']+)["']/i.exec(container);
    if (!opfPathMatch) return undefined;
    const opfPath = norm(opfPathMatch[1]);
    const opf = await readText(opfPath);
    if (!opf) return undefined;
    const baseDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";

    const doc = new DOMParser().parseFromString(opf, "application/xml");
    const items = Array.from(doc.getElementsByTagName("item")).map((el) => {
      const href = el.getAttribute("href") ?? "";
      return {
        id: el.getAttribute("id") ?? "",
        type: el.getAttribute("media-type") ?? "",
        props: el.getAttribute("properties") ?? "",
        path: join(baseDir, href),
      };
    });
    const isImg = (t: string): boolean => /^image\//i.test(t);
    const coverId = Array.from(doc.getElementsByTagName("meta"))
      .find((m) => (m.getAttribute("name") ?? "").toLowerCase() === "cover")
      ?.getAttribute("content") ?? "";

    const candidates: string[] = [];

    // ① manifest 里 properties="cover-image"（EPUB3 标准写法）
    for (const it of items) if (isImg(it.type) && /\bcover-image\b/.test(it.props)) candidates.push(it.path);

    // ② <meta name="cover" content="id">（EPUB2 老写法，国内书最常见）
    if (coverId) {
      const it = items.find((x) => x.id === coverId);
      if (it && isImg(it.type)) candidates.push(it.path);
    }

    // ③ guide 的 type="cover"，href 可能是图片，也可能是封面页
    const guide = Array.from(doc.getElementsByTagName("reference"))
      .find((r) => (r.getAttribute("type") ?? "").toLowerCase() === "cover");
    if (guide) {
      const p = join(baseDir, guide.getAttribute("href") ?? "");
      const it = items.find((x) => x.path === p);
      if (it && isImg(it.type)) candidates.push(p);
      else if (/\.x?html?$/i.test(p)) candidates.push(...(await imagesInPage(p)));
    }

    // ④ 文件名里带 cover / front 的图片
    for (const it of items) if (isImg(it.type) && /(^|\/)(cover|front)/i.test(it.path)) candidates.push(it.path);

    // ⑤ spine 第一页里的第一张图（漫画常把封面做成纯图片页）
    const firstRef = doc.getElementsByTagName("itemref")[0]?.getAttribute("idref") ?? "";
    const firstItem = items.find((x) => x.id === firstRef);
    if (firstItem && /\.x?html?$/i.test(firstItem.path)) candidates.push(...(await imagesInPage(firstItem.path)));

    for (const p of candidates) {
      const f = zip.file(p);
      if (!f || f.dir !== false) continue;
      const buf: Uint8Array = await f.async("uint8array");
      // 太小的多半是分隔符/透明占位图
      if (buf && buf.length > 1024) return buf;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    try { book?.destroy(); } catch { /* 已销毁 */ }
  }
}
