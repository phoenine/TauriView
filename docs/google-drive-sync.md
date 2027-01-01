# Google Drive 书籍同步技术方案

> 状态：方案设计（基于 `main@3849b20` 双平台架构）  
> 适用范围：macOS / Windows 桌面端（Tauri 2），**仅同步 EPUB 书籍文件本体与阅读数据**（PDF 仅留扩展点，不参与同步；Apple Books 批注迁移为独立工具，不并入本方案）。

---

## 0. 目标、边界与设计原则

### 0.1 核心目标

1. **书与数据一体同步**：在 macOS 与 Windows 之间通过用户个人 Google Drive 双向同步 EPUB 文件本体，以及书架元数据、阅读进度、书签、高亮/笔记（可选附带阅读时长统计）。
2. **本地优先、离线可用**：本地书库（`$APPDATA/books/`）始终是阅读与写入的唯一主源；离线时完整可用，联网后自动增量拉取、合并并推送。
3. **无自建后端**：桌面端直连 Google OAuth 2.0 与 Google Drive API v3，不引入中心服务器。
4. **严格遵守双平台分层规范**：遵循 [architecture.md](architecture.md) 与 `tests/platform.test.cjs` 的静态依赖边界约束。

### 0.2 与「跨设备数据合并基座」的职责边界

本方案假设同仓库的「跨设备数据合并基座」独立提供**跨设备书籍身份**与**数据语义合并**能力；Google Drive 同步层不另起一套合并或冲突规则，两者的分工如下：

| 层次 | 职责归属 | 明确不做的事 |
| --- | --- | --- |
| **跨设备数据合并基座** | 文件 SHA-256 书籍主键（`contentHash`）、章节正文指纹、Highlight 定位上下文（原文 + 前后文）、`deviceId` / 修改版本 / 删除墓碑、合并规则（不同章节自动合并、同文本不同笔记保留两份、同笔记两端修改保留两版本、删除 vs 修改保留修改并提示、跨版本重定位及待定位清单）、v1→v2 数据迁移与迁移前备份 | 不碰网络、OAuth、Drive API、文件传输调度 |
| **Google Drive 同步层（本方案）** | OAuth 2.0 授权与凭据安全存储、Drive 目录布局与文件映射、增量变更拉取（`changes.list`）、本地脏队列（Outbox）与防抖调度、EPUB 分块断点续传与校验、多设备分区文件隔离写入、驱动基座合并并写回本地、同步状态/错误恢复、同步前本地备份与回滚 | 不自行定义批注/书签/进度的冲突裁决语义；不把本机绝对路径（`filePath` / `sourcePath`）当作身份或上传到云端 |

**与 PDF 及 Apple Books 的边界**：
- 所有同步采集、上传、下载队列均强制过滤 `book.kind === "epub"`；PDF 记录保留在本机 `library.json` 中，不写入远端书架快照，不上传文件本体。数据结构中保留 `kind` 字段作为后续扩展点。
- Apple Books 已有批注迁移属于一次性本地导入工具，导入结果落入合并基座 v2 数据后自然可被同步，不在同步层中做特殊适配。

---

## 1. 现状评估

经核对 `main@3849b20` 全仓源码（`src/`、`src-tauri/src/`、`Cargo.toml`、`package.json`、`tauri.conf.json`），**当前仓库不存在任何 Google Drive、OAuth、系统凭据库或云同步代码**。

### 1.1 可直接复用的现有能力

| 模块 / 文件 | 现状能力 | 对同步的支撑价值 |
| --- | --- | --- |
| `src/shared/storage.ts` | 全应用唯一持久化入口；Tauri 端已实现按文件名串行 + `.tmp -> rename` 原子写盘（`writeJsonAtomic`、`writeLibraryFile`）与关窗 `flushStorage()` | 新增同步写入来源标记（`origin`）与局部变更钩子的成本极低，无需修改上层阅读/批注 UI |
| `src/shared/main.ts` | 书架已维护 `fileOk: Map<string, boolean>`（`refreshAvailability()`）与「下载」筛选；`boot()` 统一串联初始化和 `onBeforeClose` | 天然承接「云端已同步书目但本机尚未下载 EPUB 本体」的 `cloud_only` 状态与关窗收尾 |
| `src-tauri/src/shared/ai.rs` | 已使用 `reqwest::Client` 复用连接池、异步任务取消表、`tauri::ipc::Channel` 实时流式推送与严格 URL 校验 | Drive HTTP 客户端与上传/下载进度通道可直接沿用同一工程范式 |
| `src-tauri/src/shared/library.rs` | 已具备 `validate_book_id()` 防路径穿越、`spawn_blocking` 后台文件 IO、规范书库目录 `$APPDATA/books/` | EPUB 流式哈希、临时文件校验与原子落盘可复用相同安全边界 |
| `src-tauri/capabilities/default.json` | 前端 FS 权限已严格收紧至 `$APPDATA/**` | 同步状态、Outbox、备份文件放在 `$APPDATA/` 子目录内即可安全访问，无需放宽权限 |
| `tests/platform.test.cjs` | 自动校验三层依赖方向：`src/shared` 禁止平台/UA 嗅探，`src-tauri/src/shared` 禁止 `#[cfg(...windows|target_os)]` 及引用平台模块 | 为同步模块的跨平台边界提供自动化回归守护 |

### 1.2 现状缺口与必须改造点

1. **身份与私有字段耦合（共享 TS/Rust 层，配合基座改造）**：
   - `BookMeta.id` 当前为随机 UUID（`crypto.randomUUID()`），`library.rs` 导入查重依赖逐字节对比而非持久化 SHA-256。
   - `BookMeta` 混存了**本机私有字段**（`filePath`、`sourcePath`、`pagination`、`pageMap`）与**跨设备业务字段**（`title`、`author`、`fav`、`folder`、`titleEdited`、`originalTitle`、`tocMap`）。同步层导出远端快照时必须剥离本机私有字段，仅同步业务字段与基座 v2 字段。
2. **变更追踪与防回环缺失（`src/shared/storage.ts`）**：
   - 当前 `upsertBook` / `removeBook` / `setProgress` / `saveAnnotations` / `saveBookmarks` / `saveReadingStats` 无变更订阅和写入来源区分，需要补齐轻量的 `origin: "user" | "sync"` 标记与 Outbox 触发点。
3. **无外部系统浏览器拉起与本地 Loopback 回调能力（Rust 共享层 + 平台层）**：
   - Google OAuth 禁止嵌入式 WebView 登录（返回 `disallowed_useragent`），必须打开系统默认浏览器并通过本地 `127.0.0.1` 临时端口接收回调。
4. **无系统安全凭据存储（Rust 平台层）**：
   - 现有 `src/shared/ai/config.ts` 将 API Key 存在 `localStorage`，不适用于权限敏感的 Google OAuth `refresh_token`。必须引入 macOS Keychain 与 Windows Credential Manager 存储。
5. **Rust HTTP 能力需补齐流式传输（`src-tauri/Cargo.toml`）**：
   - 当前 `reqwest = { version = "0.13", features = ["json"] }` 未开启 `stream`，无法以恒定低内存进行几十～几百 MB EPUB 的分块上传与断点下载。

### 1.3 网络 / 依赖引入评估（体积、跨平台、可维护性）

经核查 `src-tauri/Cargo.lock`，以下基础 crate **已存在于当前依赖树中**：
`reqwest 0.13.5`、`rustls 0.23.46`、`tokio 1.54.1`、`sha2 0.10.9`、`base64 0.23.1`、`rand 0.10.3`、`url 2.5.8`、`security-framework 3.7.0`、`windows-sys 0.59.0 / 0.61.2`。

| 能力需求 | 推荐方案 | 备选方案 | 体积与维护评估 |
| --- | --- | --- | --- |
| HTTP 客户端与流式大文件 | 在现有 `reqwest 0.13` 增加 `stream` feature；`multipart/related` 上传手动拼装（~25 行） | 引入 `google-drive3` / `yup-oauth2` 全家桶 | **推荐方案增量极小**（零新 HTTP/TLS 栈）；`google-drive3` 绑定旧版 hyper/yup-oauth2，代码生成体积大且难控断点续传与单飞刷新 |
| 异步 IO / Loopback 监听 / 定时取消 | 将已在 `Cargo.lock` 中的 `tokio` 提升为直接依赖（仅开 `net`, `io-util`, `fs`, `time`, `sync`） | 引入 `axum` / `tiny_http` 做回调服务 | **近乎零体积增量**；一次性回调只需解析 HTTP/1.1 请求行（~60 行），无额外 Web 框架依赖 |
| PKCE / SHA-256 / URL 编解码 | 将已在 `Cargo.lock` 中的 `sha2`、`base64`、`rand`、`url` 提升为直接依赖 | 手写或前端 WebCrypto 计算 | **近乎零体积增量**；Rust 流式计算大 EPUB SHA-256 避免把百兆文件读入 WebView 内存 |
| 系统安全凭据库（Keychain / CredMan） | 在 Rust **平台层**封装 `SecretStore` trait，底层使用 `keyring` v3（macOS 启用 `apple-native`，Windows 启用 `windows-native`） | 备选 A：在 `macos/` 用 `security-framework`、`windows/` 用 `windows-sys` (`Win32_Security_Credentials`) 手写 FFI；备选 B：在 `shared/` 直接依赖 `keyring` | `keyring` v3 复用已有 `security-framework` / `windows-sys`，二进制增量 < 50 KB，免手写 unsafe FFI；**把具体调用放在平台层并通过 trait 注入 `shared/`**，既遵守 `tests/platform.test.cjs` 规则又便于单测注入 `MemorySecretStore` |
| 打开系统浏览器 | 在 Rust **平台层**实现受白名单限制的 `open_auth_url`（macOS 调 `open`，Windows 调 `windows-sys` `ShellExecuteW`） | 引入 `tauri-plugin-opener` | **零新插件/前端权限**，且强限制只能打开 `https://accounts.google.com/o/oauth2/v2/auth`，攻击面最小；若未来应用有更多外链需求可再切换至 `tauri-plugin-opener` |

> **关键约束**：`src-tauri/tauri.conf.json` 的 release profile 已开启 `lto = true`、`opt-level = "s"`、`strip = true`。采用上述最小依赖组合，预计双端安装包净增体积可控制在 **300 KB 以内**。

---

## 2. Google Drive 接入方式与安全设计

### 2.1 桌面端 OAuth 2.0 方案（RFC 8252 Loopback + PKCE）

桌面端采用 **Installed App + Loopback IP 重定向 + PKCE (S256)**，全程由 Rust 共享层编排、平台层拉起系统默认浏览器：

```mermaid
sequenceDiagram
    participant UI as 前端 TS (设置页)
    participant Rust as Rust shared/sync/oauth
    participant Plat as Rust 平台层 (Browser/SecretStore)
    participant Browser as 系统默认浏览器
    participant Google as Google OAuth / Drive API

    UI->>Rust: invoke("sync_auth_start")
    Rust->>Rust: 生成 PKCE verifier/challenge + state
    Rust->>Rust: 绑定 127.0.0.1:0 (随机空闲端口)
    Rust->>Plat: open_auth_url(https://accounts.google.com/o/oauth2/v2/auth?...)
    Plat->>Browser: 打开授权页
    Browser->>Google: 用户选择 Google 账号并授权 drive.file
    Google-->>Browser: 302 http://127.0.0.1:<port>/oauth/callback?code=...&state=...
    Browser->>Rust: GET /oauth/callback?code=...&state=...
    Rust->>Rust: 校验 state，关闭监听器，返回「可关闭标签页」HTML
    Rust->>Google: POST https://oauth2.googleapis.com/token (code + code_verifier + client_id/secret)
    Google-->>Rust: access_token + refresh_token + expires_in
    Rust->>Google: GET /drive/v3/about?fields=user(displayName,emailAddress,permissionId),storageQuota
    Google-->>Rust: 账号信息与配额
    Rust->>Plat: SecretStore.set(accountKey, refresh_token)
    Rust-->>UI: 返回脱敏 AuthStatus (不含任何 token)
```

关键参数与防护细节：
- **监听地址**：绑定 `127.0.0.1:0`（不监听 `0.0.0.0`，防止局域网其他主机访问）；Google Desktop OAuth Client 原生支持 `127.0.0.1` 的任意临时端口，无端口冲突风险。
- **PKCE 与防 CSRF**：`code_verifier` 使用 32 字节密码学随机数（`rand::rngs::OsRng`）做 Base64URL（无 padding）；`code_challenge_method=S256`；校验回调 `state` 严格匹配，且校验请求路径与 HTTP 方法（仅接受 `GET /oauth/callback`）。
- **离线刷新授权**：首次绑定传入 `access_type=offline&prompt=consent%20select_account`，确保必获 `refresh_token` 且允许用户明确选择账号。
- **超时与取消**：回调监听默认 180 秒超时；前端可调用 `sync_auth_cancel` 立即中止监听，防止残留端口。
- **最小权限拿账号信息**：直接调用 `GET /drive/v3/about?fields=user(displayName,emailAddress,permissionId),storageQuota` 获取邮箱、昵称、稳定账号 ID（`permissionId`）及云盘空间，**无需额外申请 `openid email profile` scope**。

### 2.2 关于桌面端 `client_secret` 的取舍

按 RFC 8252，开源/桌面原生应用属于公共客户端（Public Client），二进制中无法真正保密静态密钥。**但 Google OAuth 的 Desktop App 类型目前在 `oauth2.googleapis.com/token` 端点仍要求携带该客户端对应的 `client_secret`**（Google 官方文档明确说明此场景下 `client_secret` 不视为机密，仅配合 PKCE 标识应用）。

| 方案 | 做法 | 优点 | 缺点 / 风险 | 建议 |
| --- | --- | --- | --- | --- |
| **A. 编译期注入 + BYO 自定义（推荐）** | 开源仓库不提交真实密钥；官方发布流水线通过环境变量注入发布版 Desktop OAuth Client；同时在设置高级区提供「自定义 OAuth Client」入口供自编译或个人私有部署使用 | 零服务端运维、纯本地优先、开源仓库干净、自编译用户不受官方配额或审核进度阻塞 | 需完成 Google Cloud OAuth 同意屏幕发布审核（否则 Testing 模式下 `refresh_token` 7 天失效） | **采用** |
| **B. 自建 Token Exchange Proxy** | 客户端把 `code + code_verifier` 发给自建后端，由后端拼接 `client_secret` 转发给 Google | `client_secret` 不进入安装包 | 引入中心服务器与可用性单点、违背 TauriView 本地优先理念、增加用户隐私疑虑 | 不采用 |
| **C. 无 `client_secret` 纯 PKCE** | 仅传 `client_id + code_verifier` | 无任何 secret 字段 | Google Desktop OAuth 端点当前仍会返回 `invalid_client (client_secret is missing)`，无法直接跑通 | 不可行（若 Google 未来放开可无缝移除） |

> **运营注意点**：Google Cloud OAuth 同意屏幕处于 **Testing（测试）** 状态时，颁发的 `refresh_token` 会在 **7 天后强制过期**。公开分发前必须将应用切至 **Production（生产）**（选用 `drive.file` 属于非受限/低审查级别，验证流程可控）。

### 2.3 Scope 选择：`drive.file` vs `drive.appdata`

| 维度 | `https://www.googleapis.com/auth/drive.file`（推荐） | `https://www.googleapis.com/auth/drive.appdata` | 组合（`drive.file` + `drive.appdata`） |
| --- | --- | --- | --- |
| **权限边界** | 最小权限（Non-sensitive）：仅可访问本应用创建或经用户明确打开的文件/文件夹，看不到网盘其他任何文件 | 最小权限（Non-sensitive）：仅访问隐藏的 `appDataFolder`，完全隔离用户网盘 | 需同时请求两个 scope |
| **用户可见性** | 用户在 Google Drive 网页/客户端中能直接看到 `TauriView/` 文件夹和里面的 `.epub` 书籍，方便自行备份或在其他设备取书 | 完全不可见（仅在 Drive「设置 → 管理应用」里看到占用空间和「删除应用数据」按钮） | 书籍可见、阅读数据隐藏 |
| **防误操作** | 中：用户可能误删/误改 `TauriView/data/`（需同步层做防误删保护，见 §4.6） | 高：用户不会误碰单个文件（但可能一次性误点「清除全部应用数据」） | 对阅读数据防误改最好 |
| **`changes.list` 复杂度** | **单 space（`drive`）**，一套 `pageToken` 统一跟踪 EPUB 与阅读数据变更 | 单 space（`appDataFolder`），但书不可见 | **双 space**，必须维护两套 `pageToken` 与两套增量游标，恢复逻辑复杂度翻倍 |
| **审核门槛** | 非受限 scope（无需 CASA 安全审计） | 非受限 scope（无需 CASA 安全审计） | 两个非受限 scope |

**推荐决策**：**默认采用单一 `drive.file` scope**。理由：
1. 本需求明确要求「连 EPUB 书籍文件一起同步」，用户对自己的电子书文件有明确的可见、可导出、可脱离应用取回的预期；
2. 相比组合模式，单 space 只需一套 `changes.list` 游标与一套目录结构，实现与故障恢复显著更简单；
3. 对用户误改/误删 `data/` 的风险，可通过「按设备分区 + 只读提醒 + Drive 端删除绝不等同于应用内删书墓碑」完整兜底。

*（备选：若用户更看重「数据目录完全不可见以防手误」且不介意看不到 EPUB，可切为纯 `drive.appdata`；待拍板清单 §6.4 已单列。）*

### 2.4 令牌存储、刷新、撤销与多账号预留

1. **分级存储**：
   - `access_token`（有效期约 3600 秒）：**仅驻留 Rust 进程内存**，永不落盘、永不传给前端 WebView。
   - `refresh_token`（及用户可选填的自定义 `client_secret`）：存入操作系统安全凭据库：
     - **macOS**：Keychain（`service = "com.tauriview.reader.gdrive"`，`account = "account:<permissionId>"`）。
     - **Windows**：Windows Credential Manager（`TargetName = "com.tauriview.reader.gdrive:account:<permissionId>"`）。
     - **Windows CredMan 大小约束**：Windows `CredentialBlob` 单条上限约 **2560 字节**；因此凭据库**只存精简 JSON**（`{"refreshToken":"...","clientSecret":"..."}`，约 150～400 字节），绝不存入书架、映射表等非敏感大对象。
   - **macOS ad-hoc 签名注意点**：当前 `src-tauri/tauri.macos.conf.json` 配置 `"signingIdentity": "-"`。ad-hoc 签名每次重新构建都会改变二进制 CDHash，macOS Keychain 可能在开发版重编后弹出授权询问框或返回 `errSecAuthFailed`。实现时必须优雅捕获该错误并引导重新授权，发布版签名（Developer ID）后即无此现象；单元测试统一注入内存 `MemorySecretStore`。
2. **单飞刷新（Single-Flight Refresh）**：
   - Rust 侧使用 `tokio::sync::Mutex` 保护令牌刷新流程：当 `access_token` 距过期不足 300 秒，或某请求返回 HTTP `401` 时，仅允许一个协程发起 `grant_type=refresh_token` 请求，其余并发请求等待同一结果，避免并发风暴与无效刷新。
   - 若 Google 返回新的 `refresh_token`（轮换场景），原子覆盖更新凭据库。
   - 若返回 `invalid_grant`（授权被撤销、修改密码或 7 天测试期到期）：清除凭据库中失效令牌、置状态为 `auth_expired`、停止后台自动同步，**保留本地所有书籍与 Outbox**；重新登录后自动对账续传。
3. **退出登录与撤销**：
   - 调用 `POST https://oauth2.googleapis.com/revoke`（携带 `token=<refresh_token>`；若离线或网络失败记录告警但不阻塞本地登出）。
   - 删除凭据库条目、清空内存 `access_token`、重置本地 `sync-state.json` 的账号绑定与远端游标。
   - **绝不删除本地书架、EPUB 文件、批注或统计**，应用无缝回到纯离线模式。
4. **多账号预留**：
   - 凭据键使用 `account:<permissionId>`，非敏感配置保存 `activeAccountId` 及账号元数据表（`accounts: Record<accountId, AccountProfile>`）；当前 UI 仅暴露单账号连接，但底层切换账号时天然隔离 `rootFolderId` 与 `pageToken`，避免跨账号游标串台。

### 2.5 安全与隐私边界

- **令牌零前端暴露**：前端仅通过 IPC 获取脱敏的 `AuthStatus`（`connected`, `accountId`, `email`, `displayName`, `quotaUsed`, `quotaLimit`），WebView 即使发生 XSS 也无法窃取 Google 令牌。
- **日志严格脱敏**：Rust 与 TS 日志禁止打印 `Authorization` 头、`code`、`code_verifier`、`refresh_token`、`access_token`、书籍正文或笔记原文；仅允许记录 `bookHash` 前 12 位、`driveFileId`、HTTP 状态码与脱敏错误码。
- **网络与重定向防护**：所有 Google 请求强制 `https://`，复用 `rustls` TLS 校验；禁止自动跨域名跟随重定向时透传 `Authorization` 头（`reqwest::redirect::Policy::none()`，仅在显式校验的 Google 域名内按需处理）。
- **云端数据可见性告知**：EPUB 与 JSON 以用户账号私有文件形式存储在 Google Drive（享有传输 TLS 与 Google 静态加密，但**非端到端零知识加密**），设置页需明确提示。若未来需要端到端加密，可在传输层增加对称加密包装（代价是 Drive 端无法直接阅读明文 EPUB）。

---

## 3. Google Drive 目录与文件布局

### 3.1 核心设计决策：为什么采用「EPUB 内容寻址 + 阅读数据按设备分区」？

Google Drive API v3 **不提供强一致的通用乐观锁（`If-Match` / CAS）来拦截并发媒体覆盖写**。如果 macOS 和 Windows 同时把阅读数据写进同一个 `library.json` 或 `<bookHash>.annotations.json`，两端离线后几乎同时上线时，极易发生「A 读 → B 读 → A 写 → B 写覆盖 A」的静默丢数据竞态。

因此，本方案对两类数据采用差异化布局：
1. **EPUB 本体：内容不可变对象（Content-Addressed）** — 以完整文件 SHA-256（`bookHash`）作为唯一身份，写一次永不原地修改，重复上传按 `appProperties.tv_hash` 去重。
2. **阅读数据：按设备分区写入（Per-Device Partitioned Snapshot）** — **每台设备永远只写自己的 `<deviceId>.json`，绝不覆盖其他设备的 JSON 文件**；读时拉取所有其他设备的快照，交由合并基座做确定性合并，再把合并结果写回本设备的快照。

方案对比：

| 方案 | 并发写覆盖风险 | 文件数量 | 增量效率 | 结论 |
| --- | --- | --- | --- | --- |
| **A. 按设备分区扁平文件（推荐）** | **零覆盖风险**（不同设备写不同 `fileId`） | 约 `N_epub + D × (2 + N_annotated_books)`（个人 2～4 台设备，规模极小） | 单书修改仅传 1 个几 KB 文件 | **采用** |
| **B. 全库单文件 `library-sync.json`** | 高（两端同时更新必然竞态） | 1 + `N_epub` | 差（改 1 条高亮要传全库） | 不采用 |
| **C. 按书单文件 `<bookHash>.json`** | 中（无强 CAS，同时上线仍有覆盖窗口，只能事后靠 Revisions 补救） | `N_epub + N_books + 1` | 好 | 备选（并发安全弱于 A） |

### 3.2 目录树与命名规范

为了减少 Drive 子目录创建开销（避免为 1000 本书建 1000 个文件夹），整个云端目录**固定只有 5 个目录节点**，所有数据文件拍平存放并通过 `appProperties` 机器索引：

```text
My Drive/
└── TauriView/                                      # appProperties: { tv_root: "tauriview-v2" }
    ├── README.txt                                  # 只读提示：由 TauriView 同步管理，请勿修改 data/ 内文件
    ├── books/                                      # appProperties: { tv_dir: "books" }
    │   └── 三体__a3f91c08d4e2.epub                  # 可读名 + hash前12位；主键是 appProperties.tv_hash
    └── data/                                       # appProperties: { tv_dir: "data" }
        ├── devices/                                # appProperties: { tv_dir: "devices" }
        │   └── <deviceId>.json                     # 设备信息、平台、应用版本、最后活跃时间
        ├── shelf/                                  # appProperties: { tv_dir: "shelf" }
        │   └── <deviceId>.json                     # 该设备的书架元数据、进度、删书墓碑、每日阅读时长
        └── books/                                  # appProperties: { tv_dir: "book_data" }
            └── <bookHash>.<deviceId>.json          # 该设备对单本书的高亮/笔记/书签/墓碑（基座 v2 结构）
```

> **重要设计细节**：
> 1. **文件名人类可读，机器只认 `appProperties`**：
>    - EPUB 文件命名为 `<清洗后的安全书名，截断至 48 字符>__<bookHash 前 12 位>.epub`（过滤 Windows/macOS 禁用字符 `<>:"/\|?*` 及控制字符），用户在 Google Drive 网页里一眼能认出并直接下载阅读。
>    - 即使重名或用户在 Drive 网页里重命名了该文件，同步层始终依据 `appProperties.tv_hash`（64 位完整 SHA-256）和 `driveFileId` 识别，**不受文件名改动影响**。
> 2. **为什么不单独上传封面 `.cover` 文件？**
>    - 封面可直接从 EPUB 文件内本地抽取（已有 `extractEpubCover` 与 `backfillCovers`），无需在 Drive 产生冗余二进制文件；书下载落盘后本地自动抽取并缓存封面。
> 3. **`appProperties` 字段预算控制**：
>    - Google Drive API v3 限制 `appProperties` 每条 `key.len + value.len <= 124` 字节（UTF-8）。
>    - `tv_hash`（7 + 64 = 71 字节）、`tv_type`（最大 ~20 字节）、`tv_device`（9 + 36 = 45 字节）、`tv_schema`（11 字节），全部安全在限额内。

### 3.3 文件 Schema 概要

#### 1) `data/devices/<deviceId>.json`
`appProperties`: `{ tv_type: "device", tv_device: "<deviceId>", tv_schema: "2" }`
```json
{
  "schemaVersion": 2,
  "deviceId": "dev_01J...",
  "deviceName": "MacBook Pro",
  "os": "macos",
  "appVersion": "0.2.0",
  "lastActiveAt": 1767262000000
}
```

#### 2) `data/shelf/<deviceId>.json`
`appProperties`: `{ tv_type: "shelf", tv_device: "<deviceId>", tv_schema: "2" }`
```json
{
  "schemaVersion": 2,
  "deviceId": "dev_01J...",
  "rev": 42,
  "updatedAt": 1767262000000,
  "books": {
    "<64-char-sha256>": {
      "bookHash": "<64-char-sha256>",
      "kind": "epub",
      "title": "三体",
      "author": "刘慈欣",
      "size": 1248576,
      "addedAt": 1767000000000,
      "fav": true,
      "folder": "科幻",
      "titleEdited": false,
      "originalTitle": "三体",
      "updatedAt": 1767261900000,
      "updatedBy": "dev_01J...",
      "deletedAt": null,
      "deletedBy": null
    }
  },
  "progress": {
    "<64-char-sha256>": {
      "loc": "epubcfi(/6/14!/4/2/1:0)",
      "percent": 0.4285,
      "at": 1767261950000,
      "updatedBy": "dev_01J..."
    }
  },
  "readingSeconds": {
    "2027-01-01": 1860
  }
}
```
> **说明**：
> - `books` 中**严禁包含** `filePath`、`sourcePath`、`pagination`、`pageMap` 等本机相关字段。
> - `readingSeconds` 按设备隔离记录该设备当日阅读秒数，多端合并时可按日期对各设备求和（解决传统按天取 `max` 丢失同一天双端阅读时长的问题）。

#### 3) `data/books/<bookHash>.<deviceId>.json`
`appProperties`: `{ tv_type: "book_data", tv_hash: "<bookHash>", tv_device: "<deviceId>", tv_schema: "2" }`
```json
{
  "schemaVersion": 2,
  "bookHash": "<64-char-sha256>",
  "deviceId": "dev_01J...",
  "rev": 17,
  "updatedAt": 1767261980000,
  "contentSha256": "<canonical-payload-hash>",
  "payload": {
    "//": "由跨设备数据合并基座定义与解析的 v2 书籍阅读数据：章节指纹、highlights(含上下文与rev)、bookmarks、tombstones"
  }
}
```
同步层把 `payload` 作为不透明（或按契约透传的）基座 v2 文档交给基座合并函数，彻底解耦同步协议与批注语义演进。

### 3.4 Google Drive API v3 能力调用清单

| 能力 | API 端点与关键参数 | 在本方案中的用途 |
| --- | --- | --- |
| 账号与配额 | `GET /drive/v3/about?fields=user(displayName,emailAddress,permissionId),storageQuota` | 绑定后获取账号 ID、展示邮箱、上传前检查云盘剩余配额 |
| 目录/清单发现 | `GET /drive/v3/files`（`q` 按 `appProperties` 与 `trashed=false` 过滤，`pageSize=1000`，`fields=nextPageToken,files(id,name,mimeType,size,sha256Checksum,md5Checksum,modifiedTime,headRevisionId,trashed,parents,appProperties)`） | 查找 `TauriView/` 根目录、首次全量索引、去重校验 |
| 创建目录 | `POST /drive/v3/files`（`mimeType: "application/vnd.google-apps.folder"` + `appProperties`） | 初始化 5 个固定目录节点 |
| 小 JSON 上传/更新 | `POST /upload/drive/v3/files?uploadType=multipart` / `PATCH /upload/drive/v3/files/{id}?uploadType=media` | 上传与更新 `devices/`、`shelf/`、`books/<hash>.<dev>.json` |
| 大 EPUB 断点上传 | `POST /upload/drive/v3/files?uploadType=resumable`（4 MiB = 256 KiB×16 分块 `PUT` + `Content-Range`，断点探针 `bytes */total`） | 上传 EPUB 文件本体，支持断网/重启续传，完成后直接校验响应里的 `sha256Checksum` |
| EPUB 流式下载 | `GET /drive/v3/files/{id}?alt=media`（带 `Range: bytes=<offset>-`） | 流式下载缺失 EPUB 到 `.part` 文件并支持断点续传 |
| 增量变更基线 | `GET /drive/v3/changes/startPageToken` | 首次全量扫描**之前**获取基线游标，避免扫描窗口漏变更 |
| 增量变更拉取 | `GET /drive/v3/changes?pageToken=...&includeRemoved=true&restrictToMyDrive=true&fields=nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,size,sha256Checksum,md5Checksum,headRevisionId,trashed,appProperties))` | 增量同步拉取其他设备更新与 EPUB 新增 |
| 回收站/删除 | `PATCH /drive/v3/files/{id}` (`{"trashed": true}`) / `DELETE /drive/v3/files/{id}` | 清理并发重复上传的冗余副本、清理过期停用设备分区、删书宽限期后移入回收站 |
| 历史版本（兜底） | Drive 自动维护的文件 Revisions（30 天 / 100 版） | 极端异常场景下的人工恢复兜底，不作为常规同步主路径 |
| Shared Drives | **不涉及**（固定 `supportsAllDrives=false`、`includeItemsFromAllDrives=false`、`restrictToMyDrive=true`） | 仅同步个人 My Drive，降低权限与路径复杂度 |

---

## 4. 同步算法与异常恢复

### 4.1 首次全量初始化（Bootstrap）

```mermaid
flowchart TD
    A[用户完成 OAuth 授权] --> B{基座是否已升级至 v2?}
    B -- 否 --> B1[触发基座 v1→v2 迁移与迁移前备份]
    B1 --> C
    B -- 是 --> C[创建同步前本地 JSON 备份]
    C --> D[查找或创建 TauriView/ 及 4 个固定子目录]
    D --> E[先调用 changes.getStartPageToken 记录 baselineToken]
    E --> F[全量 files.list 扫描 books/ 与 data/*]
    F --> G[建立 remoteEpubIndex 与其他设备分区索引]
    G --> H[拉取其他设备 shelf 与 book_data JSON]
    H --> I[调用基座合并引擎：合并书架/进度/批注/书签/墓碑]
    I --> J[原子写回本地 storage origin=sync]
    J --> K[本地新 EPUB 入上传队列；远端缺失 EPUB 按策略入下载队列]
    K --> L[上传本设备 shelf/device 及变更 book_data JSON]
    L --> M[原子提交 sync-state.json：pageToken=baselineToken]
```

**关键防竞态细节**：
1. **先取 `startPageToken`，再做全量 `files.list`**：如果全量扫描期间另一台设备刚好上传了新文件，即使本次 `files.list` 漏掉，下一次用 `baselineToken` 调 `changes.list` 也一定会补捞回来。
2. **并发建根目录去重**：如果两台全新设备在同一秒首次连接，可能同时建出两个 `TauriView/` 目录。初始化时按 `appProperties has { key='tv_root' and value='tauriview-v2' }` 查出所有匹配目录，固定以 `createdTime` 最早者（同时间按 `id` 字典序）为唯一规范根目录，将晚建的空目录移入回收站。

### 4.2 后续增量同步（双通道 + 严格有序阶段）

每次增量同步周期在全局单飞同步锁（同一时刻最多运行 1 个 cycle；期间到来的新触发合并为 1 次 pending follow-up）保护下，严格按 5 阶段执行：

1. **Pull（拉取远端增量）**：
   - 使用 `sync-state.json` 中的 `pageToken` 循环调用 `changes.list` 直到获得 `newStartPageToken`。
   - 过滤变更项：
     - 忽略 `appProperties.tv_device === myDeviceId` 且 `headRevisionId` 匹配本地已上传记录的条目（防回环）。
     - `tv_type === "epub"`：更新本地 `remoteEpubIndex[bookHash]`；若某本书为新增且本地无文件，加入待下载评估。
     - `tv_type === "shelf"` 或 `"book_data"`：对比 `headRevisionId` / `md5Checksum`，仅下载实际变化的他设备 JSON。
   - 若 `changes.list` 报错游标失效（HTTP 410 / `invalidPageToken`），自动降级执行一次轻量全量索引重建（仅下载 `headRevisionId` 变动的文件）。
2. **Merge（调用合并基座）**：
   - 对发生变化的书架数据，以及发生远端变更的每本 `bookHash`，读取本地最新数据与所有相关设备的远端快照（本地保留他设备最新快照缓存 `$APPDATA/books/.sync-cache/`，避免每次合并重复下载未变更设备的文件），调用 `SyncFoundationAdapter.mergeShelf()` / `mergeBookData()`。
   - 若单次合并影响较大（如 ≥ 5 本书或触发书籍删除墓碑），合并落盘前自动触发一次本地 JSON 备份。
3. **Commit Local（原子写回本地）**：
   - 以 `origin: "sync"` 将合并结果原子写回 `storage.ts`（走现有 `.tmp -> rename` 原子写入与 `flushStorage()` 队列）。
   - 如果当前阅读器正打开着被合并更新的书籍，派发轻量事件刷新内存中的高亮/书签列表（不强制打断用户当前正在阅读的页码，若远端进度显著更新则按策略提示「其他设备已读到 XX%，是否跳转」）。
   - 汇总基座产出的冲突/待定位通知到 `SyncNotice` 列表。
4. **Push（推送本设备变更）**：
   - 读取本地 `Outbox`（用户本地修改产生的脏标记）以及合并后产生的新状态：
     - 计算本设备待上传 JSON 的规范 SHA-256；若与上次已上传的 `lastUploadedContentHash` 相同则**跳过上传**。
     - 若不同，则 `PATCH`（已有 `driveFileId`）或 `POST multipart`（首次）写入**仅属于本设备**的 `<myDeviceId>.json`，记录返回的新 `headRevisionId`。
   - 异步驱动 EPUB 上传/下载传输队列（大文件传输与轻量 JSON 同步解耦，避免一本 150 MB 漫画 EPUB 阻塞另一本书的批注秒级同步！）。
5. **Ack（提交游标与清理 Outbox）**：
   - 仅在 Pull + Merge + Commit + 本轮 JSON Push 全部成功后，原子更新 `sync-state.json` 的 `pageToken = newStartPageToken`，并清除本轮已覆盖的 Outbox 条目（注意：只清除版本号 `<= pushedSnapshotVersion` 的脏标记，若同步过程中用户又做了新批注，版本号更高，不会被误清！）。

**幂等性证明**：
- 崩溃在 Step 1～2：`pageToken` 与本地数据未变，下次重跑结果完全一致。
- 崩溃在 Step 3 后、Step 4 前：本地已是合并结果，`pageToken` 未前进，下次重拉同批远端数据做幂等合并，随后正常 Push。
- 崩溃在 Step 4 后、Step 5 前：本设备分区文件已覆盖最新态，下次重复 Push 是幂等覆写，重复 Pull 会因 `tv_device == myDeviceId` 被过滤。

### 4.3 EPUB 文件本体上传与下载流程

#### 上传流程（本地 → Drive）
1. 触发条件：本地导入新 EPUB（`kind === "epub"`）或初始化发现本地有而 `remoteEpubIndex` 中无该 `bookHash`。
2. **上传前校验**：
   - Rust 流式计算本地文件 SHA-256，确认与元数据 `bookHash` 一致；若不一致则中止上传并标记本地文件损坏。
   - 查询 Drive（或查本地缓存 + 必要时按 `appProperties has { key='tv_hash' and value='<bookHash>' }` 精确查询一次），若远端已存在同 `bookHash` 且 `size` / `sha256Checksum` 匹配，直接复用该 `driveFileId`，**零流量秒传**。
   - 检查 `about.storageQuota`，剩余空间不足则报 `quota_exceeded` 并暂停上传队列。
3. **Resumable Upload（断点续传）**：
   - 发起 `POST /upload/drive/v3/files?uploadType=resumable`，附 `X-Upload-Content-Type: application/epub+zip` 与 `X-Upload-Content-Length`。
   - 将 `{ bookHash, sessionUri, totalBytes, uploadedBytes, createdAt }` 持久化进 `sync-state.json`。
   - 按 **4 MiB**（`4 * 1024 * 1024`，严格满足 Drive 要求为 256 KiB 整数倍）流式从磁盘分块读取并 `PUT`；每完成一块更新进度通道与持久化偏移量。
   - 中断恢复：重启/重连后若 `sessionUri` 未过期（7 天内），先发 `PUT Content-Range: bytes */<totalBytes>` 查询已接收字节数（`308` + `Range: bytes=0-N`），从 `N + 1` 续传；若返回 `404`/`410` 则重新建会话。
4. **上传后校验与去重**：
   - 最终返回 `200/201` 响应体含 Drive 服务端计算的 `sha256Checksum`；必须断言 `remote.sha256Checksum === bookHash`。
   - 若两端几乎同时上传同一本新书导致 Drive 出现两个同 `tv_hash` 文件：后续 `changes.list` 发现重复时，保留 `createdTime` 最早且校验通过的那份，将多余副本 `trashed=true`。

#### 下载流程（Drive → 另一端本机）
1. 触发条件：另一端书架合并后出现本地没有文件本体的 `bookHash`（且未被墓碑删除）。
2. **书架即时可见 + 按需优先**：
   - 书架立即显示该书卡片（标题/作者/进度来自 `shelf` JSON，`fileOk = false`，状态为 `cloud_only`）。
   - **默认下载策略**：≤ 50 MB 的常规 EPUB 自动加入后台下载队列（单并发或双并发，不抢前台阅读资源）；> 50 MB 的超大 EPUB 保持 `cloud_only`，用户点击阅读或点「下载」时立即提升至队首优先下载（策略可在设置页切换为「全部自动下载」或「全部按需下载」）。
3. **流式断点下载与原子落盘**：
   - 先检查 `$APPDATA/books/` 所在分区剩余磁盘空间（要求 `>= size * 1.2 + 50 MiB`）；不足时报 `disk_full` 并暂停。
   - 临时文件落盘至 `$APPDATA/books/.sync-tmp/<bookHash>.epub.part`；若 `.part` 已存在且长度 `< size`，发送 `Range: bytes=<partLen>-` 续传（若远端不返回 `206` 或文件被替换则从 0 重下）。
   - 下载完成后，Rust 流式校验 `.part` 的 SHA-256 严格等于 `bookHash`；校验失败则删除 `.part` 并按退避重试（最多 3 次）。
   - 校验通过后原子 `rename` 至 `$APPDATA/books/<localId>.epub`（遵循现有 `storage.ts` 规范路径），更新 `fileOk = true`，异步调用 `extractEpubCover` + `putCover` 补全封面。
4. **离线点击未下载书籍**：给出清晰提示「该书尚未下载到本机，联网后将自动下载」，不报错崩溃，本地已下载的书籍完全离线可读。

### 4.4 触发时机与节流策略

| 触发事件 | 同步动作 | 节流 / 防抖策略 |
| --- | --- | --- |
| 应用启动 | `boot()` 首屏渲染完成后触发一次增量 Pull + Push | 延迟 1.5s，**绝不阻塞冷启动首屏** |
| 新增/修改/删除高亮、笔记、书签、书架分组/收藏/改名 | 标记 Outbox dirty，触发轻量 JSON 同步 | 防抖 **3 秒**（合并连续编辑） |
| 翻页更新阅读进度 | 标记 `shelfDirty` | 防抖 **15 秒**；关闭书籍返回书架时立即触发（与 `stats.ts` 节奏一致） |
| 新导入 EPUB | 立即入队 EPUB 上传队列 + 3 秒后推 `shelf` | 后台低优先级，不阻塞开书阅读 |
| 窗口重新激活（focus/visible） | 增量 Pull 检查 | 距上次成功同步 > **60 秒**才触发 |
| 应用运行中定时检查 | 静默 `changes.list` | 每 **5 分钟**一次（无变更仅 1 次极小 GET） |
| 用户点「立即同步」 | 强制执行完整增量 Pull + Push + 触发待传队列 | 跳过防抖；若已在运行则复用当前 cycle |
| 关闭窗口（`beforeClose`） | 先完成本地 `flushStorage()`，再尝试收尾进行中的轻量 JSON 推送 | 最多等待 **2.5 秒**，超时立即放行关窗；EPUB 传输优雅取消并保留断点 |

### 4.5 防止同步回环（三道防线）

1. **写入源隔离**：`storage.ts` 写方法区分 `origin: "user" | "sync"`，同步合并落盘传 `"sync"`，不写 Outbox，不触发防抖推送。
2. **变更流自过滤**：`changes.list` 忽略 `appProperties.tv_device === myDeviceId` 且与本地记录的 `lastUploadedRevisionId` 匹配的变更。
3. **内容指纹短路**：Push 前计算本设备快照规范 JSON 的 SHA-256；若与上次已上传版本一致，直接跳过网络写入。

### 4.6 删除、墓碑传播与误删防护

1. **批注 / 书签删除**：写入基座 v2 tombstone，随 `data/books/<bookHash>.<deviceId>.json` 传播；当另一端同时修改同一条批注时，由基座按「删除 vs 修改 → 保留修改并提示」自动裁决。
2. **书籍删除（两种明确语义）**：
   - **移出书架（跨设备同步删除）**：在 `shelf/<deviceId>.json` 写入书籍级 tombstone（`deletedAt`, `deletedBy`），删除本机副本。**Drive 上的 `.epub` 文件不立即物理销毁**，而是保留 **30 天宽限期**（或移入 Drive 回收站）：若另一台离线设备在这期间对该书有新批注，上线合并时按「删除 vs 修改 → 保留修改」规则复活书籍，EPUB 仍可无损找回；宽限期满且所有活跃设备均已收敛该墓碑后，再将远端 EPUB 移入回收站。
   - **仅释放本机空间（可选能力）**：只删除本地 `.epub` 文件并将状态切回 `cloud_only`，不写墓碑，不影响另一台设备与批注。
3. **Drive 端手动误删防护**：
   - 若用户在 Google Drive 网页版手动删除了 `TauriView/` 里的 `.epub` 或 `.json`，`changes.list` 收到 `trashed=true` 或 `removed=true` 时，**严禁将其视为应用内删书指令去删除本地书库**！
   - 正确行为：本地书库和批注完整保留，仅标记对应云端对象丢失并向用户发出警告（`cloud_file_missing`），提供「一键重新上传修复云端」操作。
4. **停用设备分区回收（Compaction）**：
   - 若用户重装系统产生新的 `deviceId`，旧设备在 `devices/<oldId>.json` 的 `lastActiveAt` 超过 90 天且其数据已被当前设备完全合并吸收后，可在设置页允许用户手动清理旧设备，或在满足安全条件后自动归档旧分区文件，防止分区长期膨胀。

### 4.7 异常场景与恢复矩阵

| 异常类型 | 检测信号 | 恢复策略 |
| --- | --- | --- |
| **网络离线 / DNS / 超时** | 连接错误 / timeout | 进入 `paused_offline`，保留本地 Outbox 与 `.part` 断点；指数退避（5s → 15s → 45s → 120s + jitter），联网/聚焦自动恢复 |
| **Access Token 过期** | HTTP `401` | 单飞刷新一次 Token 并自动重放当前请求（最多 1 次） |
| **Refresh Token 失效/撤销** | 刷新返回 `invalid_grant` | 清凭据库、置状态 `auth_expired`、暂停同步队列、保留本地数据与 Outbox，提示重新登录 |
| **Drive API 限流** | HTTP `429` 或 `403 (rateLimitExceeded / userRateLimitExceeded)` | 优先尊重 `Retry-After`；否则 Full Jitter 指数退避（2s 起，封顶 60s，单任务最多重试 5 次后延后至下一轮） |
| **Drive 云盘空间满** | `storageQuota` 不足或 `403 (storageQuotaExceeded)` | 立即暂停 EPUB 上传队列，上报 `quota_exceeded` 及配额数值；保留小 JSON 元数据重试能力 |
| **本机磁盘空间不足** | 下载前 statvfs / GetDiskFreeSpaceEx 不足 | 暂停 EPUB 下载队列，上报 `disk_full`，绝不覆盖或截断已有书籍文件 |
| **远端 JSON 损坏 / 未知高版本 schema** | JSON 解析失败或 `schemaVersion > 2` | 隔离该单文件并记录告警（若是更高版本 schema 提示「请升级 TauriView」），不阻塞其他书籍同步 |
| **EPUB 传输校验失败** | `sha256 != bookHash` | 下载失败删 `.part` 重试；上传后远端校验不一致则删远端残件并重新上传 |

### 4.8 同步前本地备份与回滚

- **自动备份触发点**：首次启用同步前、v1→v2 迁移前、单次同步合并影响 ≥ 5 本书或含跨设备删书墓碑前。
- **备份范围与位置**：`$APPDATA/sync-backups/<YYYYMMDD-HHMMSS>-<reason>/`，仅拷贝结构化 JSON（`library.json`、`*.annotations.json`、`*.bookmarks.json`、`stats.json`）及 `backup-manifest.json`（含时间、原因、各文件 SHA-256），不复制体积庞大的 EPUB 本体；默认滚动保留最近 **5 份**。
- **回滚流程**（Rust 命令 `sync_restore_backup(backupId)`）：
  1. 暂停同步调度器并等待当前写操作完成；
  2. 校验备份清单内所有 JSON 的完整性；
  3. 逐个通过 `.tmp -> rename` 原子写回 `$APPDATA/books/`；
  4. 通知前端重新加载 `storage.ts` 内存态并刷新书架；
  5. 自动保持同步处于**暂停态**，提示用户确认回滚结果后再手动决定是否恢复同步（防止一回滚立刻又被云端旧态合并覆盖）。

### 4.9 同步状态与用户反馈数据模型（仅接口设计）

以下接口放在 `src/shared/sync/types.ts`，供后续设置页、状态栏与书架角标消费（本阶段不设计具体 UI）：

```ts
export type SyncGlobalState =
  | "disabled"
  | "unauthenticated"
  | "idle"
  | "syncing"
  | "paused_offline"
  | "paused_manual"
  | "auth_expired"
  | "error";

export type BookSyncStatus =
  | "local_only"      // 未开启同步或 PDF
  | "synced"          // 本地与云端一致
  | "dirty_local"     // 本地有待推送改动
  | "uploading"       // EPUB 或数据上传中
  | "downloading"     // EPUB 下载中
  | "cloud_only"      // 仅云端有文件，本地尚未下载
  | "conflict_notice" // 合并产生了需用户关注的冲突/待定位项
  | "error";          // 单本同步异常（已隔离）

export interface SyncAuthStatus {
  connected: boolean;
  accountId?: string;
  email?: string;
  displayName?: string;
  quotaUsedBytes?: number;
  quotaLimitBytes?: number;
}

export interface SyncTransferProgress {
  bookHash: string;
  title: string;
  direction: "upload" | "download";
  transferredBytes: number;
  totalBytes: number;
}

export interface SyncNotice {
  id: string;
  level: "info" | "warning" | "error";
  kind:
    | "conflict_dual_note"       // 同笔记两端修改保留双版本（来自基座）
    | "conflict_delete_vs_edit"  // 删除 vs 修改保留修改（来自基座）
    | "pending_relocation"       // 跨版本重定位失败进入待定位清单（来自基座）
    | "cloud_file_missing"       // Drive 端文件被外部手动删除
    | "auth_expired"
    | "quota_exceeded"
    | "disk_full"
    | "schema_too_new";
  bookHash?: string;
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
  bookStatuses: Record<string, BookSyncStatus>; // key = bookHash
  notices: SyncNotice[];
  lastError?: { code: string; message: string; at: number };
}
```

### 4.10 与合并基座的适配接口契约

```ts
/** 同步层对「跨设备数据合并基座」的最小依赖接口 */
export interface SyncFoundationAdapter {
  /** 检查并确保本地书库已完成 v1 -> v2 迁移与备份 */
  ensureV2Ready(): Promise<{ ready: boolean; deviceId: string }>;

  /** 身份映射：只针对 kind === "epub" */
  getBookHashByLocalId(localId: string): Promise<string | null>;
  getLocalIdByBookHash(bookHash: string): Promise<string | null>;

  /** 导出当前设备可同步快照（自动剥离 filePath/sourcePath/pagination/pageMap 等私有字段） */
  exportLocalShelfSnapshot(): Promise<DeviceShelfSnapshot>;
  exportLocalBookData(bookHash: string): Promise<DeviceBookDataSnapshot | null>;

  /** 调用基座确定性合并引擎，返回合并后状态 + 给用户的冲突/待定位摘要 */
  mergeShelfSnapshots(
    local: DeviceShelfSnapshot,
    remotes: DeviceShelfSnapshot[],
  ): Promise<{ merged: DeviceShelfSnapshot; notices: SyncNotice[]; changed: boolean }>;

  mergeBookDataSnapshots(
    bookHash: string,
    local: DeviceBookDataSnapshot | null,
    remotes: DeviceBookDataSnapshot[],
  ): Promise<{ merged: DeviceBookDataSnapshot; notices: SyncNotice[]; changed: boolean }>;

  /** 将合并结果以 origin="sync" 原子应用到本地存储（不触发 Outbox 回环） */
  applyMergedShelf(merged: DeviceShelfSnapshot): Promise<void>;
  applyMergedBookData(bookHash: string, merged: DeviceBookDataSnapshot): Promise<void>;
}
```

---

## 5. 跨平台架构落点

本方案严格遵循 [docs/architecture.md](architecture.md) 的三层目录结构，保证通过 `tests/platform.test.cjs` 的全部静态断言（特别是 `src-tauri/src/shared/` 零 `#[cfg(...windows|target_os)]`、`src/shared/` 零系统嗅探）。

### 5.1 目录与模块落点总览

```text
src-tauri/src/
├── lib.rs                           # 注册 sync 命令，按编译目标向 shared::sync 注入 platform::sync_bridge()
├── shared/
│   ├── mod.rs                       # 挂载 sync::configure(builder)
│   └── sync/                        # 【Rust 共享层：零 #[cfg(target_os)]】
│       ├── mod.rs                   # SyncState、全局单飞锁、Tauri Commands、进度 Channel
│       ├── bridge.rs                # PlatformSyncBridge & SecretStore trait 定义（+ MemorySecretStore 单测实现）
│       ├── oauth.rs                 # PKCE、127.0.0.1:0 Loopback 监听、Token 换取/单飞刷新/撤销
│       ├── drive.rs                 # Google Drive API v3 客户端（支持可注入 base_url 供本地 Mock 测试）
│       ├── transfer.rs              # EPUB Resumable Upload & Range Download、4 MiB 分块、重试退避
│       ├── hash.rs                  # 流式 SHA-256（与 library.rs 共享）
│       └── backup.rs                # 同步前本地 JSON 备份、轮转与原子回滚
├── macos/
│   ├── mod.rs                       # 暴露 sync_bridge()
│   └── sync_bridge.rs               # 【macOS 平台层】open 拉起白名单授权 URL + Keychain SecretStore
└── windows/
    ├── mod.rs                       # 暴露 sync_bridge()
    └── sync_bridge.rs               # 【Windows 平台层】ShellExecuteW 拉起白名单 URL + Credential Manager SecretStore

src/shared/
├── storage.ts                       # 仅增补写入 origin("user"|"sync") 标记、变更监听钩子与重读内存态方法
├── main.ts                          # boot() 启动后挂载同步调度；onBeforeClose 接入优雅收尾；书架消费 cloud_only 状态
├── settings-ui.ts                   # 挂载 data-pane="sync" 设置页签
└── sync/                            # 【TS 共享层：零平台判断】
    ├── types.ts                     # 协议类型、状态快照、SyncFoundationAdapter 接口
    ├── client.ts                    # 封装 invoke("sync_*") 与 Tauri Channel（浏览器 dev 模式安全降级）
    ├── outbox.ts                    # 本地脏队列持久化、防抖（3s/15s/5min）与聚焦触发调度
    └── engine.ts                    # 纯状态机与 Pull→Merge→Commit→Push→Ack 编排（可注入 Mock Transport）
```

> **前端平台层（`src/macos/`、`src/windows/`）变动**：**零侵入**。两端的窗口关闭钩子已统一经 `DesktopPlatform.bindWindow({ beforeClose })` 汇聚到 `src/shared/main.ts`，因此同步的关窗收尾逻辑全部放在共享层即可，无需修改平台 TS 适配器。

### 5.2 Rust ↔ TS IPC 命令契约（最小清晰集）

| Tauri Command | 方向与用途 | 说明 |
| --- | --- | --- |
| `sync_auth_start(customClient?)` | TS → Rust | 启动 Loopback + PKCE 授权，返回脱敏 `SyncAuthStatus` |
| `sync_auth_cancel()` | TS → Rust | 取消等待中的授权监听 |
| `sync_auth_status()` | TS → Rust | 查询当前账号状态与配额（必要时静默验证/刷新） |
| `sync_auth_sign_out()` | TS → Rust | 撤销令牌、删除系统凭据、保留本地书籍 |
| `sync_drive_ensure_layout()` | TS → Rust | 查找/创建 `TauriView/` 5 个固定目录，返回目录 ID 表 |
| `sync_drive_get_start_token()` / `sync_drive_list_changes(pageToken)` | TS → Rust | 获取增量游标与拉取变更 |
| `sync_drive_list_files(query)` / `sync_drive_read_json(fileId)` / `sync_drive_upsert_json(...)` / `sync_drive_trash(fileId)` | TS → Rust | 结构化 JSON 读写与回收站操作 |
| `sync_epub_upload(bookHash, localPath, fileName, folderId, progressChannel)` | TS → Rust | Resumable 分块上传 + SHA-256 校验，通过 `Channel` 实时回报字节进度 |
| `sync_epub_download(bookHash, fileId, destPath, expectedSize, progressChannel)` | TS → Rust | Range 断点下载 + 磁盘余量检查 + SHA-256 校验 + 原子 `rename` |
| `sync_cancel_transfers()` | TS → Rust | 关窗或用户暂停时优雅取消正在进行的 EPUB 传输并保留断点 |
| `sync_file_sha256(path)` | TS → Rust | 流式计算文件 SHA-256（同时服务基座） |
| `sync_create_backup(reason)` / `sync_list_backups()` / `sync_restore_backup(backupId)` | TS → Rust | 同步前本地 JSON 备份管理与原子回滚 |

**分工理由**：
- **为什么同步编排状态机（`engine.ts`）放 TS 共享层，而网络/OAuth/大文件 IO/凭据/备份放 Rust 共享层？**
  1. 合并基座与 `storage.ts` 都在 TS 共享层，`engine.ts` 直接调用 `SyncFoundationAdapter` 和 `storage.ts` 避免大 JSON 跨 IPC 来回序列化，也能在现有 `node --test` 体系里直接做高覆盖率纯逻辑单测；
  2. 所有敏感凭证、OAuth Loopback、HTTP/TLS、大 EPUB 流式分块读写、SHA-256 校验与原生凭据库都留在 Rust 层，既安全（令牌不出 Rust）又高性能（百兆 EPUB 永不进 JS 堆内存）。

### 5.3 配置与持久化文件归属

| 数据类别 | 存储位置 | 是否上传 Drive | 备注 |
| --- | --- | --- | --- |
| OAuth `refresh_token` / 自定义 `client_secret` | macOS Keychain / Windows Credential Manager | 否 | 系统级加密存储 |
| OAuth `access_token` | Rust 进程内存 | 否 | 永不落盘 |
| 同步用户配置（开关、自动下载阈值、自定义 `client_id`） | `$APPDATA/books/sync-config.json` | 否 | 独立于 WebView `localStorage`，可随书库备份 |
| 同步运行状态（`deviceId`, `accountId`, `rootFolderId`, `pageToken`, `remoteIndex`, `resumableSessions`） | `$APPDATA/books/sync-state.json` | 否 | 本机私有游标，原子写入 |
| 本地待推送脏队列 | `$APPDATA/books/sync-outbox.json` | 否 | 防崩溃丢变更 |
| 他设备远端快照本地缓存 | `$APPDATA/books/.sync-cache/` | 否 | 减少重复下载未变更设备 JSON |
| EPUB 下载临时分片 | `$APPDATA/books/.sync-tmp/*.epub.part` | 否 | 校验通过后原子 `rename` |
| 同步前自动备份 | `$APPDATA/sync-backups/<ts>-<reason>/` | 否 | 滚动保留 5 份 |

---

## 6. 分阶段实施计划、测试验证与待拍板项

### 6.1 分阶段实施路线

#### Phase 0：契约对齐与前置准备（约 0.5 天）
- 与「跨设备数据合并基座」锁定最终 TypeScript 契约（`SyncFoundationAdapter`、`bookHash`、v2 schema、tombstone 与 `SyncNotice` 字段）。
- 准备 Google Cloud Console 测试用 Desktop OAuth Client（记录测试期 7 天刷新限制，并规划发布前 Production 同意屏幕材料）。

#### Phase 1：Rust 传输/授权底座 + TS 同步引擎骨架（可完全离线/Mock 验证）
- **交付内容**：
  - `src-tauri/src/shared/sync/{bridge,hash,backup,oauth,drive,transfer,mod}.rs` 及 `macos/sync_bridge.rs`、`windows/sync_bridge.rs`。
  - `src/shared/sync/{types,client,outbox,engine}.ts`（基于可注入的 `DriveTransport` 与 Mock `SyncFoundationAdapter`）。
- **验证方式**：
  - Rust 单测 + 本地临时 `tokio` Mock OAuth/Drive HTTP Server：验证 PKCE + Loopback 回调、单飞 401 刷新、`invalid_grant` 处理、429 重试退避、Resumable Upload `308` 断点续传、Range 下载与 SHA-256 校验失败拒绝、Backup/Restore 原子回滚。
  - TS 纯函数单测（`tests/sync-engine.test.cjs`）：验证首次全量初始化、增量 `changes.list`、防回环三道防线、同步中用户并发编辑不误清 Outbox、异常单文件隔离。
  - 真实 Google 账号冒烟测试：完成登录 → 获取邮箱与配额 → 重启应用免登录恢复 → 退出撤销。

#### Phase 2：阅读数据双向增量同步（接入合并基座）
- **交付内容**：
  - `src/shared/storage.ts` 接入 `origin: "user" | "sync"` 与 Outbox 通知钩子。
  - 接入合并基座真实实现，完成 `data/devices/`、`data/shelf/`、`data/books/<hash>.<dev>.json` 的双向增量同步、同步前自动备份与回滚命令。
- **验证方式**：
  - 使用 Mock Drive 模拟两台虚拟设备（Device A / Device B）离线编辑同一本书的批注/书签/进度与删书墓碑，验证全部合并场景与零覆盖、零回环。
  - 在 macOS 与 Windows 实体机上对同一本已有 EPUB 执行真实 Google Drive 双向阅读数据同步验证。

#### Phase 3：EPUB 文件本体双向同步 + 设置与状态接入
- **交付内容**：
  - 接入 EPUB Resumable Upload、远端去重、缺失书籍按策略自动/按需流式下载、磁盘/云盘配额检查、封面自动补抽、Drive 端误删保护与 30 天删书宽限期。
  - 在设置页新增 `data-pane="sync"`，书架卡片展示 `cloud_only` / 下载进度 / 冲突提示入口。
- **验证方式**：
  - 真实 Google Drive 双端手测（见 §6.3 清单），重点覆盖大文件断网续传、离线点击云端书、同时导入同一本 EPUB 去重、Drive 网页端误删防护。

#### Phase 4：硬化、性能压测与发布准备
- **交付内容**：
  - 100+ 本 EPUB 书库与 >100 MB 漫画 EPUB 传输压测；关窗中途打断与重启恢复测试；macOS 签名/Keychain 实测与 Windows NSIS 安装包构建验证；提交 Google OAuth 同意屏幕 Production 验证。

### 6.2 自动化验收命令

每个 Phase 合并前必须全部通过：

```sh
# 1. 前端类型检查
npm run typecheck

# 2. 全量前端单测（含新增 tests/sync-engine.test.cjs 与分层检查 tests/platform.test.cjs）
npm test

# 3. Rust 单测与本地 Mock Server 同步集成测试
cargo test --locked --manifest-path src-tauri/Cargo.toml

# 4. macOS 端验证（在 macOS 上执行）
npm run test:mac
npm run build:mac:app

# 5. Windows 端验证（在 Windows 上执行）
npm run build:desktop
```

### 6.3 真实 Google Drive 双端手测清单（macOS ↔ Windows）

- [ ] **首次授权与持久化**：macOS 登录 Google 账号 → 浏览器完成授权并自动切回 → 关闭重启应用仍保持已连接且无需二次登录；检查本地配置目录与日志中无任何 token 明文。
- [ ] **单向传书到另一端**：macOS 导入 1 本新 EPUB（含中文书名与特殊字符）并划线加笔记 → 同步完成 → Windows 登录同一 Google 账号 → 自动拉取书架与 EPUB 本体、自动生成封面、打开后进度与高亮完整。
- [ ] **大文件断点续传**：导入一本 > 30 MB EPUB，上传至 ~50% 时断开网络或杀掉进程 → 恢复网络重开应用 → 确认从断点续传而非从 0 重传，完成后两端文件 SHA-256 一致。
- [ ] **按需下载与离线阅读**：设置大于阈值的大 EPUB 为按需下载 → 另一端离线可正常阅读已下载书籍；点击 `cloud_only` 书籍给出清晰离线提示，联网后点击立即优先下载并打开。
- [ ] **双端同时离线并发编辑（无覆盖校验）**：macOS 与 Windows 同时断网，分别修改同一本书的不同章节批注、同一文本的不同笔记、同一笔记的不同版本 → 同时联网同步 → 确认两端无覆盖丢失，按合并基座规则保留预期结果并给出冲突通知，且不会无限循环触发同步。
- [ ] **删除 vs 修改复活**：macOS 离线删除某书/某批注，Windows 离线修改该书批注 → 联网同步 → 确认修改方胜出并提示，EPUB 本体因宽限期未丢失。
- [ ] **PDF 隔离**：本地导入 1 本 PDF → 同步后确认 Google Drive `TauriView/` 内无该 PDF 文件及记录，本机 PDF 阅读不受影响。
- [ ] **Drive 端误删防护**：在 Google Drive 网页版手动删除 `TauriView/data/` 下一个文件或一本书 → 客户端增量同步 → 确认本地书库与批注未被清空，出现明确告警并可一键重新上传恢复。
- [ ] **撤销授权恢复**：在 Google 账号安全页撤销 TauriView 权限 → 客户端触发同步进入 `auth_expired` 状态 → 本地离线继续新增批注 → 重新授权后离线批注无损合并上传。
- [ ] **本地备份回滚**：执行一次回滚操作 → 验证恢复到备份快照且同步自动暂停，不会立即被云端覆盖。
- [ ] **退出登录**：退出登录 → 验证本地所有书籍与批注完好无损，系统凭据库中对应条目已清除。

### 6.4 主要风险与待拍板问题

#### 主要技术与产品风险
1. **Google OAuth 审核与 7 天测试期限制**：未切至 Production 前，`refresh_token` 每 7 天失效一次；公开分发需准备隐私政策页面与 Google 同意屏幕验证（选 `drive.file` 可避免高成本的 CASA 审计）。
2. **macOS ad-hoc 签名与 Keychain 交互**：开发版 `"signingIdentity": "-"` 重编后 Keychain 可能弹窗要求重新授权；正式分发需配置 Developer ID 签名与公证。
3. **跨平台 EPUB 同书不同版本**：如果用户在两端手动导入了「同书名但字节不同（如不同排版来源）」的两个 EPUB，按 SHA-256 会被视为两本不同书（与合并基座规则一致），跨版本批注重定位属于基座显式能力而非隐式合并两本不同字节的 EPUB。
4. **用户手动往 Google Drive `TauriView/books/` 拖书**：受限于最小权限 `drive.file` scope，用户手工放进该文件夹的文件**对应用不可见**；需在 `README.txt` 与设置页明确说明「请通过 TauriView 导入书籍」。

#### 待老爷拍板的开放问题（已附默认建议）

| # | 问题 | 可选项 | 默认推荐 |
| --- | --- | --- | --- |
| 1 | **Drive 目录可见性与 Scope** | A. 单一 `drive.file` + 可见目录 `TauriView/`<br>B. 纯 `drive.appdata`（完全隐藏、防误删但看不到书）<br>C. 混合（EPUB 放 `drive.file`，数据放 `drive.appdata`） | **A（单一 `drive.file` + `TauriView/`）**：用户能直接看到和备份自己的 EPUB，且单 space 增量游标架构最稳健 |
| 2 | **OAuth Client 分发方式** | A. 官方发布版内置 Client（过 Google 验证）+ 高级区支持 BYO 自定义 Client<br>B. 仅要求用户自建 Google Cloud Client 填入 | **A**：兼顾普通用户开箱即用与开源/开发阶段的自主可控 |
| 3 | **云端新书默认下载策略** | A. ≤ 50 MB 自动后台下载，> 50 MB 按需点击下载（设置可改）<br>B. 全部自动下载<br>C. 全部按需下载 | **A（50 MB 分级策略）**：常规文字 EPUB 无感离线可用，同时避免百兆漫画 EPUB 静默占满另一台电脑磁盘与流量 |
| 4 | **跨设备删书后远端 EPUB 处理** | A. 写墓碑 + 远端保留 30 天宽限期后再移入回收站<br>B. 立即移入 Drive 回收站<br>C. 立即永久删除 | **A（30 天宽限期）**：与基座「删除 vs 修改保留修改」完美配合，防止离线批注复活时无书可挂 |
| 5 | **阅读时长统计（`stats.json`）是否随同步** | A. 顺带放入 `data/shelf/<deviceId>.json` 按设备分桶求和同步<br>B. 暂不同步阅读统计 | **A**：按设备分区本身零额外文件与复杂度，顺带实现双端精准累计阅读时长 |
