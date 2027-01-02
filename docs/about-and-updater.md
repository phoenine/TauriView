# 「关于我」与自动更新设计及技术方案

> 状态：设计评审稿（对应基线 `origin/main` `5c8a020`）  
> 配套可交互高保真原型：[docs/prototypes/about-and-updater.html](prototypes/about-and-updater.html)

---

## 1. 背景与设计目标

TauriView 是由独立开发者维护的本地优先 EPUB / PDF 桌面阅读器（支持 macOS 与 Windows）。当前设置页中的「关于我们」仅包含两行静态文本与硬编码版本号，缺少项目入口、问题反馈通道和版本更新能力。

本次设计围绕四个核心目标展开：

1. **回归独立开发者调性**：将全应用中的「关于我们」统一更名为 **「关于我」**，文案真诚、克制、不装大公司腔。
2. **闭环的版本检查与自动更新**：基于 Tauri 2 官方 `tauri-plugin-updater` + `tauri-plugin-process` 提供签名校验的自动更新；同时在未配置签名密钥、本地开发包或 macOS 只读/App Translocation 环境下优雅降级为「GitHub Releases 版本检查 + 手动下载」，绝不报错瘫痪。
3. **数据零丢失的重启更新保障**：更新触发退出或重启前，必须完整串行执行阅读器现有的关窗刷盘链路（停止听书 → 刷新当前阅读会话 → `flushStorage()` → `flushDriveSyncBeforeClose()`），尤其规避 Windows NSIS 预安装钩子强制杀进程导致进度或批注丢失。
4. **体面的开源社区入口**：在页面内清晰呈现 GitHub 项目主页（打开 + 一键复制）、自动预填脱敏环境信息的 Issue 上报入口，以及克制温暖的 Star 支持引导。

---

## 2. 现有代码基线盘点

在动手改造前，对基线提交 `5c8a020` 的相关模块盘点如下：

| 维度 | 现状（基线 `5c8a020`） | 本次改造需要解决的问题 |
| --- | --- | --- |
| **关于页 UI** | `index.html:30`（`#railAbout` title 为「关于」）、`index.html:219-221`（侧边栏「关于我们」）、`index.html:508-517`（`<h3 class="sp-heading">关于我们</h3>`，`#setVersion` 硬编码 `0.1.0`）。 | 统一改为「关于我」；改为动态读取应用版本、平台/架构与渲染引擎；补充更新卡片、GitHub/Issue/Star 模块；修正说明文案以涵盖新增的 Google Drive 可选云同步。 |
| **版本号来源** | `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 均为 `0.1.0`，前端未调用 `@tauri-apps/api/app` 的 `getVersion()`。 | Tauri 桌面端通过 `getVersion()` 动态读取（与 `tauri.conf.json` 保持单一真源）；浏览器预览模式回退至构建期注入常量 `__APP_VERSION__`。 |
| **CI 与 Release 发布** | `.github/workflows/build-windows.yml` 在打 `v*` tag 时使用 `softprops/action-gh-release@v2` 发布 NSIS `.exe`；`.github/workflows/build-macos.yml` 仅 `permissions: contents: read`，只上传 14 天 Actions Artifact，**尚未发布到 GitHub Releases**。 | macOS 与 Windows 均未生成 `.sig` 签名和 `latest.json`；且若两个独立 workflow 各自上传 `latest.json` 会**互相覆盖**。需要改为统一的 tag 发布编排，合并生成双端 `latest.json`。 |
| **Windows 安装器钩子** | `src-tauri/installer-hooks.nsh` 在 `NSIS_HOOK_PREINSTALL` 中执行 `taskkill.exe /F /IM tauriview.exe` 并 `Sleep 800`。 | Tauri Updater 在 Windows 上调用 `install()` 会拉起 NSIS 安装包；必须在调用 `downloadAndInstall()` / `install()` **之前**完成全量落盘，否则 `/F` 强杀会丢失防抖缓存中的阅读进度与批注。 |
| **macOS 打包与签名** | `src-tauri/tauri.macos.conf.json` 配置 `targets: ["app", "dmg"]`、`minimumSystemVersion: "13.0"`、`signingIdentity: "-"`（ad-hoc 签名）。 | 需明确 ad-hoc 签名在 App Translocation / 只读挂载卷下的原地替换限制，以及替换后触发 macOS 钥匙串（Google Drive OAuth token）重新授权提示的边界情况。 |
| **外部链接打开** | 尚未引入 `tauri-plugin-opener`；但 `src-tauri/src/shared/drive_sync/bridge.rs` 已建立跨平台外链模式：macOS 用 `Command::new("open")`、Windows 用 `ShellExecuteW(..., "open", ...)`，并配有 Rust 严格 URL 白名单校验。 | 复用既有双平台系统浏览器桥接与严格白名单机制，仅放行 `https://github.com/phoenine/TauriView` 及指定子路径，不引入过宽的 `shell:allow-open` 权限。 |
| **双端样式与分层约束** | `src/shared/styles.css` 提供统一墨蓝暗色设置页（Windows 与当前 macOS 共用）；`tests/platform.test.cjs` 严格校验 `src/shared` 不得引用 `windows`/`macos` 或 `navigator.userAgent`/`isMac`、`src-tauri/src/shared` 不得出现 `#[cfg(target_os)]`。 | 设计基于语义化结构 + CSS 变量（Design Tokens）的「关于我」布局，使 Windows 沿用现有墨蓝暗色风格、macOS 可叠加原生 Grouped Inset 风格（浅色/深色），且完全遵守 `tests/platform.test.cjs`。 |

---

## 3. 信息架构与双端视觉规范

### 3.1 命名统一与入口清单

| 位置 | 当前文案 | 改造后文案 | 对应文件 |
| --- | --- | --- | --- |
| 左侧图标栏底部按钮 tooltip | `关于` | `关于我` | `index.html` (`#railAbout`) |
| 设置侧边栏导航项 | `关于我们` | `关于我` | `index.html` (`[data-pane="about"]`) |
| 关于页主标题 | `关于我们` | `关于我` | `index.html` (`.sp-pane[data-pane="about"] .sp-heading`) |
| macOS 顶部应用菜单（可选增强） | 系统默认 About | 保留「关于 TauriView」（点击直达「设置 → 关于我」）+ 新增「检查更新…」 | `src-tauri/src/macos/mod.rs`、`src/macos/index.ts` |

### 3.2 文案调性规范（独立开发者作品）

- **避免大公司腔**：不使用「我们团队」「致力于打造行业领先」「尊享体验」「官方客服」等措辞。
- **保持克制、诚实、透明**：明确交代个人作品属性、数据存储位置与联网边界。

| 场景 | 推荐文案 |
| --- | --- |
| 定位简介 | 由独立开发者 phoenine 打造与维护的本地优先 EPUB / PDF 阅读器。无广告、无订阅、无书架上限，阅读、批注与离线词典均在本机完成（可选开启 Google Drive 云同步或接入 AI 服务）。 |
| 自动更新说明 | 应用启动后在后台静默检查（每 24 小时最多一次），不会打断阅读。 |
| 上报 Issue 隐私说明 | 将自动附带版本号与系统环境，不含书名、文件路径或任何个人数据。 |
| Star 支持引导 | 喜欢 TauriView？这是一个用业余时间慢慢打磨的个人开源项目。如果它陪你读完了几本好书，欢迎去 GitHub 点一颗 Star 支持作者。 |

### 3.3 页面信息架构（四段式纵览）

内容区维持设置页舒适版心（`max-width: 780px` 居中，macOS Grouped Inset 下建议 `max-width: 680px`），按用户心智优先级自上而下排列四个语义分组：

```text
┌────────────────────────────────────────────────────────────────────┐
│  关于我                                                             │
├────────────────────────────────────────────────────────────────────┤
│  [1. App 身份卡]                                                    │
│  ┌────┐  TauriView   [v0.1.0]                                      │
│  │ 图标│  macOS 15.3 · Apple Silicon · WKWebView  /  Windows 11·x64 │
│  └────┘  由独立开发者 phoenine 打造与维护的本地优先阅读器…            │
│          开源协议：MIT License ↗   ·   引擎：Tauri 2 + epub/pdf.js  │
├────────────────────────────────────────────────────────────────────┤
│  [2. 软件更新]                                                      │
│  ● 当前状态胶囊（已是最新 / 检查中 / 发现 v0.2.0 / 下载中 / 就绪 / 失败）│
│  上次检查：今天 10:32                                 [ 检查更新 ]  │
│  ┌─ 展开态（仅在发现新版本 / 下载中 / 就绪 / 失败时展示）─────────┐  │
│  │ v0.2.0 · 2026-12-28 发布 · 24.2 MB                           │  │
│  │ • 更新亮点列表（可折叠 / 限高滚动）                            │  │
│  │ [下载进度条 14.8 MB / 24.2 MB · 61%]                          │  │
│  │ [ 立即下载并更新 / 前往下载新安装包 ]   [ 查看完整更新日志 ↗ ] │  │
│  └───────────────────────────────────────────────────────────────┘  │
│  ─────────────────────────────────────────────────────────────────  │
│  启动时自动检查更新                                        [ 开关 ] │
│  应用启动后在后台静默检查（每 24 小时最多一次），不会打断阅读         │
├────────────────────────────────────────────────────────────────────┤
│  [3. 开源与反馈]                                                    │
│  GitHub 项目主页                                                    │
│  https://github.com/phoenine/TauriView    [ 复制链接 ] [ 打开 ↗ ]   │
│  ─────────────────────────────────────────────────────────────────  │
│  上报 Issue / 反馈问题                                              │
│  自动预填版本与系统环境，不含书名与个人数据  [ 预览模板 ] [ 提交 ↗ ] │
│  ─────────────────────────────────────────────────────────────────  │
│  开源协议                                                           │
│  MIT License · 自由使用、修改与分发                      [ 查看 ↗ ] │
├────────────────────────────────────────────────────────────────────┤
│  [4. 支持项目（Star 引导卡）]                                       │
│  ★  喜欢 TauriView？                                                │
│     如果它陪你读完了几本好书，欢迎去 GitHub 点一颗 Star 支持作者。   │
│                                            [ 去 GitHub 点亮 Star ↗ ]│
└────────────────────────────────────────────────────────────────────┘
```

### 3.4 双平台视觉共存设计（Windows 墨蓝暗色 vs macOS Grouped Inset）

为了在不破坏 `tests/platform.test.cjs` 分层规则的前提下，让 Windows 延续现有视觉语言、macOS 呈现原生 System Settings Grouped Inset 质感，采用 **「共享语义 HTML + CSS Token 契约 + 平台覆写表」** 模式：

| 视觉 Token | Windows 深色（现有基线 `src/shared/styles.css`） | macOS 浅色（`src/macos/settings-mac.css`） | macOS 深色（`src/macos/settings-mac.css`） |
| --- | --- | --- | --- |
| 窗口标题栏 | 自绘 `#titlebar`（40px，最小化/最大化/关闭） | 原生系统标题栏 + 红黄绿交通灯 | 原生系统标题栏 + 红黄绿交通灯 |
| 设置侧栏背景 | `rgba(10, 13, 20, .28)` | `#ececef`（柔和半透明毛玻璃感） | `#232326` |
| 主画布背景 | `#1d2330`（带青绿径向微光） | `#f5f5f7`（macOS 系统浅灰底） | `#1c1c1e`（macOS 系统深灰底） |
| 分组卡片背景 | `rgba(255, 255, 255, .038)` | `#ffffff`（Grouped Inset 白卡） | `#2c2c2e`（Grouped Inset 浮层卡） |
| 卡片边框与圆角 | `1px solid rgba(255,255,255,.075)`，`12px` | `1px solid rgba(0,0,0,.06)` + 微投影，`10px` | `1px solid rgba(255,255,255,.08)`，`10px` |
| 行内分隔线 | `rgba(255, 255, 255, .06)` | `rgba(0, 0, 0, .07)`（左侧内缩 16px） | `rgba(255, 255, 255, .08)`（左侧内缩 16px） |
| 品牌强调色 | `#14b8a6` / `#2dd4bf` | `#0d9488`（适配浅底的高对比青绿） | `#2dd4bf` / `#14b8a6` |
| 字体栈 | `"Segoe UI", "Microsoft YaHei", system-ui` | `-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC"` | 同左 |

**隔离实现方式（严格通过 `tests/platform.test.cjs`）**：
- `index.html` 中 `[data-pane="about"]` 只使用中性语义类名（如 `.about-card`、`.about-group`、`.about-row`、`.about-star-card`），不包含任何平台判断。
- `src/shared/styles.css` 定义默认 Token 与 Windows 风格样式。
- `src/macos/index.ts` 在启动时设置 `document.documentElement.dataset.platform = "macos"` 并按需导入 `src/macos/settings-mac.css`（利用 `@media (prefers-color-scheme: light/dark)` 自动跟随 macOS 系统深浅外观）。
- Windows 构建通过 Vite `__DESKTOP_TARGET__` 树摇自动剔除 `src/macos/*`，零字节污染 Windows 产物。

---

## 4. 检查新包与自动更新：交互状态机

### 4.1 完整状态流转

```mermaid
stateDiagram-v2
    [*] --> idle: 页面初始化 / 读取上次检查时间
    idle --> checking: 点击「检查更新」或启动静默检查
    up_to_date --> checking: 手动重新检查
    error --> checking: 点击「重试」
    available --> checking: 重新检查

    checking --> up_to_date: 远端版本 <= 当前版本
    checking --> available: 发现更高 SemVer 版本
    checking --> error: 网络异常 / 超时 / API 限流 / 清单格式错误

    available --> downloading: 自动更新模式 点击「立即下载并更新」
    available --> available: 降级模式 点击「前往下载新安装包」(外部浏览器打开)

    downloading --> verifying: 数据块传输 100%
    verifying --> ready: minisign 签名校验通过
    verifying --> error: 签名校验失败 / 校验中断（清理临时包）
    downloading --> error: 下载中断 / 磁盘不足

    ready --> restarting: 点击「立即重启并更新」
    restarting --> [*]: 停止听书 -> flushStorage -> flushDriveSync -> install/relaunch
    ready --> ready: 点击「稍后重启」(顶部/侧栏保留轻量就绪标记)
```

### 4.2 各状态 UI 与交互契约

| 状态 | 状态胶囊 | 主区域呈现内容 | 主操作 / 辅助操作 |
| --- | --- | --- | --- |
| `idle` / `up_to_date` | 青绿「已是最新版本」 | 显示当前版本 `vX.Y.Z` 与上次检查时间（如 `上次检查：今天 10:32` 或 `尚未检查`）。 | 「检查更新」 |
| `checking` | 蓝灰脉动「正在检查…」 | 轻量旋转指示器 + 文案「正在连接 GitHub Releases 检查新版本…」，禁用重复点击（防并发请求）。 | 按钮进入禁用态「检查中…」 |
| `available`（自动更新） | 强调色「发现新版本 vX.Y.Z」 | 新版本号、发布日期、包体积（可选）；可折叠/限高滚动的 Release Notes 摘要。 | 主按钮「立即下载并更新」；辅助「查看完整更新日志 ↗」 |
| `available`（降级模式） | 强调色「发现新版本 vX.Y.Z」 | 同上，并附一句克制提示（例如「当前为未签名预览版，将前往 GitHub 下载安装包」或「请先将应用移入应用程序文件夹以启用自动更新」）。 | 主按钮「前往下载新安装包 ↗」；辅助「查看完整更新日志 ↗」 |
| `downloading` / `verifying` | 蓝色「正在下载更新」 / 「正在校验签名」 | 实时进度条 + `已下载 MB / 总大小 MB · 百分比`（无 `Content-Length` 时自动切换为不确定流光条）；下载满 100% 切至「正在校验数字签名与完整性…」。 | 下载期间禁用重复检查；可提供「取消下载」（通过取消令牌中止流） |
| `ready` | 绿色「更新已就绪」 | 醒目但不刺眼的就绪横幅：「新版本 vX.Y.Z 已下载并校验完成，重启应用即可生效。重启前会自动保存当前阅读进度与批注。」 | 主按钮「立即重启并更新」；辅助「稍后手动重启」 |
| `error` | 琥珀/柔和红「检查失败」或「更新失败」 | 分场景人类可读提示（离线、超时、GitHub API 限流及重置时间、签名校验失败安全提示），不直接抛出裸堆栈。 | 主按钮「重试」；辅助「前往 Releases 页面 ↗」 |

### 4.3 启动自动检查策略（不打扰阅读）

- **配置项**：在 `Prefs`（`src/shared/settings-ui.ts`）中新增 `autoCheckUpdate: boolean`（默认 `true`），另在 `localStorage` 维护 `tauriview.updater.meta` 记录 `lastCheckedAt`、`skippedVersion`（可选）与 `etag`。
- **静默触发时机**：
  - 应用冷启动完成（`initStorage()` 与迁移遮罩结束后）延迟 **4 秒** 触发，不抢占首屏书架渲染与书籍打开。
  - 若 `now - lastCheckedAt < 24 * 60 * 60 * 1000`（24 小时冷却期），跳过自动检查；手动点击「检查更新」不受冷却期限制。
  - 处于浏览器非 Tauri 环境或明确无网（`navigator.onLine === false`）时静默跳过。
- **非侵入提醒**：启动检查若发现新版本，**不弹模态弹窗打断读书**；仅在左侧 `#railAbout` 按钮与设置侧栏「关于我」旁显示一颗克制的 6px 青绿小圆点，用户点进「关于我」即可看到详情并自主决定更新。检查失败时在后台静默吞掉，不在启动时弹窗报错。

### 4.4 重启/安装前数据零丢失链路（核心红线）

基线代码 `src/shared/main.ts:2329-2333` 已在窗口关闭前注册：

```ts
flushActiveSession();
await flushStorage();
await flushDriveSyncBeforeClose();
```

但是，**调用 `relaunch()` 或 Windows NSIS 安装器启动时，可能绕过前端窗口关闭回调**；特别是 Windows 上 `src-tauri/installer-hooks.nsh` 的 `NSIS_HOOK_PREINSTALL` 会直接执行 `taskkill.exe /F /IM tauriview.exe`！

因此，我们必须在前端统一封装 `prepareForUpdateRestart()`，并在**下载完成、调用 `install()` / `relaunch()` 之前**强制执行：

```text
用户点击「立即重启并更新」（macOS）或「立即下载并更新 → 下载校验完成进入安装前」（Windows）
  1. 置位全局更新锁 isApplyingUpdate = true（阻止重复触发与新写入）
  2. 停止朗读：await listening.stop()（Windows 同时确保停止本地 TTS 子进程）
  3. 结算阅读计时：flushActiveSession()
  4. 强制刷盘本地书库、阅读位置、批注与统计：await flushStorage()
  5. 有界等待云同步出队（例如最多 2.5s 超时，不因断网阻塞更新）：await flushDriveSyncBeforeClose()
  6. 执行安装/重启：
     - macOS：此前 download() 已校验落盘 -> install() 替换 .app -> relaunch()
     - Windows：此前 download() 仅下载校验 -> 此时再调用 install() 启动 NSIS 被动安装（NSIS 接管进程退出并重启）
```

> **设计关键点**：将 `tauri-plugin-updater` 的下载与安装拆分为两步（`update.download(onEvent)` 与 `update.install()`）而非盲目调用一步 `downloadAndInstall()`！这样**双端体验完全一致**：下载完成后都先停在「更新已就绪，重启应用生效」状态，等用户主动点击「立即重启并更新」时再执行 `prepareForUpdateRestart()` → `update.install()` →（macOS 上）`relaunch()`，彻底避免 Windows 在用户正看书时突然被 NSIS 强杀窗口！

---

## 5. 自动更新技术架构与双平台差异

### 5.1 双通道架构：自动更新 + 优雅降级

```mermaid
flowchart TD
    A["用户点击检查更新 / 启动静默检查"] --> B{"运行时能力判定<br/>get_updater_capability()"}
    B -->|"Tauri + 已内置 pubkey<br/>+ (Windows 或 macOS 可写非转译路径)"| C["Path A：Tauri 官方自动更新<br/>tauri-plugin-updater"]
    B -->|"开发包 / 未配置 pubkey /<br/>macOS 只读卷或 App Translocation"| D["Path B：降级只读检查<br/>Rust reqwest -> GitHub Releases API"]

    C --> C1["GET latest.json<br/>(github.com/.../releases/latest/download/latest.json)"]
    C1 --> C2{"SemVer > 当前版本?"}
    C2 -->|否| E["状态：已是最新"]
    C2 -->|是| F["状态：发现新版本（自动更新模式）"]
    F --> F1["update.download() 流式进度"]
    F1 --> F2["内置 minisign 公钥强校验 .sig"]
    F2 -->|校验失败| ERR["状态：安全校验失败并清理临时文件"]
    F2 -->|校验通过| RDY["状态：更新已就绪"]
    RDY --> FLUSH["prepareForUpdateRestart()<br/>停听书 -> flushStorage -> flushDriveSync"]
    FLUSH --> INST["update.install() + (macOS) relaunch()"]

    D --> D1["GET api.github.com/repos/phoenine/TauriView/releases/latest<br/>(带 User-Agent 与 If-None-Match ETag)"]
    D1 --> D2{"SemVer > 当前版本?"}
    D2 -->|否| E
    D2 -->|是| G["状态：发现新版本（手动下载模式）"]
    G --> G1["按平台匹配 .dmg / -setup.exe<br/>点击经白名单外链打开下载页"]
```

### 5.2 macOS 与 Windows 核心差异对照

| 维度 | macOS (`darwin-aarch64` / 可选 `x86_64`) | Windows (`windows-x86_64`) |
| --- | --- | --- |
| **更新包产物** | `TauriView.app.tar.gz` + `.app.tar.gz.sig`（由 `bundle.createUpdaterArtifacts: true` 自动生成）；首次安装仍提供 `.dmg`。 | `TauriView_<ver>_x64-setup.exe` + `.exe.sig`（NSIS 安装器本身兼具首次安装与增量更新）。 |
| **`install()` 行为** | 原地解压并原子替换当前 `.app` 包，**进程不会自动退出**，需要随后调用 `relaunch()` 重启生效。 | 启动 NSIS 安装器（建议 `installMode: "passive"`），安装器会关闭当前进程并覆盖 `%LOCALAPPDATA%\TauriView`，安装完毕后自动重新拉起应用。 |
| **落盘时机** | 在 `relaunch()` 之前（建议在 `install()` 前即完成）执行 `prepareForUpdateRestart()`。 | **必须在 `update.install()` 之前**执行 `prepareForUpdateRestart()`，因 `installer-hooks.nsh` 会 `taskkill /F`。 |
| **签名与权限陷阱** | 1. **App Translocation / 只读 DMG**：未拖入 `/Applications` 直接双击运行会在 `/private/var/folders/.../AppTranslocation/` 只读路径执行，原地替换必败 → 启动时在 Rust 侧检测 `current_exe()` 路径前缀与 `.app` 父目录可写性，命中则自动降级为手动下载并提示「请先移入应用程序文件夹」。<br>2. **Ad-hoc 签名与钥匙串**：当前 `signingIdentity: "-"` 下，更新后 `.app` 的 CDHash 变化，可能导致 macOS 钥匙串（Google Drive 同步凭据）要求重新授权（现有 `src-tauri/src/macos/drive_sync_bridge.rs:28-31` 已给出清晰提示）；后续接入 Apple Developer ID + 公证后可彻底消除此问题。 | 1. **完整性级别**：保持与 `docs/build.md` 一致；GitHub Actions `windows-latest` 默认 Medium 完整性，但建议在 CI 也执行 `scripts/fix-installer-integrity.ps1` 校验 SDDL 无 Low 标签。<br>2. **SmartScreen 提示**：未购买 EV/OV 代码签名证书前，NSIS 安装包首次下载运行可能触发 SmartScreen；但在应用内经 `tauri-plugin-updater` 校验 minisign 后拉起的被动安装体验明显更顺滑。 |
| **最低系统要求** | macOS 13+（`tauri.macos.conf.json`） | Windows 10/11 x64（WebView2） |

### 5.3 SemVer 比较与降级检查细节

- 在 `src-tauri/src/shared/updater.rs` 中实现标准 SemVer 解析与比较（剔除前导 `v`，按 `major.minor.patch` 数值比较，正确处理预发布号如 `0.2.0-beta.1 < 0.2.0`，且默认忽略 `draft: true` 与 `prerelease: true` 的 Release）。
- GitHub Releases API 降级请求配置：
  - URL 固定常量：`https://api.github.com/repos/phoenine/TauriView/releases/latest`
  - 请求头：`User-Agent: TauriView/<version>`、`Accept: application/vnd.github+json`、`X-GitHub-Api-Version: 2022-11-28`
  - 支持持久化 `ETag` 并携带 `If-None-Match`：返回 `304 Not Modified` 时**不计入 GitHub 未认证 60 次/小时的速率配额**，直接复用上次缓存的 Release 元数据。
  - 遇到 `403` / `429` 时解析 `X-RateLimit-Reset` 响应头，向用户展示友好的重试时间提示，并提供「前往 Releases 页面」直达按钮。
  - 遇到 `404`（仓库尚未发布过正式 Release）时，不报红错，温和展示「当前仓库暂无已发布的正式版本，你正在使用 `v0.1.0`」。

### 5.4 一次性 minisign 密钥配置步骤

Tauri 2 自动更新采用轻量级 **minisign** 非对称签名（独立于 Apple/Windows 代码签名证书，完全免费）：

1. **在维护者本机一次性生成密钥对**（切勿提交私钥到仓库）：
   ```sh
   npx tauri signer generate -w ~/.tauri/tauriview-updater.key
   ```
   命令会生成私钥文件 `~/.tauri/tauriview-updater.key`、对应的 `.pub` 公钥字符串，以及可选的密码口令。
2. **配置 GitHub Repository Secrets**（Settings → Secrets and variables → Actions）：
   - `TAURI_SIGNING_PRIVATE_KEY`：填入私钥文件完整内容（或 base64 编码内容，与 Tauri CLI 约定一致）
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：生成密钥时设置的密码（若无密码则留空字符串或省略）
3. **公钥写入配置**：
   - 将公钥写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`（公钥本身是公开校验材料，可以安全入库）：
   ```json
   {
     "bundle": {
       "createUpdaterArtifacts": true
     },
     "plugins": {
       "updater": {
         "pubkey": "<MINI_SIGN_PUBLIC_KEY_HERE>",
         "endpoints": [
           "https://github.com/phoenine/TauriView/releases/latest/download/latest.json"
         ],
         "windows": {
           "installMode": "passive"
         }
       }
     }
   }
   ```
   - **未配置密钥时的兼容**：若 `pubkey` 尚未填写（留空占位或构建期未启用），应用启动时 `get_updater_capability()` 返回 `mode: "manual"`，自动走 Path B 降级链路，本地 `npm run tauri dev` 与 Fork 仓库编译均不会中断。

### 5.5 CI/CD 发布与统一 `latest.json` 改造清单

> **核心避坑提醒**：当前仓库把 macOS 与 Windows 拆在两个独立 workflow（`build-macos.yml`、`build-windows.yml`）中。如果各自在 `refs/tags/v*` 时直接上传 `latest.json` 到同一个 GitHub Release，**后完成的 workflow 会覆盖先完成的 `latest.json`**，导致其中一个平台永远收不到自动更新！

**推荐方案**：保留 `build-macos.yml` 与 `build-windows.yml` 用于 PR / `main` 分支日常验证，同时新增统一的 **`.github/workflows/release.yml`**（仅在 `push: tags: ["v*"]` 或手动 `workflow_dispatch` 触发），采用三段式 Fan-Out → Merge 编排：

```mermaid
flowchart LR
    TAG["推送 tag v0.2.0"] --> MAC["Job: build-macos<br/>macos-latest (arm64)<br/>产出 .dmg + .app.tar.gz + .sig"]
    TAG --> WIN["Job: build-windows<br/>windows-latest (x64)<br/>产出 -setup.exe + .sig"]
    MAC --> MERGE["Job: publish-release (ubuntu-latest)<br/>1. 校验版本与 tag 一致<br/>2. 生成统一 latest.json<br/>3. 上传全部产物到 GitHub Release"]
    WIN --> MERGE
```

**具体改造项清单**：

1. **版本一致性守卫**：在 `release.yml` 开始时校验 `tag`（去掉前导 `v`）必须与 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 中的 `version` 完全一致，防止发版版本错位导致死循环更新。
2. **macOS 构建产物补齐**：
   - `build-macos` 注入 `TAURI_SIGNING_PRIVATE_KEY` 与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；
   - 执行 `npm run build:mac -- --ci`（在 `bundle.createUpdaterArtifacts: true` 下自动额外产出 `TauriView.app.tar.gz` 与 `TauriView.app.tar.gz.sig`）；
   - 将 `.dmg`、`.app.tar.gz`、`.app.tar.gz.sig` 均作为 artifact 传给 `publish-release`（文件名建议标准化为含架构后缀，如 `TauriView_0.2.0_aarch64.app.tar.gz`，便于未来扩展 Intel `x86_64`）。
3. **Windows 构建产物补齐**：
   - `build-windows` 注入相同签名 Secrets；
   - 执行 `npx tauri build --bundles nsis` + `npm run fix:installer`；
   - 上传 `*-setup.exe` 与 `*-setup.exe.sig` 给 `publish-release`。
4. **合并生成双端 `latest.json`**（在 `publish-release` job 中使用 Node 脚本 `scripts/build-latest-json.mjs`）：
   ```json
   {
     "version": "0.2.0",
     "notes": "## 更新内容\n- 设置页「关于我们」升级为「关于我」，支持版本检查与自动更新\n- 优化 EPUB 双栏排版稳定性",
     "pub_date": "2026-12-28T08:00:00Z",
     "platforms": {
       "darwin-aarch64": {
         "signature": "<.app.tar.gz.sig 文件内容>",
         "url": "https://github.com/phoenine/TauriView/releases/download/v0.2.0/TauriView_0.2.0_aarch64.app.tar.gz"
       },
       "windows-x86_64": {
         "signature": "<setup.exe.sig 文件内容>",
         "url": "https://github.com/phoenine/TauriView/releases/download/v0.2.0/TauriView_0.2.0_x64-setup.exe"
       }
     }
   }
   ```
5. **去重清理**：移除 `build-windows.yml` 中现有的 `Publish GitHub Release on version tag` 步骤及 `tags: ["v*"]` 触发器（以及 `build-macos.yml` 中的 `tags: ["v*"]`），统一收口到 `release.yml`，避免重复触发发布。

---

## 6. GitHub 入口、Issue 预填模板与安全边界

### 6.1 GitHub 入口与 Star 支持卡片

- **项目主页**：展示完整只读地址 `https://github.com/phoenine/TauriView`
  - 「复制链接」：调用 `navigator.clipboard.writeText()`（带降级回退），按钮临时变为「已复制 ✓」并在 2 秒后复原，同时弹出轻量 toast。
  - 「在浏览器打开」：调用 Rust 白名单外链命令打开系统默认浏览器。
- **支持点星（Star）**：
  - 采用独立温暖卡片，不伪造本地假 Star 数字，不向用户索取任何 GitHub Token 或 OAuth 权限，点击直接用默认浏览器打开 `https://github.com/phoenine/TauriView`。

### 6.2 上报 Issue 自动预填环境模板（隐私红线）

点击「上报 Issue / 反馈问题」时，前端通过统一构造器生成 URL：

`https://github.com/phoenine/TauriView/issues/new?labels=feedback&body=<URL编码后的模板>`

**预填正文模板示例**：

```markdown
### 问题描述
<!-- 请简述你遇到的问题或功能建议 -->


### 复现步骤（如适用）
1.
2.

### 运行环境（由 TauriView 自动填写）
- TauriView 版本：v0.1.0
- 操作系统：macOS 15.3 (Apple Silicon / aarch64)
- 渲染引擎：WKWebView
- 更新通道：自动更新（已配置签名公钥）
```

**严格隐私红线（绝对不得写入预填内容）**：
- 禁止包含：书名、作者、书库路径、本地文件路径、当前阅读进度/章节、批注/划线正文、Obsidian 仓库路径、AI 接口地址与 API Key、Google 账号邮箱、设备名称/用户名/MAC 地址。
- URL 总长度限制在 2000 字符以内，确保 Windows `ShellExecuteW` 与各主流浏览器均无截断风险。

### 6.3 安全与权限边界设计

1. **外链打开白名单（Rust 侧强校验）**：
   - 不引入宽泛的 `shell:allow-open` 权限；复用 `drive_sync_bridge` 已经验证过的平台实现（macOS `open` / Windows `ShellExecuteW`），新增独立共享命令 `open_about_url(url: String)`。
   - Rust 侧使用 `url::Url::parse` 强校验：
     - `scheme() == "https"`
     - `host_str() == Some("github.com")`
     - `username().is_empty() && password().is_none()`
     - `path()` 必须严格等于 `/phoenine/TauriView` 或以 `/phoenine/TauriView/` 开头（覆盖 `/issues/new`、`/releases`、`/releases/tag/...`、`/releases/download/...`、`/blob/main/LICENSE`）。
     - 其他任何 URL（`file://`、`javascript:`、第三方域名）直接拒绝并返回错误。
2. **更新包与清单校验**：
   - 更新清单域名写死在 `tauri.conf.json` 与 Rust 常量中，前端无法传入自定义 endpoint URL。
   - `tauri-plugin-updater` 强制校验 minisign 签名；不提供「忽略签名」开关；签名不匹配立即中止并提示安全错误。
   - Release Notes 属于远端不可信文本：前端只做受控安全渲染（逐行解析标题/列表并全部通过 `textContent` 创建 DOM 节点，**严禁 `innerHTML` 直接注入**）。
3. **Tauri Capabilities 最小权限变更**：
   - `src-tauri/capabilities/default.json` 仅新增：
     - `"updater:default"`（检查与下载更新）
     - `"process:allow-restart"`（仅授予重启权限，不授予多余进程能力）
   - `src-tauri/tauri.conf.json` 的 CSP 保持不变（更新请求和 Releases API 降级请求均在 Rust 后端完成，无需放宽前端 `connect-src`）。

---

## 7. 双平台目录与模块分层（合规 `tests/platform.test.cjs`）

所有新增代码严格遵守 `docs/architecture.md` 与 `tests/platform.test.cjs` 的依赖单向约束：

```text
src/
├── contracts.ts                     # 扩展 DesktopPlatform（可选 about/menu 钩子）
├── shared/
│   ├── about/
│   │   ├── ui.ts                    # 「关于我」页面渲染、状态机控制、复制/Issue 构造、安全 Notes 渲染
│   │   ├── updater.ts               # 双通道更新门面（封装 plugin-updater + Rust 降级命令 + 冷却节流）
│   │   └── issue-template.ts        # 纯函数：构建脱敏 Issue URL 与 Markdown 模板（便于单测）
│   ├── settings-ui.ts               # Prefs 新增 autoCheckUpdate；切换到 about 时刷新状态
│   ├── main.ts                      # 注入 prepareForUpdateRestart() 回调；启动 4s 后静默检查 + 小圆点
│   └── styles.css                   # 新增关于页语义化样式与基础 Token（Windows 深色默认）
├── macos/
│   ├── index.ts                     # 标注 data-platform="macos"，导入 settings-mac.css，监听 check-update 菜单
│   └── settings-mac.css             # macOS Grouped Inset 浅/深色样式覆写（树摇不进入 Windows）
└── windows/
    └── index.ts                     # 保持现有 Windows 标题栏与墨蓝暗色基线

src-tauri/src/
├── lib.rs                           # 注册 about / updater 命令，注入 platform::system_bridge()
├── shared/
│   ├── about.rs                     # open_about_url（严格 GitHub 白名单）、get_app_runtime_info
│   ├── updater.rs                   # 降级 GitHub Releases API 检查（ETag 缓存 + SemVer 比较 + 资产匹配）
│   └── system_bridge.rs             # PlatformSystemBridge trait（open_external_url / runtime_platform_info / can_in_place_update）
├── macos/
│   ├── mod.rs                       # 注册系统菜单「关于 TauriView」「检查更新…」
│   └── system_bridge.rs             # macOS `open`、sysctl/sw_vers/ARCH 识别、App Translocation & .app 可写性检测
└── windows/
    ├── mod.rs                       # 注册 Windows bridge
    └── system_bridge.rs             # Windows `ShellExecuteW`、OS/ARCH 识别
```

**关键合规检查点**：
- `src/shared/about/*` 中不出现 `navigator.platform`、`navigator.userAgent`、`isMac`、`isWindows`、`isWebKit`，全部通过 Rust IPC 返回的 `AppRuntimeInfo` 结构化字段展示。
- `src-tauri/src/shared/{about,updater,system_bridge}.rs` 中不出现任何 `#[cfg(target_os = ...)]` 或 `#[cfg(windows)]`，全部通过 `PlatformSystemBridge` trait 委托给 `macos/` 与 `windows/`。

---

## 8. 分阶段实施与验收计划

### Phase 1：基础「关于我」+ 社区入口 + 降级版本检查（立即可用，不依赖签名密钥）
- 命名统一改为「关于我」，动态读取版本号与平台/架构信息。
- 落地 Rust `PlatformSystemBridge` + `open_about_url` 严格白名单 + Issue 预填模板 + 一键复制链接 + Star 引导卡片。
- 落地 `src-tauri/src/shared/updater.rs` 降级 GitHub Releases API 检查（含 ETag 与 SemVer 比较）及前端 6 态 UI。
- 补充单元测试：`tests/about-updater.test.cjs`（测试 SemVer 比较、Issue 模板隐私脱敏、URL 白名单拦截、状态机流转）+ 既有 `tests/platform.test.cjs`。

### Phase 2：CI 签名发版 + Tauri 2 自动更新闭环
- 维护者生成 minisign 密钥并配置 GitHub Secrets（`TAURI_SIGNING_PRIVATE_KEY` / `PASSWORD`），公钥写入 `tauri.conf.json`。
- 引入 `tauri-plugin-updater`、`tauri-plugin-process` 及最小 capability。
- 落地 `.github/workflows/release.yml` 与 `scripts/build-latest-json.mjs`，统一产出 macOS（`.dmg` + `.app.tar.gz` + `.sig`）与 Windows（`-setup.exe` + `.sig`）及合并后的 `latest.json`。
- 串联 `prepareForUpdateRestart()` 数据落盘链路，完成双端真实升级端到端验证。

### Phase 3：macOS Grouped Inset 体验精修与静默更新提醒
- 落地 `src/macos/settings-mac.css`（原生 Grouped Inset 浅/深色自适应）及 macOS 顶部菜单「关于 TauriView」「检查更新…」。
- 开启启动后延迟 4 秒 + 24 小时冷却的后台静默检查，发现新版本时在侧栏展示克制小圆点。

### 验收清单
- [ ] `npm run typecheck`、`npm test`（含 `tests/platform.test.cjs`）、`cargo test --locked --manifest-path src-tauri/Cargo.toml` 全部通过。
- [ ] macOS & Windows 均能正确显示动态版本号、OS/架构、渲染引擎；浏览器预览模式优雅回退。
- [ ] 尝试通过 `open_about_url` 打开非 `github.com/phoenine/TauriView` 域名或 `file://` 协议时被 Rust 拒绝。
- [ ] 预填 Issue 内容经人工逐字段审计，确认零书名/路径/隐私字段泄露。
- [ ] 真实升级前制造未刷盘阅读进度与新批注，点击「立即重启并更新」后确认新版本启动且进度与批注 100% 保留（Windows 验证 NSIS 覆盖安装前已落盘，macOS 验证 `/Applications` 原地替换与只读 DMG 自动降级）。
