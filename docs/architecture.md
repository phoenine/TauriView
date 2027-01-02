# 单仓库双平台维护

Windows 和 macOS 使用一套阅读业务代码。前端与 Rust 端都按职责分成三个目录，平台差异由各自的入口接入。

| 维护范围 | TypeScript | Rust |
| --- | --- | --- |
| 共享业务层 | [src/shared](../src/shared) 包含书架、阅读、排版、搜索、标注、朗读分段、语音预加载队列和统计 | [src-tauri/src/shared](../src-tauri/src/shared) 包含书库导入、待打开文件队列、AI、本机语音接口与 WAV 缓存、词典和 Obsidian 导出 |
| Windows 平台层 | [src/windows](../src/windows) 包含自绘标题栏、缩放、字体候选和 CUDA 听书界面 | [src-tauri/src/windows](../src-tauri/src/windows) 包含 GDI 字体、无边框全屏、语音进程及退出清理 |
| macOS 平台层 | [src/macos](../src/macos) 包含原生窗口事件、菜单映射、WebKit 兼容、系统朗读与本机音频播放 | [src-tauri/src/macos](../src-tauri/src/macos) 包含 Finder 文件事件、系统菜单、CoreText 字体、全屏和 CosyVoice 工程授权与进程管理 |

## 依赖方向

- [src/contracts.ts](../src/contracts.ts) 定义窗口、菜单、朗读和阅读器接口。共享业务通过 [src/platform.ts](../src/platform.ts) 使用这些接口，不自行识别系统或 WebView。
- [Vite 配置](../vite.config.ts) 根据 Tauri 提供的 `TAURI_ENV_PLATFORM` 把 `@desktop` 解析到目标平台的 `index.ts`。桌面构建只加载对应平台的模块。Windows 标题栏和 macOS 侧栏按钮、快捷键提示及听书样式由各自的适配层提供。
- 未指定桌面目标的浏览器开发和构建使用 [src/browser.ts](../src/browser.ts)，默认使用自绘标题栏、开发语音桥及沙箱 iframe 选区和布局兼容处理，不检测系统或浏览器标识。`npm run typecheck` 通过该入口检查两端的接口兼容性。
- [src-tauri/src/lib.rs](../src-tauri/src/lib.rs) 按编译目标选择平台，注册共享命令和目标平台命令。各平台提供自己的初始化和事件处理。macOS 不编译 Windows 语音进程。
- 共享业务决定操作结果。以打开书籍为例，Finder 事件由 macOS 层转换成本地路径，和命令行文件一起进入共享队列。导入、查重、进度恢复都由同一套逻辑处理。
- 阅读器统一计算位置和持久化进度。macOS 层通过阅读器接口等待 WebKit 排版稳定、补充选区事件，保留 EPUB 脚本隔离。
- 共用配置位于 `src-tauri/tauri.conf.json`。安装包、窗口与资源差异放入对应的 `tauri.windows.conf.json` 和 `tauri.macos.conf.json`。两个平台使用独立的 CI 工作流。

## 修改和验证

修改阅读、批注或存储时，优先修改共享层并覆盖两端。新增系统能力时，先明确共享代码需要调用的接口，再在平台目录实现。只在单个平台可用的可选能力可省略另一端的实现。

`npm test` 包含[分层检查](../tests/platform.test.cjs)，分别检查两个桌面目标加载的模块和输出的 HTML、CSS、JavaScript，防止引入另一端的窗口、菜单和语音实现。两条 CI 工作流都保留全仓类型检查和双端测试。原生窗口、系统 API 和安装包需在对应系统验证，详见[构建说明](build.md)。
