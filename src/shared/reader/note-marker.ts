interface HighlightMarkElement {
  element: SVGGElement;
}

const LINE_CLASS = "tv-hl-underline";

/**
 * 在 epub.js 高亮 SVG 组内部绘制贴合每行底边的下划线（仅装饰 rect，不写入 EPUB DOM/CFI）。
 * 只根据已有 rect 同步 line 子节点；epub.js 重排清空 rect 后会自动按新坐标补回。
 */
export function attachHighlightUnderline(mark: HighlightMarkElement): () => void {
  const group = mark.element;
  if (!group) return () => {};
  const doc = group.ownerDocument;
  let syncing = false;
  let frame = 0;
  let lastKey = "";

  const rectsOf = (): SVGRectElement[] =>
    Array.from(group.children).filter((node): node is SVGRectElement => node.tagName.toLowerCase() === "rect");

  const sync = () => {
    frame = 0;
    if (syncing || !group.isConnected) return;
    const rects = rectsOf();
    const key = rects.map((rect) =>
      `${rect.getAttribute("x")},${rect.getAttribute("y")},${rect.getAttribute("width")},${rect.getAttribute("height")}`
    ).join("|");
    const lines = Array.from(group.children).filter(
      (node): node is SVGLineElement => node.tagName.toLowerCase() === "line" && node.classList.contains(LINE_CLASS),
    );
    if (key === lastKey && lines.length === rects.length) return;
    syncing = true;
    for (const line of lines) line.remove();
    for (const rect of rects) {
      const x = Number(rect.getAttribute("x") ?? 0);
      const y = Number(rect.getAttribute("y") ?? 0);
      const width = Number(rect.getAttribute("width") ?? 0);
      const height = Number(rect.getAttribute("height") ?? 0);
      if (!(width > 0) || !(height > 0)) continue;
      const line = doc.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("class", LINE_CLASS);
      line.setAttribute("aria-hidden", "true");
      line.setAttribute("x1", String(x + 0.5));
      line.setAttribute("x2", String(x + width - 0.5));
      // 1.85px 描边中心线落在 rect 底边内侧，贴合文字矩形不越界。
      const bottom = y + height - 0.925;
      line.setAttribute("y1", String(bottom));
      line.setAttribute("y2", String(bottom));
      group.appendChild(line);
    }
    lastKey = key;
    syncing = false;
  };

  const schedule = () => { if (!frame) frame = window.requestAnimationFrame(sync); };
  const observer = new MutationObserver(schedule);
  observer.observe(group, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["x", "y", "width", "height"],
  });
  sync();
  return () => {
    observer.disconnect();
    window.cancelAnimationFrame(frame);
    for (const node of Array.from(group.children)) {
      if (node.tagName.toLowerCase() === "line" && node.classList.contains(LINE_CLASS)) node.remove();
    }
  };
}

/** 读取高亮组里真正的行矩形（排除下划线节点，避免影响点击定位与悬停判定）。 */
export function highlightMarkRects(mark: { element?: Element | null; getClientRects?: () => DOMRect[] } | null | undefined): DOMRect[] {
  const group = mark?.element;
  if (group) {
    const rects = Array.from(group.querySelectorAll(":scope > rect"))
      .map((node) => node.getBoundingClientRect())
      .filter((rect) => rect.width > 0 && rect.height > 0);
    if (rects.length) return rects;
  }
  return Array.from((mark?.getClientRects?.() as DOMRectList | undefined) ?? []);
}
