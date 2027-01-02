# Google Drive 书籍同步技术方案

> 状态：实现中（基于 `main@f5f67fe` / 合并基座 `docs/sync-foundation.md@aa7c0ff`，全部设计项与本地同步根均已确认定稿）  
> 适用范围：macOS / Windows 桌面端（Tauri 2），**仅同步 EPUB 书籍文件本体（`fileHash` editions）、基座 v2 阅读数据分片与按设备分桶的阅读时长统计分片**（PDF 仅留扩展点，不参与同步；Apple Books 批注迁移为独立工具，不并入本方案）。

---

## 0. 目标、边界与已确认决策

### 0.1 核心目标

1. **书与数据一体同步**：在 macOS 与 Windows 之间通过用户个人 Google Drive 双向同步 EPUB 文件本体（按 `fileHash` 寻址的 edition 文件）、基座 schema v2 阅读数据分片（`DeviceBookShard`、`DeviceProgressShard`、`DeviceLinksShard`）以及基座按设备分桶的阅读时长统计分片（`DeviceStatsShard`，字段为 `days`，对齐基座 `aa7c0ff` §3.11）。
2. **本地优先、离线可用**：本地书库（已确认与基座 D1 一致定在 `appDataDir/books/`）始终是阅读与写入的唯一主源；离线完整可用，联网后自动增量拉取分片、由基座物化合并，并推送本机新产生的 authored 分片与缺失 EPUB。
3. **无自建后端**：桌面端直连 Google OAuth 2.0 与 Google Drive API v3，不引入中心服务器。
4. **严格遵守双平台分层规范**：遵循 [architecture.md](architecture.md) 与 `tests/platform.test.cjs` 的静态依赖边界约束。

### 0.2 与「跨设备数据合并基座」的职责边界（对齐 `main@f5f67fe` / `sync-foundation.md@aa7c0ff`）

本方案直接衔接已合入 `main@f5f67fe` 的「跨设备数据合并基座」（Schema v2，`commit aa7c0ff` / 实现 `91924b7`），**绝不另起一套身份模型、分片字段、统计契约、删除传播或冲突合并规则**。两者边界如下：

| 层次 | 职责归属 | 明确不做的事 |
| --- | --- | --- |
| **跨设备数据合并基座**（`sync-foundation.md@aa7c0ff`） | 三层书籍身份（`fileHash` 标识 edition；正文指纹派生 `bookId` 为逻辑书分片目录键；`fileHash` 硬不变量 + 用户确认 `ManualWorkLink` 构成的 `BookComponent` 工作组件）、批注版本 DAG 与 `originAnchors`/锚点上下文、按设备隔离的 `DeviceBookShard`/`DeviceProgressShard`/`DeviceLinksShard`/`DeviceStatsShard`（`days`）、纯函数合并（`resolveBookComponents` / `mergeWorkGroup` / `mergeBook` / `mergeReadingStats`）、组件级删除与恢复（D12 / D16 / §7.2）、跨版本/跨章节重定位与待定位清单、本机 `state/library.v2.json` 物化、v1→v2 迁移及 `createBackup`/`restoreBackup` | 不碰网络、OAuth、Drive API、云端文件传输调度 |
| **Google Drive 同步层（本方案）** | OAuth 2.0 授权与系统凭据库安全存储、Drive 目录布局（`My Drive/TauriView/{books,data}`）与基座 `books/{files,sync}` 的 1:1 映射、增量变更拉取（`changes.list`）、本地 authored 变更队列（Outbox）与防抖调度、EPUB 分块断点上传与流式下载校验、将远端分片（含 `__drv_` 冲突副本）落盘至 `books/sync/` 并触发基座重新物化、同步状态/异常恢复、调用基座 `createBackup("pre-sync")` 做同步前备份、按可执行收敛条件在 30 天宽限期后将全局已删组件的远端 EPUB 移入回收站 | **不自行定义**书身份、统计 schema 或批注/书签/进度/统计合并规则；**不把合并结果写回本设备 authored 分片**；**不写或读 `state/stats.json`**，不把跨设备统计合计写回 `localStorage`；不把本机绝对路径（`filePath`/`sourcePath`）当作身份或上传到云端 |

### 0.3 已拍板的产品决策汇总

以下决策均已确认，作为本方案定案执行：

1. **三层身份与工作组件（对齐基座 `aa7c0ff` §2.1、§2.2、§3.10）**：
   - **`fileHash`（`SHA-256(完整 EPUB 字节)`）只标识 edition（单个文件版本）**，不是逻辑书主键。
   - **`bookId`（`"bk_" + sha256("tv:book-id:v1\n" + ("text:" + chapterSetDigest | "file:" + fileHash)).slice(0, 32)`）** 是逻辑书分片目录键：不同 `fileHash` 但显著章节正文一致的两个 EPUB 会自动得出相同 `bookId`，成为同一逻辑书下的多个 editions；仅当指纹抽取成功但正文不足（`strong=false`，如纯漫画）才确定性回退到 `file:`；指纹抽取失败（`fingerprintPending`）**禁止**发布同步身份或上传分片。
   - **工作组件（`BookComponent`）**：按基座 §3.10.1 两阶段建图构成连通分量——阶段 1 由共享 `fileHash` 的**硬边**与用户手工确认的 **`ManualWorkLink`**（存于 `books/sync/links/<deviceId>.json`，仅在 ISBN 或「书名+作者」强提示命中后手工确认建立，不改写原 `bookId`、可撤销）建图并计算临时组件粘性删除态；阶段 2 仅在两端删除态一致时合并同 `chapterSetDigest` 边（活跃新书绝不被吞入已删组件）。组件规范 ID 为 `canonicalBookId = min(memberBookIds)`，书架卡片 `BookMeta.id === canonicalBookId`。
   - **Drive 层的对应关系**：EPUB 传输对象按 `fileHash` 内容寻址；单书/进度分片按基座成员 `bookId` + `deviceId` 原样传输（绝不搬迁分片目录到 `canonicalBookId`）；链接与统计分片按 `deviceId` 传输；书架级同步状态按 `canonicalBookId` 聚合，单文件传输进度按 `fileHash` 跟踪。
2. **Drive 目录可见性与权限（已拍板）**：采用可见目录 **`My Drive/TauriView/{books,data}`** + 单一最小权限 **`drive.file`** scope。
3. **OAuth Client 分发方式（已拍板）**：**官方内置 Client + 设置高级区支持自填自定义 Client（BYO）**。
4. **云端新书下载策略（已拍板）**：**≤ 50 MB 自动后台下载、> 50 MB 按需点击下载**（同组件本机已有可用 edition 时，远端其他 edition 默认按需下载；策略可在设置页调整）。
5. **组件级删书语义与远端 EPUB 30 天宽限期（对齐基座 `aa7c0ff` D12 / D16 / §7.2，已拍板）**：
   - 默认「从书架移除」（`removeLocalBook`）= **组件级本机移除**：对组件**全部成员**写 `LocalBook.hiddenOnThisDevice = true` 并删除该组件**全部**本机 edition 文件、封面与缓存，**不写任何全局墓碑、不删批注分片、不影响其他设备与云端 EPUB**。
   - 显式「从所有设备删除书籍」（`deleteBookEverywhere`）= **组件级全局删除**：基座对组件**全部成员**的当前设备分片各写 `meta.deleted = FieldStamp(true)`（新建/普通导入/追加 edition 默认省略 `meta.deleted`，不写 `false`），**默认保留全部成员的批注/书签/进度/统计分片**；组件删除态采用基座 D16 粘性删除规则（全部成员 `meta.deleted` stamp 按 `compareVersion` 取最新一条的 `value`），且已删除组件**关闭新成员与解链入口**（拒绝 `confirmSameWork`/新增链接/显式添加版本/`unlinkSameWork`；重新导入命中同 `fileHash` 或同 `bookId` 含同 `chapterSetDigest` 派生的已删组件时，只提示恢复整个组件，取消则不导入不另建 `bookId`；恢复须调用 `restoreBookEverywhere` 对全部当前成员写更新的 `deleted = false`）。
   - 远端 EPUB 回收仅在全局删书场景触发：须满足组件已全局删除且全员最新 `deleted=true` 一致、无活跃组件引用、满 **30 天宽限期**、全部已知设备满足 §4.6.4 **针对该组件删除版本的强因果确认证据**且回收前实时远端复检确认未出现更新的恢复 stamp 后，才移入 Google Drive 回收站。
6. **阅读时长统计同步（对齐基座 `aa7c0ff` D15 / §3.11 / 用例 34，已拍板）**：同步阅读时长统计，**完全遵循基座契约**——每设备只写 `books/sync/stats/<deviceId>.json`（`DeviceStatsShard.days`），Drive 只透传分片并调用基座 `mergeReadingStats(shards)` 读取 `ReadingStatsMerge.totalByDate`，不自定义统计 schema，不写/读 `state/stats.json`，不把跨设备合计写入 `localStorage`。
7. **设备标识重复处理（对齐基座 `aa7c0ff` §2.4 / D14 / §3.11.2 / §9.1，已拍板）**：Drive 层直接复用基座 `appDataDir/device.json` 中的 `deviceId`（`"dev_" + uuid v4`）；重复靠设置页手动重置，未重置前书籍/链接分片由基座同设备并集保底、统计分片按同日 `max` 去重（重置后旧统计桶保留只读继续参与跨设备求和，新阅读只写新桶）。
8. **仅做 EPUB**：同步严格限定于基座可同步的 EPUB（`syncable === true && kind === "epub"`）；PDF 保留在 `state/legacy/pdf/` 本机阅读，不进入 `books/` 同步根。

---

## 1. 现状评估

经核对 `main@3849b20` 全仓源码（`src/`、`src-tauri/src/`、`Cargo.toml`、`package.json`、`tauri.conf.json`），**当前仓库不存在任何 Google Drive、OAuth、系统凭据库或云同步代码**。

### 1.1 可直接复用的现有能力

| 模块 / 文件 | 现状能力 | 对同步的支撑价值 |
| --- | --- | --- |
| `src/shared/storage.ts` | 全应用唯一持久化入口；Tauri 端已实现按文件名串行 + `.tmp -> rename` 原子写盘（`writeJsonAtomic`、`writeLibraryFile`）与关窗 `flushStorage()` | 在基座 v2 升级后的 `storage.ts` 上挂载 authored 分片变更通知，无需侵入上层阅读/批注 UI |
| `src/shared/main.ts` | `boot()` 统一串联存储初始化与 `onBeforeClose`；书架已有 `refreshAvailability()` 与「下载」筛选 | 可承接基座 `LocalEditionState.availability`（`local` / `missing` / `pending-download`）与关窗优雅收尾 |
| `src-tauri/src/shared/ai.rs` | 已使用 `reqwest::Client` 复用连接池、异步任务取消表、`tauri::ipc::Channel` 实时流式推送、严格 URL 校验与 `redirect::Policy::none()` | Drive HTTP 客户端与上传/下载进度通道可直接沿用同一工程范式 |
| `src-tauri/src/shared/library.rs` | 已具备 `validate_book_id()` 防路径穿越、`spawn_blocking` 后台文件 IO、规范书库目录 `$APPDATA/books/` | EPUB 校验、临时分片与原子落盘可复用相同安全边界（并与基座 `src-tauri/src/shared/sync.rs` 共用 `sync_hash_file` / `sync_verify_edition`） |
| `src-tauri/capabilities/default.json` | 前端 FS 权限已严格收紧至 `$APPDATA/**` | 同步根 `appDataDir/books/`、基座状态 `appDataDir/state/` 及 Drive 状态 `appDataDir/state/drive-sync/` 全部位于 `$APPDATA/**` 内，无需放宽权限 |
| `tests/platform.test.cjs` | 自动校验三层依赖方向：`src/shared` 禁止平台/UA 嗅探，`src-tauri/src/shared` 禁止 `#[cfg(...windows|target_os)]` 及引用平台模块 | 为同步模块的跨平台边界提供自动化回归守护 |

### 1.2 现状缺口与必须改造点

1. **前置依赖合并基座 v2（`aa7c0ff`）落地**：当前 `main@3849b20` 仍是 v1（随机 UUID、`books/library.json`、`books/<id>.epub`、`books/stats.json`）。Drive 同步引擎必须运行在基座 schema v2 之上（`books/files/<fileHash>.epub`、`books/sync/{books,links,stats}/`、`device.json`、`state/library.v2.json`），启动同步前由基座完成 v1→v2 迁移与备份。
2. **本机 authored 分片变更通知（Outbox）缺失**：基座写入本机 authored 分片（`DeviceBookShard`、`DeviceProgressShard`、`DeviceLinksShard`、`DeviceStatsShard`）或安装新 EPUB 时，需要通知 Drive 同步层将对应逻辑路径加入持久化 Outbox，而 Drive 拉取写入其他设备分片时绝不触发 Outbox。
3. **无外部系统浏览器拉起与本地 Loopback 回调能力（Rust 共享层 + 平台层）**：Google OAuth 禁止嵌入式 WebView 登录（返回 `disallowed_useragent`），必须打开系统默认浏览器并通过本地 `127.0.0.1` 临时端口接收回调。
4. **无系统安全凭据存储（Rust 平台层）**：现有 `src/shared/ai/config.ts` 将 API Key 存在 `localStorage`，不适用于 Google OAuth `refresh_token`，必须走 macOS Keychain 与 Windows Credential Manager。
5. **Rust HTTP 能力需补齐流式传输（`src-tauri/Cargo.toml`）**：当前 `reqwest = { version = "0.13", features = ["json"] }` 未开启 `stream`，无法以恒定低内存进行几十～几百 MB EPUB 的分块上传与断点下载。

### 1.3 网络 / 依赖引入评估（体积、跨平台、可维护性）

经核查 `src-tauri/Cargo.lock`，以下基础 crate **已存在于当前依赖树中**：
`reqwest 0.13.5`、`rustls 0.23.46`、`tokio 1.54.1`、`sha2 0.10.9`、`base64 0.23.1`、`rand 0.10.3`、`url 2.5.8`、`security-framework 3.7.0`、`windows-sys 0.59.0 / 0.61.2`。

| 能力需求 | 推荐方案 | 备选方案 | 体积与维护评估 |
| --- | --- | --- | --- |
| HTTP 客户端与流式大文件 | 在现有 `reqwest 0.13` 增加 `stream` feature；`multipart/related` 上传手动拼装（~25 行） | 引入 `google-drive3` / `yup-oauth2` | **推荐方案增量极小**（复用现有 HTTP/TLS 栈）；`google-drive3` 绑定重型代码生成且难控断点续传与单飞刷新 |
| 异步 IO / Loopback 监听 / 定时取消 | 将已在 `Cargo.lock` 中的 `tokio` 提升为直接依赖（`net`, `io-util`, `fs`, `time`, `sync`） | 引入 `axum` / `tiny_http` 做回调服务 | **近乎零额外依赖**；一次性回调只需解析 HTTP/1.1 请求行（~60 行） |
| PKCE / SHA-256 / URL 编解码 | 将已在 `Cargo.lock` 中的 `sha2`、`base64`、`rand`、`url` 提升为直接依赖（`sha2` 同时为基座 `sync.rs` 共用） | 前端 WebCrypto | Rust 流式计算大 EPUB SHA-256 避免百兆文件进 WebView 堆内存 |
| 系统安全凭据库（Keychain / CredMan） | 在 Rust **平台层**封装 `SecretStore` trait：macOS 复用 `Cargo.lock` 已有的 `security-framework`（Keychain），Windows 复用 `Cargo.lock` 已有的 `windows-sys`（`Win32_Security_Credentials` Credential Manager） | 引入外部 `keyring` crate | **零新增第三方 crate、完全离线可锁死构建（`cargo test --locked`）**，通过 trait 注入 `shared/` 严格满足 `tests/platform.test.cjs` 并支持单测注入 `MemorySecretStore` |
| 打开系统浏览器 | 在 Rust **平台层**实现受白名单限制的 `open_auth_url`（macOS 调 `open`，Windows 调 `windows-sys` `ShellExecuteW`） | 引入 `tauri-plugin-opener` | **零新插件/前端权限**，且强限制只能打开 `https://accounts.google.com/o/oauth2/v2/auth`，攻击面最小；后续若应用需要通用外链再切至 `tauri-plugin-opener` |

---

## 2. Google Drive 接入方式与安全设计

### 2.1 桌面端 OAuth 2.0 方案（RFC 8252 Loopback + PKCE）

桌面端采用 **Installed App + Loopback IP 重定向 + PKCE (S256)**，全程由 Rust 共享层编排、平台层拉起系统默认浏览器：

```mermaid
sequenceDiagram
    participant UI as 前端 TS (设置页)
    participant Rust as Rust shared/drive_sync/oauth
    participant Plat as Rust 平台层 (Browser/SecretStore)
    participant Browser as 系统默认浏览器
    participant Google as Google OAuth / Drive API

    UI->>Rust: invoke("drive_auth_start")
    Rust->>Rust: 生成 PKCE verifier(43 chars)/challenge + state
    Rust->>Rust: 绑定 127.0.0.1:0 (随机空闲端口)
    Rust->>Plat: open_auth_url(https://accounts.google.com/o/oauth2/v2/auth?...)
    Plat->>Browser: 打开授权页
    Browser->>Google: 用户选择账号并授权 drive.file
    Google-->>Browser: 302 http://127.0.0.1:<port>/?code=...&state=...
    Browser->>Rust: GET /?code=...&state=...
    Rust->>Rust: 校验 state，关闭监听器，返回「可关闭标签页」HTML
    Rust->>Google: POST https://oauth2.googleapis.com/token (code + code_verifier + redirect_uri + client_id [+ 可选 client_secret])
    Google-->>Rust: access_token + refresh_token + expires_in
    Rust->>Google: GET /drive/v3/about?fields=user(displayName,emailAddress,permissionId),storageQuota
    Google-->>Rust: 账号信息与配额
    Rust->>Plat: SecretStore.set(accountKey, tokenPayload)
    Rust-->>UI: 返回脱敏 AuthStatus (不含任何 token)
```

关键参数与防护细节：
- **监听地址与路径**：绑定 `127.0.0.1:0`（绝不监听 `0.0.0.0`，防止局域网访问）。`redirect_uri` 优先采用贴合 Google 官方 Desktop App 示例的根路径形式 `http://127.0.0.1:<port>`（若需带路径如 `/oauth/callback`，**授权请求与 token 交换请求中的 `redirect_uri` 必须逐字符完全一致，并在 Phase 1 对目标 Google Desktop OAuth Client 做真实授权实测确认**）；监听器只接受 `GET` 请求与匹配的预期路径。
- **PKCE 与防 CSRF**：`code_verifier` 使用 32 字节密码学随机数（`OsRng`）做 Base64URL（无 padding，恰好 43 字符，满足 RFC 7636 `43..=128` 要求）；`code_challenge_method=S256`；校验回调 `state` 严格匹配。
- **离线刷新授权**：首次绑定传入 `access_type=offline&prompt=consent%20select_account`，确保获取 `refresh_token` 并允许选择账号。
- **超时与取消**：回调监听默认 180 秒超时；前端可调用 `drive_auth_cancel` 立即释放端口。
- **最小权限获取账号信息**：直接调 `GET /drive/v3/about?fields=user(displayName,emailAddress,permissionId),storageQuota`，**无需额外申请 `openid email profile` scope**。
  - **空值容错**：按 Google Drive API v3 文档，`user.emailAddress` **可能为空**（`may not be present`），因此账号主键必须使用稳定的 `user.permissionId`，UI 展示须容忍 `emailAddress` 缺失（回退 `displayName` 或脱敏 `accountId`）；同样，`storageQuota.limit` 在无限配额账号下可能缺失，上传前配额校验仅在 `limit` 存在时执行上限拦截。

### 2.2 桌面端 OAuth Client 分发与 `client_secret` 处理（已拍板）

按已确认决策，采用 **「官方内置 Client + 高级区支持自填自定义 Client（BYO）」**，不自建中心 Token Proxy。

按 RFC 8252，桌面原生应用属于公共客户端（Public Client），客户端二进制中无法保密静态密钥。**现行 Google OAuth 2.0 for Desktop Apps 文档已将 token 交换与刷新请求中的 `client_secret` 标为 Optional（可选）**，部分旧建或特定配置的 Desktop Client 仍可能使用 `client_secret`：
- 开源仓库**不提交**任何真实 `client_id` / `client_secret`；官方发布构建通过构建期环境变量 `TAURIVIEW_GDRIVE_CLIENT_ID`（及可选 `TAURIVIEW_GDRIVE_CLIENT_SECRET`）经 `option_env!` 注入内置 Client 配置位；未注入时应用启动与设置页安全提示「未内置官方 OAuth 凭据，可在高级选项填写自定义 Client ID 或由官方构建注入后启用」；
- 启用官方 Client 方式：在 Google Cloud Console 创建 **Desktop App** 类型 OAuth Client（启用 Google Drive API、同意屏幕切至 Production、仅申请 `drive.file`），构建发布包时设置 `TAURIVIEW_GDRIVE_CLIENT_ID`（按实测需要可选设置 `TAURIVIEW_GDRIVE_CLIENT_SECRET`）即可；
- Phase 1 在真实 Google Desktop OAuth Client 上**实测纯 PKCE（省略 `client_secret`）**：若目标端点实测允许省略则默认不携带 `client_secret`，仅在端点要求或用户 BYO 自定义配置显式提供了 `client_secret` 时附带；
- 官方分发前须将 Google Cloud OAuth 同意屏幕切至 **Production**（Testing 状态下外部应用 `refresh_token` 7 天过期）。

### 2.3 Scope 决策（已拍板）

固定采用单一最小权限 scope：**`https://www.googleapis.com/auth/drive.file`**。

- 仅能访问本应用创建的 `My Drive/TauriView/` 及其子文件，无法读取用户网盘中任何其他文件；
- 属于 Non-sensitive scope（无需高成本 CASA 安全审计）；
- 单 space（`drive`），仅需维护一套 `changes.list` 增量游标；
- 用户可在 Google Drive 网页/客户端直接看到并带走自己的 EPUB 文件（对 `data/` 的防误删保护见 §4.6；对用户手工拖进 `books/` 的文件不可见边界在 `README.txt` 与设置页明示）。

### 2.4 令牌存储、刷新、撤销与多账号预留

1. **分级存储**：
   - `access_token`（有效期约 3600 秒）：**仅驻留 Rust 进程内存**，永不落盘、永不传给前端 WebView。
   - `refresh_token`（及仅在需要时保存的自定义 `client_secret`）：存入系统安全凭据库：
     - **macOS**：Keychain（`service = "com.tauriview.reader.gdrive"`，`account = "account:<permissionId>"`）。
     - **Windows**：Windows Credential Manager（`TargetName = "com.tauriview.reader.gdrive:account:<permissionId>"`）。
     - **Windows 大小约束**：Microsoft `CRED_MAX_CREDENTIAL_BLOB_SIZE` 为 **2560 字节**；凭据库**只存精简 JSON**（`{"refreshToken":"...","clientSecret":"..."}`，约 150～400 字节），绝不存同步状态或映射表。
   - **macOS ad-hoc 签名注意点**：`src-tauri/tauri.macos.conf.json` 当前为 `"signingIdentity": "-"`，开发构建重编后二进制 CDHash 变化可能导致 macOS Keychain 弹窗询问或返回 `errSecAuthFailed`；代码需优雅捕获并提示重新授权，正式发布使用 Developer ID 签名后消除；单测注入 `MemorySecretStore`。
2. **单飞刷新（Single-Flight Refresh）**：
   - Rust 侧使用 `tokio::sync::Mutex` 保护刷新：距过期不足 300 秒或遇 HTTP `401` 时，仅一个协程发 `grant_type=refresh_token`，其余请求等待其结果；若返回新 `refresh_token` 则原子覆盖更新凭据库。
   - 若返回 `invalid_grant`：清除凭据库中失效令牌、置状态为 `auth_expired`、停止后台自动同步，**保留本地所有书籍、分片与 Outbox**；重新登录后自动对账续传。
3. **退出登录与撤销**：
   - 调用 `POST https://oauth2.googleapis.com/revoke`（携带 `token=<refresh_token>`；网络失败记录告警但不阻塞本地登出）。
   - 删除凭据库条目、清空内存 `access_token`、清理 `state/drive-sync/state.json` 中的账号绑定与远端游标。
   - **绝不删除本地书库（`books/`）、基座状态或备份**，应用无缝回到纯离线模式。
4. **多账号预留（不展开本期产品复杂度）**：
   - 仅在底层凭据键名使用 `account:<permissionId>` 并在 `state/drive-sync/state.json` 记录 `activeAccountId`，保证切换账号时自然隔离 `rootFolderId` 与 `pageToken`；本期 UI 只做单账号连接/退出。

### 2.5 安全与隐私边界

- **令牌零前端暴露**：前端仅获取脱敏的 `SyncAuthStatus`，WebView 即使 XSS 也无法窃取令牌。
- **日志严格脱敏**：禁止打印 `Authorization` 头、`code`、`code_verifier`、`refresh_token`、`access_token`、书籍正文或批注内容；仅允许记录 `bookId`、`fileHash` 前 12 位、`driveFileId`、HTTP 状态码与错误码。
- **传输与重定向防护**：强制 `https://`（`rustls` TLS 1.2+），沿用 `ai.rs` 的 `reqwest::redirect::Policy::none()`，避免跨域名重定向泄漏 `Authorization` 头。
- **云端数据可见性告知**：EPUB 与分片 JSON 以用户私有文件存在其个人 Google Drive（传输 TLS + Google 静态加密，非端到端零知识加密），设置页需明示。

---

## 3. 本地同步根目录、Drive 布局、统计同步对齐与 API v3 映射

### 3.1 本地同步根目录定稿（已确认，对齐基座 D1）

本机书库与同步根已正式定稿为 **`appDataDir/books/`**（`state/`、`backups/`、`device.json` 与 `state/drive-sync/` 均在 `books/` 之外），云端对应 **`My Drive/TauriView/{books,data}`**，与基座 D1 完全对齐：

- **推荐理由**：
  1. **权限零放宽**：当前 `src-tauri/capabilities/default.json` 已将前端 FS scope 严格收紧在 `$APPDATA/**`，采用 `appDataDir/books/` 无需放开用户文档目录权限，避免 macOS TCC「文稿文件夹」隐私弹窗以及 Windows 用户目录被手工移动或 OneDrive 冲突接管的风险。
  2. **API 直传无需本地暴露镜像目录**：本方案走 Drive API v3 而非 Google Drive 桌面端文件夹同步；用户想在云端直观管理/带走 EPUB，直接打开 `My Drive/TauriView/books/` 即可看到人类可读的 `.epub` 文件。
  3. **本机私有状态严格隔离在 `books/` 之外**：基座 `device.json`、`state/`、`backups/`，以及 **Drive 同步层自身的配置、游标、Outbox 与下载临时文件全部放在 `appDataDir/state/drive-sync/`**，不污染 `books/` 同步根。
- **备选方案**：若老爷最终拍板把本地书库放在用户可见目录（如 `Documents/TauriView/`），只需调整基座的根路径常量与 Tauri FS scope，**不改变本方案的任何云端布局、协议或合并契约**。

### 3.2 本地目录树 ↔ Google Drive 目录树 1:1 映射

Google Drive API v3 不提供通用的强乐观锁（`If-Match` / CAS）阻止并发媒体覆写。基座 D5（每个设备只写自己的分片 JSON）与本方案的按设备分区天然一致：**Drive 同步层不自建另一套书架/单文件或统计语义，直接将云端 `My Drive/TauriView/{books,data}` 与基座本地 `appDataDir/books/` 树 1:1 对应**。

为避免 1000 本书在 Drive 上建 1000 个子文件夹，云端**固定只有 7 个目录节点**，分片文件拍平存放，全部通过 `appProperties` 机器索引：

```text
【本地 appDataDir/（对齐基座 aa7c0ff §2.5）】           【Google Drive（固定 7 个目录）】
appDataDir/
├── device.json                   (不上传)
├── state/                        (不上传；v2 不存在 stats.json)
│   ├── library.v2.json           (本机物化视图)
│   ├── migration.json
│   ├── covers/<bookId>.cover     (本机封面缓存)
│   └── drive-sync/               (Drive 传输层私有状态)
│       ├── config.json           (同步开关/50MB阈值/自定义 Client ID)
│       ├── state.json            (accountId/rootFolderId/pageToken/映射/断点/retiredDevices)
│       ├── outbox.json           (待推本机 authored 分片与新 EPUB 队列)
│       └── tmp/<fileHash>.epub.part
├── backups/                      (不上传，基座统一管理)
│   ├── v1-<ts>/
│   └── sync-<ts>/                (同步前备份，createBackup("pre-sync"))
└── books/                        (同步根)     ◀═══ 1:1 映射 ═══▶  My Drive/TauriView/  [tv_root="tauriview-v2"]
    ├── files/                                                      ├── README.txt
    │   └── <fileHash>.epub       ◀══════════════════════════════▶  ├── books/           [tv_dir="files"]
    │                                                               │   └── <安全书名>__<fileHash前12位>.epub
    └── sync/                                                       └── data/            [tv_dir="sync"]
        │                                                               ├── devices/     [tv_dir="devices"] (设备状态与删书确认)
        │                                                               │   └── <deviceId>.json
        ├── links/                                                      ├── links/       [tv_dir="links"]
        │   └── <deviceId>.json   ◀══════════════════════════════▶      │   └── <deviceId>.json
        ├── stats/                                                      ├── stats/       [tv_dir="stats"]
        │   └── <deviceId>.json   ◀══════════════════════════════▶      │   └── <deviceId>.json
        └── books/                                                      └── books/       [tv_dir="book_shards"]
            └── <bookId>/                                                   ├── <bookId>.<deviceId>.json
                ├── <deviceId>.json          ◀═══════════════════▶          └── <bookId>.progress.<deviceId>.json
                └── progress.<deviceId>.json ◀═══════════════════▶
```

**关键映射规则与 `appProperties` 规范**：

| 云端对象 | 对应的基座本地文件 | 远端 `appProperties`（每条 key+value ≤ 124 B UTF-8；每文件 ≤ 30 条） | 说明 |
| --- | --- | --- | --- |
| `books/<安全书名>__<fileHash12>.epub` | `books/files/<fileHash>.epub` | `tv_type="epub"`, `tv_file_hash="<64hex>"` (76B), `tv_schema="2"` (10B) | 内容不可变对象；可读文件名供用户在 Drive 网页识别，机器只认 `tv_file_hash` 与 `driveFileId`；用户在 Drive 重命名不影响同步 |
| `data/books/<bookId>.<deviceId>.json` | `books/sync/books/<bookId>/<deviceId>.json` | `tv_type="book_shard"`, `tv_book_id="<bookId>"` (45B), `tv_device="<deviceId>"` (49B), `tv_schema="2"` | 基座 `DeviceBookShard` 原样透传（含 `meta` FieldStamps、`editions[]`、`annotations`、`bookmarks`）；同一 `bookId` 多 edition 都在此处，分片按成员 `bookId` 原路径传输 |
| `data/books/<bookId>.progress.<deviceId>.json` | `books/sync/books/<bookId>/progress.<deviceId>.json` | `tv_type="progress_shard"`, `tv_book_id="<bookId>"` (45B), `tv_device="<deviceId>"` (49B), `tv_schema="2"` | 基座 `DeviceProgressShard` 原样透传（含 `editionFileHash`、`chapterHash`、可选 `anchor`、`hlc`） |
| `data/links/<deviceId>.json` | `books/sync/links/<deviceId>.json` | `tv_type="links_shard"`, `tv_device="<deviceId>"` (49B), `tv_schema="2"` | 基座 `DeviceLinksShard` 原样透传（用户确认/撤销的 `ManualWorkLink`） |
| `data/stats/<deviceId>.json` | `books/sync/stats/<deviceId>.json` | `tv_type="stats_shard"`, `tv_device="<deviceId>"` (49B), `tv_schema="2"` | 基座 `DeviceStatsShard`（字段为 `days`）原样透传，见 §3.4 |
| `data/devices/<deviceId>.json` | *(Drive 传输层设备状态，不写进 `books/sync/`)* | `tv_type="device_info"`, `tv_device="<deviceId>"` (49B), `tv_schema="2"` | 记录设置页展示用 `lastSyncedAt`（仅展示，不参与回收判定）与针对已删组件的显式因果确认表 `observedDeletions` 供 §4.6.4 回收判定；`deviceId` 复用基座 `device.json` |

> **说明**：
> 1. **不单独上传封面 `.cover`**：封面由各端从本地 `books/files/<fileHash>.epub` 自动抽取到 `state/covers/<bookId>.cover`。
> 2. **支持 Drive 冲突副本无损落盘（对齐基座 D14 / §3.1 / §3.11.2 / 用例 29）**：若同一 `(bookId, deviceId)` 或同一 `deviceId` 的链接/统计分片在云端因异常/复制出现多个不同 `fileId` 且内容不同，拉取时将非主副本保存为本地 `<原名前缀>__drv_<fileId前8位>.json`（例如 `books/sync/stats/<deviceId>__drv_a1b2c3d4.json`），交由基座扫描目录内 JSON 按内容 `deviceId` 分组做并集/统计按日 `max` 吸收，**绝不丢弃任一份**。

### 3.3 `data/devices/<deviceId>.json` 设备同步状态与删书确认格式

除基座分片原样透传外，Drive 传输层为每台已登录设备维护一份设备状态文件，用于设置页设备展示与 §4.6.4 的组件级删书因果确认：

```json
{
  "schemaVersion": 2,
  "kind": "drive-device-info",
  "deviceId": "dev_550e8400-e29b-41d4-a716-446655440000",
  "deviceName": "MacBook Pro",
  "appVersion": "0.2.0",
  "lastSyncedAt": 1767262000000,
  "observedDeletions": {
    "bk_0123456789abcdef0123456789abcdef": {
      "memberBookIds": ["bk_0123456789abcdef0123456789abcdef"],
      "deleteStampDigest": "<sha256 of sorted memberBookId:hlc.wall:hlc.counter:deviceId>",
      "deletedHlc": { "wall": 1767262000000, "counter": 3 }
    }
  }
}
```

> **字段语义约束**：
> - `lastSyncedAt` **仅作设置页人类可读展示**，因其为设备本地墙钟，**严禁**与 Drive `modifiedTime` 或其他设备时间比较并作为远端回收放行条件；
> - `observedDeletions[canonicalBookId]` 仅当该设备完成 `Pull → Materialize` 真正观测到组件 `deleted === true && allMembersDeleted === true`、且确认本机没有任何未推送或已落盘的 `deleted = false` 恢复 stamp 时才写入（或更新）；一旦该设备执行 `restoreBookEverywhere` 或观测到组件恢复为活跃，立即移除对应 `canonicalBookId` 条目并同步更新该文件。

### 3.4 阅读时长统计同步对齐（严格遵循基座 `aa7c0ff` D15 / §3.11 / §6.4 / 用例 34）

阅读时长统计同步**完全使用基座 `aa7c0ff` 已定义的契约，Drive 同步层不自定义任何统计字段、合并函数或独立物化文件**：

1. **分片格式与路径（只透传，不改名）**：
   - 本地路径：`appDataDir/books/sync/stats/<deviceId>.json`
   - 云端路径：`My Drive/TauriView/data/stats/<deviceId>.json`（`appProperties: { tv_type: "stats_shard", tv_device: "<deviceId>", tv_schema: "2" }`）
   - 分片结构严格为基座 `DeviceStatsShard`（`schemaVersion: 2`, `kind: "device-stats"`, `deviceId`, `updatedAt`, `hlc`, **`days: Record<string, number>`**）。
2. **合并与展示（只调基座，禁止写 `state/stats.json`）**：
   - Drive 拉取他设备 `stats_shard`（含 `__drv_` 冲突副本）落盘到 `books/sync/stats/` 后，触发基座 `rematerializeLocalLibrary()` 内部调用基座 **`mergeReadingStats(shards: DeviceStatsShard[]): ReadingStatsMerge`**；
   - 展示统一走基座 API：`loadMergedReadingStats()` 返回 **`ReadingStatsMerge`**（其中 `totalByDate` 为各设备分片按日求和、同 `deviceId` 冲突副本按日取 `max` 的纯合并结果），`loadSeconds()` 返回跨设备展示合计（基座 §3.11.1 定义为「其他设备求和 + `max(本机分片, localStorage 本机热账本)`」），Drive 同步层不绕过基座自行拼接或物化统计；
   - **严格禁令（对齐基座 §3.11.2 / §6.4 / 用例 34）**：
     - v2 **不再使用、写入或读取 `books/stats.json` 或 `state/stats.json`**；
     - **严禁**把跨设备合计 `totalByDate` 写回本机 `DeviceStatsShard` 或 `localStorage["tauriview.readseconds"]`（`localStorage` 仅作本机热账本，由基座 `stats.ts` 拆分底账维护，防止重复累加双计）；
     - 同步层推送统计时只读本机 `books/sync/stats/<myDeviceId>.json` 原文上传（与 `progress_shard` 一同采用 15 秒防抖 + 关窗收尾）。
3. **冲突副本与 `deviceId` 重置边界（对齐基座 §3.11.2 / §9.1 / 用例 29、31）**：
   - **Drive 统计冲突副本**：若云端同一 `deviceId` 出现多个不同内容的 `stats_shard` 文件，Drive 拉取保存为 `books/sync/stats/<deviceId>__drv_<fileId前8位>.json`，基座扫描目录按内容内 `deviceId` 分组并在 `mergeReadingStats` 中对同日期取 `max`、不同日期取并集；
   - **`deviceId` 重置交互**：两台机器整机拷贝共用同一 `deviceId` 且尚未重置前，同日秒数按 `max` 去重（较小一端可能少计，属基座 §9.2 已知限制）；用户在设置页执行「重置设备标识」后，旧 `books/sync/stats/<oldDeviceId>.json` 及云端对应 `data/stats/<oldDeviceId>.json` **必须保留只读、不得删除或覆盖**，继续参与 `mergeReadingStats` 跨设备求和；重置后的新阅读仅写入 `books/sync/stats/<newDeviceId>.json` 并作为新 `tv_device` 文件上传到 Drive，从此新旧桶按不同 `deviceId` 求和、不再少计。同时重置向导应提示用户确认将已不再使用的旧 `deviceId` 标为已停用（加入 `retiredDevices`），避免旧 `deviceId` 因继续留在 `knownDevices` 且不再产出新的删书确认而无限阻塞 §4.6.4 的 30 天远端 EPUB 回收。

### 3.5 Google Drive API v3 能力调用清单（逐项核对官方文档）

| 能力 | API 端点与关键参数 | 在本方案中的用途与边界说明 |
| --- | --- | --- |
| 账号与配额 | `GET /drive/v3/about?fields=user(displayName,emailAddress,permissionId),storageQuota` | 获取稳定账号 ID（`permissionId`）、可选邮箱及配额；容忍 `emailAddress` 和 `storageQuota.limit` 缺失 |
| 目录/全量索引 | `GET /drive/v3/files`（`pageSize=1000`，`fields=nextPageToken,files(id,name,mimeType,size,sha256Checksum,md5Checksum,createdTime,modifiedTime,headRevisionId,trashed,parents,appProperties)`） | **必须循环跟随 `nextPageToken` 直到其为空**；`createdTime` 用于并发创建根目录与重复 EPUB 去重时确定性选出最早创建者 |
| 创建目录 | `POST /drive/v3/files`（`mimeType: "application/vnd.google-apps.folder"` + `name` + `parents` + `appProperties`） | 初始化 7 个固定目录节点 |
| 小 JSON 分片上传/更新 | `POST /upload/drive/v3/files?uploadType=multipart`（新建） / `PATCH /upload/drive/v3/files/{id}?uploadType=media`（更新） | **multipart 新建请求的 metadata JSON part 必填 `name`、`parents`（对应目录 ID）、`mimeType: "application/json"` 及 §3.2 规定的完整 `appProperties`**；仅上传/更新本设备的 `DeviceBookShard`、`DeviceProgressShard`、`DeviceLinksShard`、`DeviceStatsShard` 与 `device-info` |
| 大 EPUB 断点上传 | `POST /upload/drive/v3/files?uploadType=resumable` | **初始化请求 JSON body 必须携带 `name`、`parents`（`books/` 目录 ID）、`mimeType: "application/epub+zip"` 及完整 `appProperties`（`tv_type`, `tv_file_hash`, `tv_schema`）**，同时带 `X-Upload-Content-Type`、`X-Upload-Content-Length`；按 **4 MiB**（256 KiB × 16）分块 `PUT` + `Content-Range`，断点探针 `bytes */total`；Session URI 约 7 天有效，`404` 表示会话失效需重建 |
| EPUB 流式下载 | `GET /drive/v3/files/{id}?alt=media` + `Range: bytes=<offset>-` | 流式下载到 `state/drive-sync/tmp/<fileHash>.epub.part`，支持断点续传 |
| 校验和（`sha256Checksum`） | File 资源只读字段（官方定义 **if available**） | 若服务端返回了 `sha256Checksum` 则与本地 `fileHash` 严格比对；**若该字段缺失，不得直接视为校验失败或跳过校验**（上传侧核对 `size` 与本地流式读取哈希一致，后续补查；下载侧始终以本地落盘后 Rust 流式计算 SHA-256 匹配 `fileHash` 为唯一强校验依据） |
| 增量游标基线 | `GET /drive/v3/changes/startPageToken` | 首次全量 `files.list` **之前**获取基线 token，防止扫描窗口漏掉并发写入 |
| 增量变更拉取 | `GET /drive/v3/changes?pageToken=...&includeRemoved=true&restrictToMyDrive=true&fields=nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,size,sha256Checksum,md5Checksum,createdTime,modifiedTime,headRevisionId,trashed,appProperties))` | 循环跟随 `nextPageToken` 直到取得 `newStartPageToken`；官方定义 **page token 不会过期**，仅当收到错误体明确指示游标无效（如 400/404 游标损坏）或本地游标缺失时，降级执行「先取新 `startPageToken` + 全量 `files.list` 重建索引」 |
| 回收站/删除 | `PATCH /drive/v3/files/{id}` (`{"trashed": true}`) | 并发重复 EPUB 副本清理、全局删书组件满足 §4.6.4 全部条件后移入回收站、用户手动清理已停用设备分片；谨慎使用永久 `DELETE` |
| 历史版本（兜底） | Drive Revisions（非 Keep Forever 版本常规保留约 30 天，达上限如 100 版可能提前清除） | 仅作极端情况下的人工恢复兜底，不作为同步协议保证 |
| Shared Drives | **不涉及**（固定 `supportsAllDrives=false`、`includeItemsFromAllDrives=false`、`restrictToMyDrive=true`） | 仅面向个人 My Drive |

---

## 4. 同步算法与异常恢复

### 4.1 首次全量初始化（Bootstrap）

```mermaid
flowchart TD
    A[用户完成 OAuth 授权] --> B[调用基座 ensureV2Ready 获取 deviceId]
    B --> C[调用基座 createBackup pre-sync]
    C --> D[查找或创建 TauriView/ 及 6 个子目录 按 createdTime 最早去重]
    D --> E[先调用 changes.getStartPageToken 记录 baselineToken]
    E --> F[循环 files.list 跟随 nextPageToken 建全量远端索引 含 device_info 状态]
    F --> G[拉取他设备 book_shard / progress_shard / links_shard / stats_shard 到 books/sync/]
    G --> H[调用基座 rematerializeLocalLibrary 执行 resolveBookComponents + mergeWorkGroup + mergeReadingStats]
    H --> I[仅推送本机已有的 authored 分片 与 远端缺失的本地 EPUB 绝不回写合并结果]
    I --> J[合并结果中缺失本地文件的 fileHash edition 按 ≤50MB 策略入下载队列]
    J --> K[原子提交 state/drive-sync/state.json pageToken=baselineToken 并更新设备状态]
```

**关键防竞态细节**：
1. **先取 `startPageToken`，再循环 `files.list`**：确保扫描窗口内其他设备的写入在下一次 `changes.list` 被捞回。
2. **并发建目录去重**：按 `appProperties has { key='tv_root' and value='tauriview-v2' } and trashed=false` 查出所有匹配目录，按 `(createdTime, id)` 字典序取最早者为唯一规范根目录，将其余空目录移入回收站。

### 4.2 后续增量同步（严守「只推本机 authored 分片、合并不回写」）

每次增量同步周期在全局单飞同步锁保护下，严格按 5 个阶段执行：

1. **Pull（拉取他设备增量分片、设备状态与 EPUB 索引）**：
   - 使用 `state/drive-sync/state.json` 中的 `pageToken` 循环调用 `changes.list` 直到拿到 `newStartPageToken`。
   - 过滤变更项：
     - 忽略 `appProperties.tv_device === myDeviceId` 且 `headRevisionId` 匹配本机已上传记录的自回波变更（若出现同 `myDeviceId` 但 `fileId`/`headRevisionId` 与本机不符的未知远端文件——例如多机复用同一 `deviceId` 冲突副本——则**不忽略**，下载为 `<原名前缀>__drv_<fileId前8位>.json` 交由基座做同设备并集 / 统计同日 `max`，见 §3.2）。
     - `tv_type === "epub"`：更新本地 `remoteEpubIndex[fileHash]`；若发现同 `tv_file_hash` 存在多个未删文件，按 `(createdTime, id)` 选最早且校验通过者作为主文件，将其余重复副本 `trashed=true`。
     - `tv_type === "device_info"`：更新本地 `remoteDeviceStates[deviceId]`（记录 `lastSyncedAt` 与针对已删组件的因果确认表 `observedDeletions`）。
     - `tv_type` 为 `"book_shard"` / `"progress_shard"` / `"links_shard"` / `"stats_shard"`：对比本地缓存的 `headRevisionId`/`md5Checksum`，仅下载实际变化的他设备分片文件，通过基座适配器写入 `appDataDir/books/sync/` 对应位置（**绝不修改本机 authored 分片**，也绝不触发本地 Outbox）；同时记录对应 `fileId` 的远端 `modifiedTime` 供 §4.6.4 的 30 天宽限起算使用。
   - 若因错误体 `reason` 表明游标不可用（或本地游标丢失），标记 `fullIndexValid = false`，自动降级执行一次「先取新 `startPageToken` + 全量 `files.list`（跟随 `nextPageToken`）重建索引」，重建完成后再恢复 `fullIndexValid = true`。
2. **Materialize（触发基座重新物化，绝不回写远端分片）**：
   - 若本轮拉取到任何他设备分片：
     - 若本轮涉及新接入书目/链接或跨设备组件删除墓碑，先调用基座 `createBackup("pre-sync")`；
     - 调用 `adapter.rematerializeLocalLibrary()`：基座内部扫描 `books/sync/`（含 `__drv_` 冲突副本），执行 `resolveBookComponents` + `mergeWorkGroup`（单书等价 `mergeBook`）+ **`mergeReadingStats`**，把合并结果**仅物化到内存与 `state/library.v2.json`**（统计合并结果仅驻留基座内存缓存供 `loadMergedReadingStats()` / `loadSeconds()` 读取，**绝不写 `state/stats.json` 或 `localStorage`**）；
     - 从物化结果提取最新冲突/待定位摘要（`SyncNotice`）与各未删、未隐藏组件下缺失本地文件的 `fileHash` edition 列表（标记 `availability = "pending-download"` 并写入 `LocalEditionState.remote`）；
     - 若当前阅读器打开着发生更新的组件，派发轻量事件刷新内存中的高亮/书签列表与阅读时长展示（进度尊重基座「本机优先」原则）。
3. **Push Authored Shards（只推送本机 authored 分片）**：
   - 读取 `state/drive-sync/outbox.json`（仅记录本机用户操作或本机重定位 placement-only 写入所改动的**本机 authored 文件**）：
     - 条目仅限五类：`book_shard(bookId)`、`progress_shard(bookId)`、`links_shard`、`stats_shard`、`epub(fileHash)`。
     - **原路径保真**：跨版本重定位产生的**批注与书签** placement-only 写入由基座按 `aa7c0ff` §3.10.3 / P3-1 写在各自条目的 `homeBookId` 目录（`books/sync/books/<homeBookId>/<myDeviceId>.json`），阅读进度则按基座 §3.5 写入 `books/sync/books/<homeBookId>/progress.<myDeviceId>.json`（进度不属于 placement-only）；Drive 均只按实际 authored `bookId` 路径原样上传，绝不改写到 `canonicalBookId` 目录。
   - 对每个脏 JSON 分片：
     - 通过 `adapter.readOwnAuthoredShard(...)` 读取本机 authored 文件原文，计算内容 SHA-256；若与上次已上传的 `lastUploadedSha256` 相同则**跳过上传**；
     - 否则 `PATCH`（已有 `driveFileId`）或 `POST multipart`（首次，metadata part 必填 §3.2 完整 `appProperties`）上传到 `TauriView/data/...`，记录新 `headRevisionId`、`modifiedTime` 与 `lastUploadedSha256`。
   - **关键约束（P1-1）**：合并（Step 2）本身**绝不**向 `outbox.json` 写条目，也**绝不**把合并后的批注/书签/进度/统计总和写回本机 authored 分片！只有用户显式操作（冲突合并/确认、新增编辑批注、翻页、新增阅读时长、确认/撤销 `ManualWorkLink`、组件级 `deleteBookEverywhere`/`restoreBookEverywhere`）或本机完成跨版本重定位写出的 placement-only 记录，才会产生新的本机 authored 分片变化并进入 Outbox。
4. **Drive Transfer Queue & GC Check（EPUB 传输队列与保守回收检查）**：
   - 后台独立队列执行本地新 EPUB 上传与远端缺失 `fileHash` edition 下载，避免百兆漫画 EPUB 阻塞另一本书的批注秒级同步。
   - 若某已全局删除组件通过 §4.6.4 的全部离线前置条件（30 天宽限 + 强因果确认证据），必须先执行 §4.6.4 步骤 6 的**回收前实时远端复检与复活 stamp 拦截**，全部通过后才将对应远端 EPUB 移入回收站（`trashed=true`）。
5. **Ack & Device Deletion-Ack Update（提交游标、清理 Outbox 与设备状态文件上传时机）**：
   - 本轮 Pull + Materialize + JSON Push 成功后，原子更新 `state/drive-sync/state.json` 的 `pageToken = newStartPageToken`，按入队单调序号（`outboxSeq <= pushedSeq`）清除已推送的 Outbox 条目；
   - **设备状态文件 `TauriView/data/devices/<myDeviceId>.json` 上传时机**：① `observedDeletions` 集合发生任意新增、摘要变化或因 `restoreBookEverywhere` 撤回条目时**立即**上传；② 无 `observedDeletions` 变化时按 ≥ 10 分钟节流仅在成功完成同步后刷新展示用 `lastSyncedAt`；③ 首次初始化或执行 `restoreBookEverywhere` 后必须确保先移除对应 `observedDeletions[canonicalBookId]` 并尽快同步到云端。

**幂等性保证**：
- 崩溃在 Pull/Materialize 前：`pageToken` 未前进，下次重拉、基座纯函数重新物化得到相同结果。
- 崩溃在 Materialize 后、Push 前：他设备分片已落盘且幂等可重物化，本机 Outbox 仍在，下次继续推送本机 authored 分片。
- 崩溃在 Push 后、Ack 前：重复 Push 覆写本机自己的分片且由内容 SHA-256 短路，重复 Pull 按 `myDeviceId + headRevisionId` 跳过。

### 4.3 EPUB 文件本体（Edition）上传与下载流程

#### 上传流程（本地 `books/files/<fileHash>.epub` → Drive `TauriView/books/`）
1. 触发条件：基座 `sync_install_epub` 安装新 EPUB（且指纹计算成功、已分配同步 `bookId`）或初始化发现本地 `availability === "local"` 的 `fileHash` 在 `remoteEpubIndex` 中不存在。
2. **上传前校验与秒传去重**：
   - 调用基座 Rust `sync_verify_edition(path, fileHash)` 确认本地文件未损坏。
   - 查询本地 `remoteEpubIndex`（必要时按 `appProperties has { key='tv_file_hash' and value='<fileHash>' } and trashed=false` 精确查一次 Drive）：若远端已存在同 `tv_file_hash` 文件，核对 `size == expectedSize` 且若 `sha256Checksum` 存在则必须等于 `fileHash` → 命中则直接复用该 `driveFileId`，**零流量秒传**。
   - 检查 `about.storageQuota`：若 `limit` 字段存在且 `limit - usage < fileSize`，立即暂停上传并报 `quota_exceeded`。
3. **Resumable Upload（断点续传）**：
   - 初始化请求：`POST /upload/drive/v3/files?uploadType=resumable`，请求头带 `X-Upload-Content-Type: application/epub+zip` 与 `X-Upload-Content-Length: <size>`，**JSON body 必填**：
     ```json
     {
       "name": "三体__a3f91c08d4e2.epub",
       "parents": ["<booksFolderId>"],
       "mimeType": "application/epub+zip",
       "appProperties": {
         "tv_type": "epub",
         "tv_file_hash": "<64-char-sha256>",
         "tv_schema": "2"
       }
     }
     ```
   - 将 `{ fileHash, sessionUri, totalBytes, uploadedBytes, createdAt }` 持久化到 `state/drive-sync/state.json`。
   - 按 **4 MiB**（`4 * 1024 * 1024`）流式分块 `PUT` + `Content-Range`；中断恢复先发 `PUT Content-Range: bytes */<totalBytes>` 查询已接收偏移，返回 `308` + `Range` 则续传，`404` 表示会话过期则新建会话。
4. **上传后校验（适配 `sha256Checksum` "if available"）**：
   - 读取 `200/201` 响应体中的 `id`、`size`、`sha256Checksum`：
     - **分支 A（`sha256Checksum` 存在）**：严格校验 `remote.sha256Checksum === fileHash`；不一致则将残件 `trashed=true` 并重试上传。
     - **分支 B（`sha256Checksum` 缺失/为空）**：不误判为失败或盲目跳过——先核对 `remote.size == expectedSize` 且上传流式读取阶段本地实时计算的流 SHA-256 仍等于 `fileHash`；同时标记 `remoteChecksumPending = true`，在后续 `changes.list` / `files.get` 补到 `sha256Checksum` 时立即二次核验（或在强校验模式下可抽查回读），若核验不匹配则重新上传。
   - 校验通过后更新 `remoteEpubIndex[fileHash]` 与基座 `LocalEditionState.remote`。

#### 下载流程（Drive → 本地 `books/files/<fileHash>.epub`）
1. 触发条件（已拍板策略 + 对齐组件级隐藏/删除）：仅针对**未全局删除（`component.deleted === false`）且未在本机组件级隐藏（非全部成员 `hiddenOnThisDevice === true`）**的组件，当其 `editions[]` 中存在本机 `availability !== "local"` 且 `remoteEpubIndex[fileHash]` 已知的 edition 时：
   - **本机在该组件下无任何本地可用 edition**：优先挑选组件主 edition（或最新进度所指的 `progress.latest.editionFileHash`），**文件大小 ≤ 50 MB 自动加入后台下载队列，> 50 MB 保持 `cloud_only` 按需点击下载**（设置页可改阈值/全自动/全按需）。
   - **同一 `bookId` / 组件本机已至少有 1 个可用的 `local` edition**（例如 Mac 有排版 A、Windows 已有排版 B）：默认不强制重复拉取另一版本，将远端额外 edition 标为 `pending-download` 供按需下载。
2. **流式断点下载与原子安装**：
   - 检查 `appDataDir/books/` 所在分区剩余磁盘空间（要求 `>= size * 1.2 + 50 MiB`）；不足报 `disk_full` 暂停下载。
   - 流式下载到 `appDataDir/state/drive-sync/tmp/<fileHash>.epub.part`（已有 `.part` 且长度 `< size` 时带 `Range: bytes=<partLen>-` 续传；非 `206` 则从 0 重下）。
   - 下载完成后，Rust 流式计算 `.part` 的完整 SHA-256 严格等于 `fileHash`（此为强端到端校验，不依赖 Drive 端是否返回 `sha256Checksum`）；失败删 `.part` 退避重试（最多 3 次）。
   - 校验通过后原子 `rename` 到 `appDataDir/books/files/<fileHash>.epub`，通知基座将 `LocalEditionState.availability` 置为 `"local"`、抽取封面至 `state/covers/<bookId>.cover`，并对该 edition 触发基座后台重定位（补充 placement）。
3. **离线点击未下载书籍**：提示「该书尚未下载到本机，联网后将自动下载」，已下载书籍全程离线可读。

### 4.4 触发时机与节流策略

| 触发事件 | 同步动作 | 节流 / 防抖策略 |
| --- | --- | --- |
| 应用启动 | `boot()` 完成基座 `initStorage()` 与首屏渲染后触发增量同步 | 延迟 1.5s，**绝不阻塞冷启动首屏** |
| 本机写入 `DeviceBookShard`（批注/书签/书目 override/组件删书与恢复）或 `DeviceLinksShard` | 写入 `outbox.json`，触发轻量同步 | 防抖 **3 秒** |
| 本机写入 `DeviceProgressShard`（翻页进度）或 `DeviceStatsShard`（阅读时长） | 标记对应分片脏 | 基座本机落盘防抖；Drive 推送防抖 **15 秒**，关闭书籍返回书架时立即 flush |
| 本机新安装 EPUB（`sync_install_epub` 成功且已出同步身份） | EPUB 入上传队列 + 3 秒后推对应 `DeviceBookShard` | 后台低优先级，不阻塞阅读 |
| 窗口回到前台（focus/visible） | 轻量 `changes.list` Pull | 距上次成功同步 > **60 秒**才触发 |
| 应用运行中定时检查 | 静默 `changes.list` Pull | 每 **5 分钟**一次 |
| 用户点「立即同步」 | 跳过防抖执行完整增量周期 | 若已在运行则合并为一次 follow-up |
| 关闭窗口（`beforeClose`） | 先等基座 `flushStorage()`，再尝试收尾进行中的轻量 JSON 推送 | 最多等 **2.5 秒**，超时立即放行；EPUB 传输取消并保留断点 |

### 4.5 防止同步回环（四道防线）

1. **合并不回写本机 authored 分片（根本保证）**：Drive 拉取他设备分片只触发基座本机物化，绝不写本机 authored 分片（包括跨设备统计合计 `totalByDate` 绝不写回本机 `DeviceStatsShard` 或 `localStorage`），从根源切断同步死循环与统计重复叠加。
2. **写入源隔离**：Drive 拉取落盘他设备分片不进入 `outbox.json`；只有本机 authored 写操作才入 Outbox。
3. **变更流自过滤**：`changes.list` 忽略 `tv_device === myDeviceId` 且 `headRevisionId` 匹配本机已上传记录的条目。
4. **内容指纹短路**：上传本机 authored 分片前核对内容 SHA-256，与 `lastUploadedSha256` 一致则直接跳过。

### 4.6 组件级删除、墓碑传播、误删防护与远端 EPUB 回收判定（对齐基座 `aa7c0ff` D9 / D12 / D16 / §7.2）

#### 4.6.1 批注与书签删除
由基座在对应条目的 `homeBookId` 目录下的当前设备 `DeviceBookShard` 追加 `delete` revision 墓碑，Drive 层只负责原样上传该分片；并发「删除 vs 修改」冲突完全由基座裁决。墓碑清理严格遵循基座 D9（默认不自动清理；仅显式维护操作且满足 ≥ 180 天 + 全设备水位覆盖时才允许清理）。

#### 4.6.2 组件级本机移除书籍（书架默认「移除」）
- 调用基座 `removeLocalBook(canonicalBookId)`：
  1. 解析组件全部 `memberBookIds` 与全部 `editions`；
  2. 对**全部成员**写 `LocalBook.hiddenOnThisDevice = true`（无本地记录的成员也创建）；
  3. 删除该组件**全部**本机 edition 文件（`books/files/<fileHash>.epub`）、全部成员封面与本地缓存；
  4. 保留 `books/sync/**` 全部分片，**不写任何全局 `meta.deleted` stamp，也不写批注墓碑**。
- **Drive 层行为**：不推送任何删书指令、不删除云端 EPUB，且因该组件在本机全部成员均为 `hiddenOnThisDevice === true`，§4.3 下载队列**不会**将该组件下的任何 edition 再重新下回本机。后续若新成员通过链接/同 digest 加入已隐藏组件，基座自动对该新成员写 `hiddenOnThisDevice = true`；用户显式恢复显示或重新导入同 `fileHash` 时，基座清除全部成员 hidden，Drive 随后正常按策略恢复下载。

#### 4.6.3 组件级全局删除与恢复（显式「从所有设备删除书籍」）
- **全局删除**：调用基座 `deleteBookEverywhere(canonicalBookId, options)`，由基座对组件**全部成员 `memberBookIds`** 的当前设备分片各写入 `meta.deleted = FieldStamp(true)`（新建/普通导入/追加 edition 默认省略 `meta.deleted`，绝不主动写 `false`；删除默认**不删除**批注/书签/进度/统计分片，除非用户显式勾选同时清除批注）。Drive 层仅负责将这些已被基座更新的成员 `DeviceBookShard` 推送到 Drive，**Drive 层自身不直接写 `meta.deleted`**。
- **粘性组件删除、关闭新成员/解链入口与重新导入规则（对齐基座 `aa7c0ff` D16 / §2.2 / §3.10 / §7.2 / §7.3）**：
  - 组件 `BookComponent.deleted` / `MergedBook.deleted` 按全部成员 `meta.deleted` stamp 的 `compareVersion(hlc, deviceId)` 最新 `value` 判定（无 stamp 为 `false`）；新成员缺 stamp 或旧 `false` stamp 不会复活已删组件；
  - 已全局删除组件（`deleted === true`）**关闭新成员与解链入口**：拒绝 `confirmSameWork` / 新增 `ManualWorkLink` / 显式添加版本 / `unlinkSameWork`（返回 `COMPONENT_DELETED_RESTORE_FIRST`），强提示候选排除已删组件；重新导入命中同 `fileHash` 或同 `bookId`（含同 `chapterSetDigest` 派生的同一 `bookId`）的已删组件时，**只提示恢复整个组件**（确认后对全部当前成员写更新的 `deleted = false` 再打开/追加 edition，取消则不导入、不改墓碑、不另建 `bookId`；仅极少数 `chapterSetDigest` 相同但 `bookId` 确实不同的异常分量在 §3.10.1 阶段 2 忽略 `text-digest` 边保持独立）；
  - **组件级恢复**：必须通过基座 `restoreBookEverywhere(canonicalBookId)` 对组件**全部当前成员**写入更新的 `meta.deleted = FieldStamp(false)` stamp（同步到 Drive 后各端粘性最新值转为 `false`，同时该设备立即清除 `data/devices/<deviceId>.json` 中对应的 `observedDeletions` 条目），恢复整个组件书架卡片与既有批注，之后才允许链接或添加新版本。

#### 4.6.4 远端 EPUB 30 天宽限期与「已知设备已收敛」可执行判定（P2-1）

为了彻底杜绝「其他设备只写了别的书进度/统计导致 HLC 前进」「设备墙钟快于 Drive 导致心跳时间误判」「恢复 stamp 在途或尚未拉取」「组件仅部分成员同步到删书」「已知设备清单不完整」时提前移走云端 EPUB，Drive 层执行远端 EPUB 移入回收站（`PATCH {"trashed": true}`）必须**同时满足以下全部 6 项可执行条件，任一不满足即一律不回收**：

1. **全量索引可信**：本机 `state/drive-sync/state.json` 中 `fullIndexValid === true`（至少完成过一次完整的 `files.list` 翻页扫描且当前 `changes.list` 游标健康）；游标重建中或拉取异常时**禁止执行回收**。
2. **已知设备集合 `knownDevices` 的可执行定义**：
   ```text
   knownDevices = (
       本机 books/sync/{books,links,stats}/ 下全部已落盘分片 JSON 内的 deviceId
     ∪ state/drive-sync/state.json 远端索引中全部未移除分片的 appProperties.tv_device
     ∪ My Drive/TauriView/data/devices/*.json 中全部未移入回收站的 deviceId
     ∪ { localDeviceId }
   ) \ retiredDevices   // 仅扣除用户在设置页显式手动停用的旧设备
   ```
   - 只要某设备在任意基座分片中出现过，即使没有 `data/devices/` 文件，也**必然**进入 `knownDevices`（绝不会因缺设备状态文件而被漏算）。
3. **组件级删除完全成立且无活跃引用**：
   - 基座物化该组件 `component.deleted === true`（D16 粘性删除态为 `true`）；
   - **且组件全部成员 `memberBookIds` 的合并态均已观测到最新 `meta.deleted.value === true`**（`allMembersDeleted === true`；若仅部分成员有 `deleted=true` 而其余成员仍缺删除 stamp 或存在不一致——例如另一端分片正在分批上传中途——**一律暂缓，不得回收**）；
   - 计算该组件本次删除的确定性摘要：
     ```text
     deleteStampDigest = sha256(
       sorted(memberBookIds).map(m =>
         `${m}:${latestDeletedStamp[m].hlc.wall}:${latestDeletedStamp[m].hlc.counter}:${latestDeletedStamp[m].deviceId}`
       ).join("\n")
     )
     ```
     并记录全部成员最新 `deleted=true` stamp 中按基座 `compareVersion` 最大者的 `deletedHlc`、对应本地删除时间 `deletedAt`，以及该批成员删除分片在 Drive 上的最晚 `modifiedTime`（记为 `remoteDeletedAt`）；
   - 目标 `fileHash` **未被**任何 `deleted === false` 的活跃组件的 `editions` 引用。
4. **满 30 天宽限期**：
   - `now - max(deletedAt, remoteDeletedAt) >= 30 * 24 * 3600 * 1000`（仅作 30 天冷却期下界，不单独充当收敛证明）。
5. **所有已知设备针对本次组件删除的强因果收敛证据（严禁弱 HLC 与跨墙钟时间比较）**：
   - 对**每一个**其他已知设备 `d ∈ knownDevices \ {localDeviceId}`，必须至少满足以下两条**针对该组件本次删除版本的直接因果证据**之一：
     - **证据 A（显式组件删书确认 `observedDeletions`）**：在设备 `d` 的未删状态文件 `My Drive/TauriView/data/devices/<d>.json` 中存在 `observedDeletions[canonicalBookId]`，且：
       1. `memberBookIds` 与当前组件的 `sorted(memberBookIds)` **完全一致**；
       2. `deleteStampDigest` 与步骤 3 计算出的本次删除摘要**完全一致**（仅当设备 `d` 真正拉取并物化了该组件全部成员的本次删除分片、且确认其本机不存在未推送或已生效的 `deleted=false` 恢复 stamp 时，才会写出并保留该摘要）。
     - **证据 B（直接成员分片删书证据）**：设备 `d` 自身对组件**每一个** `memberBookId` 的已落盘 `DeviceBookShard` 均包含 `meta.deleted.value === true` 且其版本按基座 `compareVersion` 不落后于该成员当前最新删除 stamp（例如设备 `d` 就是本次 `deleteBookEverywhere` 的执行方或重复确认删除方），且设备 `d` 未对任何成员写出更新的 `deleted = false`。
   - **明确禁令（以下弱信号一律不得视为已收敛）**：
     - **禁止**用设备 `d` 在其他书籍、阅读进度或阅读统计分片上的最大 HLC（因 HLC `wall = max(Date.now(), last.wall)` 会随本机写其他书/统计自然前进，不能证明已拉到被删组件分片）；
     - **禁止**用设备本地墙钟 `lastSyncedAt` / `lastPulledAt` 与 Drive `modifiedTime` 直接比较放行（跨时钟偏差不可信，且不能证明已观察到该组件删除）；
     - 任意一个 `d ∈ knownDevices` 既不满足证据 A 也不满足证据 B（包括长期离线、仅同步过其他书、未上报 `observedDeletions` 或摘要不匹配），均判定为未收敛，**一律不回收**。
6. **回收前强制实时远端复检与复活 stamp 拦截（Pre-Trash Verification Gate）**：
   - 严禁仅凭本地缓存直接发出 `trashed=true`！通过条件 1～5 后、发出 `PATCH {"trashed": true}` **之前**，回收端必须同步执行一次实时远端复检：
     1. 强制调用 `changes.list` 拉至最新 `newStartPageToken`，并按 `appProperties` 复查目标组件全部 `memberBookIds` 在 `TauriView/data/books/` 下的最新分片、`TauriView/data/links/` 下的最新链接分片，以及所有 `knownDevices` 的 `TauriView/data/devices/*.json` 是否有新变更或新增文件；若有任意新到达分片/链接/设备状态，先落盘并重新执行 `adapter.rematerializeLocalLibrary()`；
     2. **显式复活 stamp 扫描（恢复 stamp 比较键严格使用基座 `compareVersion`）**：遍历目标组件全部 `memberBookIds` 的所有设备分片，以基座 `compareVersion(a, b)`（比较键依次为 `hlc.wall`、`hlc.counter`、`deviceId` 字典序）检查是否存在**任一**设备对**任一**成员写出了 `meta.deleted.value === false` 且 `compareVersion(restoreStamp, memberLatestDeletedStamp) > 0`（或存在任何导致组件 `deleted` 变为 `false` / `allMembersDeleted` 变为 `false` / 新增成员或链接的变更）；同时检查是否任一已知设备已撤回 `observedDeletions[canonicalBookId]` 或其 `deleteStampDigest` 不再匹配；
     3. 只要步骤 1～2 发现**任何**恢复 stamp、撤回确认、新增成员/链接或活跃引用，**立即中止回收**并按最新物化态处理；
     4. 仅当实时复检完成后条件 1～5 仍全部成立，才对 `TauriView/books/<安全书名>__<fileHash12>.epub` 执行 `PATCH {"trashed": true}`；**永不删除**任何 `data/books/`、`data/links/`、`data/stats/` 分片。
   - **极窄在途并发窗口兜底**：若某已确认过删除的设备恰好在回收端复检完成后的毫秒级网络窗口内才开始上传恢复分片，因为回收操作只做可逆的 `trashed=true`（绝不永久 `DELETE`），恢复后的活跃组件在后续同步若发现其所需 `fileHash` 的远端 EPUB 在回收站中，可自动尝试 `PATCH {"trashed": false}` 恢复该文件（校验 `tv_file_hash` 与大小）或由仍持有本地副本的设备重传，且全部批注/书签/进度/统计分片始终完好。

#### 4.6.5 Drive 端外部手动误删防护与停用设备管理
- **Drive 网页误删防护**：用户在 Google Drive 网页版手动删除 `TauriView/` 里的 `.epub` 或分片 JSON，在 `changes.list` 收到 `trashed=true` / `removed=true` 时，**严禁映射为 `meta.deleted` 墓碑去删除本地书籍或本地分片**；本地书库与分片原封不动，状态发出 `cloud_file_missing` 告警并提供「一键重新上传修复云端」。
- **停用设备管理与风险提示**：本期**不做**自动 90 天清理（避免破坏基座 D9 墓碑水位与统计旧桶）；仅在设置页提供手动「标记设备已停用（移入 `retiredDevices`，移出 `knownDevices` 收敛等待）」操作，且保留其历史分片只读参与合并（保障重置 `deviceId` 后的旧 `DeviceStatsShard` 持续计入 `totalByDate`）。操作确认框必须明确提示：**移出收敛等待后，已全局删除满 30 天的远端 EPUB 可能被移入 Drive 回收站；若该停用设备日后重新上线且本地无文件，需从 Drive 回收站找回或由其他持有端重新上传**。

### 4.7 异常场景与恢复矩阵

| 异常类型 | 检测信号 | 恢复策略 |
| --- | --- | --- |
| **网络离线 / DNS / 超时** | 连接错误 / timeout | 进入 `paused_offline`，保留本地 Outbox 与 `.part` 断点；指数退避（5s → 15s → 45s → 120s + jitter），联网/聚焦自动恢复 |
| **Access Token 过期** | HTTP `401` | 单飞刷新一次 Token 并自动重放当前请求（最多 1 次） |
| **Refresh Token 失效/撤销** | 刷新返回 `invalid_grant` | 清凭据库、置状态 `auth_expired`、暂停同步队列、保留本地数据与 Outbox，提示重新登录 |
| **Drive API 限流** | HTTP `429` 或 `403 (rateLimitExceeded / userRateLimitExceeded)` | 优先尊重 `Retry-After`；否则 Full Jitter 指数退避（2s 起，封顶 60s，单任务最多重试 5 次后延后至下一轮） |
| **Drive 云盘空间满** | `storageQuota.limit` 不足或 `403 (storageQuotaExceeded)` | 暂停 EPUB 上传队列，上报 `quota_exceeded`；小 JSON 分片仍尝试推送 |
| **本机磁盘空间不足** | 下载前剩余空间 `< size * 1.2 + 50 MiB` | 暂停 EPUB 下载队列，上报 `disk_full`，绝不损坏已有书籍文件 |
| **远端 JSON 损坏 / 高版本 schema** | JSON 解析失败或 `schemaVersion > 2` | 隔离该单文件并记录告警（高版本提示「请升级 TauriView」），不阻塞其他书籍同步 |
| **游标不可用 / 损坏** | `changes.list` 返回错误体指示 token 无效或本地丢失 | 置 `fullIndexValid = false`（暂停自动回收），先调 `changes.getStartPageToken` 获取新基线，再循环 `files.list`（跟随 `nextPageToken`）全量重建索引后恢复 |
| **EPUB 校验失败** | 本地下载后 SHA-256 != `fileHash` 或上传后 `sha256Checksum` 不匹配 | 下载删 `.part` 重试；上传将残件 `trashed=true` 后重传 |

### 4.8 同步前本地备份与回滚（复用基座 `aa7c0ff` §5.2 / §5.6）

Drive 同步层直接调用基座统一备份机制，不另建独立备份目录：

- **自动触发点**：首次接入 Google Drive 执行全量初始化前；以及后续增量同步拉取到跨设备组件删除墓碑或大批量变更（如涉及 ≥ 5 本书）准备物化前。
- **调用方式与内容**：调用基座 `createBackup(port, "pre-sync", Date.now())`，落盘到 `appDataDir/backups/sync-<UTC 时间戳>/`：
  - `manifest.json`（仅记录 `books/files/<fileHash>.epub` 的 hash 与 size 引用，不复制 EPUB 二进制）；
  - `device.json` 副本；
  - `state/library.v2.json` 副本；
  - `books/sync/` 下全部 JSON 分片副本（`books/`、`links/`、`stats/`）。
  - 保留策略沿用基座常量：`BACKUP_KEEP_SYNC = 5`、`BACKUP_SYNC_MAX_AGE_DAYS = 30`、最新一份永不自动删除。
- **回滚流程**：
  1. 暂停 Drive 同步调度器并取消进行中的传输；
  2. 调用基座 `restoreBackup(port, backupId)` 恢复 `device.json`、`state/library.v2.json` 与 `books/sync/` 分片，并校验 `books/files/<fileHash>.epub` 存在性；
  3. 刷新前端书架、阅读统计（重新执行 `mergeReadingStats`）与阅读器状态；
  4. 将同步状态置为 `paused_manual`，等待用户确认后再手动恢复同步（防止一回滚立即又拉回远端分片）。

### 4.9 同步状态与用户反馈数据模型（按 `BookId` + `fileHash` 分层）

以下接口位于 `src/shared/drive-sync/types.ts`（仅设计接口，不实现 UI）：

```ts
import type { BookId, DeviceId, HashHex, HybridClock } from "../sync/schema";

export type SyncGlobalState =
  | "disabled"
  | "unauthenticated"
  | "idle"
  | "syncing"
  | "paused_offline"
  | "paused_manual"
  | "auth_expired"
  | "error";

/** 按组件规范 canonicalBookId 聚合的书籍级同步状态 */
export type BookSyncStatus =
  | "local_only"      // 未开启同步或不可同步（PDF / fingerprintPending）
  | "synced"          // 组件全部分片与至少一个本地 edition 均就绪
  | "dirty_local"     // 本机有待推送的 authored 分片或链接改动
  | "transferring"    // 关联的某个 fileHash edition 正在上传或下载
  | "cloud_only"      // 逻辑书已同步，但本机尚无任何本地可用 edition 文件
  | "conflict_notice" // 基座合并产生了待用户处理的笔记分歧 / 删除对修改 / 待定位批注
  | "error";          // 单书同步异常（已隔离）

/** 按 edition fileHash 跟踪的文件级状态 */
export type EditionTransferState =
  | "local_only"
  | "synced"
  | "uploading"
  | "downloading"
  | "pending_download"
  | "missing_remote"
  | "error";

export interface SyncAuthStatus {
  connected: boolean;
  accountId?: string;        // Google Drive user.permissionId（稳定主键）
  email?: string;            // 可能为空（Google API: may not be present）
  displayName?: string;
  quotaUsedBytes?: number;
  quotaLimitBytes?: number;  // 无限配额账号可能为空
}

export interface SyncTransferProgress {
  bookId: BookId;            // 组件规范 canonicalBookId
  fileHash: HashHex;         // 正在传输的具体 edition 文件哈希
  title: string;
  direction: "upload" | "download";
  transferredBytes: number;
  totalBytes: number;
}

export interface ObservedDeletionAck {
  memberBookIds: BookId[];
  deleteStampDigest: HashHex;
  deletedHlc: HybridClock;
}

export interface DeviceSyncStateInfo {
  deviceId: DeviceId;
  deviceName?: string;
  appVersion?: string;
  /** 仅作设置页展示，严禁参与 §4.6.4 回收判定 */
  lastSyncedAt: number;
  /** 针对已删组件的精确因果确认表，key = canonicalBookId */
  observedDeletions: Record<BookId, ObservedDeletionAck>;
}

export interface SyncNotice {
  id: string;
  level: "info" | "warning" | "error";
  kind:
    | "conflict_note_diverged"   // 对应基座 AnnotationConflict.kind = "note-diverged"
    | "conflict_delete_vs_edit"  // 对应基座 AnnotationConflict.kind = "delete-vs-edit"
    | "pending_relocation"       // 对应基座 Placement.status = "pending"
    | "strong_hint_same_book"    // 对应基座强提示：ISBN 或 书名+作者命中，待用户确认 ManualWorkLink
    | "cloud_file_missing"       // Drive 端文件被外部手动删除
    | "auth_expired"
    | "quota_exceeded"
    | "disk_full"
    | "schema_too_new";
  bookId?: BookId;
  fileHash?: HashHex;
  message: string;
  createdAt: number;
  dismissed?: boolean;
}

export interface SyncStatusSnapshot {
  state: SyncGlobalState;
  auth: SyncAuthStatus;
  lastSyncedAt?: number;
  pendingOutboxCount: number;
  activeTransfer?: SyncTransferProgress;
  /** key = canonicalBookId（组件规范书 ID） */
  bookStatuses: Record<BookId, BookSyncStatus>;
  /** key = edition fileHash */
  editionStatuses: Record<HashHex, EditionTransferState>;
  notices: SyncNotice[];
  lastError?: { code: string; message: string; at: number };
}
```

### 4.10 与合并基座的适配接口契约（完全对齐 `sync-foundation.md@aa7c0ff`）

Drive 同步引擎通过如下 `SyncFoundationAdapter` 接入基座，**所有类型、字段与方法名均直接引用基座 `aa7c0ff` 既有定义（`DeviceBookShard`、`DeviceProgressShard`、`DeviceLinksShard`、`DeviceStatsShard`、`ReadingStatsMerge`、`BookComponent`、`WorkMergeOutput`、`mergeReadingStats`），与 §4.2 / §4.6 正文调用逐一对应**：

```ts
import type {
  BookComponent,
  BookId,
  DeviceId,
  EditionAvailability,
  HashHex,
  HybridClock,
  ReadingStatsMerge,
  RemoteFileRef,
  WorkMergeOutput,
} from "../sync/schema";

export type AuthoredShardRef =
  | { kind: "book_shard"; bookId: BookId; deviceId: DeviceId }
  | { kind: "progress_shard"; bookId: BookId; deviceId: DeviceId }
  | { kind: "links_shard"; deviceId: DeviceId }
  | { kind: "stats_shard"; deviceId: DeviceId };

export interface EditionDownloadCandidate {
  canonicalBookId: BookId;
  homeBookId: BookId;
  fileHash: HashHex;
  size: number;
  title: string;
  /** 该组件本机是否已有其他可用的 local edition */
  componentHasLocalEdition: boolean;
  /** 是否被本机进度或最新进度引用（优先下载） */
  referencedByLatestProgress: boolean;
}

/** 供 Drive 评估 30 天远端 EPUB 回收的组件级全局删除摘要 */
export interface GloballyDeletedComponentInfo {
  canonicalBookId: BookId;
  memberBookIds: BookId[];
  /** 组件粘性删除态（基座 D16）：必须为 true */
  componentDeleted: true;
  /** 是否全部 memberBookIds 的最新 meta.deleted stamp 均为 true（部分成员删除时为 false，禁止回收） */
  allMembersDeleted: boolean;
  /** 全部成员最新 deleted=true stamp 构成的确定性摘要（§4.6.4 步骤 3） */
  deleteStampDigest: HashHex;
  /** 全部成员最新 deleted=true stamp 中按 compareVersion 最大者的 HLC 与对应时间戳 */
  deletedHlc: HybridClock;
  deletedAt: number;
  /**
   * 满足 §4.6.4 证据 B 的设备列表：对组件每个 memberBookId 均写出了
   * compareVersion 不落后于当前删除 stamp 的 deleted=true 且未写出更新 deleted=false 的设备
   */
  directDeletingDevices: DeviceId[];
  /** 是否已观测到任意成员存在比本次 deletedHlc 更新的 deleted=false 恢复 stamp（为 true 则绝不回收） */
  hasNewerRestoreStamp: boolean;
  /** 该组件引用的、且未被任何 deleted=false 活跃组件引用的 edition fileHash 列表 */
  unreferencedFileHashes: HashHex[];
}

export interface SyncFoundationAdapter {
  /** 确保基座已完成 device.json 初始化与 v1->v2 迁移 */
  ensureV2Ready(): Promise<{ ready: boolean; deviceId: DeviceId }>;

  /** 枚举本机所有已生成的 authored 分片（仅限当前 deviceId，不含不可同步的 PDF/fingerprintPending） */
  listOwnAuthoredShards(): Promise<AuthoredShardRef[]>;

  /** 读取本机单个 authored 分片原始 JSON 文本（仅读，用于 Push；绝不混入合并结果） */
  readOwnAuthoredShard(ref: AuthoredShardRef): Promise<string | null>;

  /** 枚举本机可上传的已校验 EPUB editions（availability === "local" 且所属书 syncable === true） */
  listLocalUploadableEditions(): Promise<Array<{
    canonicalBookId: BookId;
    homeBookId: BookId;
    fileHash: HashHex;
    size: number;
    title: string;
    localPath: string;
  }>>;

  /**
   * 将从 Drive 拉取的其他设备分片（或同设备冲突副本）原子写入本地 books/sync/ 对应路径。
   * 仅落盘远端分片，不触发 Outbox，不修改本机 authored 分片。
   * conflictSuffix 非空时写入 <原名前缀>__drv_<suffix>.json，由基座同设备并集 / 统计按日 max 吸收。
   */
  writeRemoteShardToSyncRoot(
    ref: AuthoredShardRef,
    rawJson: string,
    conflictSuffix?: string,
  ): Promise<void>;

  /**
   * 扫描 books/sync/（含 __drv_ 冲突副本）并调用基座 resolveBookComponents + mergeWorkGroup
   * （单书等价 mergeBook）+ mergeReadingStats，将合并结果仅物化到本机内存与 state/library.v2.json。
   * 绝不向任何 authored 分片回写合并结果，也绝不写 state/stats.json 或把合计写回 localStorage。
   */
  rematerializeLocalLibrary(): Promise<{
    components: BookComponent[];
    mergedWorks: WorkMergeOutput[];
    /** 来自基座 mergeReadingStats()；`loadMergedReadingStats()` 读取其 `totalByDate`，UI 展示合计走基座 `loadSeconds()`（其他设备求和 + max(本机分片, localStorage)） */
    mergedStats: ReadingStatsMerge;
    /** 仅包含未全局删除且未组件级本机隐藏的组件中缺失本地文件的 editions */
    missingEditions: EditionDownloadCandidate[];
    /** 组件级全局删除摘要，供 Drive 按 §4.6.4 判定 30 天宽限、强因果确认与复活 stamp 拦截 */
    globallyDeletedComponents: GloballyDeletedComponentInfo[];
    notices: SyncNotice[];
  }>;

  /** 查询单个 edition 在本机的可用性并更新其远端引用/下载占位态（只写 state/library.v2.json） */
  updateLocalEditionRemoteState(
    fileHash: HashHex,
    availability: EditionAvailability,
    remote?: RemoteFileRef,
  ): Promise<void>;

  /**
   * 将已通过 SHA-256 校验的临时 EPUB 安装到 books/files/<fileHash>.epub，
   * 更新 LocalEditionState.availability = "local"，触发封面补抽与该 edition 的后台重定位。
   */
  installVerifiedDownloadedEdition(
    fileHash: HashHex,
    verifiedTempPath: string,
    remote: RemoteFileRef,
  ): Promise<void>;

  /** 订阅本机 authored 分片改动与新 EPUB 安装（驱动 Outbox；远端拉取不触发） */
  subscribeOwnMutations(listener: (event:
    | { type: "authored_shard_written"; ref: AuthoredShardRef }
    | { type: "epub_installed"; fileHash: HashHex; bookId: BookId }
  ) => void): () => void;

  /** 复用基座 §5.6 同步前备份与回滚 */
  createPreSyncBackup(): Promise<{ backupId: string; path: string }>;
  restoreBackup(backupId: string): Promise<void>;
}
```

> **如何支持同一 `bookId` / 工作组件下的多 edition 与跨版本同步**：
> - 两台设备分别导入同一本书的不同 EPUB 版本（`fileHash_A` 与 `fileHash_B`）：
>   1. 若正文指纹一致，两端算出同一个 `bookId`，各自在 `TauriView/data/books/<bookId>.<deviceA>.json` 与 `<bookId>.<deviceB>.json` 写入各自 authored 分片，各自上传 `<fileHash_A>.epub` 与 `<fileHash_B>.epub`；
>   2. 若正文指纹不同，用户在一端经强提示确认同书后写入 `TauriView/data/links/<deviceA>.json`（`ManualWorkLink`）；
>   3. 另一端拉取分片后调用 `rematerializeLocalLibrary()`：基座 `resolveBookComponents` 将其归为同一 `BookComponent`，`mergeWorkGroup` 合并全部 `editions[]`、按 `byDevice` 保留两端进度（带 `editionFileHash`），并在打开/下载后执行跨版本/跨章节重定位并写入 `placedKey`（以本机 placement-only 分片写回条目 `homeBookId` 目录并由 Drive 原样推送，驱动两端按 `placedKey` 传递闭包自动归并同选区批注且保留 `originAnchors`）。

---

## 5. 跨平台架构落点

本方案严格遵循 [docs/architecture.md](architecture.md) 与 `tests/platform.test.cjs` 的三层静态约束（`src-tauri/src/shared/` 零 `#[cfg(...windows|target_os)]`、`src/shared/` 零系统嗅探）。

### 5.1 目录与模块落点总览

```text
src-tauri/src/
├── lib.rs                           # 注册 drive_sync 命令，按编译目标注入 platform::drive_sync_bridge()
├── shared/
│   ├── mod.rs                       # 挂载 drive_sync::configure(builder)
│   ├── sync.rs                      # 【基座已有设计】流式 SHA-256、EPUB 指纹、sync_verify_edition
│   └── drive_sync/                  # 【Drive Rust 共享层：零 #[cfg(target_os)]】
│       ├── mod.rs                   # DriveSyncState、并发取消表、Tauri Commands、进度 Channel
│       ├── bridge.rs                # PlatformDriveBridge & SecretStore trait（+ MemorySecretStore 单测实现）
│       ├── oauth.rs                 # PKCE、127.0.0.1:0 Loopback 监听、Token 换取/单飞刷新/撤销
│       ├── drive.rs                 # Google Drive API v3 客户端（支持可注入 base_url 供本地 Mock 测试）
│       └── transfer.rs              # Resumable Upload & Range Download、4 MiB 分块、重试退避、磁盘余量检查
├── macos/
│   ├── mod.rs                       # 暴露 drive_sync_bridge()
│   └── drive_sync_bridge.rs         # 【macOS 平台层】open 拉起白名单授权 URL + Keychain SecretStore (security-framework) + statvfs
└── windows/
    ├── mod.rs                       # 暴露 drive_sync_bridge()
    └── drive_sync_bridge.rs         # 【Windows 平台层】ShellExecuteW 拉起白名单 URL + CredMan SecretStore (windows-sys) + GetDiskFreeSpaceExW

src/shared/
├── sync/                            # 【基座模块 aa7c0ff】schema/text/clock/identity/merge/stats/relocate/layout/backup/migrate
├── drive-sync/                      # 【Drive TS 共享层：零平台判断】
│   ├── types.ts                     # SyncStatusSnapshot、BookSyncStatus、EditionTransferState、SyncFoundationAdapter
│   ├── foundation-adapter.ts        # 连接 storage.ts 与 src/shared/sync/* 实现 SyncFoundationAdapter
│   ├── client.ts                    # 封装 invoke("drive_*") 与 Tauri Channel（浏览器 dev 模式安全降级）
│   ├── outbox.ts                    # state/drive-sync/outbox.json 持久化与防抖（3s/15s/5min）调度
│   ├── gc.ts                        # §4.6.4 远端 EPUB 30 天宽限与已知设备收敛纯函数判定（可离线单测）
│   └── engine.ts                    # 纯状态机与 Pull→Materialize→Push→Transfer→Ack 编排（可注入 Mock）
├── storage.ts                       # 暴露基座 authored 写入事件钩子与 rematerializeLocalLibrary()
├── main.ts                          # boot() 启动后挂载 Drive 同步；onBeforeClose 接入 2.5s 优雅收尾
└── settings-ui.ts                   # 挂载 data-pane="sync" 设置页签（连接/退出、50MB 阈值、自定义 Client、手动重置 deviceId、手动停用旧设备）
```

> **前端平台层（`src/macos/`、`src/windows/`）变动**：**零侵入**。两端关窗逻辑已统一经 `DesktopPlatform.bindWindow({ beforeClose })` 汇聚到 `src/shared/main.ts`。

### 5.2 Rust ↔ TS IPC 命令契约

| Tauri Command | 方向与用途 | 说明 |
| --- | --- | --- |
| `drive_auth_start(customClient?)` | TS → Rust | 启动 Loopback + PKCE 授权，返回脱敏 `SyncAuthStatus` |
| `drive_auth_cancel()` | TS → Rust | 取消等待中的授权监听 |
| `drive_auth_status()` | TS → Rust | 查询当前账号状态与配额 |
| `drive_auth_sign_out()` | TS → Rust | 撤销令牌、删除系统凭据、保留本地数据 |
| `drive_ensure_layout()` | TS → Rust | 查找/创建 `TauriView/{books,data}` 7 个固定目录（按 `createdTime` 去重） |
| `drive_get_start_token()` / `drive_list_changes(pageToken)` | TS → Rust | 获取增量基线与循环拉取 `changes.list` |
| `drive_list_files(query)` | TS → Rust | 循环跟随 `nextPageToken` 返回全量匹配文件（含 `createdTime` / `modifiedTime`） |
| `drive_read_json(fileId)` / `drive_upsert_json(...)` / `drive_trash_file(fileId)` | TS → Rust | 基座分片/设备状态 JSON 读写与回收站操作（multipart 新建必填 `name`/`parents`/`appProperties`） |
| `drive_epub_upload(fileHash, localPath, fileName, folderId, progressChannel)` | TS → Rust | Resumable 初始化（含 `name/parents/appProperties`）+ 4 MiB 分块上传 + 校验（处理 `sha256Checksum` 缺失分支） |
| `drive_epub_download(fileHash, fileId, tempPartPath, expectedSize, progressChannel)` | TS → Rust | 磁盘余量检查 + Range 断点下载 + Rust 流式 SHA-256 校验 |
| `drive_cancel_transfers()` | TS → Rust | 关窗或暂停时优雅取消传输并保留断点 |

*(文件哈希 `sync_hash_file` 与校验 `sync_verify_edition` 直接复用基座 `src-tauri/src/shared/sync.rs`，不重复定义。)*

### 5.3 配置与持久化文件归属

| 数据类别 | 存储位置 | 是否上传 Drive | 备注 |
| --- | --- | --- | --- |
| OAuth `refresh_token` / 可选自定义 `client_secret` | macOS Keychain / Windows Credential Manager | 否 | 系统安全凭据库（Windows ≤ 2560 B） |
| OAuth `access_token` | Rust 进程内存 | 否 | 永不落盘 |
| Drive 用户设置（开关、50 MB 阈值、自定义 `client_id`） | `appDataDir/state/drive-sync/config.json` | 否 | 位于 `books/` 之外，遵守基座 D1 |
| Drive 同步状态（`activeAccountId`, `rootFolderId`, `pageToken`, `fullIndexValid`, `remoteIndex`, `remoteDeviceStates`, `retiredDevices`, `resumableSessions`） | `appDataDir/state/drive-sync/state.json` | 否 | 位于 `books/` 之外，原子写入 |
| 本地待推送 Outbox | `appDataDir/state/drive-sync/outbox.json` | 否 | 仅记录本机 authored 分片与新 EPUB |
| EPUB 下载临时分片 | `appDataDir/state/drive-sync/tmp/<fileHash>.epub.part` | 否 | 校验通过后原子 `rename` 至 `books/files/<fileHash>.epub` |
| 同步前备份 | `appDataDir/backups/sync-<ts>/` | 否 | 直接复用基座 `createBackup("pre-sync")` |
| 同步对象（EPUB + 基座分片） | `appDataDir/books/files/` 与 `appDataDir/books/sync/{books,links,stats}/` | **是** | 与 `My Drive/TauriView/{books,data}` 1:1 映射 |

---

## 6. 分阶段实施计划、测试验证与待确认项

### 6.1 分阶段实施路线

#### Phase 0：契约锁定与前置条件
- 依赖基座 `aa7c0ff` 完成 Schema v2 落地（`books/files/`、`books/sync/{books,links,stats}/`、`resolveBookComponents`、`mergeWorkGroup`、`mergeReadingStats`、`removeLocalBook` / `deleteBookEverywhere` / `restoreBookEverywhere`、`createBackup`）。
- 锁定本文 §4.10 `SyncFoundationAdapter` 接口与字段签名。
- 准备 Google Cloud Console Desktop OAuth Client 并规划 Production 同意屏幕验证材料。

#### Phase 1：Rust Drive/OAuth 底座 + TS 同步引擎骨架（离线 Mock 可全测）
- **交付**：
  - `src-tauri/src/shared/drive_sync/*` + `macos/drive_sync_bridge.rs` + `windows/drive_sync_bridge.rs`。
  - `src/shared/drive-sync/{types,client,outbox,gc,engine}.ts`（基于可注入 Mock `DriveTransport` 与 Mock `SyncFoundationAdapter`）。
- **验证**：
  - Rust 单测 + 本地 `tokio` Mock OAuth/Drive Server：验证 PKCE + Loopback 回调、单飞 401 刷新、`invalid_grant`、429 退避、`files.list` 多页 `nextPageToken` 翻页与 `createdTime` 去重、multipart/resumable 初始化 metadata + `308` 断点续传、`sha256Checksum` 存在/缺失双分支、Range 下载与本地 SHA-256 校验失败拒绝。
  - TS 纯函数单测（`tests/drive-sync-engine.test.cjs`）：验证首次初始化、增量 Pull→Materialize→Push→Ack、**严禁把合并结果回写本机 authored 分片**、四道防回环防线、同 `deviceId` 冲突副本（`__drv_`）不丢弃、异常文件隔离，以及 `gc.ts` 的 **§4.6.4 远端 EPUB 回收判定全矩阵**：
    - `fullIndexValid === false` → 不回收；
    - 组件仅部分成员 `deleted=true`（`allMembersDeleted === false`）→ 不回收；
    - 有活跃组件引用同 `fileHash` → 不回收；
    - 未满 30 天宽限期 → 不回收；
    - **设备写其他书进度或阅读统计导致其任意分片 HLC 超过 `deletedHlc`、但未拉取被删组件并写出匹配 `observedDeletions[canonicalBookId].deleteStampDigest` → 不回收**；
    - **设备墙钟偏快导致 `lastSyncedAt` 晚于 `remoteDeletedAt`、但未写出匹配 `deleteStampDigest` → 不回收**；
    - **存在恢复 stamp（`deleted=false`）在途或于回收前实时远端复检中发现新恢复分片 / 撤回 `observedDeletions` → 立即中止、不回收**；
    - **存在未知状态 / 长期离线已知设备（既无匹配的 `observedDeletions` 证据 A，也非直接全成员删除方证据 B）→ 无法确认、一律不回收**；
    - 全部条件满足（证据 A 或证据 B 覆盖所有非停用已知设备，且回收前实时远端复检确认无恢复 stamp）→ 仅 `trashed=true` 远端 EPUB，不删任何分片。
  - 真实 Google 账号冒烟测试：实测 loopback `redirect_uri` 与 `client_secret` Optional 行为、完成授权/重启恢复/退出撤销。

#### Phase 2：接入合并基座的阅读数据与统计双向同步（多 edition + 工作组件）
- **交付**：
  - 实现 `src/shared/drive-sync/foundation-adapter.ts`，对接基座 `storage.ts`、`resolveBookComponents`、`mergeWorkGroup`、`mergeReadingStats`、`createBackup("pre-sync")`、`restoreBackup`。
  - 跑通 `TauriView/data/books/<bookId>.<deviceId>.json`、`progress.<deviceId>.json`、`data/links/<deviceId>.json`、`data/stats/<deviceId>.json` 双向增量同步。
- **验证**：
  - 双设备 Mock 与真实 Drive 测试：覆盖**同一 `bookId` 不同 `fileHash` edition** 的批注/书签/按设备进度同步、**强提示确认 `ManualWorkLink` 链接分片同步与跨章节重定位去重**、**`DeviceStatsShard.days` + `mergeReadingStats` 统计求和与 `__drv_` 冲突副本/重置 `deviceId` 留旧桶（不写 `state/stats.json`）**、**组件级本机移除与全局删除/恢复**。

#### Phase 3：EPUB 文件本体双向同步 + 断点传输 + 状态设置接入
- **交付**：
  - 接入 EPUB Resumable Upload、秒传去重、缺失 `fileHash` edition 按策略（单书无本地版本时 ≤ 50 MB 自动下、> 50 MB 按需下；同组件已有本地 edition 时远端额外 edition 默认按需下；组件已隐藏/已全局删除时跳过下载）流式下载、磁盘/云盘配额检查、Drive 端误删防护与 §4.6.4 远端 EPUB 30 天保守回收。
  - 在设置页新增 `data-pane="sync"`（同步状态、账号连接、50 MB 阈值/下载策略、高级自定义 Client、手动标记已停用设备、手动重置 `deviceId`、备份回滚入口）。

#### Phase 4：硬化、压测与发布准备
- 100+ 本 EPUB 与 > 100 MB 漫画 EPUB 传输稳定性、断网/杀进程续传压测；macOS 签名与 Windows NSIS 打包验证；完成 Google OAuth 同意屏幕 Production 验证。

### 6.2 自动化验收命令

每个 Phase 合并前必须全部通过：

```sh
# 1. 前端类型检查
npm run typecheck

# 2. 全量前端单测（含基座单测、Drive 同步引擎单测及分层检查 tests/platform.test.cjs）
npm test

# 3. Rust 单测与本地 Mock Server 同步集成测试
cargo test --locked --manifest-path src-tauri/Cargo.toml

# 4. macOS 端验证（macOS 执行）
npm run test:mac
npm run build:mac:app

# 5. Windows 端验证（Windows 执行）
npm run build:desktop
```

### 6.3 真实 Google Drive 双端手测清单（macOS ↔ Windows）

- [ ] **首次授权与持久化**：macOS 完成浏览器授权并返回 → 重启应用免二次登录；检查配置与日志无任何 token 明文；验证无 `emailAddress` 账号不崩溃。
- [ ] **单向传书到另一端**：macOS 导入新 EPUB 并划线加笔记 → 同步 → Windows 登录同一账号 → 自动拉取 `DeviceBookShard` 与 `books/files/<fileHash>.epub`、自动抽封面、打开进度与高亮完整。
- [ ] **同一 `bookId` 不同 `fileHash` edition 同步**：macOS 导入排版 A、Windows 导入正文一致但字节不同的排版 B → 同步后确认两端书架合并为**同一张卡片**（2 个 editions），批注跨版本重定位成功、无法定位的进入待定位清单且原文/笔记完整，两端阅读进度按设备保留在 `byDevice` 且打开时本机优先。
- [ ] **不同正文指纹的手工同书链接（`ManualWorkLink`）同步**：macOS 与 Windows 各自导入正文指纹不同但书名+作者（或 ISBN）相同的两本书 → 确认前保持独立 → macOS 手工确认同书写入 `data/links/<deviceId>.json` → 同步到 Windows → 两端均合并为同一组件，跨章节重定位并按 `placedKey` 归并同选区批注且保留 `originAnchors`；placement-only 分片只落在 `homeBookId` 目录；撤销链接后两端恢复独立且批注不丢。
- [ ] **阅读时长统计按设备分桶求和与契约核验（对齐基座用例 22/29/31/34）**：同一天在 macOS 读 10 分钟、Windows 读 15 分钟 → 检查云端 `data/stats/<deviceId>.json` 字段为基座 `days`（无自造字段）、本机 `state/` 下不存在 `state/stats.json` → 双向同步后两端 `loadSeconds()` 均显示今日 25 分钟，继续阅读累加只增本机桶不翻倍；模拟同 `deviceId` 统计冲突副本 `__drv_` 按日取 `max` 不双计；在设置重置 `deviceId` 后旧桶保留只读继续计入 `totalByDate`，新阅读写入新桶正常累加。
- [ ] **不回写校验与防回环**：双端离线分别编辑同一本书的不同章节批注、同文本不同笔记、同笔记不同版本 → 同时联网同步 → 验证合并不修改本机 authored 分片（`DeviceBookShard` 只含本设备 authored revisions）、无覆盖丢失、无同步死循环。
- [ ] **大文件断点续传与 50 MB 分级下载**：导入 > 30 MB EPUB，上传至 ~50% 断网/杀进程 → 恢复后从断点续传且落地 SHA-256 一致；> 50 MB 书籍在另一端呈 `cloud_only`，离线点击给出清晰提示，联网点击立即优先下载并打开。
- [ ] **组件级本机移除、全局删除、关闭新成员/解链入口与恢复（对齐基座 `aa7c0ff` D12/D16/§7.2/§7.3）**：对已确认同书的多成员组件卡片，在 macOS 执行默认「从书架移除」→ 确认全部成员写 `hiddenOnThisDevice=true`、组件全部本机 edition 被删除且不会触发后台重新下载、Windows 书架与云端 EPUB 均不受影响；再执行「从所有设备删除书籍」→ 确认全部成员分片写入 `meta.deleted=true`、Windows 书架隐藏该卡片且批注分片未删；期间尝试向该已删组件添加版本/确认同书/撤销链接均被拒绝（`COMPONENT_DELETED_RESTORE_FIRST`），重新导入同 `fileHash`/同 `bookId`（含同 `chapterSetDigest` 派生）只提示恢复整个组件且取消不建新书；执行「恢复整个组件」→ 全部成员写更新 `deleted=false` 并清除 `observedDeletions` 后双端恢复卡片与原有批注。
- [ ] **远端 EPUB 30 天回收强因果收敛与在途恢复拦截（P2-1）**：模拟（或调短测试时钟）验证以下五类场景：① 组件仅部分成员有 `deleted=true` → 不回收；② 另一设备在删书后只继续写其他书进度/统计使 HLC 越过 `deletedHlc`（或本机墙钟偏快使 `lastSyncedAt` 晚于 `remoteDeletedAt`），但未拉取删书分片写出匹配 `deleteStampDigest` → 不回收；③ 长期离线/未知状态设备未确认 → 即使满 30 天也不回收；④ 恢复 stamp（`deleted=false`）已上传但在本地旧缓存尚未拉取时触发回收 → 回收前强制实时远端复检截获恢复分片并中止回收；⑤ 全部非停用已知设备均满足针对该组件的证据 A（精确 `deleteStampDigest`）或证据 B（直接全成员删书）且实时复检无恢复 stamp 且满 30 天后 → 仅将远端 EPUB 移入 Drive 回收站，批注/书签/进度/统计分片完好保留。
- [ ] **PDF 隔离**：本地导入 1 本 PDF → 同步后确认 Drive `TauriView/` 中无该 PDF 文件与分片，本机 PDF 阅读不受影响。
- [ ] **Drive 端误删防护**：在 Drive 网页版手动删除 `TauriView/data/` 或 `books/` 内某文件 → 客户端增量同步 → 本地书库与分片未被清空，出现 `cloud_file_missing` 提示并可一键修复上传。
- [ ] **撤权恢复与同步前备份回滚**：在 Google 安全页撤销授权 → 本地离线继续写批注 → 重新授权后离线批注无损上传；执行基座 `restoreBackup` 回滚 → 恢复到 `backups/sync-<ts>/` 且同步自动保持 `paused_manual`。
- [ ] **退出登录**：退出登录 → 本地书籍、分片、统计与批注完整保留，系统凭据库条目已清除。

### 6.4 主要风险与决策确认总表

#### 主要技术与产品风险
1. **Google OAuth 同意屏幕验证与 7 天测试期**：Testing 状态外部应用的 `refresh_token` 7 天过期；公开分发前需切至 Production（选 `drive.file` 避免 CASA 高门槛审计）。
2. **macOS ad-hoc 签名与 Keychain**：开发版 `"signingIdentity": "-"` 重编后 Keychain 可能重新弹窗授权；正式发布需配置 Developer ID 签名。
3. **用户手动往 Drive `TauriView/books/` 拖书**：受限于最小权限 `drive.file` scope，外部拖入文件对应用不可见，须在 `README.txt` 与设置页提示通过应用导入。
4. **基座阶段耦合**：Drive 同步依赖基座 `aa7c0ff` Schema v2 与冲突 UI（基座 P2-4 门禁）先行就绪；Phase 2 不得在基座冲突 UI 未落地前对含冲突分片开放兼容写路径。

#### 决策确认总表

| # | 议题 | 状态 | 最终方案 / 默认推荐 |
| --- | --- | --- | --- |
| 1 | **Drive 目录可见性与权限** | **已拍板** | 可见目录 `My Drive/TauriView/{books,data}` + 单一 `drive.file` scope |
| 2 | **OAuth Client 分发方式** | **已拍板** | 官方内置 Client + 设置高级区支持自填自定义 Client（Phase 1 实测纯 PKCE 可省略 `client_secret` 则省略） |
| 3 | **云端新书下载策略** | **已拍板** | ≤ 50 MB 自动后台下载、> 50 MB 按需点击下载（同组件已有本地 edition 时远端额外 edition 默认按需下载，设置可改） |
| 4 | **跨设备删书后远端 EPUB 处理** | **已拍板** | 组件级默认「移除」仅本机不传播；显式「从所有设备删除书籍」覆盖组件全部成员，满足 30 天宽限 + 全员删除 + 已知设备收敛条件后移入 Drive 回收站，批注/统计分片不删 |
| 5 | **阅读时长统计同步** | **已拍板** | 同步，严格复用基座 `aa7c0ff` 按设备分桶求和契约（`books/sync/stats/<deviceId>.json` ↔ `TauriView/data/stats/<deviceId>.json`，`DeviceStatsShard.days` + `mergeReadingStats` + `totalByDate`，禁用 `state/stats.json`） |
| 6 | **本地同步根目录位置**（接续基座 D1） | **已拍板** | 定稿采用 `appDataDir/books/` 作为本机书库与同步根（`state/`、`backups/`、`device.json` 与 `state/drive-sync/` 均在 `books/` 外），云端对应 `My Drive/TauriView/{books,data}` |
