/**
 * 阅读器浮层共享的外点 / Esc 关闭逻辑。
 *
 * 监听在捕获阶段：顶栏带 data-tauri-drag-region 时 Tauri 会在冒泡阶段拦截
 * mousedown，底层控件也可能 stopPropagation；捕获阶段先关闭浮层，且关闭发生
 * 在外部按钮的 click 动作之前。iframe 内的点击由 #readerView.reader-sheet-open
 * 让 iframe 透传到外层舞台来处理。
 */
export interface OverlayDismissOptions {
  isOpen(): boolean;
  close(): void;
  /** 命中浮层自身（含滚动条、文案、按钮）时不关闭 */
  contains(target: Node): boolean;
  /** 打开浮层的触发按钮等，按下时交给其 click 自行切换 */
  ignore?(target: Node): boolean;
}

export function closestTarget(target: Node | null | undefined, selector: string): Element | null {
  if (!target) return null;
  const node = target as Node & { closest?: (selectors: string) => Element | null };
  return typeof node.closest === "function" ? node.closest(selector) : null;
}

export function bindOutsideDismiss(options: OverlayDismissOptions): () => void {
  const handle = (event: Event): void => {
    if (!options.isOpen()) return;
    const target = event.target as Node | null;
    if (!target) return;
    if (options.contains(target)) return;
    if (options.ignore?.(target)) return;
    options.close();
  };
  document.addEventListener("pointerdown", handle, true);
  document.addEventListener("mousedown", handle, true);
  return () => {
    document.removeEventListener("pointerdown", handle, true);
    document.removeEventListener("mousedown", handle, true);
  };
}

export function bindEscapeDismiss(isOpen: () => boolean, close: () => void): () => void {
  const handle = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || !isOpen()) return;
    event.preventDefault();
    if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
    else event.stopPropagation();
    close();
  };
  document.addEventListener("keydown", handle, true);
  return () => document.removeEventListener("keydown", handle, true);
}
