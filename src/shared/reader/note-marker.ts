interface HighlightMarkElement {
  element: SVGGElement;
  range?: Range | null;
}

interface LineBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

const LINE_CLASS = "tv-hl-underline";
const FILL_CLASS = "tv-hl-line";
const SVG_NS = "http://www.w3.org/2000/svg";

/** 把选区拆成各文本节点的交集，再取每个交集的行框；避免 Range 跨段时返回整段块框。 */
function collectTextLineBoxes(range: Range): LineBox[] {
  const doc = range.startContainer.ownerDocument;
  if (!doc) return [];
  const boxes: LineBox[] = [];
  const addRect = (rect: DOMRect) => {
    if (!(rect.width > 0.5) || !(rect.height > 0.5)) return;
    boxes.push({
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    });
  };
  const addTextNode = (node: Text) => {
    if (!range.intersectsNode(node)) return;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.data.length;
    if (end <= start) return;
    // 纯空白节点（如段间换行）不画底线/色块。
    if (!node.data.slice(start, end).trim()) return;
    const sub = doc.createRange();
    sub.setStart(node, start);
    sub.setEnd(node, end);
    for (const rect of Array.from(sub.getClientRects())) addRect(rect);
  };
  const root = range.commonAncestorContainer;
  if (root.nodeType === 3) {
    addTextNode(root as Text);
  } else {
    const walker = doc.createTreeWalker(root, 4); // NodeFilter.SHOW_TEXT
    let node: Node | null;
    while ((node = walker.nextNode())) addTextNode(node as Text);
  }
  return mergeLineBoxes(boxes);
}

/** 同一行（基线/上下框重叠）且水平相邻的片段合并，跨栏不合并。 */
function mergeLineBoxes(input: LineBox[]): LineBox[] {
  const sorted = [...input].sort((a, b) => (a.top - b.top) || (a.left - b.left));
  const merged: LineBox[] = [];
  for (const box of sorted) {
    let hit: LineBox | undefined;
    for (const candidate of merged) {
      const overlapY = Math.min(candidate.bottom, box.bottom) - Math.max(candidate.top, box.top);
      const minHeight = Math.min(candidate.height, box.height);
      if (overlapY < minHeight * 0.5) continue;
      const gap = Math.max(box.left - candidate.right, candidate.left - box.right);
      if (gap > 2) continue;
      hit = candidate;
      break;
    }
    if (!hit) {
      merged.push({ ...box });
      continue;
    }
    hit.left = Math.min(hit.left, box.left);
    hit.top = Math.min(hit.top, box.top);
    hit.right = Math.max(hit.right, box.right);
    hit.bottom = Math.max(hit.bottom, box.bottom);
    hit.width = hit.right - hit.left;
    hit.height = hit.bottom - hit.top;
  }
  return merged;
}

function toSvgBoxes(boxes: LineBox[], group: SVGGElement, doc: Document): LineBox[] {
  const frame = doc.defaultView?.frameElement as HTMLElement | null;
  const frameRect = frame?.getBoundingClientRect();
  const svg = group.ownerSVGElement;
  if (!svg) return [];
  let inverse: DOMMatrix | null = null;
  try {
    const ctm = svg.getScreenCTM?.();
    if (ctm) inverse = ctm.inverse();
  } catch { inverse = null; }
  const svgRect = svg.getBoundingClientRect();
  const out: LineBox[] = [];
  for (const box of boxes) {
    const clientLeft = box.left + (frameRect?.left ?? 0);
    const clientTop = box.top + (frameRect?.top ?? 0);
    let left = 0;
    let top = 0;
    let right = 0;
    let bottom = 0;
    if (inverse && svg.createSVGPoint) {
      const p1 = svg.createSVGPoint();
      p1.x = clientLeft; p1.y = clientTop;
      const p2 = svg.createSVGPoint();
      p2.x = clientLeft + box.width; p2.y = clientTop + box.height;
      const s1 = p1.matrixTransform(inverse);
      const s2 = p2.matrixTransform(inverse);
      left = s1.x; top = s1.y; right = s2.x; bottom = s2.y;
    } else {
      left = clientLeft - svgRect.left;
      top = clientTop - svgRect.top;
      right = left + box.width;
      bottom = top + box.height;
    }
    const width = right - left;
    const height = bottom - top;
    if (!(width > 0.5) || !(height > 0.5)) continue;
    out.push({ left, top, right, bottom, width, height });
  }
  return out;
}

/**
 * 在 epub.js 高亮 SVG 组内按文本行框重绘色块与同色下划线。
 * 只改 SVG 覆盖层的 rect/line，不写入 EPUB DOM/CFI；从原 Range 重新计算，支持跨段、换行与分页重排。
 */
export function attachHighlightLines(mark: HighlightMarkElement, options: { underline: boolean }): () => void {
  const group = mark.element;
  if (!group) return () => {};
  const doc = group.ownerDocument;
  let syncing = false;
  let frame = 0;

  const fallbackBoxes = (): LineBox[] => {
    const svg = group.ownerSVGElement;
    if (!svg) return [];
    const svgRect = svg.getBoundingClientRect();
    const boxes: LineBox[] = [];
    for (const rect of Array.from(group.children)) {
      if (rect.tagName.toLowerCase() !== "rect") continue;
      const r = rect.getBoundingClientRect();
      if (!(r.width > 0.5) || !(r.height > 0.5)) continue;
      boxes.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
    }
    // fallback 情况下来自 marks-pane 的 rect 已是父视口坐标，换算成 svg 坐标
    return boxes.map((b) => ({
      left: b.left - svgRect.left,
      top: b.top - svgRect.top,
      right: b.right - svgRect.left,
      bottom: b.bottom - svgRect.top,
      width: b.width,
      height: b.height,
    }));
  };

  const computeBoxes = (): LineBox[] => {
    const range = mark.range;
    if (range && range.startContainer) {
      try {
        const innerDoc = range.startContainer.ownerDocument ?? doc;
        const boxes = toSvgBoxes(collectTextLineBoxes(range), group, innerDoc);
        if (boxes.length) return boxes;
      } catch { /* fallback below */ }
    }
    return fallbackBoxes();
  };

  const sync = () => {
    frame = 0;
    if (syncing || !group.isConnected) return;
    const boxes = computeBoxes();
    if (!boxes.length) return;
    const childRects = Array.from(group.children).filter(
      (node): node is SVGRectElement => node.tagName.toLowerCase() === "rect",
    );
    const childLines = Array.from(group.children).filter(
      (node): node is SVGLineElement => node.tagName.toLowerCase() === "line" && node.classList.contains(LINE_CLASS),
    );
    const rectsMatch = childRects.length === boxes.length && childRects.every((rect, index) => {
      const box = boxes[index];
      return Math.abs(Number(rect.getAttribute("x")) - box.left) < 0.02
        && Math.abs(Number(rect.getAttribute("y")) - box.top) < 0.02
        && Math.abs(Number(rect.getAttribute("width")) - box.width) < 0.02
        && Math.abs(Number(rect.getAttribute("height")) - box.height) < 0.02;
    });
    const linesMatch = options.underline
      ? childLines.length === boxes.length
      : childLines.length === 0;
    if (rectsMatch && linesMatch) return;
    syncing = true;
    for (const child of Array.from(group.children)) child.remove();
    const fragment = doc.createDocumentFragment();
    for (const box of boxes) {
      const rect = doc.createElementNS(SVG_NS, "rect");
      rect.setAttribute("class", FILL_CLASS);
      rect.setAttribute("x", String(box.left));
      rect.setAttribute("y", String(box.top));
      rect.setAttribute("width", String(box.width));
      rect.setAttribute("height", String(box.height));
      fragment.appendChild(rect);
    }
    if (options.underline) {
      for (const box of boxes) {
        const line = doc.createElementNS(SVG_NS, "line");
        line.setAttribute("class", LINE_CLASS);
        line.setAttribute("aria-hidden", "true");
        line.setAttribute("x1", String(box.left + 0.5));
        line.setAttribute("x2", String(box.right - 0.5));
        const bottom = box.bottom - 0.925;
        line.setAttribute("y1", String(bottom));
        line.setAttribute("y2", String(bottom));
        fragment.appendChild(line);
      }
    }
    group.appendChild(fragment);
    syncing = false;
  };

  const schedule = () => { if (!frame) frame = window.requestAnimationFrame(sync); };
  const observer = new MutationObserver(schedule);
  observer.observe(group, { childList: true, subtree: true });
  sync();
  return () => {
    observer.disconnect();
    window.cancelAnimationFrame(frame);
    for (const node of Array.from(group.children)) {
      if (node.tagName.toLowerCase() === "line" && node.classList.contains(LINE_CLASS)) node.remove();
    }
  };
}

/** 读取高亮组里真正的行矩形（含色块 rect，排除下划线节点，避免影响点击定位与悬停判定）。 */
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
