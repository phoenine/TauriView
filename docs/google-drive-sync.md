# Google Drive 书籍同步技术方案

> 状态：设计修订稿（按 `1676730` 独立评审报告全部 P0/P1/P2/P3 与老爷已拍板 5 项决策逐条修订，并与合并基座 `docs/sync-foundation.md` `commit 7ba6887` 完整对齐）  
> 适用范围：macOS / Windows 桌面端（Tauri 2），**仅同步 EPUB 书籍文件本体（`fileHash` editions）、基座 v2 阅读数据分片与按设备分桶的阅读时长统计**（PDF 仅留扩展点，不参与同步；Apple Books 批注迁移为独立工具，不并入本方案）。

---

## 0. 目标、边界与已确认决策

### 0.1 核心目标

1. **书与数据一体同步**：在 macOS 与 Windows 之间通过用户个人 Google Drive 双向同步 EPUB 文件本体（按 `fileHash` 寻址的 edition 文件）、基座 schema v2 阅读数据分片（`DeviceBookShard`、`DeviceProgressShard`、`DeviceLinksShard`）以及按设备分桶的阅读时长统计分片（`DeviceStatsShard`，需基座同步补齐契约，见 §3.4）。
2. **本地优先、离线可用**：本地书库（推荐与基座 D1 一致定在 `appDataDir/books/`）始终是阅读与写入的唯一主源；离线完整可用，联网后自动增量拉取分片、由基座物化合并，并推送本机新产生的 authored 分片与缺失 EPUB。
3. **无自建后端**：桌面端直连 Google OAuth 2.0 与 Google Drive API v3，不引入中心服务器。
4. **严格遵守双平台分层规范**：遵循 [architecture.md](architecture.md) 与 `tests/platform.test.cjs` 的静态依赖边界约束。

### 0.2 与「跨设备数据合并基座」的职责边界（对齐 `sync-foundation.md@7ba6887`）

本方案直接衔接同仓库的「跨设备数据合并基座」（Schema v2），**绝不另起一套身份模型、批注/书签/进度分片格式、删除传播或冲突合并规则**。两者边界如下：

| 层次 | 职责归属 | 明确不做的事 |
| --- | --- | --- |
| **跨设备数据合并基座**（`sync-foundation.md`） | 三层书籍身份（`fileHash` 标识 edition；章节正文指纹派生的 `bookId` 为逻辑书分片目录键；`fileHash` 硬不变量 + 用户确认 `ManualWorkLink` 构成的 `BookComponent` 工作组件）、批注版本 DAG 与锚点上下文、按设备隔离的 `DeviceBookShard`/`DeviceProgressShard`/`DeviceLinksShard`（以及拟增补的 `DeviceStatsShard`）、纯函数合并（`resolveBookComponents` / `mergeWorkGroup` / `mergeBook` / `mergeStatsShards`）、跨版本/跨章节重定位与待定位清单、本机 `state/library.v2.json` 物化、v1→v2 迁移及 `createBackup`/`restoreBackup` | 不碰网络、OAuth、Drive API、云端文件传输调度 |
| **Google Drive 同步层（本方案）** | OAuth 2.0 授权与系统凭据库安全存储、Drive 目录布局（`My Drive/TauriView/{books,data}`）与基座分片/EPUB 的 1:1 映射、增量变更拉取（`changes.list`）、本地 authored 变更队列（Outbox）与防抖调度、EPUB 分块断点上传与流式下载校验、将远端分片落盘至 `books/sync/` 并触发基座重新物化、同步状态/异常恢复、调用基座 `createBackup("pre-sync")` 做同步前备份 | **不自行定义**书身份与批注/书签/进度的冲突裁决语义；**不把合并结果写回本设备 authored 分片**；不把本机绝对路径（`filePath`/`sourcePath`）当作身份或上传到云端 |

### 0.3 已拍板的产品决策汇总

以下决策均已确认，作为本方案定案执行：

1. **三层身份与工作组件（对齐基座 §2.1、§2.2、§3.10）**：
   - **`fileHash`（`SHA-256(完整 EPUB 字节)`）只标识 edition（单个文件版本）**，不是逻辑书主键。
   - **`bookId`（`"bk_" + sha256("tv:book-id:v1\n" + ("text:" + chapterSetDigest | "file:" + fileHash)).slice(0, 32)`）** 是逻辑书分片目录键：不同 `fileHash` 但显著章节正文一致的两个 EPUB 会自动得出相同 `bookId`，成为同一逻辑书下的多个 editions；仅当指纹抽取成功但正文不足（`strong=false`，如纯漫画）才确定性回退到 `file:`；指纹抽取失败（`fingerprintPending`）**禁止**发布同步身份或上传分片。
   - **工作组件（`BookComponent`）**：由三类边构成连通分量——① 共享 `fileHash` 的**硬边**（即使两端指纹版本/状态不同，同文件必归同一组件，绝不拆书）；② 共享强 `chapterSetDigest`；③ 用户在 ISBN 或「书名+作者」强提示命中后手工确认建立的 **`ManualWorkLink`**（存于 `books/sync/links/<deviceId>.json`，不改写原 `bookId`、可撤销）。组件规范 ID 为 `canonicalBookId = min(memberBookIds)`，书架卡片 `BookMeta.id === canonicalBookId`。
   - **Drive 层的对应关系**：EPUB 传输对象按 `fileHash` 内容寻址；阅读数据分片按基座 `bookId` + `deviceId` 传输（链接与统计分片按 `deviceId` 传输）；书架级同步状态按 `canonicalBookId` 聚合，单文件下载/上传进度按 `fileHash` 跟踪。
2. **Drive 目录可见性与权限（已拍板）**：采用可见目录 **`My Drive/TauriView/{books,data}`** + 单一最小权限 **`drive.file`** scope。
3. **OAuth Client 分发方式（已拍板）**：**官方内置 Client + 设置高级区支持自填自定义 Client（BYO）**。
4. **云端新书下载策略（已拍板）**：**≤ 50 MB 自动后台下载、> 50 MB 按需点击下载**（同组件本机已有可用 edition 时，远端其他 edition 默认按需下载；策略可在设置页调整）。
5. **书架删书语义与远端 EPUB 宽限期（对齐基座 D12 / §7.2，已拍板）**：
   - 默认「从书架移除」= **仅本机移除**（`hiddenOnThisDevice = true` + 删除本机副本/缓存），**不写全局书籍墓碑、不影响其他设备、不删云端 EPUB**。
   - 显式「从所有设备删除书籍」= 写入基座 `meta.deleted = FieldStamp(true)` 墓碑，**默认保留批注/书签/进度分片**；仅在此全局删除场景下，远端 EPUB 保留 **30 天宽限期**且确认无其他未删书引用、无复活后移入 Google Drive 回收站。
6. **阅读时长统计同步（已拍板，覆盖旧版基座 §6.1 仅本机默认）**：**同步阅读时长统计，采用按设备分桶求和模型**（每设备只写自己的每日秒数桶，合并按日期跨设备求和、不覆盖其他设备、保留本地 `stats.json` 兼容；具体基座配合契约见 §3.4）。
7. **设备标识重复处理（对齐基座 §2.4 / D14，已拍板）**：Drive 层直接复用基座 `appDataDir/device.json` 中的 `deviceId`（`"dev_" + uuid v4`）；重复靠设置页手动重置，未重置前的冲突副本由基座同设备并集规则保底不丢数据。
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

1. **前置依赖合并基座 v2 落地**：当前 `main@3849b20` 仍是 v1（随机 UUID、`books/library.json`、`books/<id>.epub`）。Drive 同步引擎必须运行在基座 schema v2 之上（`books/files/<fileHash>.epub`、`books/sync/...`、`device.json`、`state/library.v2.json`），启动同步前由基座完成 v1→v2 迁移与备份，且基座需按 §3.4 补齐按设备分桶的 `DeviceStatsShard` 契约。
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
| 系统安全凭据库（Keychain / CredMan） | 在 Rust **平台层**封装 `SecretStore` trait，底层使用 `keyring` v3（macOS 启用 `apple-native`，Windows 启用 `windows-native`） | 在 `macos/` 用 `security-framework`、`windows/` 用 `windows-sys` (`Win32_Security_Credentials`) 手写 FFI | `keyring` v3 复用依赖树已有的 `security-framework` / `windows-sys`，免手写 unsafe FFI；通过 trait 注入 `shared/`，既严格通过 `tests/platform.test.cjs` 又支持单测注入 `MemorySecretStore`（具体包体增量以实现后实测为准） |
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
- 开源仓库**不提交**任何真实 `client_id` / `client_secret`，官方发布构建通过 CI 环境变量注入；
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

## 3. 本地同步根目录推荐、Drive 布局、统计同步契约与 API v3 映射

### 3.1 本地同步根目录推荐（对齐基座 D1，待老爷最终确认）

针对老爷此前暂缓拍板的「本地同步根目录位置」，结合 Google Drive API v3 方案，**本方案正式推荐采用 `appDataDir/books/` 作为本机书库与同步根（`state/`、`backups/`、`device.json` 在外），云端为 `My Drive/TauriView/{books,data}`**，与基座 D1 完全对齐：

- **推荐理由**：
  1. **权限零放宽**：当前 `src-tauri/capabilities/default.json` 已将前端 FS scope 严格收紧在 `$APPDATA/**`，采用 `appDataDir/books/` 无需放开用户文档目录权限，避免 macOS TCC「文稿文件夹」隐私弹窗以及 Windows 用户目录被手工移动或 OneDrive 冲突接管的风险。
  2. **API 直传无需本地暴露镜像目录**：本方案走 Drive API v3 而非 Google Drive 桌面端文件夹同步；用户想在云端直观管理/带走 EPUB，直接打开 `My Drive/TauriView/books/` 即可看到人类可读的 `.epub` 文件。
  3. **本机私有状态严格隔离在 `books/` 之外**：基座 `device.json`、`state/`、`backups/`，以及 **Drive 同步层自身的配置、游标、Outbox 与下载临时文件全部放在 `appDataDir/state/drive-sync/`**，不污染 `books/` 同步根。
- **备选方案**：若老爷最终拍板把本地书库放在用户可见目录（如 `Documents/TauriView/`），只需调整基座的根路径常量与 Tauri FS scope，**不改变本方案的任何云端布局、协议或合并契约**。

### 3.2 本地目录树 ↔ Google Drive 目录树 1:1 映射

Google Drive API v3 不提供通用的强乐观锁（`If-Match` / CAS）阻止并发媒体覆写。基座 D5（每个设备只写自己的分片 JSON）与本方案的按设备分区天然一致：**Drive 同步层不自建另一套书架/单文件语义，直接将云端 `My Drive/TauriView/{books,data}` 与基座本地 `appDataDir/books/` 树 1:1 对应**。

为避免 1000 本书在 Drive 上建 1000 个子文件夹，云端**固定只有 7 个目录节点**，分片文件拍平存放，全部通过 `appProperties` 机器索引：

```text
【本地 appDataDir/（对齐基座 §2.5）】                   【Google Drive（固定 7 个目录）】
appDataDir/
├── device.json                   (不上传)
├── state/                        (不上传)
│   ├── library.v2.json           (本机物化视图)
│   ├── migration.json
│   ├── stats.json                (物化后的全设备阅读时长兼容缓存)
│   ├── covers/<bookId>.cover     (本机封面缓存)
│   └── drive-sync/               (Drive 传输层私有状态)
│       ├── config.json           (同步开关/50MB阈值/自定义 Client ID)
│       ├── state.json            (accountId/rootFolderId/pageToken/映射/断点)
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
        │                                                               ├── devices/     [tv_dir="devices"] (可选心跳)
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
| `data/books/<bookId>.<deviceId>.json` | `books/sync/books/<bookId>/<deviceId>.json` | `tv_type="book_shard"`, `tv_book_id="<bookId>"` (45B), `tv_device="<deviceId>"` (49B), `tv_schema="2"` | 基座 `DeviceBookShard` 原样透传（含 `meta` FieldStamps、`editions[]`、`annotations`、`bookmarks`）；同一 `bookId` 多 edition 都在此处 |
| `data/books/<bookId>.progress.<deviceId>.json` | `books/sync/books/<bookId>/progress.<deviceId>.json` | `tv_type="progress_shard"`, `tv_book_id="<bookId>"` (45B), `tv_device="<deviceId>"` (49B), `tv_schema="2"` | 基座 `DeviceProgressShard` 原样透传（含 `editionFileHash`、`chapterHash`、可选 `anchor`、`hlc`） |
| `data/links/<deviceId>.json` | `books/sync/links/<deviceId>.json` | `tv_type="links_shard"`, `tv_device="<deviceId>"` (49B), `tv_schema="2"` | 基座 `DeviceLinksShard` 原样透传（用户确认/撤销的 `ManualWorkLink`） |
| `data/stats/<deviceId>.json` | `books/sync/stats/<deviceId>.json` | `tv_type="stats_shard"`, `tv_device="<deviceId>"` (49B), `tv_schema="2"` | 基座 `DeviceStatsShard` 原样透传（该设备的每日阅读秒数桶，见 §3.4） |
| `data/devices/<deviceId>.json` | *(Drive 层元数据，不写进 `books/sync/`)* | `tv_type="device_info"`, `tv_device="<deviceId>"` (49B), `tv_schema="2"` | 仅记录设备展示名、应用版本、最后同步时间；`deviceId` 复用基座 `device.json` 的 `"dev_" + uuid v4` |

> **说明**：
> 1. **不单独上传封面 `.cover`**：封面由各端从本地 `books/files/<fileHash>.epub` 自动抽取到 `state/covers/<bookId>.cover`。
> 2. **支持 Drive 冲突副本无损落盘（对齐基座 D14 / §3.1）**：若同一 `(bookId, deviceId)` 或同一 `deviceId` 的链接/统计分片在云端因异常/复制出现多个不同 `fileId` 且内容不同，拉取时将非主副本保存为本地 `<原名前缀>__drv_<fileId前8位>.json`，交由基座扫描内容内 `deviceId` 做并集吸收，**绝不丢弃任一份**。

### 3.3 `data/devices/<deviceId>.json` 最小格式

除基座分片原样透传外，Drive 传输层仅维护轻量的设备心跳文件：

```json
{
  "schemaVersion": 2,
  "kind": "drive-device-info",
  "deviceId": "dev_550e8400-e29b-41d4-a716-446655440000",
  "deviceName": "MacBook Pro",
  "appVersion": "0.2.0",
  "lastSyncedAt": 1767262000000
}
```

### 3.4 阅读时长统计同步模型与需基座配合的最小变更（已拍板）

根据老爷已拍板决策「阅读时长统计要同步，按设备分桶求和」（覆盖上一轮评审中基座 §6.1 原先「stats 仅本机」的约定），同步层仍严守「不绕过基座自造独立数据层」原则，定义按设备分桶的统计同步模型，并列出**需合并基座设计（`sync-foundation.md`）同步增补的最小契约**：

1. **按设备分桶的数据结构（拟增补至基座 `src/shared/sync/schema.ts`）**：
   - 本地同步根路径：`appDataDir/books/sync/stats/<deviceId>.json`
   - 远端映射路径：`My Drive/TauriView/data/stats/<deviceId>.json`
   ```ts
   export interface DeviceStatsShard {
     schemaVersion: typeof BOOK_SHARD_SCHEMA_VERSION; // 2
     kind: "device-stats";
     deviceId: DeviceId;
     updatedAt: number;
     hlc: HybridClock;
     /** 仅记录本设备自己产生的「YYYY-MM-DD -> 累计秒数（非负整数）」，单调非减 */
     dailySeconds: Record<string, number>;
   }

   export interface MergedStatsOutput {
     /** 按日期跨设备求和后的总阅读秒数（供 stats.ts 与首页/阅读见解展示） */
     dailySeconds: Record<string, number>;
     /** 按设备保留的各桶快照（调试/明细/本地增量基准） */
     byDevice: Record<DeviceId, Record<string, number>>;
     diagnostics: string[];
   }
   ```
2. **写入与合并规则（纯函数，拟增补至基座 `src/shared/sync/merge.ts`）**：
   - **只写本设备桶，绝不覆盖其他设备、绝不把求和结果回写进本设备桶**：本机产生新阅读时长（`addReadingRange`）时，只累加到本机 `books/sync/stats/<myDeviceId>.json` 的 `dailySeconds[dayKey]`（绝不把跨设备求和后的总数写回本机分片，否则两端互相累加会指数膨胀！）。
   - **纯函数 `mergeStatsShards(shards: DeviceStatsShard[]): MergedStatsOutput`**：
     - **同 `deviceId` 多份冲突副本**（遵循基座 D14）：按日期对同一设备的多个分片取 **`max`**（因单设备每日秒数单调递增，取 `max` 既不丢时长也不重复翻倍，冲突写入 `diagnostics`）；
     - **跨不同 `deviceId` 合并**：按日期对所有设备的当日秒数**求和**（`sum`），确保同一天在 macOS 读 20 分钟 + Windows 读 30 分钟精确合并为 50 分钟；
     - 满足交换律、结合律、幂等性（与分片顺序和重复传入无关）。
3. **本地 `state/stats.json` 兼容与 v1→v2 迁移衔接（拟增补至基座 §5 / §6.1）**：
   - **v1 → v2 迁移**：将原 `appDataDir/books/stats.json` 的历史每日秒数迁入本机初始 `books/sync/stats/<myDeviceId>.json`（同时在 `backups/v1-<ts>/source/` 保留原件）；
   - **本机兼容缓存**：`rematerializeLocalLibrary()` 同步调用 `mergeStatsShards()`，将合并求和结果物化到内存及 `appDataDir/state/stats.json`（与 `localStorage["tauriview.readseconds"]`），现有 `src/shared/stats.ts` 的 `loadSeconds()`、今日目标环、连续天数、阅读见解无需改变展示逻辑即可读到双端总时长；
   - **注意防双计迁移**：`stats.ts` 现有的 `initStats()` 合并 `localStorage` 与 `stats.json` 时，需把「本机增量累加源」切换为本设备的 `DeviceStatsShard`，避免把合并后的多端总数再当成本机桶重复上报；
   - **纳入备份与传输**：`createBackup("pre-sync")` 自动备份 `books/sync/stats/`；Drive 同步层仅透传 `DeviceStatsShard`（与 `progress` 同用 15 秒防抖 + 关窗收尾，极低频率且单文件仅几 KB）。

### 3.5 Google Drive API v3 能力调用清单（逐项核对官方文档）

| 能力 | API 端点与关键参数 | 在本方案中的用途与边界说明 |
| --- | --- | --- |
| 账号与配额 | `GET /drive/v3/about?fields=user(displayName,emailAddress,permissionId),storageQuota` | 获取稳定账号 ID（`permissionId`）、可选邮箱及配额；容忍 `emailAddress` 和 `storageQuota.limit` 缺失 |
| 目录/全量索引 | `GET /drive/v3/files`（`pageSize=1000`，`fields=nextPageToken,files(id,name,mimeType,size,sha256Checksum,md5Checksum,createdTime,modifiedTime,headRevisionId,trashed,parents,appProperties)`） | **必须循环跟随 `nextPageToken` 直到其为空**；`createdTime` 用于并发创建根目录与重复 EPUB 去重时确定性选出最早创建者 |
| 创建目录 | `POST /drive/v3/files`（`mimeType: "application/vnd.google-apps.folder"` + `name` + `parents` + `appProperties`） | 初始化 7 个固定目录节点 |
| 小 JSON 分片上传/更新 | `POST /upload/drive/v3/files?uploadType=multipart`（新建） / `PATCH /upload/drive/v3/files/{id}?uploadType=media`（更新） | 仅上传/更新本设备的 `DeviceBookShard`、`DeviceProgressShard`、`DeviceLinksShard`、`DeviceStatsShard` 与 `device-info` |
| 大 EPUB 断点上传 | `POST /upload/drive/v3/files?uploadType=resumable` | **初始化请求 JSON body 必须携带 `name`、`parents`（`books/` 目录 ID）、`mimeType: "application/epub+zip"` 及完整 `appProperties`（`tv_type`, `tv_file_hash`, `tv_schema`）**，同时带 `X-Upload-Content-Type`、`X-Upload-Content-Length`；按 **4 MiB**（256 KiB × 16）分块 `PUT` + `Content-Range`，断点探针 `bytes */total`；Session URI 约 7 天有效，`404` 表示会话失效需重建 |
| EPUB 流式下载 | `GET /drive/v3/files/{id}?alt=media` + `Range: bytes=<offset>-` | 流式下载到 `state/drive-sync/tmp/<fileHash>.epub.part`，支持断点续传 |
| 校验和（`sha256Checksum`） | File 资源只读字段（官方定义 **if available**） | 若服务端返回了 `sha256Checksum` 则与本地 `fileHash` 严格比对；**若该字段缺失，不得直接视为校验失败或跳过校验**（上传侧核对 `size` 与本地流式读取哈希一致，后续补查；下载侧始终以本地落盘后 Rust 流式计算 SHA-256 匹配 `fileHash` 为唯一强校验依据） |
| 增量游标基线 | `GET /drive/v3/changes/startPageToken` | 首次全量 `files.list` **之前**获取基线 token，防止扫描窗口漏掉并发写入 |
| 增量变更拉取 | `GET /drive/v3/changes?pageToken=...&includeRemoved=true&restrictToMyDrive=true&fields=nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,size,sha256Checksum,md5Checksum,createdTime,modifiedTime,headRevisionId,trashed,appProperties))` | 循环跟随 `nextPageToken` 直到取得 `newStartPageToken`；官方定义 **page token 不会过期**，仅当收到错误体明确指示游标无效（如 400/404 游标损坏）或本地游标缺失时，降级执行「先取新 `startPageToken` + 全量 `files.list` 重建索引」 |
| 回收站/删除 | `PATCH /drive/v3/files/{id}` (`{"trashed": true}`) | 并发重复 EPUB 副本清理、全局删书 30 天宽限期满后移入回收站、用户手动清理已停用设备分片；谨慎使用永久 `DELETE` |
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
    E --> F[循环 files.list 跟随 nextPageToken 建全量远端索引]
    F --> G[拉取他设备 book_shard / progress_shard / links_shard / stats_shard 到 books/sync/]
    G --> H[调用基座 rematerializeLocalLibrary 执行 resolveBookComponents + mergeWorkGroup + mergeStatsShards]
    H --> I[仅推送本机已有的 authored 分片 与 远端缺失的本地 EPUB 绝不回写合并结果]
    I --> J[合并结果中缺失本地文件的 fileHash edition 按 ≤50MB 策略入下载队列]
    J --> K[原子提交 state/drive-sync/state.json pageToken=baselineToken]
```

**关键防竞态细节**：
1. **先取 `startPageToken`，再循环 `files.list`**：确保扫描窗口内其他设备的写入在下一次 `changes.list` 被捞回。
2. **并发建目录去重**：按 `appProperties has { key='tv_root' and value='tauriview-v2' } and trashed=false` 查出所有匹配目录，按 `(createdTime, id)` 字典序取最早者为唯一规范根目录，将其余空目录移入回收站。

### 4.2 后续增量同步（严守「只推本机 authored 分片、合并不回写」）

每次增量同步周期在全局单飞同步锁保护下，严格按 5 个阶段执行：

1. **Pull（拉取他设备增量分片与 EPUB 索引）**：
   - 使用 `state/drive-sync/state.json` 中的 `pageToken` 循环调用 `changes.list` 直到拿到 `newStartPageToken`。
   - 过滤变更项：
     - 忽略 `appProperties.tv_device === myDeviceId` 且 `headRevisionId` 匹配本机已上传记录的自回波变更（若出现同 `myDeviceId` 但 `fileId`/`headRevisionId` 与本机不符的未知远端文件——例如多机复用同一 `deviceId` 冲突副本——则**不忽略**，下载为 `<原名前缀>__drv_<fileId前8位>.json` 交由基座做同设备并集，见 §3.2）。
     - `tv_type === "epub"`：更新本地 `remoteEpubIndex[fileHash]`；若发现同 `tv_file_hash` 存在多个未删文件，按 `(createdTime, id)` 选最早且校验通过者作为主文件，将其余重复副本 `trashed=true`。
     - `tv_type` 为 `"book_shard"` / `"progress_shard"` / `"links_shard"` / `"stats_shard"`：对比本地缓存的 `headRevisionId`/`md5Checksum`，仅下载实际变化的他设备分片文件，通过基座适配器写入 `appDataDir/books/sync/` 对应位置（**绝不修改本机 authored 分片**，也绝不触发本地 Outbox）。
   - 若因错误体 `reason` 表明游标不可用（或本地游标丢失），自动降级执行一次「先取新 `startPageToken` + 全量 `files.list`（跟随 `nextPageToken`）重建索引」，仅拉取 `headRevisionId` 变动的文件。
2. **Materialize（触发基座重新物化，绝不回写远端分片）**：
   - 若本轮拉取到任何他设备分片：
     - 若本轮涉及新接入书目/链接或跨设备删除墓碑，先调用基座 `createBackup("pre-sync")`；
     - 调用 `adapter.rematerializeLocalLibrary()`：基座内部扫描 `books/sync/`（含同设备冲突副本），执行 `resolveBookComponents` + `mergeWorkGroup`（单书等价 `mergeBook`）+ `mergeStatsShards`，把合并结果**仅物化到内存、`state/library.v2.json` 与 `state/stats.json`**；
     - 从物化结果提取最新冲突/待定位摘要（`SyncNotice`）与各组件下缺失本地文件的 `fileHash` edition 列表（标记 `availability = "pending-download"` 并写入 `LocalEditionState.remote`）；
     - 若当前阅读器打开着发生更新的组件，派发轻量事件刷新内存中的高亮/书签列表与阅读时长展示（进度尊重基座「本机优先」原则）。
3. **Push Authored Shards（只推送本机 authored 分片）**：
   - 读取 `state/drive-sync/outbox.json`（仅记录本机用户操作或本机重定位 placement-only 写入所改动的**本机 authored 文件**）：
     - 条目仅限五类：`book_shard(bookId)`、`progress_shard(bookId)`、`links_shard`、`stats_shard`、`epub(fileHash)`。
   - 对每个脏 JSON 分片：
     - 通过 `adapter.readOwnAuthoredShard(...)` 读取本机 authored 文件原文，计算内容 SHA-256；若与上次已上传的 `lastUploadedSha256` 相同则**跳过上传**；
     - 否则 `PATCH`（已有 `driveFileId`）或 `POST multipart`（首次）上传到 `TauriView/data/...`，记录新 `headRevisionId` 与 `lastUploadedSha256`。
   - **关键约束（P1-1）**：合并（Step 2）本身**绝不**向 `outbox.json` 写条目，也**绝不**把合并后的批注/书签/进度/统计总和写回本机 authored 分片！只有用户显式操作（在冲突 UI 中合并/选用/确认删除、新增或编辑批注、翻页、新增阅读时长、确认或撤销 `ManualWorkLink`）或本机完成跨版本重定位写出的 placement-only 记录，才会产生新的本机 authored 分片变化并进入 Outbox。
4. **Drive Transfer Queue（EPUB 传输队列与 JSON 同步解耦）**：
   - 后台独立队列执行本地新 EPUB 上传与远端缺失 `fileHash` edition 下载，避免百兆漫画 EPUB 阻塞另一本书的批注秒级同步。
5. **Ack（提交游标与清理 Outbox）**：
   - 本轮 Pull + Materialize + JSON Push 成功后，原子更新 `state/drive-sync/state.json` 的 `pageToken = newStartPageToken`，并按入队单调序号（`outboxSeq <= pushedSeq`）清除已推送的 Outbox 条目（同步期间用户新产生的更高序号改动绝不会被误清）。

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
1. 触发条件（已拍板策略）：基座物化后的组件 `editions[]` 中，存在本机 `availability !== "local"` 且 `remoteEpubIndex[fileHash]` 已知的 edition（且所属组件未被全局删除、未在本机隐藏）：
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
| 本机写入 `DeviceBookShard`（批注/书签/书目 override）或 `DeviceLinksShard` | 写入 `outbox.json`，触发轻量同步 | 防抖 **3 秒** |
| 本机写入 `DeviceProgressShard`（翻页进度）或 `DeviceStatsShard`（阅读时长） | 标记对应分片脏 | 基座本机落盘防抖；Drive 推送防抖 **15 秒**，关闭书籍返回书架时立即 flush |
| 本机新安装 EPUB（`sync_install_epub` 成功且已出同步身份） | EPUB 入上传队列 + 3 秒后推对应 `DeviceBookShard` | 后台低优先级，不阻塞阅读 |
| 窗口回到前台（focus/visible） | 轻量 `changes.list` Pull | 距上次成功同步 > **60 秒**才触发 |
| 应用运行中定时检查 | 静默 `changes.list` Pull | 每 **5 分钟**一次 |
| 用户点「立即同步」 | 跳过防抖执行完整增量周期 | 若已在运行则合并为一次 follow-up |
| 关闭窗口（`beforeClose`） | 先等基座 `flushStorage()`，再尝试收尾进行中的轻量 JSON 推送 | 最多等 **2.5 秒**，超时立即放行；EPUB 传输取消并保留断点 |

### 4.5 防止同步回环（四道防线）

1. **合并不回写本机 authored 分片（根本保证）**：Drive 拉取他设备分片只触发基座本机物化，绝不写本机 authored 分片（包括统计求和结果绝不写回本机 `DeviceStatsShard`），从根源切断同步死循环与统计重复叠加。
2. **写入源隔离**：Drive 拉取落盘他设备分片不进入 `outbox.json`；只有本机 authored 写操作才入 Outbox。
3. **变更流自过滤**：`changes.list` 忽略 `tv_device === myDeviceId` 且 `headRevisionId` 匹配本机已上传记录的条目。
4. **内容指纹短路**：上传本机 authored 分片前核对内容 SHA-256，与 `lastUploadedSha256` 一致则直接跳过。

### 4.6 删除、墓碑传播与误删防护（对齐基座 D9 / D12 / §7.2，已拍板）

1. **批注 / 书签删除**：由基座在当前设备 `DeviceBookShard` 追加 `delete` revision 墓碑，Drive 层只负责上传该分片；并发「删除 vs 修改」冲突完全由基座裁决。墓碑清理严格遵循基座 D9（默认不自动清理；仅显式维护操作且满足 ≥ 180 天 + 全设备水位覆盖时才允许清理）。
2. **本机移除书籍（书架默认「移除」）**：
   - 基座设置 `LocalBook.hiddenOnThisDevice = true` 并删除本机文件/封面/缓存，**不改写同步分片、不写全局墓碑**。
   - Drive 层不推送任何删书指令，不删除云端 EPUB，其他设备完全不受影响；后续用户恢复显示或重新导入时可从 Drive 重新下载该 `fileHash` edition。
3. **从所有设备删除书籍（显式操作）与 30 天远端 EPUB 宽限期**：
   - 基座在当前设备 `DeviceBookShard` 写入 `meta.deleted = FieldStamp(true)`（默认**不删除**批注/书签/进度分片），Drive 层将该分片推送到云端。
   - **远端 EPUB 30 天宽限期回收（仅适用此场景）**：
     - 远端 `.epub` 文件**不立即删除**，保留 **30 天宽限期**；
     - 宽限期满后，仅当同时满足：① 该 `fileHash` **未被**任何其他未删组件/书目引用；② 当前物化态 `deleted === true` 且无复活 stamp；③ 所有已知设备的分片已同步超过该删除时间，才将该远端 `.epub` 移入 Google Drive 回收站（`trashed=true`，不执行不可逆 `DELETE`）；
     - 批注/书签/进度/统计分片**永不**因删书而由 Drive 层自动清理，保持与基座 §7.2「删书不删批注分片」完全一致。
4. **Drive 端外部手动误删防护**：
   - 若用户在 Google Drive 网页版手动删除了 `TauriView/` 里的 `.epub` 或分片 JSON，`changes.list` 收到 `trashed=true` / `removed=true` 时，**严禁将其视为应用内删书墓碑去删除本地书籍或本地分片**！
   - 正确行为：本地书库与全部基座分片原封不动，状态产生 `cloud_file_missing` 告警，提供「一键重新上传修复云端」。
5. **停用设备分片清理**：
   - 本期**不做**自动 90 天清理（避免破坏基座 D9 墓碑水位判定）；仅在设置页提供手动「移除已停用设备」选项，操作前明确提示确认。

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
| **游标不可用 / 损坏** | `changes.list` 返回错误体指示 token 无效或本地丢失 | 先调 `changes.getStartPageToken` 获取新基线，再循环 `files.list`（跟随 `nextPageToken`）全量重建索引 |
| **EPUB 校验失败** | 本地下载后 SHA-256 != `fileHash` 或上传后 `sha256Checksum` 不匹配 | 下载删 `.part` 重试；上传将残件 `trashed=true` 后重传 |

### 4.8 同步前本地备份与回滚（复用基座 §5.2 / §5.6）

Drive 同步层**不再另建 v1 备份目录或自定义清单**，而是直接调用基座提供的统一备份机制：

- **自动触发点**：首次接入 Google Drive 执行全量初始化前；以及后续增量同步拉取到跨设备删书墓碑或大批量变更（如涉及 ≥ 5 本书）准备物化前。
- **调用方式与内容**：调用基座 `createBackup(port, "pre-sync", Date.now())`，落盘到 `appDataDir/backups/sync-<UTC 时间戳>/`：
  - `manifest.json`（仅记录 `books/files/<fileHash>.epub` 的 hash 与 size 引用，不复制 EPUB 二进制）；
  - `device.json` 副本；
  - `state/library.v2.json` 副本；
  - `books/sync/` 下全部 JSON 分片副本（`books/`、`links/`、`stats/`）。
  - 保留策略沿用基座常量：`BACKUP_KEEP_SYNC = 5`、`BACKUP_SYNC_MAX_AGE_DAYS = 30`、最新一份永不自动删除。
- **回滚流程**：
  1. 暂停 Drive 同步调度器并取消进行中的传输；
  2. 调用基座 `restoreBackup(port, backupId)` 恢复 `device.json`、`state/library.v2.json` 与 `books/sync/` 分片，并校验 `books/files/<fileHash>.epub` 存在性；
  3. 刷新前端书架、阅读统计与阅读器状态；
  4. 将同步状态置为 `paused_manual`，等待用户确认后再手动恢复同步（防止一回滚立即又拉回远端分片）。

### 4.9 同步状态与用户反馈数据模型（按 `BookId` + `fileHash` 分层）

以下接口位于 `src/shared/drive-sync/types.ts`（仅设计接口，不实现 UI）：

```ts
import type { BookId, DeviceId, HashHex, RemoteFileRef } from "../sync/schema";

export type SyncGlobalState =
  | "disabled"
  | "unauthenticated"
  | "idle"
  | "syncing"
  | "paused_offline"
  | "paused_manual"
  | "auth_expired"
  | "error";

/** 按组件规范 BookId 聚合的书籍级同步状态 */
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

### 4.10 与合并基座的适配接口契约（完全对齐 `sync-foundation.md@7ba6887` + 统计分片）

Drive 同步引擎通过如下 `SyncFoundationAdapter` 接入基座，**所有方法均直接围绕基座真实数据对象（`BookId`、`fileHash`、`BookComponent`、`DeviceBookShard`、`DeviceProgressShard`、`DeviceLinksShard`、`DeviceStatsShard`、`WorkMergeOutput`）设计，与 §4.2 正文调用逐一对应**：

```ts
import type {
  BookComponent,
  BookId,
  DeviceId,
  EditionAvailability,
  HashHex,
  MergedStatsOutput,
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
   * conflictSuffix 非空时写入 <原名前缀>__drv_<suffix>.json，由基座同设备并集规则吸收。
   */
  writeRemoteShardToSyncRoot(
    ref: AuthoredShardRef,
    rawJson: string,
    conflictSuffix?: string,
  ): Promise<void>;

  /**
   * 扫描 books/sync/（含同设备冲突副本）并调用基座 resolveBookComponents + mergeWorkGroup
   * （单书等价 mergeBook）+ mergeStatsShards，将合并结果仅物化到本机内存、state/library.v2.json
   * 与 state/stats.json。绝不向任何 authored 分片回写合并结果。
   */
  rematerializeLocalLibrary(): Promise<{
    components: BookComponent[];
    mergedWorks: WorkMergeOutput[];
    mergedStats: MergedStatsOutput;
    missingEditions: EditionDownloadCandidate[];
    /** 被全局删除（meta.deleted=true）且未被其他未删组件引用的远端 fileHash 及其删除时间 */
    globallyDeletedEditions: Array<{ fileHash: HashHex; deletedAt: number; allKnownDevicesConverged: boolean }>;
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
>   3. 另一端拉取分片后调用 `rematerializeLocalLibrary()`：基座 `resolveBookComponents` 将其归为同一 `BookComponent`，`mergeWorkGroup` 合并全部 `editions[]`、按 `byDevice` 保留两端进度（带 `editionFileHash`），并在打开/下载后执行跨版本/跨章节重定位并写入 `placedKey`（以本机 placement-only 分片推送，驱动两端按 `placedKey` 自动归并同选区批注）。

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
│   └── drive_sync_bridge.rs         # 【macOS 平台层】open 拉起白名单授权 URL + Keychain SecretStore (keyring apple-native)
└── windows/
    ├── mod.rs                       # 暴露 drive_sync_bridge()
    └── drive_sync_bridge.rs         # 【Windows 平台层】ShellExecuteW 拉起白名单 URL + CredMan SecretStore (keyring windows-native)

src/shared/
├── sync/                            # 【基座模块】schema/text/clock/identity/merge/relocate/layout/backup/migrate
├── drive-sync/                      # 【Drive TS 共享层：零平台判断】
│   ├── types.ts                     # SyncStatusSnapshot、BookSyncStatus、EditionTransferState、SyncFoundationAdapter
│   ├── foundation-adapter.ts        # 连接 storage.ts 与 src/shared/sync/* 实现 SyncFoundationAdapter
│   ├── client.ts                    # 封装 invoke("drive_*") 与 Tauri Channel（浏览器 dev 模式安全降级）
│   ├── outbox.ts                    # state/drive-sync/outbox.json 持久化与防抖（3s/15s/5min）调度
│   └── engine.ts                    # 纯状态机与 Pull→Materialize→Push→Transfer→Ack 编排（可注入 Mock）
├── storage.ts                       # 暴露基座 authored 写入事件钩子与 rematerializeLocalLibrary()
├── main.ts                          # boot() 启动后挂载 Drive 同步；onBeforeClose 接入 2.5s 优雅收尾
└── settings-ui.ts                   # 挂载 data-pane="sync" 设置页签（连接/退出、50MB 阈值、自定义 Client、手动重置 deviceId）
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
| `drive_list_files(query)` | TS → Rust | 循环跟随 `nextPageToken` 返回全量匹配文件（含 `createdTime`） |
| `drive_read_json(fileId)` / `drive_upsert_json(...)` / `drive_trash_file(fileId)` | TS → Rust | 基座分片 JSON 读写与回收站操作 |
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
| Drive 同步状态（`activeAccountId`, `rootFolderId`, `pageToken`, `remoteIndex`, `resumableSessions`） | `appDataDir/state/drive-sync/state.json` | 否 | 位于 `books/` 之外，原子写入 |
| 本地待推送 Outbox | `appDataDir/state/drive-sync/outbox.json` | 否 | 仅记录本机 authored 分片与新 EPUB |
| EPUB 下载临时分片 | `appDataDir/state/drive-sync/tmp/<fileHash>.epub.part` | 否 | 校验通过后原子 `rename` 至 `books/files/<fileHash>.epub` |
| 同步前备份 | `appDataDir/backups/sync-<ts>/` | 否 | 直接复用基座 `createBackup("pre-sync")` |
| 同步对象（EPUB + 基座分片） | `appDataDir/books/files/` 与 `appDataDir/books/sync/` | **是** | 与 `My Drive/TauriView/{books,data}` 1:1 映射 |

---

## 6. 分阶段实施计划、测试验证与待确认项

### 6.1 分阶段实施路线

#### Phase 0：契约锁定与前置条件
- 依赖基座完成 Schema v2 落地（`books/files/`、`books/sync/`、`resolveBookComponents`、`mergeWorkGroup`、`createBackup`），并在基座文档与代码中补齐 §3.4 定义的按设备分桶阅读时长统计契约（`DeviceStatsShard` + `mergeStatsShards`）。
- 锁定本文 §4.10 `SyncFoundationAdapter` 接口与字段签名。
- 准备 Google Cloud Console Desktop OAuth Client 并规划 Production 同意屏幕验证材料。

#### Phase 1：Rust Drive/OAuth 底座 + TS 同步引擎骨架（离线 Mock 可全测）
- **交付**：
  - `src-tauri/src/shared/drive_sync/*` + `macos/drive_sync_bridge.rs` + `windows/drive_sync_bridge.rs`。
  - `src/shared/drive-sync/{types,client,outbox,engine}.ts`（基于可注入 Mock `DriveTransport` 与 Mock `SyncFoundationAdapter`）。
- **验证**：
  - Rust 单测 + 本地 `tokio` Mock OAuth/Drive Server：验证 PKCE + Loopback 回调、单飞 401 刷新、`invalid_grant`、429 退避、`files.list` 多页 `nextPageToken` 翻页与 `createdTime` 去重、resumable 初始化 metadata + `308` 断点续传、`sha256Checksum` 存在/缺失双分支、Range 下载与本地 SHA-256 校验失败拒绝。
  - TS 纯函数单测（`tests/drive-sync-engine.test.cjs`）：验证首次初始化、增量 Pull→Materialize→Push→Ack、**严禁把合并结果回写本机 authored 分片**、四道防回环防线、同 `deviceId` 冲突副本不丢弃、异常文件隔离。
  - 真实 Google 账号冒烟测试：实测 loopback `redirect_uri` 与 `client_secret` Optional 行为、完成授权/重启恢复/退出撤销。

#### Phase 2：接入合并基座的阅读数据与统计双向同步（多 edition + 工作组件）
- **交付**：
  - 实现 `src/shared/drive-sync/foundation-adapter.ts`，对接基座 `storage.ts`、`resolveBookComponents`、`mergeWorkGroup`、`mergeStatsShards`、`createBackup("pre-sync")`、`restoreBackup`。
  - 跑通 `TauriView/data/books/<bookId>.<deviceId>.json`、`progress.<deviceId>.json`、`data/links/<deviceId>.json`、`data/stats/<deviceId>.json` 双向增量同步。
- **验证**：
  - 双设备 Mock 与真实 Drive 测试：覆盖**同一 `bookId` 不同 `fileHash` edition** 的批注/书签/按设备进度同步、**强提示确认 `ManualWorkLink` 链接分片同步与跨章节重定位去重**、**双端同日阅读时长按设备分桶求和（无重复翻倍）**、本机移除不传播与全局删除保留批注。

#### Phase 3：EPUB 文件本体双向同步 + 断点传输 + 状态设置接入
- **交付**：
  - 接入 EPUB Resumable Upload、秒传去重、缺失 `fileHash` edition 按策略（单书无本地版本时 ≤ 50 MB 自动下、> 50 MB 按需下；同组件已有本地 edition 时远端额外 edition 默认按需下）流式下载、磁盘/云盘配额检查、Drive 端误删防护与全局删书 30 天宽限期移入回收站。
  - 在设置页新增 `data-pane="sync"`（同步状态、账号连接、50 MB 阈值/下载策略、高级自定义 Client、手动清理停用设备、手动重置 `deviceId`、备份回滚入口）。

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
- [ ] **同一 `bookId` 不同 `fileHash` edition 同步（P2-5）**：macOS 导入排版 A、Windows 导入正文一致但字节不同的排版 B → 同步后确认两端书架合并为**同一张卡片**（2 个 editions），批注跨版本重定位成功、无法定位的进入待定位清单且原文/笔记完整，两端阅读进度按设备保留在 `byDevice` 且打开时本机优先。
- [ ] **不同正文指纹的手工同书链接（`ManualWorkLink`）同步**：macOS 与 Windows 各自导入正文指纹不同但书名+作者（或 ISBN）相同的两本书 → 确认前保持独立 → macOS 手工确认同书写入 `data/links/<deviceId>.json` → 同步到 Windows → 两端均合并为同一组件，跨章节重定位并按 `placedKey` 归并同选区批注；撤销链接后两端恢复独立且批注不丢。
- [ ] **阅读时长统计按设备分桶求和**：同一天在 macOS 读 10 分钟、Windows 读 15 分钟 → 各自推送自己的 `data/stats/<deviceId>.json` → 双向同步后两端均显示今日 25 分钟；反复多次同步后仍为 25 分钟（无翻倍、无回写污染）。
- [ ] **不回写校验与防回环**：双端离线分别编辑同一本书的不同章节批注、同文本不同笔记、同笔记不同版本 → 同时联网同步 → 验证合并不修改本机 authored 分片（`DeviceBookShard` 只含本设备 authored revisions）、无覆盖丢失、无同步死循环。
- [ ] **大文件断点续传与 50 MB 分级下载**：导入 > 30 MB EPUB，上传至 ~50% 断网/杀进程 → 恢复后从断点续传且落地 SHA-256 一致；> 50 MB 书籍在另一端呈 `cloud_only`，离线点击给出清晰提示，联网点击立即优先下载并打开。
- [ ] **本机移除 vs 从所有设备删除书籍**：macOS 执行默认「从书架移除」→ 确认 Windows 书架与云端 EPUB 均不受影响；macOS 执行「从所有设备删除书籍」→ 确认 Windows 书架隐藏该书但批注分片未删除、云端 EPUB 处于 30 天宽限期未立即物理销毁。
- [ ] **PDF 隔离**：本地导入 1 本 PDF → 同步后确认 Drive `TauriView/` 中无该 PDF 文件与分片，本机 PDF 阅读不受影响。
- [ ] **Drive 端误删防护**：在 Drive 网页版手动删除 `TauriView/data/` 或 `books/` 内某文件 → 客户端增量同步 → 本地书库与分片未被清空，出现 `cloud_file_missing` 提示并可一键修复上传。
- [ ] **撤权恢复与同步前备份回滚**：在 Google 安全页撤销授权 → 本地离线继续写批注 → 重新授权后离线批注无损上传；执行基座 `restoreBackup` 回滚 → 恢复到 `backups/sync-<ts>/` 且同步自动保持 `paused_manual`。
- [ ] **退出登录**：退出登录 → 本地书籍、分片、统计与批注完整保留，系统凭据库条目已清除。

### 6.4 主要风险与仅余待确认项

#### 主要技术与产品风险
1. **Google OAuth 同意屏幕验证与 7 天测试期**：Testing 状态外部应用的 `refresh_token` 7 天过期；公开分发前需切至 Production（选 `drive.file` 避免 CASA 高门槛审计）。
2. **macOS ad-hoc 签名与 Keychain**：开发版 `"signingIdentity": "-"` 重编后 Keychain 可能重新弹窗授权；正式发布需配置 Developer ID 签名。
3. **用户手动往 Drive `TauriView/books/` 拖书**：受限于最小权限 `drive.file` scope，外部拖入文件对应用不可见，须在 `README.txt` 与设置页提示通过应用导入。
4. **基座阶段耦合**：Drive 同步依赖基座 Schema v2、冲突 UI（基座 P2-4 门禁）及 §3.4 的 `DeviceStatsShard` 契约先行就绪；Phase 2 不得在基座冲突 UI 未落地前对含冲突分片开放兼容写路径。

#### 决策确认总表

| # | 议题 | 状态 | 最终方案 / 默认推荐 |
| --- | --- | --- | --- |
| 1 | **Drive 目录可见性与权限** | **已拍板** | 可见目录 `My Drive/TauriView/{books,data}` + 单一 `drive.file` scope |
| 2 | **OAuth Client 分发方式** | **已拍板** | 官方内置 Client + 设置高级区支持自填自定义 Client（Phase 1 实测纯 PKCE 可省略 `client_secret` 则省略） |
| 3 | **云端新书下载策略** | **已拍板** | ≤ 50 MB 自动后台下载、> 50 MB 按需点击下载（同组件已有本地 edition 时远端额外 edition 默认按需下载，设置可改） |
| 4 | **跨设备删书后远端 EPUB 处理** | **已拍板** | 默认「移除」仅本机不传播；显式「从所有设备删除书籍」后远端 EPUB 保留 **30 天宽限期**再移入回收站，批注分片不删 |
| 5 | **阅读时长统计同步** | **已拍板** | 同步，采用按设备分桶求和（`books/sync/stats/<deviceId>.json` ↔ `TauriView/data/stats/<deviceId>.json`；待基座按 §3.4 补齐契约） |
| 6 | **本地同步根目录位置**（接续基座 D1） | **待老爷最终确认** | **推荐采用 `appDataDir/books/` 作为本机书库与同步根**（`state/`、`backups/`、`device.json` 与 `state/drive-sync/` 均在 `books/` 外），云端对应 `My Drive/TauriView/{books,data}`；备选为 `Documents/TauriView/` |
