import type { Highlight } from "../storage";
import type { Anchor, ContentIdentity, Placement } from "../sync/schema";
import type { ReadingAnchor } from "../ai/context";
import type { SpeechChapter } from "../listening/types";

/** 阅读主题 */
export type ReaderTheme = "light" | "sepia" | "sage" | "dark";

export type FontKey = "system" | "serif" | "sans" | "kai";

/** 字体族：中英文各给几个能落地的选择，避免依赖没装的花体 */
export const FONT_STACKS: Record<FontKey, string> = {
  system: '-apple-system, "SF Pro Text", "PingFang SC", "Segoe UI", "Microsoft YaHei", Georgia, serif',
  serif: '"New York", "Iowan Old Style", Georgia, "Songti SC", "Source Han Serif SC", "Noto Serif SC", SimSun, serif',
  sans: '-apple-system, "SF Pro Text", "PingFang SC", "Segoe UI", "Microsoft YaHei", sans-serif',
  kai: '"Kaiti SC", STKaiti, KaiTi, "Microsoft YaHei", serif',
};

export interface Typography {
  /** 字号百分比，100 = 16px */
  fontSize: number;
  /** 行高倍数 */
  lineHeight: number;
  theme: ReaderTheme;
  /** 字体：具体的 CSS 字体族，或旧版的 system/serif/sans/kai */
  font: string;
}

export const DEFAULT_TYPO: Typography = { fontSize: 100, lineHeight: 1.7, theme: "light", font: "" };

/** 把「字体名」或旧 key 解析成可用的 font-family 值 */
export function resolveFont(font?: string): string {
  if (!font) return FONT_STACKS.system;
  if (font in FONT_STACKS) return FONT_STACKS[font as FontKey];
  const name = font.trim();
  if (!name) return FONT_STACKS.system;
  // 已经带引号或含逗号就当现成的字体栈
  if (name.includes(",") || name.startsWith('"') || name.startsWith("'")) return name;
  return `"${name}", ${FONT_STACKS.system}`;
}

export const READER_THEMES: Record<ReaderTheme, { bg: string; fg: string; link: string }> = {
  light: { bg: "#fbf9f4", fg: "#1d1d1f", link: "#2b6cb0" },
  sepia: { bg: "#f4ecd8", fg: "#4a3f2f", link: "#8a5a2b" },
  sage: { bg: "#e8f0e6", fg: "#223024", link: "#1e6f50" },
  dark: { bg: "#1b1d22", fg: "#d7dbe3", link: "#6aa9ff" },
};

export interface SearchHit {
  sectionIndex: number;
  href: string;
  label: string;
  snippet: string;
  /** 在该章节文本中第几次出现（用于定位与高亮） */
  ordinal: number;
}

export interface TocEntry {
  label: string;
  href: string;
  level: number;
}

/** 翻页动画类：按设置返回 slide / fade / null（不播） */
export function turnAnimClass(dir: number, mode: "slide" | "fade" | "none" = "slide"): string | null {
  if (mode === "none") return null;
  if (mode === "fade") return "turn-fade";
  return dir > 0 ? "turn-next" : "turn-prev";
}

/** 高亮颜色：id → 填充色（与界面色板一致） */
export const HIGHLIGHT_COLORS: Record<string, string> = {
  "1": "#fdd835", // 黄
  "2": "#7ed957", // 绿
  "3": "#4da3ff", // 蓝
  "4": "#ff8ab4", // 粉
  "5": "#c08bff", // 紫
};

/** 有批注高亮的同色下划线与边栏左杠（浅色纸面 / 深色纸面） */
export const HIGHLIGHT_UNDERLINE_COLORS: Record<"light" | "dark", Record<string, string>> = {
  light: {
    "1": "#C6922B",
    "2": "#4A8B57",
    "3": "#4A7EB8",
    "4": "#B85A7A",
    "5": "#7D5FA8",
  },
  dark: {
    "1": "#D8A846",
    "2": "#63AA71",
    "3": "#6398D4",
    "4": "#D47797",
    "5": "#9F82C8",
  },
};

/** 同步冲突高亮的琥珀虚线底线 */
export const HIGHLIGHT_CONFLICT_COLORS: Record<"light" | "dark", string> = {
  light: "#D97706",
  dark: "#FF9F0A",
};

export function highlightUnderlineColor(color: string | undefined, theme: ReaderTheme): string {
  const palette = HIGHLIGHT_UNDERLINE_COLORS[theme === "dark" ? "dark" : "light"];
  return palette[color ?? "1"] ?? palette["1"];
}

export function highlightConflictColor(theme: ReaderTheme): string {
  return HIGHLIGHT_CONFLICT_COLORS[theme === "dark" ? "dark" : "light"];
}

/** 有批注（含 AI / 词典补充与同步冲突版本）才显示同色底线 */
export function highlightHasNote(h: Highlight): boolean {
  if (h.note?.trim()) return true;
  if (h.sync?.conflict) return true;
  return Boolean(h.sync?.noteVersions?.some((version) => version.note?.trim()));
}

export interface EpubPagination {
  signature: string;
  perSpine: number[];
}

export interface EpubPageMap {
  sig: string;
  paths: string[];
  multi?: number[];
}

export interface EpubLocateInfo {
  cfi: string;
  percent: number;
  atStart: boolean;
  atEnd: boolean;
  label?: string;
  sectionIndex: number;
  pageInSection: number;
  pagesInSection: number;
  globalPage: number;
  totalPages: number;
  imageBook: boolean;
  spread: boolean;
}

export interface HighlightClickHit {
  id: string;
  rect?: { left: number; top: number; width: number; height: number };
  /** true = 直接进入右侧「标注与笔记」侧栏内联编辑 */
  openNote?: boolean;
  loadPassage?: ReadingAnchor["loadPassage"];
  loadContext?: ReadingAnchor["loadContext"];
  sync?: Highlight["sync"];
}

export interface EpubOptions {
  startCfi?: string;
  cachedPagination?: EpubPagination;
  /** 漫画路径缓存；sig 不匹配时忽略 */
  cachedPageMap?: EpubPageMap;
  /** 本书的缓存签名（通常用文件字节数） */
  pageMapSig?: string;
  /** Indexed source belongs to one edition of one imported EPUB. */
  readingIndex?: { bookId: string; signature: string };
  /** 已有标注（文字书用于恢复高亮） */
  highlights?: Highlight[];
  /** 当前 edition 的 fileHash 与内容指纹（用于生成选区锚点与后台重定位） */
  editionFileHash?: string;
  contentIdentity?: ContentIdentity;
  /** 已确认同书组件内允许跨章节全文回退 */
  allowCrossChapter?: boolean;
  /** 选区锚点采集结果（失败时为 undefined） */
  onSelectionAnchor?(anchor: Anchor | undefined): void;
  /** 字号 / 行距 / 主题 */
  typography?: Typography;
  /** 翻页过渡：slide 位移 / fade 淡入 / none 无动画 */
  transition?: "slide" | "fade" | "none";
  /** true = 永远单栏（关闭双页） */
  singleColumn?: boolean;
  /** 用户选中文本，弹出工具栏；rect 为应用坐标系 */
  onSelect?(sel: Pick<ReadingAnchor, "cfi" | "text" | "passage" | "loadPassage" | "loadContext"> & { rect: { left: number; top: number; width: number; height: number }; anchor?: Anchor }): void;
  /** 点击某条已有高亮（弹出操作条） */
  onHighlightClick?(hit: HighlightClickHit): void;
  /** 双击某条已有高亮（快捷进入右侧「标注与笔记」内联编辑） */
  onHighlightDoubleClick?(id: string): void;
  /** 悬停高亮；坐标统一为应用视口坐标，null 表示移出。 */
  onHighlightHover?(hit: { id: string; rect: { left: number; top: number; width: number; height: number } } | null): void;
  /** 选区被清掉 / 在正文里点了别处：收起浮动色板 */
  onDeselect?(): void;
  /** 点击正文表面（iframe 或漫画舞台）：用于自动关闭外部浮层与弹窗 */
  onSurfaceClick?(): void;
  /** 用户在正文内交互（翻页/点击/滚轮/按键/选区），用于保活阅读时长统计 */
  onActivity?(): void;
  onRelocated(info: EpubLocateInfo): void;
  onReady(info: { title: string; author: string }): void;
  onPagination(p: EpubPagination): void;
  onPageMap?(m: EpubPageMap): void;
  /** 首次可见页就绪（用于测首屏耗时） */
  onFirstPaint?(): void;
  /** 脚注/内链跳转后，是否能返回正文（决定「返回正文」按钮显隐） */
  onNavBack?(canBack: boolean): void;
  /** 目标不在 spine 里（常见于单独一册的注释文件）：把注释正文交出去弹层显示 */
  onFootnote?(payload: { text: string; href: string }): void;
}

export interface EpubHandle {
  speechChapter?(options?: { cfi?: string; fromStart?: boolean }): Promise<SpeechChapter>;
  next(): void;
  prev(): void;
  destroy(): void;
  percent(): number;
  atStart(): boolean;
  atEnd(): boolean;
  totalPages(): number;
  globalPage(): number;
  pagination(): EpubPagination | null;
  /** 添加/更新一条高亮的渲染 */
  addHighlight(h: Highlight): void;
  removeHighlight(h: Highlight): void;
  /** 悬停同步：仅加深正文中对应高亮的填充与底线（不弹任何浮层） */
  setHighlightHover?(id: string | null): void;
  /** 外层坐标命中当前正文高亮（抽屉打开后 iframe 不接收鼠标时用于联动） */
  highlightAtPoint?(clientX: number, clientY: number): string | null;
  /** 跳到某个 CFI（高亮定位） */
  display(cfi: string): void;
  /** 脚注跳转后能否回到正文 */
  canGoBack(): boolean;
  /** 回到上一次脚注跳转前的位置；返回是否成功 */
  goBack(): boolean;
  /** 听书：高亮 / 清除当前朗读的段落（follow 时翻到该段所在页）；返回是否已绘制 */
  setListenHighlight(cfi: string | null, follow?: boolean): boolean;
  /** 当前章节标题（用于标注归类） */
  currentLabel(): string;
  /** 目录 */
  toc(): TocEntry[];
  /** 调整字号 / 行距 / 主题（内部会重算分页） */
  setTypography(t: Typography): void;
  /** 某个 CFI 在全书中的百分比（按当前分页计算，用于标注列表） */
  percentFor(cfi: string): number;
  /** 当前阅读位置的 CFI（书签用） */
  cfi(): string;
  /** 全文搜索（首次调用会建索引，onProgress 报进度） */
  search(
    query: string,
    onProgress?: (done: number, total: number) => void,
    opts?: { caseSensitive?: boolean; wholeWord?: boolean; scopeIndex?: number },
  ): Promise<SearchHit[]>;
  /** 跳到某条结果并在页面上标出来 */
  revealHit(hit: SearchHit, query: string): Promise<void>;
  /** 采集当前位置的点书签锚点（空 quote，含 position/context/CFI） */
  capturePointAnchor?(): Anchor | undefined;
  /** 在当前 edition 上对给定锚点执行重定位（纯逻辑 + DOM 适配，失败返回 pending） */
  relocateAnchor?(anchor: Anchor): Promise<Placement>;
}

export const SPREAD_MIN_WIDTH = 1000; // 内缩 5% 后仍能在 1280 宽窗口给出双栏

/** 分页签名：窗口尺寸 + 排版参数，任一变化都要重算页数 */
export function signatureOf(el: HTMLElement, spread: boolean, typo?: Typography): string {
  const t = typo ? `@${typo.fontSize}/${typo.lineHeight}/${resolveFont(typo.font)}` : "";
  return `${Math.round(el.clientWidth)}x${Math.round(el.clientHeight)}${spread ? "/spread" : ""}${t}`;
}
