import type { ReaderHooks } from "../contracts";

export const webkit: ReaderHooks = {
  // WKWebView 第一次定位时可能仍在使用主题生效前的列坐标。
  async waitForLayout(contents) {
    await Promise.race([
      Promise.all(contents.map(content => content.document.fonts?.ready)),
      new Promise(resolve => setTimeout(resolve, 1500)),
    ]);
    await Promise.race([
      new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      new Promise(resolve => setTimeout(resolve, 250)),
    ]);
  },

  // sandbox iframe 中的鼠标事件可能缺失。保留脚本隔离，只在选区端点改变时上报；
  // 点击正文空白区域把焦点切回 iframe 时同步通知收起高亮工具栏。
  observeSelection(contents, selected, cleared) {
    let previous: Range | undefined;
    const onBlur = () => {
      window.setTimeout(() => {
        const active = document.activeElement;
        if (!(active instanceof HTMLIFrameElement) || !active.closest("#viewer")) return;
        const hasSelection = contents().some((content) => {
          const sel = content.document.getSelection();
          return Boolean(sel && sel.rangeCount && !sel.isCollapsed && String(sel).trim());
        });
        if (!hasSelection) {
          previous = undefined;
          cleared();
        }
      }, 0);
    };
    window.addEventListener("blur", onBlur);
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      for (const content of contents()) {
        const selection = content.document.getSelection();
        if (!selection?.rangeCount || selection.isCollapsed) continue;
        const range = selection.getRangeAt(0);
        if (previous?.startContainer === range.startContainer && previous.startOffset === range.startOffset &&
            previous.endContainer === range.endContainer && previous.endOffset === range.endOffset) return;
        previous = range.cloneRange();
        selected(content);
        return;
      }
      if (previous) {
        previous = undefined;
        cleared();
      }
    }, 160);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("blur", onBlur);
    };
  },
};
