# TauriView macOS 原生界面重设计方案

> **版本**：v1.0（设计定稿草案 · 配套交互原型见 [macos-native-redesign.html](prototypes/macos-native-redesign.html)）  
> **基准代码**：`origin/main@5c8a020`（含跨设备合并基座 v2、v1→v2 启动迁移遮罩、Google Drive 云同步与设置页）  
> **设计目标**：打造对标 **Apple Books / Bear / Things 3 / Craft / macOS Sonoma–Sequoia 原生应用质感** 的精品桌面阅读器，同时严守 `docs/architecture.md` 与 `tests/platform.test.cjs` 双平台分层约束，确保 **Windows 端零回归**。

---

## 目录

1. [现状逐项诊断](#1-现状逐项诊断)
2. [设计理念与 macOS 原生视觉规范](#2-设计理念与-macos-原生视觉规范)
3. [窗口、标题栏与材质方案（Tauri 2 macOS）](#3-窗口标题栏与材质方案tauri-2-macos)
4. [全界面信息架构与交互改造设计](#4-全界面信息架构与交互改造设计)
5. [动效与物理交互规范](#5-动效与物理交互规范)
6. [双平台分层边界与防破坏设计](#6-双平台分层边界与防破坏设计)
7. [分阶段开发计划与验收标准](#7-分阶段开发计划与验收标准)

---

## 1. 现状逐项诊断

基于对 `index.html`、`src/shared/styles.css`、`src/shared/main.ts`、`src/shared/settings-ui.ts`、`src/shared/annotations-ui.ts`、`src/shared/drive-sync/ui.ts`、`src/macos/*`、`src-tauri/src/macos/mod.rs` 及 `src-tauri/tauri.macos.conf.json` 的逐行审计，当前版本在 macOS 上存在 **9 项显著的非原生痛点**：

| # | 痛点领域 | 现状文件与定位 | 问题诊断 |
| --- | --- | --- | --- |
| 1 | **双层割裂标题栏** | `src-tauri/tauri.macos.conf.json` (`decorations: true`) + `index.html` (`#topbar`, `#readerBar`) | macOS 渲染了默认不透明灰色系统标题栏，下方又叠加深色 Web `#topbar` 或 `#readerBar`，出现明显双标题栏、无红黄绿交通灯融合、无毛玻璃贯通，顶部浪费 ~84px 垂直空间。 |
| 2 | **强制 Windows 深蓝暗色** | `src/shared/styles.css:3-24` (`:root`, `color-scheme: dark`, `#1d2330`) | 全应用写死 WinUI / Aquile Reader 风格的饱和墨蓝深色系，**完全不支持 macOS 浅色模式与系统外观自动跟随**；深色底采用蓝调 `#1d2330` 而非 macOS 原生中性石墨灰 `#1C1C1E`。 |
| 3 | **Windows 优先字体栈** | `src/shared/styles.css:36` & `src/shared/reader/theme.ts:13-17` | UI 与阅读正文默认字体栈均以 `"Segoe UI", "Microsoft YaHei"` 开头，macOS 上需层层回退，缺少 `-apple-system` / `SF Pro` / `PingFang SC` / `New York` / `Songti SC` 的光学字号与字距适配。 |
| 4 | **WinUI 窄图标栏替代侧边栏** | `index.html:10-33` (`#rail`) & `src/shared/styles.css:40-137` | 左侧 64px 固定窄轨 + 高饱和青绿色实心块（`border-radius: 13px`），无文字标签、无层级分组、无智能筛选集合、不可一键折叠（`⌘⌥S`），与 macOS Source List 规范背离。 |
| 5 | **硬编码 Windows 浮层坐标** | `src/shared/styles.css:1138, 1219` (`top: 106px`, `top: 104px`) | 目录（`.toc-sheet`）与标注（`.marks-sheet`）的顶部偏移按 Windows `44px 标题栏 + 52px 工具栏` 写死，且多个浮层（目录、标注、搜索、AI、词典）彼此重叠遮挡阅读正文，缺乏原生 Inspector 侧栏。 |
| 6 | **原生系统弹窗缺失** | `src/shared/main.ts`, `annotations-ui.ts`, `drive-sync/ui.ts` | 删书确认、批注冲突覆盖、退出 Google Drive、备份回滚等操作大量直接调用 `window.confirm()` / `window.alert()`，在 WKWebView 下观感生硬，破坏沉浸体验。 |
| 7 | **设置页非分组表单卡片** | `index.html:180-430` (`#settingsView`) & `styles.css:2025-2177` | 左右双栏采用扁平暗底横线分隔，缺少 macOS 系统设置标志性的彩色圆角方块（Squircle）分类图标与右侧 Grouped Inset Form 卡片层级；Google Drive 云同步卡片信息密度高但层次偏散。 |
| 8 | **书架缺失云同步角标** | `src/shared/main.ts:465-563` (`buildCard`) vs `drive-sync/types.ts:27` | 同步引擎已计算 `BookSyncStatus`（`cloud_only` / `downloading` / `synced` / `pending_upload` / `error`），但书架封面仅显示 `EPUB/PDF` 格式标签，用户无法一眼识别云端按需下载书籍与同步状态。 |
| 9 | **macOS 菜单栏与快捷键残缺** | `src-tauri/src/macos/mod.rs:32-56` & `src/macos/index.ts:30-39` | 仅向英文 `"File"` / `"Edit"` 菜单硬插 3 项（`打开`、`查找`、`设置`），未中文化顶级菜单，也未接入侧边栏折叠 `⌘⌥S`、返回书架 `⌘[`、排版调整 `⌘+`/`⌘-`、目录 `⌘⇧T`、批注检查器 `⌘⇧A`、听书 `⌘⇧L` 等原生习惯。 |

### 代码级交互与动效审查（Before / After）

| Before | After | Why |
| --- | --- | --- |
| `transition: background .14s, transform .14s`（按钮无 `:active` 缩放，仅 `translateY(1px)`） | `transition: transform 160ms cubic-bezier(0.23, 1, 0.32, 1)` + `:active { transform: scale(0.97) }` | 按下瞬间提供物理触觉反馈，消除点按迟滞感 |
| `.settings-pop` 弹出无缩放锚点、直接显隐切换 | `transform-origin: top right`（锚定 `Aa` 按钮），由 `scale(0.96); opacity: 0` 过渡至 `scale(1); opacity: 1`（`180ms ease-out`） | 遵守空间一致性，浮层从触发源生长而非凭空闪现 |
| `.toc-sheet` / `.marks-sheet` 固定像素 `top: 106px` 浮在正上方 | 改为贴边原生 Sidebar / Inspector（基于 `--titlebar-h` 语义变量），滑入使用 `cubic-bezier(0.32, 0.72, 0, 1)` | 适配不同窗口高度与全屏态，避免坐标写死与内容遮挡 |
| `book-card:hover .cover-frame` 无输入设备判断 | 包装于 `@media (hover: hover) and (pointer: fine)` | 避免触控板/手势误触发悬停残留 |
| `migration-overlay` 深蓝半透明 + 粗边框居中卡 | macOS 磨砂 Sheet 卡片（`backdrop-filter: blur(18px)` + 精细系统进度条 + `prefers-reduced-motion` 淡入降级） | 符合 macOS 系统级升级遮罩质感且不引起前庭不适 |

---

## 2. 设计理念与 macOS 原生视觉规范

### 2.1 核心原则（Apple HIG × Design Engineering）

1. **克制与纸感优先（Calm Reading First）**：书架与工具界面是书籍封面的画廊，阅读器是文字的舞台。Chrome 退居材质与光影之后，杜绝高饱和色块抢夺注意力。
2. **原生材质表达层级（Materials & Depth）**：侧边栏使用重材质毛玻璃（Sidebar Vibrancy）承载导航；顶栏与浮层使用轻材质半透明层（`backdrop-filter: blur(20px) saturate(180%)`），允许内容在其下方平滑滚动并触发柔和的 Scroll Edge 细线。
3. **语义化浅色 / 深色自适应（Light, Dark & System）**：默认跟随 macOS 系统外观（`跟随系统`），同时支持在设置或快捷栏手动切换浅色 / 深色；阅读纸张主题独立于应用外观，但浮层控件自动适配当前对比度。
4. **可中断、低延迟、尊重辅助功能**：常规交互动效严格控制在 `125–240ms`；快捷键切换零阻塞；完整支持 `prefers-reduced-motion`、`prefers-reduced-transparency` 与 `prefers-contrast: more`。

### 2.2 语义色板 Token（Light / Dark）

| 语义 Token | macOS Light（日间） | macOS Dark（深空石墨） | 用途说明 |
| --- | --- | --- | --- |
| `--mac-window-bg` | `#FFFFFF` | `#1C1C1E` | 主内容区基础背景 |
| `--mac-canvas-bg` | `#F5F5F7` | `#161618` | 设置页 / 阅读统计卡片底板 |
| `--mac-sidebar-bg` | `rgba(242, 242, 247, 0.78)` | `rgba(34, 34, 38, 0.76)` | 侧边栏毛玻璃底色（叠加 `NSVisualEffectView` 时降至 `0.25–0.40`） |
| `--mac-toolbar-bg` | `rgba(255, 255, 255, 0.78)` | `rgba(28, 28, 30, 0.78)` | Unified Toolbar 半透明背景 |
| `--mac-card-bg` | `#FFFFFF` | `#262629` | 卡片、Grouped Inset 表单分组背景 |
| `--mac-card-elevated` | `rgba(255, 255, 255, 0.92)` | `rgba(44, 44, 46, 0.90)` | Popover、右键菜单、Sheet 浮层 |
| `--mac-separator` | `rgba(0, 0, 0, 0.08)` | `rgba(255, 255, 255, 0.10)` | 1px / 0.5px 语义分割线 |
| `--mac-border-subtle` | `rgba(0, 0, 0, 0.06)` | `rgba(255, 255, 255, 0.08)` | 卡片描边、控件边框 |
| `--mac-text-primary` | `#1D1D1F` | `#F5F5F7` | 主标题与正文 |
| `--mac-text-secondary` | `#6E6E73` | `#98989D` | 副标题、作者名、说明文案 |
| `--mac-text-tertiary` | `#8E8E93` | `#636366` | 时间戳、占位符、弱提示 |
| `--mac-accent` | `#007AFF` | `#0A84FF` | macOS 系统主强调色（选中态、按钮、链接、焦点环） |
| `--mac-accent-soft` | `rgba(0, 122, 255, 0.12)` | `rgba(10, 132, 255, 0.22)` | 侧边栏选中胶囊、轻强调背景 |
| `--mac-green` | `#34C759` | `#30D158` | 目标达成、同步正常、开关开启态 |
| `--mac-amber` | `#FF9500` | `#FF9F0A` | 冲突笔记、待重定位、云端告警 |
| `--mac-red` | `#FF3B30` | `#FF453A` | 破坏性操作、同步异常 |

#### 阅读器四套纸张主题

| 主题 Key | 名称 | 纸面背景 | 正文文字 | 次要/页脚 | 链接色 | 适用场景 |
| --- | --- | --- | --- | --- | --- | --- |
| `light` | 暖白纸面 | `#FBF9F4` | `#1D1D1F` | `#7A756D` | `#0066CC` | 日间默认，降低纯白刺眼度 |
| `sepia` | 羊皮纸 | `#F4ECD8` | `#433626` | `#7E6E58` | `#8C5319` | 长时间文学阅读，温润复古 |
| `sage` | 护眼绿（新增） | `#E8F0E6` | `#233025` | `#5E7060` | `#1E6F50` | 低饱和植物纸感，缓解视觉疲劳 |
| `dark` | 深夜石墨 | `#1C1C1E` | `#D8DADF` | `#8A8D93` | `#5AC8FA` | 暗光沉浸阅读，柔和低对比眩光 |

> 兼容性说明：`src/shared/reader/theme.ts` 现有 `ReaderTheme = "light" | "sepia" | "dark"`，实施阶段可扩展 `"sage"` 并在未知值时安全回退至 `"light"`，保持旧配置与 Windows 端完全兼容。

### 2.3 排版与光学字阶（CJK + Latin）

严格遵循 WWDC *The Details of UI Typography* 的光学字距与行高反比原则：

- **UI 字体栈（macOS 层）**：`-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif`
- **标题字体栈**：`"SF Pro Display", -apple-system, "PingFang SC", sans-serif`
- **等宽/代码字体**：`"SF Mono", ui-monospace, Menlo, monospace`
- **阅读衬线默认（中英文光学混排）**：`"New York", "Iowan Old Style", Georgia, "Songti SC", "STSong", "Noto Serif SC", serif`

| 层级 | 字号 | 字重 | 行高 | 字距 (tracking) | 用途 |
| --- | --- | --- | --- | --- | --- |
| Large Title | `26px` | `700` | `1.18` | `-0.022em` | 首页 / 书架大标题 |
| Title 2 | `20px` | `600` | `1.24` | `-0.016em` | Hero 书名、设置分栏标题 |
| Headline | `15px` | `600` | `1.35` | `-0.010em` | 区块标题、卡片标题、工具栏书名 |
| Body | `13.5px` | `400` | `1.50` | `0em` | 表单行标题、批注正文 |
| Callout / Nav | `13px` | `500` | `1.38` | `0em` | 侧边栏导航项、分段控件、按钮 |
| Footnote | `12px` | `400` | `1.45` | `+0.005em` | 设置项说明文案、作者名 |
| Caption | `11px` | `500` | `1.30` | `+0.015em` | 侧边栏分组头、角标、时间戳 |

> 所有百分比、页码、阅读分钟数、配额容量均强制启用 `font-variant-numeric: tabular-nums`，避免滚动与刷新时数字抖动。

### 2.4 间距、圆角与图标系统

- **间距基数**：`4px` 网格（`4 / 8 / 12 / 16 / 20 / 24 / 32`）；书架网格留白随视口流式缩放 `clamp(20px, 2.6vw, 36px)`。
- **同心圆角（Concentric Corners）**：
  - 窗口外壳：`12px`（原生 macOS 窗口自动提供）
  - 大卡片（Hero / 设置分组 / Sheet）：`12px`
  - 浮层 Popover / Inspector 卡片：`10px`
  - 侧边栏导航胶囊 / 书籍封面：`7px–8px`
  - 按钮 / 输入框 / Segmented Control：`6px–8px`（外容器圆角 = 内部项圆角 + 内边距，保证视觉同心）
- **SF Symbols 风格图标规范**：
  - 统一 `1.5px` 线性描边（`stroke-linecap: round; stroke-linejoin: round`），视觉盒 `16px / 18px / 20px`；
  - 摒弃当前 `index.html` 中粗重的实心填充图标（Material/WinUI 混搭），改为轻量、一致的 SF Symbols 几何语汇；
  - 设置左侧栏使用 `22×22px`、`border-radius: 5.5px` 的 macOS 彩色 Squircle 图标徽章（图标本身为纯白线性）。

---

## 3. 窗口、标题栏与材质方案（Tauri 2 macOS）

### 3.1 `titleBarStyle: "Overlay"` 与交通灯安全区布局

在 `src-tauri/tauri.macos.conf.json` 中启用原生透明叠加标题栏，彻底消除双层标题栏：

```json
{
  "app": {
    "macOSPrivateApi": false,
    "windows": [
      {
        "title": "TauriView",
        "width": 1280,
        "height": 840,
        "minWidth": 900,
        "minHeight": 600,
        "resizable": true,
        "decorations": true,
        "transparent": true,
        "titleBarStyle": "Overlay",
        "hiddenTitle": true,
        "trafficLightPosition": { "x": 18, "y": 20 },
        "shadow": true
      }
    ]
  }
}
```

> **Tauri 2 实测可行性确认**：
> - `titleBarStyle: "Overlay"`、`hiddenTitle: true`、`trafficLightPosition` 均为 Tauri 2 官方标准公开配置，**无需开启 `macOSPrivateApi`**，完全满足 App Store / Notarization 要求。
> - 将 `trafficLightPosition` 设为 `{ "x": 18, "y": 20 }` 可使红黄绿三颗交通灯（直径 12px，总宽约 52px，右缘在 `x ≈ 70px`）在 **52px 高的 Unified Titlebar** 内实现完美垂直居中，与 Apple Books、Finder、Notes 保持像素级一致。

#### 交通灯安全区与可拖拽区域规则

```
|<--------- Sidebar (228px) --------->|<------------------- Content Area ------------------->|
+-------------------------------------+------------------------------------------------------+
| [● ● ●]                  [Sidebar]  | [Segmented / Title]       [Search] [Sort] [+]        |  52px Unified Titlebar
|  x:18..70                x:188..216 |  data-tauri-drag-region                              |
+-------------------------------------+------------------------------------------------------+
```

- **侧边栏展开态**：交通灯位于侧边栏顶部 52px 拖拽区左侧，右侧放置侧边栏折叠按钮（`⌘⌥S`）；主内容区顶栏无需左侧避让。
- **侧边栏折叠态 / 阅读器态**：侧边栏收起，主内容区 / 阅读器顶栏自动施加 `padding-left: 86px` 安全区（通过 CSS 变量 `--mac-traffic-safe: 86px`），确保「展开侧边栏」或「返回书架」按钮紧邻交通灯右侧，绝不重叠。
- **原生全屏态（`body.fullscreen`）**：macOS 全屏时系统自动隐藏交通灯，通过 `fullscreenChanged(true)` 将 `--mac-traffic-safe` 置为 `16px`，避免左侧空洞；鼠标移至顶部时阅读工具栏平滑滑出。
- **拖拽区处理**：顶栏容器标注 `data-tauri-drag-region`，所有按钮、输入框、分段控件与菜单触发器通过 Tauri 事件规则或显式不挂载 drag 属性，双击顶栏空白处触发系统默认缩放（Zoom）。

### 3.2 原生毛玻璃（NSVisualEffectView Vibrancy）可行落地方案

在 Tauri 2 + `src-tauri/src/macos/` 中有两种成熟实现路线，推荐 **方案 A（首选）** 或 **方案 B（零外部 crate）**：

| 对比维度 | 方案 A：`window-vibrancy` crate（推荐） | 方案 B：直接 AppKit FFI（零外部依赖） |
| --- | --- | --- |
| 原理 | 在 `src-tauri/src/macos/mod.rs` 的 `setup` 阶段调用 `apply_vibrancy(&window, NSVisualEffectMaterial::Sidebar, None, Some(12.0))` | 沿用 `src-tauri/src/macos/mod.rs` 现有 `CoreText` FFI 风格，通过 `objc2` / `msg_send` 在 `NSWindow.contentView` 下插入 `NSVisualEffectView`（material = `NSVisualEffectMaterialSidebar` = 7） |
| 依赖影响 | 仅在 `[target.'cfg(target_os = "macos")'.dependencies]` 引入 `window-vibrancy = "0.5"`，Windows 零编译增量 | 不增任何第三方 crate，但需自行维护 Objective-C 内存与窗口 resize 约束 |
| 前端配合 | `html, body` 背景设为 `transparent`，侧边栏设半透明叠加层，主内容区设不透明 `--mac-window-bg` | 同左 |
| 降级保障 | 自动响应系统「降低透明度」（Reduce Transparency）与窗口失焦变灰（inactive vibrancy） | 需手动监听 `NSWorkspace` 辅助功能通知 |

**推荐落地结论**：使用 **方案 A（`window-vibrancy` 仅限 macOS target）**，前端侧边栏同时保留 CSS `backdrop-filter: blur(28px) saturate(180%)` 作为浏览器预览 / 降级回退，并通过 `@media (prefers-reduced-transparency: reduce)` 自动回退到实色侧边栏。

### 3.3 原生 macOS 菜单栏与全局快捷键体系

在 `src-tauri/src/macos/mod.rs` 重构本地化菜单树，保留系统标准 Edit / Services / Window 行为，并通过 `reader-menu` 事件分发到 `src/macos/index.ts` → `MenuActions` 契约：

| 菜单栏分组 | 菜单项 | 快捷键 | 行为 |
| --- | --- | --- | --- |
| **TauriView** | 关于 TauriView / 设置… / 隐藏 / 退出 | `⌘,` / `⌘H` / `⌘Q` | 打开关于、设置页 |
| **文件** | 导入电子书… / 导出批注到 Obsidian / 关闭窗口 | `⌘O` / `⌘⇧E` / `⌘W` | 原生文件选择器、触发导出 |
| **编辑** | 撤销 / 重做 / 剪切 / 复制 / 粘贴 / 全选 / 查找… | `⌘Z` / `⌘C` / `⌘F` | 书架聚焦搜索，阅读态打开全文搜索 |
| **显示** | 显示/隐藏侧边栏 / 切换外观（浅色·深色） / 进入全屏 | `⌘⌥S` / `⌘⇧D` / `⌃⌘F` | 折叠侧边栏、外观切换、原生全屏 |
| **阅读** | 返回书架 / 目录 / 批注与书签 / 排版设置 / 增大字号 / 减小字号 / 朗读听书 / 添加书签 | `⌘[` / `⌘⇧T` / `⌘⇧A` / `⌘T` / `⌘+` / `⌘-` / `⌘⇧L` / `⌘D` | 仅阅读态启用（非阅读态自动灰显或切换上下文） |
| **窗口** | 最小化 / 缩放 / 全部置于顶层 | `⌘M` | 原生 macOS 窗口行为 |

---

## 4. 全界面信息架构与交互改造设计

### 4.1 侧边栏与整体布局（Sidebar + Split View）

将原有 64px WinUI 图标栏替换为 **228px macOS Source List 侧边栏**（支持 `⌘⌥S` 折叠；折叠后在红黄绿交通灯右侧 `left: var(--mac-traffic-safe)` 始终固定保留可点击的展开按钮 `#macSidebarExpand`，覆盖首页/全部图书/批注/阅读统计/设置全部非阅读器页面，设置页子栏同步预留顶部 52px 安全区，进入阅读态自动隐藏）：

- **分组 1 · 探索与书库**：
  - `首页`（最近阅读与今日进度）
  - `全部图书`（带右侧灰色等宽总数，如 `16`）
  - `批注与书签`（带批注条数）
  - `阅读统计`（原「阅读见解」，命名更直接具体）
- **分组 2 · 智能集合（一键直达筛选后的书架）**：
  - `正在阅读`
  - `收藏`
  - `云端书库`（一键查看云端同步与 `cloud_only` 按需下载书）
  - `已读完`
- **底部状态槽**：
  - **Google Drive 云同步状态条**：显示同步图标 + 状态摘要（如 `已同步 · 2 分钟前` / `正在下载 42%` / `未连接云同步`），点击直接进入 `设置 → Google Drive 云同步`。
  - **设置按钮**（`⌘,`）：轻量单行入口，取代原先独立的「设置 + 关于」两个底栏大图标（「关于」归位到设置页末项与 macOS 应用菜单）。

### 4.2 首页与全部图书书架

1. **克制的「继续阅读」Hero + 今日阅读仪表盘**：
   - 取消暗黑青色发光渐变光晕，改为柔和纸面/高质感浅卡容器，左侧 3D 真实书脊光影封面（`aspect-ratio: 2/3`，双层接触投影 + 环境投影），右侧清晰呈现书名、作者、当前章节、细轨进度条与主操作按钮 `继续阅读`；
   - 右侧「今日阅读」卡片升级为 Apple Fitness / Books 风格的精致圆环与本周七天打卡胶囊，点击直达阅读统计。
2. **原生 Unified Toolbar**：
   - 在「全部图书」视图中，顶栏集成 macOS **Segmented Control** 快速切换（`全部` / `正在阅读` / `收藏` / `已下载` / `云端`），不再占用正文区域放一个巨大的页面内下拉按钮（原 `#libFilterBar`）；
   - 右侧收敛为 **4 个轻量控件**：原生胶囊搜索框（`⌘F` 展开/聚焦）、分组与排序合并弹出菜单（`line.3.horizontal.decrease.circle`）、多选切换按钮、导入按钮（`+`）；
   - 多选模式下底部滑出毛玻璃胶囊操作条（全选 / 收藏 / 取消收藏 / 分组 / 移除 / 完成）。
3. **书籍封面与云同步状态角标（全覆盖基座 v2 + Drive Sync 状态）**：
   - **`cloud_only`（云端仅元数据）**：封面右下角显示精致毛玻璃云朵下载图标（`icloud.and.arrow.down` 风格），封面微微降饱和（`opacity: 0.92`）；点击封面即刻触发按需下载，角标原地切换为环形/条形下载进度；
   - **`downloading` / `uploading`（传输中）**：封面底部浮现半透明毛玻璃进度条与百分比（如 `下载中 64%`）；
   - **`synced`（本机已下载且已同步）**：默认保持封面纯粹无遮挡，悬停时右上角浮现极简收藏星标，左下角仅在 PDF 或多版本时展示克制小标签；
   - **`pending_fingerprint` / `error`（待重试指纹 / 同步异常）**：封面角落显示柔和琥珀色指示徽标，悬停提示原因（如 `待补指纹 · 点击重试`）。
4. **原生风格书籍右键菜单（Context Menu）**：
   - 完整保留现有全部能力，按操作安全级别分组、用细分割线隔离破坏性操作：
     - `打开阅读` / `下载到本机`（仅 `cloud_only`）
     - `收藏` / `取消收藏` · `编辑书名…` · `移至分组…`
     - *分割线*
     - `添加为本书另一版本…` · `与其他书视为同一本…` · `取消视为同一本`（多版本书籍显示版本号与 edition 数量）
     - *分割线*
     - `移除本机副本`（保留云端与批注）
     - `从所有设备删除（保留批注）`（红色警示，弹出 macOS Sheet 二次确认）

- **独立批注页（Apple 原生克制配色 + 双列瀑布流 + 手风琴懒加载）**：
  - **手风琴互斥分组**：默认仅展开最近读的那本书（若不在当前列表中则展开第一位，筛选单书时自动展开该书），其余书籍默认折叠；书名卡片仅保留简洁展开/折叠箭头（不额外放置「打开」按钮），点击书名卡片任意区域切换展开/折叠；
  - **懒渲染与分批追加**：折叠分组不创建内部卡片 DOM；展开后每批渲染 24 条，底部通过 `IntersectionObserver` + 兜底「加载更多」按钮平滑追加；
  - **最短列双列瀑布流**：宽屏 2 列 `.ann-masonry-col`（窄屏/侧栏占满时通过 `ResizeObserver` 自动回退 1 列），逐张投入当前累计高度更矮的列，彻底消除短卡与长卡之间的空白间隙且增量追加不跳列；
  - **去噪极简摘抄卡片**（浅色 `#F5F5F7` 画布 + `#FFFFFF` 纯白卡 + `rgba(0,0,0,0.065)` 极细中性边；深色 `#161618` 画布 + `#262629` 通透暗灰卡 + `rgba(255,255,255,0.08)` 柔边；去掉卡片内重复书名抬头、顶部分割线与「划线/批注」胶囊）：
    1. 引文主角区：`3px` 低饱和精致 5 色高亮竖杠 + `16px` Semibold（600）深墨黑/暖白金句；右上角操作按钮（`★` / `×`）默认隐藏，悬停时浮现柔和胶囊，已收藏卡片仅在右上角常驻一枚琥珀金 `★`；
    2. 极简元信息行：左侧仅展示章节最后一节（如 `保持耐心`，完整路径保留在 `title` 悬停提示），右侧展示精简日期（`YYYY/MM/DD`，悬停显示精确时间）；
    3. 底部批注区（仅有笔记或冲突时渲染）：中性细分割线 + 左侧 `✦` + 沉稳暖赤陶红常规体（400，`14px`，浅色 `#B44332` / 深色 `#E88B7D`）。

### 4.3 EPUB / PDF 沉浸阅读器视图

阅读器彻底告别「深色工具栏 + 纸面 + 多张互相打架的浮层纸卡」，重构为 **Apple Books 级三层沉浸工作区**：

1. **Unified 轻透明阅读顶栏（52px）**：
   - 左侧（交通灯安全区 `86px` 之后）：`‹ 书架` 返回按钮、`目录` 侧栏开关、`全文搜索` 按钮；
   - 中央：书名（`13.5px font-weight: 600`）与当前章节名（副标题淡显）；
   - 右侧：`Aa` 排版弹出层按钮、`听书` 按钮、`批注与书签` 检查器开关（带轻量数字角标）、`AI 精讲` 快捷入口、`更多` 菜单（编辑书名 / 添加另一版本 / 全屏 `⌃⌘F` / 自动隐藏顶栏开关）；
   - 支持「沉浸模式 / 自动收起顶栏」：向下翻页或开启沉浸时顶栏轻柔上滑淡出，鼠标移至窗口顶部 16px 热区立即滑出；翻页与阅读进度底栏（页码 · 章节 · 百分比 + 2px 极细进度线）随 4 套纸张主题自动协调。
2. **左侧目录侧栏（TOC Sidebar，272px）**：
   - 从窗口左侧平滑滑出（而非 `top: 106px` 悬空漂浮），与阅读顶栏无缝衔接，支持层级折叠、当前章节高亮胶囊、快速定位。
3. **Apple Books 风格排版 Popover（`Aa`）**：
   - 锚定于 `Aa` 按钮正下方（`transform-origin: top right`），采用磨砂材质卡片，内部清晰分区：
     - **主题色板**：4 个带真实纸色与「Aa」字样预览的圆角卡片（暖白 / 羊皮纸 / 护眼绿 / 深色）；
     - **字号调节**：macOS 分段步进器 `A−` · `100%` · `A+`；
     - **中英文字体**：原生下拉选择器（系统默认 / 苹方 / 宋体 / 楷体 / New York）；
     - **行距分段**：`紧凑` / `标准` / `宽松` 三段式 Segmented Control；
     - **布局与边距**：双栏/单栏分段 + 「统一留白边距」macOS 开关。
4. **文本选中高亮悬浮工具条（Selection Bar）**：
   - 紧贴选区正上方浮现（带微小三角箭头指示），磨砂深色/自适应胶囊设计：
     - 5 枚高亮色点（黄 `#FCD34D` / 绿 `#6EE7B7` / 蓝 `#60A5FA` / 粉 `#F472B6` / 紫 `#C08BFF`），点击即刻高亮或改色；
     - 分割线 + 5 枚轻量动作图标：`写批注`、`查词典`、`AI 解释`、`从此处听书`、（编辑已有高亮时显示）`删除`。
5. **右侧统一检查器侧栏（Inspector Sidebar，328px）**：
   - 将原先分散且互相遮挡的「标注卡片、书签卡片、AI 理解居中弹窗」收敛进右侧原生 Inspector 侧栏，顶部用 **Segmented Control** 切换 `批注` / `书签` / `AI 精讲`（同时保留笔记编辑与离线查词为就近 Popover，不打断正文视线）：
     - **批注视图**：支持按类型（全部 / 高亮 / 笔记 / 仅收藏）筛选与排序，**重点呈现跨设备同步特有状态**：
       - **跨设备冲突笔记卡片（`note-diverged` / `delete-vs-edit`）**：采用克制的琥珀色左边框与柔和暖黄底，并排或分块展示「本机版本（MacBook Pro）」与「远端版本（Windows PC）」，提供一键 `保留此版`、`合并两版` 或 `确认删除`；
       - **待重定位提示卡片（`pending`）**：标注具体原因（如 `原文未找到` / `目标版本章节变更`），提供 `重试自动定位` 与 `手动定位到当前页` 操作。
     - **书签视图**：展示全书书签、进度百分比与顶部 `+ 添加当前页书签`。
     - **AI 精讲面板**：流式展示选中术语/段落的结构化解析，底部提供 `举个例子`、`深入解释`、`补充到批注` 胶囊按钮。
6. **离线词典浮层（Apple Look Up 风格）**：
   - 贴近选中词组弹出（`width: 340px`），呈现词条大标题、拼音/音标、多词典源下拉切换（成语词典 / 汉语词典 / StarDict 导入词典）、可折叠「出处与例句」、以及底部 `转问 AI` 与 `补充到批注`。
7. **macOS 三引擎听书悬浮条**：
   - 参考 Apple Music 迷你播放器，停靠于阅读画布底部居中（或右下）的磨砂胶囊/浮卡，呈现当前朗读段落摘录、上一句 / 播放暂停（含「正在准备朗读… / 停止准备」态）/ 下一句、段落进度条、语速切换（`0.8× / 1.0× / 1.25× / 1.5×`，与设置页 `#macSpeechRate` 双向同步）、标题自动区分「系统朗读」与「本机听书」（CosyVoice 3 · MLX / 自定义本机 WAV TTS）及菜单（从当前段开始 / 从本章开头听 / 朗读设置）。正在朗读的段落实时在正文中高亮跟随。

### 4.4 设置面板（macOS System Settings 风格）

全面重构 `#settingsView` 为 macOS Ventura / Sonoma / Sequoia 标准 **Grouped Inset Settings**：

- **左侧分类导航（224px 毛玻璃）**：每项配备 `22×22px` 彩色 Squircle 图标 + 标签，完整覆盖 8 个分组：
  1. `常规与外观`（灰色齿轮图标，默认首项）：外观模式（跟随系统 / 浅色 / 深色）、启动默认页、每日阅读目标、移除确认、本机设备标识（显示 `dev_xxxx` 与重置按钮）。
  2. `阅读排版`（暖橙书本图标）：默认字号、默认行距、默认字体、默认纸张主题（含护眼绿）、翻页过渡、双栏布局、统一边距。
  3. `AI 助手`（紫蓝星芒图标）：AI 服务商、接口地址、API Key（钥匙串/密码框）、对话模型获取与下拉选择、连接测试与状态回显。
  4. `离线词典`（翠绿词典图标）：内置词典包启用开关、导入 StarDict（`.ifo/.idx/.dict`）入口与离线状态说明。
  5. `听书朗读`（玫红声波图标 · 三引擎本机听书）：
     - **引擎分组卡**：`语音引擎`（`CosyVoice 3 · MLX` / `macOS 系统语音` / `自定义本机 TTS`，检测到权重或已授权工程且未手动选过时优先 `CosyVoice 3 · MLX`）；选择 `macOS 系统语音` 时显示本机系统音色下拉（支持自动匹配语言）；
     - **本机服务分组卡（`cosy` / `custom` 时显示）**：接口地址（默认 `http://127.0.0.1:7861/v1`，`cosy` 预设为精致右对齐只读文本，`custom` 可自由编辑回环地址）、语音模型（`cosyvoice3-soft` 或检测连接后从 `<datalist>` 选择）、音色（`轻声女声 · soft` 或自定义音色 ID）、以及仅 `cosy` 显示的「本地工程」行（`选择工程并启动 / 更换工程` 与已授权后显示的 `取消授权`，退出应用或取消授权自动停止由阅读器拉起的 MLX 服务）；
     - **语速与试听分组卡**：`朗读速度`（`1×` 保留音色原速，与阅读器播放条双向同步）、`检测连接`（非系统语音显示）与 `试听 / 停止试听` 短句试听（含语义化错误红提示）；
     - **队列与缓存分组卡（`cosy` / `custom` 时显示）**：`音频预加载`（关闭 / 提前 1–3 段，默认 3 段）、`音频缓存`（上限 256 MB `local-speech-v1`，显示当前占用、「保存在本机」勾选开关与「清理缓存」按钮）。
  6. `Google Drive 云同步`（天蓝云朵图标，核心重点）：
     - **顶部账号与配额总卡**：Google 头像徽标 + 邮箱 + 状态胶囊（`已同步` / `同步中` / `未连接` / `授权已失效`）、可视化 **Drive 配额进度条**（如 `142 MB / 15 GB`）、上次同步时间与待上传队列计数、传输实时进度条，主操作按钮区（`连接 Google Drive` / `立即同步` / `暂停同步` / `退出并撤销授权`）；
     - **同步策略分组卡**：`启用云同步` macOS 开关、`新书自动后台下载阈值`（仅按需 / 25 MB / 50 MB 默认 / 100 MB / 200 MB）；
     - **同步提示与冲突分组卡**：展示活跃通知（含缺失云端 EPUB 的 `重新上传` 与 `知道了`）；
     - **已知同步设备分组卡**：列出本机与跨端设备（如 `MacBook Pro · 本机`、`Windows 台式机`）、30 天宽限期说明与 `标记已停用` 按钮；
     - **同步前备份与回滚分组卡**：列出自动创建的 `pre-sync` 快照及 `回滚并暂停同步`；
     - **高级折叠区（BYO OAuth Client）**：原生披露箭头展开，支持输入自定义 `Client ID`、`Client Secret`（提示存入 macOS 钥匙串）并点击 `使用自定义 Client 连接`。
  7. `Obsidian 导出`（深紫文档图标）：仓库路径选择与校验状态、模板映射卡片（`Template/Book.md → Books`、`Template/Flashcard.md → 读书卡片`）。
  8. `关于 TauriView`（银灰信息图标）：应用图标、版本号、架构说明与本地优先隐私声明。

### 4.5 启动迁移等待遮罩与原生风格弹窗 Sheet

- **v1 → v2 启动迁移 / 崩溃恢复等待遮罩（`#migrationOverlay`）**：
  - 窗口级柔和毛玻璃遮罩（`backdrop-filter: blur(14px)`），中央为 macOS Alert Sheet 卡片（`width: 400px`, `border-radius: 14px`）；
  - 顶部精致应用图标 + 轻量进度环或分段阶段指示，主标题（`正在升级书库…` / `正在恢复未完成的升级…`），实时阶段文案（`正在计算章节指纹并迁移封面（12 / 16）`），确定/不确定态平滑进度条，底部安抚提示（`原 v1 数据已完整备份至 backups/，请勿关闭应用`）。
- **macOS Sheet 弹窗体系**：
  - 替代所有 `window.confirm()` / `window.alert()` 与旧 `.rename-wrap`：采用统一 Sheet 组件（居中毛玻璃卡片 + 14px 圆角 + 清晰的图标/标题/说明 + 标准 macOS 按钮布局：左侧次要操作如 `恢复原标题`，右侧 `取消` 与蓝色主按钮或红色破坏性按钮）。

---

## 5. 动效与物理交互规范

严格融合 Apple *Designing Fluid Interfaces* 与 Emil Kowalski *Design Engineering* 原则：

| 交互场景 | 触发频率 | 动效策略 | 参数与实现要点 |
| --- | --- | --- | --- |
| 快捷键切换视图 / 搜索聚焦 | 极高频（100+/天） | **无动画（0ms）** | 立即切换，零延迟阻塞 |
| 按钮 / 卡片按压反馈 | 高频 | 瞬间缩放 | `:active { transform: scale(0.97) }`，`120ms cubic-bezier(0.23, 1, 0.32, 1)` |
| 侧边栏折叠 / Inspector 抽屉 | 中频 | 临界阻尼滑移 | `240ms cubic-bezier(0.32, 0.72, 0, 1)`，仅动画 `transform` / `width`（可中断 CSS transition，不用 `@keyframes`） |
| 排版 Popover / 右键菜单 / 划词工具条 | 中频 | **锚点生长** | `transform-origin` 对齐触发源，从 `scale(0.95); opacity: 0` → `scale(1); opacity: 1`，入场 `160ms ease-out`，退场 `110ms ease-out`（快出） |
| Sheet 弹窗 / 迁移遮罩 | 低频 | 柔和缩放 + 景深遮罩 | 卡片 `scale(0.96) translateY(-6px)` → `none`，背景 `opacity 0 → 1`（`200ms`） |
| 封面悬停抬升 | 中频 | 仅限精确指针设备 | `@media (hover: hover) and (pointer: fine)` 下 `translateY(-3px)` + 投影加深（`180ms`） |
| 浅色 ↔ 深色外观切换 | 低频 | 平滑交叉淡化 | 过渡背景与文字色 `180ms ease`，避免突发亮度闪烁 |
| **辅助功能降级** | 系统设置 | 自动响应 3 项媒体查询 | `prefers-reduced-motion: reduce` 取消全部位移动画改为 `120ms` 淡入；`prefers-reduced-transparency: reduce` 关闭 `backdrop-filter` 并提高背景不透明度；`prefers-contrast: more` 增强分割线与边框对比度 |

---

## 6. 双平台分层边界与防破坏设计

本方案严格遵守 `docs/architecture.md` 与 `tests/platform.test.cjs` 的静态检查与双目标构建树摇（tree-shaking）规则：

### 6.1 硬性约束清单

1. `src/shared/**/*.ts` **绝对禁止**出现 `navigator.platform`、`navigator.userAgent`、`isMac`、`isWindows`、`isWebKit` 或任何指向 `src/macos` / `src/windows` 的相对导入。
2. `src-tauri/src/shared/**/*.rs` **绝对禁止**出现 `#[cfg(...windows|target_os)]` 或引用 `crate::macos` / `crate::windows`。
3. `tests/platform.test.cjs` 的双目标构建测试要求：Windows 构建产物不得包含 `reader-menu` / `speechSynthesis` / `tauriview.mac.voice`，macOS 构建产物不得包含 `winMin` / `tts_request` / `NVIDIA CUDA`。
4. **Windows 端零视觉与功能回归**：现有 `src/shared/styles.css` 默认变量、布局结构、`src/windows/titlebar.html` 与 `src/windows/titlebar.css` 保持完全生效，不破坏 Windows 用户体验。

### 6.2 精确文件职责划分

| 层次 | 目录 / 文件 | 具体职责与改造内容 |
| --- | --- | --- |
| **契约层** | `src/contracts.ts` | 扩展 `MenuActions`（新增可选 `toggleSidebar?()`, `backToShelf?()`, `toggleToc?()`, `toggleInspector?()`, `toggleTypo?()`, `toggleListen?()`, `toggleBookmark?()`, `adjustFontSize?(delta)`）；在 `DesktopPlatform` 新增可选 `initTheme?(): void` / `chromePreset?: "windows-custom" \| "macos-native"`。 |
| **共享层（结构与语义）** | `index.html`、`src/shared/styles.css`、`src/shared/main.ts`、`src/shared/settings-ui.ts`、`src/shared/annotations-ui.ts`、`src/shared/drive-sync/ui.ts`、`src/shared/reader/theme.ts` | 1. 在 `index.html` 为侧边栏提供平台无关的导航文本槽位（`span.nav-label`）与阅读器 Inspector 槽位，Windows 默认 CSS 隐藏文字标签保持 64px 窄轨，macOS CSS 展开为 228px Source List；<br>2. 在 `src/shared/styles.css` 引入语义 CSS 变量与动效曲线，默认保留 Windows 现有暗色值；<br>3. 共享层新增「书籍云同步状态角标渲染」（消费 `SyncStatusSnapshot.bookStatuses`）、「统一应用内 Sheet 确认框」替代 `window.confirm`、以及第四套纸张主题 `sage`；<br>4. 所有交互均走 `src/contracts.ts` 接口，零平台判断。 |
| **macOS 前端层** | `src/macos/index.ts`、`src/macos/native.css`（新增）、`src/macos/chrome.ts`（新增） | 1. 仿照 `src/windows/index.ts` 导入 `./titlebar.css` 的既有模式，在 `src/macos/index.ts` 导入 `./native.css`，并在启动时设置 `document.documentElement.dataset.desktopChrome = "macos"`；<br>2. `src/macos/native.css` 完整覆写 Light/Dark 语义 Token、`SF Pro / PingFang SC` 字体栈、52px Unified Titlebar、交通灯安全区、228px 毛玻璃侧边栏、Grouped Inset 设置卡片、Inspector 侧栏与 macOS Sheet 样式（Vite 构建 Windows 时自动 tree-shake 彻底剔除）；<br>3. `src/macos/chrome.ts` 管理外观模式（`system / light / dark` 监听 `matchMedia("(prefers-color-scheme: dark)")`）、侧边栏折叠持久化（`⌘⌥S`）、滚边阴影（Scroll Edge Effect）及扩展菜单事件映射。 |
| **Windows 前端层** | `src/windows/*` | **零改动**（仅可选复用共享层新增的书籍同步角标与护眼绿纸张主题，不影响自绘标题栏与既有暗色体验）。 |
| **macOS Rust 层** | `src-tauri/tauri.macos.conf.json`、`src-tauri/Cargo.toml`（仅 macOS target）、`src-tauri/src/macos/mod.rs` | 1. `tauri.macos.conf.json` 配置 `titleBarStyle: "Overlay"`、`hiddenTitle: true`、`transparent: true`、`trafficLightPosition: { x: 18, y: 20 }`；<br>2. `src-tauri/src/macos/mod.rs` 在 `setup` 挂接 `NSVisualEffectView`（`Sidebar` vibrancy）并监听系统外观；<br>3. 完善原生中文 macOS 菜单栏（文件/编辑/显示/阅读/窗口）与 `reader-menu` 事件发射。 |
| **Windows Rust 层** | `src-tauri/tauri.windows.conf.json`、`src-tauri/src/windows/*` | **零改动**。 |

---

## 7. 分阶段开发计划与验收标准

为控制单次 PR 风险并保持 `npm test` 与双平台 CI 全程绿灯，建议拆分为 **4 个渐进式里程碑**：

### Phase 1：窗口底座、原生菜单与语义主题基础设施（2–3 天）
- **范围**：
  - `src-tauri/tauri.macos.conf.json` 启用 `Overlay` 标题栏与 `trafficLightPosition`；
  - `src-tauri/src/macos/mod.rs` 接入 `NSVisualEffectView`（Sidebar Vibrancy）与完整中文原生菜单栏；
  - `src/macos/native.css` + `src/macos/chrome.ts` 建立 Light / Dark / System 语义变量与交通灯安全区；
  - `src/contracts.ts` 扩展可选菜单动作。
- **验收**：
  - macOS 启动无双层标题栏，红黄绿灯在 52px 顶栏内居中对齐，空白处可流畅拖拽与双击缩放；
  - 系统浅色/深色切换时应用实时同步，无闪烁；
  - `npm run typecheck && npm test` 与 `cargo test --locked` 全部通过。

### Phase 2：Source List 侧边栏、书架升级与云同步角标（2–3 天）
- **范围**：
  - 重构导航为 228px 可折叠 macOS Source List（含智能集合与底部 Google Drive 状态条）；
  - 改造首页 Hero 与今日阅读卡片、全部图书顶栏 Segmented Control + 原生搜索框；
  - 书架封面接入 `cloud_only` / `downloading` / `synced` / `pending_fingerprint` 角标与按需下载进度反馈；
  - 重绘 macOS 风格右键上下文菜单与多选毛玻璃操作条。
- **验收**：
  - `⌘⌥S` 流畅折叠/展开侧边栏，折叠后顶栏控件与交通灯零重叠；
  - 云端未下载书点击后显示实时下载进度并可正常打开；
  - Windows 端构建产物检查保持原有 64px 暗色导航栏，零样式泄漏。

### Phase 3：沉浸阅读器、排版 Popover 与统一检查器侧栏（3–4 天）
- **范围**：
  - 阅读顶栏原生化（含自动隐藏/悬停唤出与全屏安全区适配）；
  - 左侧 TOC 侧栏与右侧统一 Inspector 侧栏（`批注 / 书签 / AI 精讲` 分段切换）；
  - Apple Books 风格 `Aa` 排版 Popover（新增 `sage` 护眼绿纸张主题）；
  - 磨砂划词高亮工具条、Apple Look Up 风格离线词典浮层、跨设备冲突笔记与待重定位卡片样式升级；
  - macOS 听书迷你控制条重绘。
- **验收**：
  - WKWebView 回归测试（`npm run test:mac`）全通；
  - 所有浮层均可点击正文或按 `Esc` 干净收起，无定位漂移或遮挡正文；
  - 跨设备冲突笔记可完成保留/合并操作，待重定位项可触发重试。

### Phase 4：Grouped Inset 设置页、Sheet 弹窗与迁移遮罩打磨（2 天）
- **范围**：
  - 设置页升级为 macOS System Settings 彩色 Squircle 侧栏 + Grouped Inset Form 卡片（完整覆盖常规、阅读、AI、词典、听书、Google Drive 云同步含配额条与 BYO 折叠区、Obsidian 导出、关于）；
  - 统一应用内 macOS Sheet 弹窗替换核心 `window.confirm()`；
  - v1→v2 迁移等待遮罩材质与动效打磨；
  - 完整辅助功能审计（`prefers-reduced-motion`、`prefers-reduced-transparency`、键盘导航与焦点环）。
- **验收**：
  - 设置页所有表单项（含 Google Drive 连接/断开/阈值/设备停用/备份回滚/BYO 展开）交互闭环；
  - 视觉走查覆盖 `900×600`（最小窗口）、`1280×840`（默认）、全屏三档尺寸及浅色/深色双外观；
  - 双平台 CI（macOS + Windows）全绿。

---

## 附录：交互原型预览指引

本方案配套的高保真单文件可交互原型位于：

- [docs/prototypes/macos-native-redesign.html](prototypes/macos-native-redesign.html)

双击或直接用 Safari / Chrome 打开即可完整体验：
- macOS 桌面环境与红黄绿交通灯、毛玻璃侧边栏、Unified Titlebar；
- 顶部演示控制条：**浅色 / 深色实时切换**、**侧边栏折叠/展开（`⌘⌥S`）**、**预览 v1→v2 迁移等待遮罩**；
- 全流程交互：首页 / 全部图书（筛选、搜索、右键菜单、云端按需下载模拟）/ 批注与书签 / 阅读统计 / 设置（全部 8 组含 Google Drive 云同步连接/断开与 BYO 折叠区）/ 点击任意书籍进入沉浸阅读器（目录侧栏、`Aa` 排版 Popover 切 4 套纸张、点击正文触发划词高亮工具条、右侧批注含冲突卡与待重定位卡、AI 精讲、离线查词浮层、听书控制条）。
