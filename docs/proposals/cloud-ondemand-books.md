# 云端按需书籍与本地空间自动优化设计方案

> 文档状态：已确认并实现（Item #209，v0.2.1+ 基线；实现偏差见文末「实现落地说明」）  
> 适用版本：TauriView v0.2.1+（基于现有合并基座 `docs/sync-foundation.md` Schema v2 与 `docs/google-drive-sync.md` Google Drive 同步架构）  
> 适用平台：macOS（原生 Apple 中性风格）/ Windows（统一状态语义与桌面适配）  
> 配套可交互原型：[docs/prototypes/cloud-ondemand-books.html](../prototypes/cloud-ondemand-books.html)

> **已确认决策（老爷拍板，均采用推荐项）**
> 1. **自动释放默认关闭**：首次连接 Google Drive 同步成功后，在书架展示轻量引导卡片询问是否开启自动优化；开启时联动将云端新书下载策略设为「仅按需下载」。
> 2. **WebP 封面缩略图同步纳入首期**：`My Drive/TauriView/data/covers/`（`tv_type=cover`，按 `tv_file_hash` 去重，约 30KB/本），本机缩略图缓存 `state/covers/<bookId>.thumb.webp`。
> 3. **PDF 本地硬锁永不释放**：`kind="pdf"` / 非 `syncable` 版本自动与手动均硬拦截；PDF 云同步另立项，本期不做。
> 4. **手动释放确认框保留「不再提示」勾选**：勾选后仅影响后续单本手动释放的二次确认，仍每次执行实时云端 SHA-256 复检。

---

## 1. 需求理解与可行性结论

### 1.1 核心诉求拆解

用户在开启 Google Drive 云同步后，希望解决**本地磁盘占用随书库增长而膨胀**的问题：

1. **云端落稳后释放本地大文件**：当书籍已可靠同步至 Google Drive 后，对「非在读状态」的书籍自动或手动删除本地电子书正文文件（EPUB，未来扩展至 PDF），不再长期占用本地存储。
2. **书架完整保留，视觉克制干净**：本地文件被释放后，书籍**仍在首页、全部图书、正在阅读、收藏、搜索、批注等所有列表中正常展示**——封面缩略图完整显示（不灰化、不盖大块遮挡物），仅在封面下方信息栏展示克制的**线框云朵图标**（对标 Apple Books 卡片样式）表明「仅在云端，未下载本地」。
3. **点击按需下载，数据永不丢失**：点击「仅云端」书籍时按需从云端拉取正文并校验完整性后自动打开；释放本地文件前后，**书目元数据、封面缩略图、阅读进度、批注/高亮、书签、阅读时长统计均完整保留且离线可见**。

### 1.2 基于现有代码架构的可行性评估

经只读核查当前仓库（`src/shared/storage.ts`、`src/shared/sync/schema.ts`、`src/shared/drive-sync/engine.ts`、`src/shared/drive-sync/foundation-adapter.ts`、`src/shared/main.ts`），**整体高度可行，与现有 v2 基座和 Drive 同步引擎天然契合**，同时存在 **3 个必须在设计期显式处理的关键架构点**：

| 架构点 | 现状（v0.2.1） | 本方案必须补齐的设计 |
| --- | --- | --- |
| **1.「移除」与「释放本地文件」语义分离** | 现有 `removeLocalBook()` 会写 `hiddenOnThisDevice = true` 并删除封面，使书籍从书架彻底消失。 | 新增独立动作 **`evictLocalEdition`（释放本地文件）**：只删 `books/files/<fileHash>.epub`，**严禁**写 `hiddenOnThisDevice`、**严禁**写 `meta.deleted`、**严禁**删 `state/covers/<bookId>.cover` 与 `books/sync/` 分片。 |
| **2. 避免「自动卸载 ↔ 自动下载」乒乓循环** | 现有 `DriveSyncConfig.autoDownloadMaxMb` 默认 `50 MB`，同步引擎会对缺失的 `≤ 50 MB` 书籍自动后台下载。若自动释放删掉一本 12 MB 的未读书，下一轮同步会立刻把它又下回来。 | 在 `LocalEditionState` 中引入显式状态区分（`evicted` / `evictedBy` / `pinnedLocal`），并与自动下载策略联动：自动优化开启时，非在读书籍与用户手动释放的书籍**绝不**被后台自动重新下载，仅在用户主动点击打开或点击「下载」时按需拉取。 |
| **3. 跨设备封面展示与 PDF 安全边界** | ① 现有方案不上传 `.cover`，封面由各端从本地 EPUB 抽取；同机释放可保留本地封面，但**另一台从未下载过原书的设备**会缺封面。<br>② 当前 v0.2.1 **仅 EPUB 支持 Google Drive 同步**（`syncable === true`），PDF 仍在 `state/legacy/pdf/` 纯本机存储。 | ① 建议在 Drive `data/covers/` 增加轻量缩略图同步（WebP，≤ 60 KB），让从未下载过原书的设备也能展示完整封面；无网/未同步封面时优雅回退至精排文字封面。<br>② **严格执行安全红线**：在 PDF 接入云同步前，PDF 永远视为「本机唯一副本」，**绝对禁止自动或手动释放本地文件**；状态模型与清理管道按格式无关设计，待后续 PDF 云同步落地后无缝开启。 |

---

## 2. 状态模型与数据流设计

### 2.1 三种「删除/清理」操作语义边界（核心防混淆矩阵）

为彻底避免用户与开发者混淆，产品文案与底层 API 必须严格区分以下三类操作：

| 维度 | **释放本地文件（本次新增）** | **从本机书架移除（既有）** | **从所有设备删除（既有）** |
| --- | --- | --- | --- |
| **UI 推荐文案** | `释放本地文件`（副文案：保留在书架与云端） | `从本机书架移除` | `从所有设备删除…` |
| **底层动作** | `evictLocalEdition(bookId)` | `removeLocalBook(bookId)` | `deleteBookEverywhere(bookId)` |
| **删除 `books/files/<hash>.epub`** | 是（校验云端安全后） | 是 | 是（本地立即删，云端走 30 天保守 GC） |
| **删除 `state/covers/<id>.cover`** | **否（必须保留）** | 是 | 是 |
| **书架列表继续显示** | **是（带云朵图标）** | 否（`hiddenOnThisDevice=true`） | 否（`meta.deleted=true`） |
| **批注 / 书签 / 进度 / 统计** | **全部保留，离线可看可导出** | 保留分片（本机隐藏书目） | 默认保留分片 |
| **影响其他设备 / 云端文件** | **完全不影响**（纯本机状态） | 完全不影响 | 同步全局删除墓碑 |
| **适用前提** | 必须已验证云端存在且完整 | 无 | 无 |

### 2.2 书籍状态二维正交模型

一本书在界面上的表现由两个**相互独立**的维度决定，绝不混用：

1. **阅读状态维度（跨设备同步，来自基座合并视图 `MergedBook` + `ProgressState`）**：
   - `unstarted`（未开始：`percent <= 0.001`）
   - `reading`（正在阅读：`0.001 < percent < 0.99`）
   - `done`（已读完：`percent >= 0.99`）
2. **本机文件驻留维度（严格设备私有，存于 `state/library.v2.json`，永不跨设备同步）**：

```ts
// 扩展 src/shared/sync/schema.ts 中的 LocalEditionState（概念设计）
export type LocalAvailability =
  | "local"             // 本地文件就绪可读
  | "cloud-only"        // 仅云端（从未在本机下载，或已被自动/手动释放）
  | "downloading"       // 运行态：正在按需下载（不落盘）
  | "missing";          // 异常态：预期在本地但文件缺失且云端无确认副本

export interface LocalEditionState {
  fileHash: HashHex;
  localPath?: string;
  size?: number;
  availability: "local" | "missing" | "pending-download" | "evicted";
  // 新增设备私有字段（仅存于 state/library.v2.json，绝不写入 books/sync/）
  pinnedLocal?: boolean;        // 用户手动「始终保留在本地」，免受自动释放
  lastOpenedLocalAt?: number;   // 本机最近一次打开/关闭阅读时间（用于保护窗）
  downloadedAt?: number;        // 本机下载或导入时间（用于 24h 冷却保护）
  evictedAt?: number;           // 最近一次释放本地文件的时间
  evictedBy?: "auto" | "manual";// 释放来源：manual 释放永不被后台自动下回
  remote?: RemoteFileRef & {
    verifiedSha256?: HashHex;   // 远端确认匹配的 SHA-256
    verifiedSize?: number;      // 远端确认匹配的字节数
    verifiedAt?: number;        // 最近一次远端完整性复检时间戳
  };
}
```

> **向后兼容说明**：若希望最小化 schema 枚举变更，可将 `evicted` 兼容映射到现有 `"pending-download"` + `evictedBy: "auto" | "manual"` 字段；对外 UI 状态 `BookSyncStatus` 统一呈现为 `"cloud_only"`，对旧版本只读安全无破坏。

### 2.3 核心状态机与数据流

```mermaid
stateDiagram-v2
    [*] --> LocalOnly: 本地导入 EPUB / PDF
    LocalOnly --> Uploading: 开启云同步，入 Outbox
    Uploading --> LocalSynced: 上传完成 + 远端 SHA-256 校验通过
    Uploading --> LocalOnly: 离线 / 失败（保留本机副本，绝不释放）

    LocalSynced --> LocalPinned: 用户标记「始终保留在本地」
    LocalPinned --> LocalSynced: 取消固定

    LocalSynced --> CloudOnly: 满足「非在读」策略自动释放\n或用户手动「释放本地文件」\n（先过四重安全门禁）
    [*] --> CloudOnly: 其他设备同步来新书元数据\n（按需模式未下载正文）

    CloudOnly --> Downloading: 点击卡片打开 / 点击云朵下载 / 批量下载
    Downloading --> LocalSynced: 流式写入 .part → SHA-256 校验 → 原子落盘\n（写入 downloadedAt 启动保护窗）
    Downloading --> DownloadFailed: 断网 / 401 / 磁盘满 / 云端文件缺失 / 校验失败
    DownloadFailed --> Downloading: 点击重试 / 修复授权后重试
    DownloadFailed --> CloudOnly: 取消

    LocalSynced --> LocalOnly: 检测到 Drive 端误删（cloud_file_missing）\n立刻锁死本机副本并提示重传
```

### 2.4 本地文件释放与按需下载数据流

1. **安全释放流（`LocalSynced → CloudOnly`）**：
   - 触发源：同步周期结束后的后台轻量评估（自动）、或用户点击「释放本地文件 / 立即清理」（手动）。
   - 前置检查：是否被「在读保护规则」命中 → 是否被「四重数据安全门禁」放行 → 目标文件是否未被当前阅读器句柄占用。
   - 执行动作：
     1. 确认封面 `state/covers/<bookId>.cover` 已存在（若本地尚无封面且本机有 EPUB，**先抽取并落盘封面再删 EPUB**！）；
     2. 保留 `LocalBook.caches.tocMap`（供批注列表展示章节名），可选清理大体积派生阅读排版缓存（如 `readingIndex` / `pagination`）；
     3. 更新 `state/library.v2.json` 将该 edition 置为 `evicted`（记录 `evictedAt`、`evictedBy`），原子落盘；
     4. 删除 `books/files/<fileHash>.epub`（若存在多 edition 的组件，按 edition 逐一校验后再删）；
     5. 刷新书架计数（`仅云端`、`已下载`）与侧边栏/卡片状态，**不触发任何 Outbox 事件**。
2. **按需下载流（`CloudOnly → Downloading → LocalSynced`）**：
   - 触发源：点击书架卡片（下载并打开）、点击卡片云朵图标（原地下载不打开）、多选批量下载、或右键菜单「下载到本地」。
   - 前置检查：网络可用 + Google Drive 已连接且授权有效 + 本机剩余空间 `≥ size * 1.2 + 50 MiB`。
   - 执行动作：
     1. 调用 `DriveSyncEngine.requestPriorityDownload(bookId)`；
     2. Rust 侧流式下载至 `state/drive-sync/tmp/<fileHash>.epub.part`，通过 IPC Channel 实时推送 `loadedBytes / totalBytes`；
     3. 下载完成后计算本地 SHA-256 与预期 `fileHash` 比对；不匹配则删除 `.part` 并报错重试；
     4. 校验通过后原子移动至 `books/files/<fileHash>.epub`，更新 `availability = "local"` 与 `downloadedAt = now`、`lastOpenedLocalAt = now`；
     5. 若缺少封面则顺手补抽封面；若用户是通过点击卡片打开触发，立即交由阅读器无缝打开并定位至上次阅读进度（`ProgressState.latest`）。

---

## 3. 「在读状态」判定与清理/保留策略

### 3.1 「在读状态」精准定义（本地必须保留的白名单）

凡满足以下**任意一条**的书籍，均视为**受保护的本地保留书籍**，自动清理**一律跳过**（其中前 2 条连手动清理也做强保护或明确提示）：

| 优先级 | 保护规则 | 判定条件 | 自动清理 | 手动单个释放 |
| --- | --- | --- | --- | --- |
| **P0（硬锁）** | **当前正在阅读中** | `book.id === currentOpenReaderBookId`（当前阅读窗口已打开此书） | 严禁 | 提示「请先关闭阅读中的书籍」或确认关闭后释放 |
| **P0（硬锁）** | **本机唯一副本 / 未完成同步** | 非 `syncable`（如当前 PDF）、未登录/关闭云同步、Outbox 有待传分片或 EPUB、云端缺失 `cloud_file_missing` | 严禁 | **置灰不可点**，悬浮说明原因 |
| **P1** | **手动固定本地保留** | `pinnedLocal === true`（用户在卡片菜单勾选「始终保留在本地」） | 严禁 | 允许（释放时同时解除固定，弹窗提醒） |
| **P1** | **继续阅读主书** | 首页「继续阅读」Hero 卡片展示的最近主书（`lastRead().id`） | 严禁 | 允许（弹窗二次确认） |
| **P2** | **活跃在读书籍** | `status === "reading"`（`0.1% < percent < 99%`）**且** `now - lastReadAt <= keepRecentDays`（默认 **14 天**） | 严禁 | 允许 |
| **P2** | **最近阅读保底数量** | 按最近阅读时间降序的前 **N 本**在读书（默认 **3 本**，避免出差两周没看书回来把当前在读的几本全清掉） | 严禁 | 允许 |
| **P3** | **新入库 / 刚下载冷却窗** | `now - max(downloadedAt, addedAt) < 24 小时`（防止刚导入或刚手动点完下载，还没来得及翻开就被自动清掉） | 严禁 | 允许 |

> **关键细节：跨设备进度对「在读」的影响**  
> 如果用户在 Windows 上今天刚翻开《原则》读到 18%，同步到 macOS 时，macOS 上《原则》的合并进度 `ProgressState.latest` 会更新为 `reading` + 今天的时间戳。**但这并不意味着 macOS 一定要立刻自动下载**——macOS 若本来就是 `cloud-only`，保持按需即可（或仅在用户选择「自动预下载在读书籍」时拉取）；若 macOS 本地原本就有该书，则因其属于「活跃在读」而**不会被自动清理**。

### 3.2 「可自动清理」书籍判定

在通过 **第四章全部数据安全门禁** 且 **不命中 §3.1 任一保护规则** 的前提下，以下三类书籍可由自动策略释放本地文件：

1. **已读完的书（`done`，`percent >= 99%`）**：默认在云同步确认完成后即可释放（可选延后 7 天）。
2. **未开始读的书（`unstarted`，`percent <= 0.1%`）**：默认在导入并同步完成满 **24 小时冷却期**后自动释放（用户刚导入想马上去读不会被打断；囤书不读的自动腾出空间）。
3. **长期未翻阅的旧在读书（`reading` 但超过 `keepRecentDays` 且不在最近保底 N 本内）**：默认超过 **14 天**未读且跌出最近 3 本后自动释放；进度与批注完好保留，日后想拾起来看时一点即下。

### 3.3 推荐默认规则与可配置设置项

位置：**设置 → 云同步 → 本地空间优化**（Grouped Inset 卡片组，仅在连接 Google Drive 后激活，未连接时灰显并说明需先连接云同步）。

| 设置项 | 控件类型 | 可选项 | 推荐默认值 | 说明 |
| --- | --- | --- | --- | --- |
| **自动释放非在读本地文件** | Switch 开关 | 开 / 关 | **默认关闭；首次开启云同步时展示推荐勾选引导**（见 §8 未决问题 #1） | 开启后在每次同步成功且空闲时自动检查并释放符合条件的本地正文 |
| **保留活跃在读书籍** | Select 下拉 | 7 天 / **14 天（推荐）** / 30 天 / 60 天 | **14 天** | 最近 N 天内读过的「正在阅读」书籍始终保留在本地 |
| **保底保留最近阅读本数** | Select 下拉 | 不限（仅按天数）/ **最近 3 本（推荐）** / 最近 5 本 / 最近 10 本 | **最近 3 本** | 即使超过保留天数，最近读过的 N 本在读书也不自动清理 |
| **已读完书籍** | Select 下拉 | **同步后自动释放（推荐）** / 保留 7 天后释放 / 始终保留本地 | **同步后自动释放** | 读完且确认同步上云后释放空间，保留全部批注与封面 |
| **未开始阅读书籍** | Select 下拉 | **上传 24 小时后释放（推荐）** / 7 天后释放 / 始终保留本地 | **上传 24 小时后释放** | 24 小时冷却窗避免刚导入的新书立刻被清理 |
| **云端新书下载策略**（升级现有 `autoDownloadMaxMb`） | Select 下拉 | **仅按需下载（自动优化开启时推荐）** / 仅自动下载在读书 / ≤ 50 MB 自动下载 / 全部自动下载 | 自动优化开启时联动推荐 **仅按需下载** | 从根源杜绝「下载→释放→再下载」乒乓循环 |
| **网络下载偏好** | Switch 开关 | 仅在非计量网络（Wi-Fi / 有线）自动下载 | **开启** | 自动后台下载受此限制；用户主动点击书籍阅读始终允许（计量网络给轻量提示） |
| **立即清理可释放书籍** | 动作行 + 空间统计条 | 按钮：`立即清理（释放 XX MB）` | — | 随时手动触发批量清理预览弹窗，透明展示「将释放」与「受保护」清单 |

> **桌面端「仅 Wi-Fi」能力实话说明**：macOS 与 Windows 桌面端多为 Wi-Fi 或有线宽带，不存在手机蜂窝数据开关；OS 层真正可查询的是「是否计量网络 / 个人热点（Windows `NetworkCostType::Fixed/Variable`、macOS `NWPath.isExpensive`）」。因此文案应精准表述为 **「仅在非计量网络（Wi-Fi / 有线）自动下载」**，遇到个人热点/流量卡时暂停后台自动下载，但**绝不阻塞**用户手动点击某本书阅读时的按需下载（仅做轻量提示）。

---

## 4. 数据安全红线与校验机制（Zero Data Loss）

本功能直接涉及删除用户磁盘上的电子书原文件，必须将「宁可多留几百 MB，绝不误删唯一副本」作为最高工程红线。

### 4.1 释放前四重安全门禁（Pre-Offload Safety Gate）

无论是自动清理还是手动点击「释放本地文件」，底层 `canSafelyEvictEdition(bookId, fileHash)` 必须**全部通过**以下 4 道检查，任一失败即硬拦截：

1. **门禁 1 — 同步状态与格式合法**：
   - `kind === "epub"` 且 `syncable === true`（未来 PDF 接入同步后放开 `syncable === true` 的 PDF）；
   - Google Drive 已登录、未处于 `auth_expired` / `disabled` / `paused_offline` 状态；
   - `syncState.fullIndexValid === true`。
2. **门禁 2 — Outbox 全清空校验**：
   - 该 `fileHash` 不在 `outbox.json` 的待上传 `epub_upload` 队列中；
   - 该书所属组件全部成员 `bookId` 在 `outbox.json` 中没有未推送的 `book_shard` / `progress_shard`（防止批注或刚导入的元数据还没上传就清理）。
3. **门禁 3 — 远端文件存在且字节指纹一致**：
   - 在 `syncState.remoteFiles` 中存在匹配 `tv_file_hash === fileHash` 的远端条目；
   - 该条目 `trashed === false` 且 `fileHash` 不在 `cloudMissingFileHashes` 中；
   - 远端元数据 `sha256Checksum === fileHash` 且 `Number(size) === localFileSize`（若某历史条目缺 `sha256Checksum`，强制调 Drive `files.get(fileId, fields=id,trashed,sha256Checksum,size)` 补查；若仍不可校验，拒绝释放）。
4. **门禁 4 — 实时远端复检（防止 Drive 网页端刚误删）**：
   - 若距上次成功校验或 `changes.list` 增量拉取已超过 **5 分钟**（或用户手动发起单本/批量释放），执行删除前必须先做一次轻量实时复检（`changes.list` 推进至最新游标，或针对目标 `fileId` 调 `files.get` 核对 `trashed === false && sha256Checksum === fileHash`）。
   - 若发现云端文件已被移入回收站或不存在：**立即中止释放**，保持本地副本为 `local`，触发 `cloud_file_missing` 告警并引导一键重传修复云端。

### 4.2 封面与衍生数据保留规范

1. **本机释放时保留封面**：
   - `state/covers/<bookId>.cover` 与 `books/files/<fileHash>.epub` 物理目录分离，释放动作**只删除后者**。
   - 若检测到某书准备释放但 `state/covers/<bookId>.cover` 尚不存在，先同步调用 `extractEpubCover()` 抽取并原子落盘，成功后再删除原 EPUB。
2. **跨设备「从未下载过」时的封面方案（重要补全）**：
   - 现有 `docs/google-drive-sync.md` §3.2 暂未同步封面。当设备 A 上传并释放、或设备 B 处于「仅按需下载」模式拉取新书时，设备 B 本地尚无 `.cover`。
   - **推荐演进方案**：在 Drive 现有 `My Drive/TauriView/data/` 下新增第 8 个固定目录 `covers/`（`tv_dir="covers"`），上传 EPUB 成功时顺手上传一份压缩后的 WebP 封面缩略图（最大宽 420px、质量 80，约 20–50 KB，按 `tv_file_hash` 命名与去重）。各端拉取分片时顺带拉取缺失的轻量封面至 `state/covers/<bookId>.cover`。
   - **无封面兜底**：在封面尚未拉到或原书本身无封面时，使用精致的 Apple 排版占位封面（柔和渐变纸色 + 衬线书名 + 作者名），绝不出现破图或空白框。
3. **阅读数据与离线能力保留**：
   - 批注、书签、阅读进度、阅读统计全部保存在 `books/sync/`（体积极小，几 KB 级别），**永远保留在本地**。
   - 因此即便处于完全断网状态、且某书处于「仅云端」状态，用户依然可以：在书架搜索到它、在全局批注页浏览/编辑/导出它的全部划线与笔记（含 Obsidian 导出）、在阅读见解看到它的历史阅读时长！

### 4.3 边界场景与失败降级矩阵

| 场景 | 触发条件 | 系统表现与恢复路径 |
| --- | --- | --- |
| **断网点击「仅云端」书** | `navigator.onLine === false` 或 `paused_offline` | 不跳入空白阅读器卡死；在书架弹出轻量原生 Sheet：「《书名》仅保存在云端，当前网络不可用」，提供 **「查看本书批注与进度」**（离线直接可读）与 **「知道了」** 按钮。 |
| **授权过期点击「仅云端」书** | `syncState === "auth_expired"` | 弹出 Sheet 提示「Google Drive 授权已失效，无法下载本书」，提供 **「前往重新登录」**（直达设置 → 云同步）。 |
| **下载中途失败 / 超时** | 网络抖动 / HTTP 5xx / 429 | 保留 `.part` 断点文件；卡片状态切为「下载失败」（轻量红点/提示），弹出简洁 Toast 或错误条提供 **「重试」** 与 **「取消」**。 |
| **下载后 SHA-256 校验不通过** | 传输损坏或远端异常 | 立即丢弃 `.part` 临时文件，绝不污染 `books/files/`；提示「文件校验失败，请重试」。 |
| **云端文件被外部手动删除** | 下载返回 `404` 或 `trashed=true` | 提示「云端副本已不在 Google Drive 中，可在 Drive 回收站恢复，或在持有该书的其他设备上重新上传」；绝不删除本地元数据与批注。 |
| **本机磁盘空间不足** | 剩余空间 `< size * 1.2 + 50 MiB` | 拒绝开始下载，提示「本机磁盘空间不足（需要 XX MB）」，并提供快捷入口 **「去清理其他非在读书籍」**。 |
| **点击释放时文件被占用** | Windows 文件句柄锁或权限异常 | 捕获删除失败，**回滚** `availability` 保持 `"local"`，不虚报释放成功，提示稍后重试。 |
| **快速连续点击同一云端书** | 用户重复双击 | 复用同一 `priorityDownloads` 进行中的下载任务（Single-Flight），不发起重复请求。 |
| **下载中退出应用** | `flushBeforeClose` | 优雅取消传输，保留 `.part` 与 `cloud-only` 状态，下次点开继续断点续传。 |
| **刚下载完又触发同步** | 后台 5 分钟轮询 | 命中 `downloadedAt < 24h` 冷却窗 + `lastOpenedLocalAt` 保护窗，**绝不会被立刻清回云端**。 |
| **多设备不同存储策略** | Mac 256GB 开自动优化，Win 2TB 关自动优化 | `availability`、`pinnedLocal` 与自动优化配置**均不跨设备同步**；两台设备各按本地规则驻留文件，共享同一份书目/进度/批注/统计。 |

---

## 5. 视觉与交互设计规范

### 5.1 书籍卡片视觉改造（对标参考截图，还原 Apple 原生克制感）

对照参考截图（Apple Books 卡片样式）与 TauriView 现有实现，本次对卡片结构做关键减法与精雕：

1. **封面区（`.cover-frame`）保持 100% 纯净**：
   - **移除**压在封面右下角的蓝色实体胶囊 `☁ 12M`（避免遮挡封面排版、制造视觉脏乱）。
   - **移除**默认常驻的格式水印与高对比遮挡；封面保持原始清晰度与真实书脊高光，**不对「仅云端」书籍做整图变灰或半透明处理**（封面好不好看是阅读器书架的第一观感）。
   - 仅在 **下载进行中** 时，在封面底部叠加一条精致的磨砂细进度层（半透明玻璃条 + 百分比 + 细进度轨 + hover 可点取消），下载完成即平滑淡出。
   - 收藏星标仅在「已收藏」或 hover 时轻盈出现；多选模式下左上/左下呈现圆形勾选框。
2. **元数据与状态行（`.card-meta`，精准呼应参考截图）**：
   - 第 1 行：书名（最多两行固定占位，保证整排对齐）。
   - 第 2 行：作者（单行截断）。
   - 第 3 行（**核心底部状态栏**）：左右两端对齐（Flex `justify-content: space-between; align-items: center`）：
     - **左侧**：轻量化阅读状态/进度（与参考截图的 `新增` / `已读...` 一致）：
       - 未开始：`新增` 轻量中性/蓝色小胶囊（或 `未读`）
       - 正在阅读：`已读 42%`（配合极细 2.5px 进度线或简洁数字，不冗余）
       - 已读完：`已读完`（柔和绿色或中性文字）
       - 本机唯一副本（如 PDF）：轻量 `PDF · 仅本机` 标签（hover 提示未同步，安全不被清理）
     - **右侧（核心视觉锚点）**：紧邻的两个轻触控件：
       1. **状态图标槽**：
          - **仅云端**：一枚干净的 **15×15 线框云朵图标**（`stroke: var(--fg-tertiary)`，浅/深色下克制柔和、绝不抢戏；hover 时切换为系统强调色 `var(--accent)` 并显示 tooltip「仅在云端 · 14.2 MB · 点击下载到本地」；**直接点击云朵可在书架原地静默下载，不强行跳转阅读器**）。
          - **下载中**：紧凑的环形进度 SVG（15×15，实时随百分比填充，hover 变为停止图标可取消）。
          - **下载失败**：带感叹号的红色/琥珀色小云朵，点击原地重试。
          - **始终保留在本地（用户手动置顶）**：默认不喧宾夺主，或仅在 hover / 筛选时显示极轻的图钉图标提示。
          - **常规本地已下载**：**不显示任何图标**（无消息就是好消息，界面最干净）。
       2. **`···` 更多操作按钮**：紧贴云朵图标右侧（完全复刻参考截图 `☁ ···` 排列），点击在指针/按钮处呼出原生 `NSMenu` 风格上下文菜单（无需用户记住右键，触控板和 Windows 鼠标均直观可达）。

### 5.2 全视图一致性表现

| 视图 | 「仅云端」书籍表现 | 关键交互 |
| --- | --- | --- |
| **首页 → 继续阅读 Hero** | 若最近主书因跨设备同步在当前机为「仅云端」，Hero 卡片照常展示大封面与最新跨设备进度，按钮文案自动适配为 **`下载并继续阅读 (12.4 MB)`**，附轻云朵图标；点击即原地显示进度并下载打开。 | 下载完成自动进入阅读器；主书一旦下载即受 P1 保护不被自动清理。 |
| **首页 → 我的书架** | 与本地书混合按最近阅读/添加排序展示，封面完整、底部带 `☁ ···`。 | 点封面直接下载并打开；点 `☁` 原地后台下载。 |
| **全部图书（筛选 & 搜索）** | 顶部分段控件提供 **`全部` / `正在阅读` / `收藏` / `本机已下载` / `仅云端`**；搜索框可搜到所有本地与仅云端书籍。 | 切至「本机已下载」时顶部可出现轻量空间条（如「本机占用 428 MB · 5 本非在读可释放 164 MB [一键清理]」）。 |
| **侧边栏智能列表** | `正在阅读`、`收藏夹`、`仅在云端`、`已读完` 计数实时联动（自动或手动释放后，`仅在云端` 计数平滑更新）。 | 点击「仅在云端」直达云端书筛选项。 |
| **多选批量操作栏** | 底部浮动毛玻璃多选栏新增 **`下载到本地`**（当选中项含仅云端书时可用）与 **`释放本地文件`**（当选中项含可安全释放的本地书时可用，括号展示可释放总大小）。 | 一键批量下书（出差前）或批量腾空间。 |
| **批注视图 & 阅读见解** | 「仅云端」书籍的批注卡片、章节、笔记、Obsidian 导出与统计图表 **100% 正常展示**；点击某条批注「跳回原文」时，若书在云端则自动触发按需下载，完成后精准跳转该 CFI/锚点。 | 批注与阅读历史绝不受本地卸载影响。 |

### 5.3 核心交互流程详解

#### 流程 A：点击「仅云端」书籍打开阅读
1. 用户点击书架上带有 `☁` 图标的《影响力》（14.2 MB）。
2. **立即反馈（0 延迟）**：卡片出现轻按压缩反馈，封面底部浮现细进度条，同时可选择直接进入阅读器过场加载页（居中展示该书封面缩略图 + `正在从 Google Drive 下载《影响力》` + 进度条 + `6.8 MB / 14.2 MB · 48%` + `取消` / `转为后台下载` 按钮）。
   - *设计理由*：用户点封面意图明确是「现在就要读」，进入带封面的阅读过场页并允许「转为后台下载」返回书架继续逛，既满足即时打开预期，又不把用户锁死在等待页。
3. 下载完毕 → Rust 流式 SHA-256 校验通过 → 自动进入正文上次阅读位置，加载层平滑淡出。
4. 若下载时断网 → 直接弹出原生 Sheet，不进空阅读器，提供「查看本书批注与进度」离线兜底。

#### 流程 B：手动「释放本地文件」（单本 & 批量）
1. **单本释放**：点击卡片 `···`（或右键）→ 选择 `释放本地文件（18.4 MB）` → 弹出轻量原生 Sheet：
   - 标题：`释放《人类简史》的本地文件？`
   - 说明：`将删除本机电子书副本以释放 18.4 MB 空间。封面、阅读进度、12 条批注与书签仍保留在书架中，需要时可随时从 Google Drive 重新下载。`
   - 校验背书条（绿色对勾）：`已确认 Google Drive 云端副本完整（SHA-256 校验通过）`
   - 复选框：`下次不再询问（仅单本释放）`
   - 按钮：`取消` / `释放本地文件`（中性强调按钮，**不用红色破坏性按钮**，因为这是可逆、零数据损失的空间优化操作！）
2. **批量清理预览弹窗（设置页「立即清理」或书架顶部快捷条触发）**：
   - 顶部汇总卡片：可释放总体积（如 `164.6 MB · 共 5 本`）与「保留在本地」摘要（如 `3 本在读 + 1 本固定保留 + 1 本仅本机 PDF`）。
   - 列表支持逐本勾选/取消勾选，每本展示封面缩略图、书名、原因标签（`已读完` / `未开始 · 超过 24h` / `32 天未读`）及体积。
   - 确认按钮统一为「释放」；未勾选任何书籍时按钮置灰禁用。弹窗不展示冗长的受保护书籍明细，保持简洁。

#### 流程 C：自动清理静默完成提示
- 自动清理在每次同步完成且无用户活跃翻页干扰的空闲时机静默运行，**绝不弹出打断阅读的模态框**。
- 若本轮自动释放了 ≥ 1 本书，仅在窗口底部浮现一条 4 秒自动消失的轻量毛玻璃 Toast：
  - `已自动释放 3 本非在读书籍的本地文件，节省 62.4 MB · [查看详情]`
- 点击「查看详情」跳转至设置 → 云同步的存储优化区块（或展开本次清理明细，支持一键重新下载）。

---

## 6. 双端适配说明（macOS 与 Windows）

遵循仓库既有三层分层规范（`src/shared/` 负责核心状态与通用交互，`src/macos/` 与 `src/windows/` 仅做原生外观与系统桥接）：

| 维度 | macOS 适配（原生 Apple 风格） | Windows 适配（统一语义与 Fluent 质感） |
| --- | --- | --- |
| **共享内核（`src/shared/`）** | 100% 共享：在读判定算法、四重安全门禁、`evictLocalEdition`、`DriveSyncEngine` 联动、卡片 DOM 结构与状态语义、设置项配置与校验。 | 同左，零平台分叉逻辑。 |
| **云朵图标与卡片尾部** | 15px 细线框 SF 风格云朵 + `···` 按钮，浅色 `#8e8e93` / 深色 `#8e8e93`，hover 转 `#007aff` / `#0a84ff`；遵循 `native.css` 宽松网格间距。 | 复用同一 SVG 云朵图标与底部状态行结构，沿用 Windows 既有配色 token 与 `styles.css` 卡片密度。 |
| **确认弹窗（Sheet / Dialog）** | macOS 风格圆角毛玻璃 Sheet（居中偏上，带微缩放进出场，`prefers-reduced-motion` 降级为淡入淡出）。 | Windows 居中圆角 Dialog，遵循 Windows 按钮顺序习惯（主操作在左 / 取消在右，或沿用现有设置页统一弹窗风格）。 |
| **上下文菜单** | 点击 `···` 或右键呼出毛玻璃 `NSMenu` 风格菜单（分组分隔线、图标对齐）。 | 复用 `src/shared/lib-menu.ts`，支持分隔线与置灰不可点击项说明（如「仅本机 PDF，不可释放」）。 |
| **计量网络检测（Rust 平台层）** | 通过 `src-tauri/src/macos/`（`NWPathMonitor` / `isExpensive`）提供统一 `is_metered_network()` trait；若获取失败默认返回 `false` 不误拦。 | 通过 `src-tauri/src/windows/`（WinRT/Win32 `ConnectionCost`）实现同一 trait；无网络或查询失败安全降级。 |
| **现有界面保护** | 不修改阅读器排版、批注卡片样式与现有快捷键，零视觉回归。 | 不破坏 `html[data-desktop-chrome="macos"]` 作用域隔离，Windows 构建零引入 macOS 样式。 |

---

## 7. 给后续开发的验收要点与数据安全校验清单

### 7.1 核心数据安全自动化单测（必须全部通过才可合入）

1. **绝不误删唯一副本**：
   - 未登录 / 关闭同步 / `fullIndexValid=false` / Outbox 非空 / `cloudMissingFileHashes` 命中 / `sha256Checksum` 缺失或不匹配 / `kind="pdf"` (`syncable=false`) → `canSafelyEvictEdition` 必须全部返回 `false` 且磁盘文件字节完好。
2. **实时远端复检拦截**：
   - 模拟本地缓存认为云端有文件，但 Drive 端已手动 `trashed=true` → 执行释放前实时复检必须拦截删除，本地文件保持 `local` 并上报 `cloud_file_missing`。
3. **释放不污染同步分片与跨设备状态**：
   - 执行 `evictLocalEdition` 前后，对 `books/sync/**` 全目录做快照比对，必须**零字节变化**；Outbox 不新增任何条目；`LocalBook.hiddenOnThisDevice` 保持 `undefined/false`。
4. **封面与阅读数据零丢失**：
   - 释放本地 EPUB 后，`state/covers/<bookId>.cover` 存在且字节不变；批注、书签、进度、阅读统计查询与 Obsidian 导出结果与释放前 100% 一致。
5. **防乒乓不变量（Anti-Ping-Pong）**：
   - 设 `autoDownloadMaxMb = 50` 且自动优化开启：释放一本 10 MB 非在读书后连续运行 3 轮 `syncNow()`，该书必须稳定保持 `cloud_only`，不得被后台自动重新下载；手动释放的书同理。
6. **在读保护窗校验**：
   - 当前阅读器打开中的书、首页主书、`pinnedLocal=true`、14 天内读过的在读书、保底最近 3 本在读书、以及刚下载 < 24h 的书，均不被自动清理。
7. **按需下载校验与异常恢复**：
   - 下载损坏文件（SHA-256 不匹配）必须删除 `.part`、报错且保持 `cloud_only`；断网不崩溃且可离线读取批注；取消下载后状态干净恢复 `cloud_only`。

### 7.2 UI 与双端手测验收要点

- [ ] 浅色 / 深色模式下，「仅云端」卡片封面完整无遮挡，封面下方右侧线框云朵图标与 `···` 清晰对齐、观感克制。
- [ ] 点击云朵图标原地后台下载（显示进度、可取消）；点击封面触发下载并自动打开到上次阅读进度。
- [ ] 首页、全部图书（含 5 个筛选段）、侧边栏智能列表、搜索、批注页均正常显示「仅云端」书籍且计数实时同步。
- [ ] 离线状态下点击「仅云端」书有明确降级提示，并可直接查看该书本地批注与进度。
- [ ] 手动单本释放弹窗、多选批量释放/下载、设置页「一键清理」预览弹窗、以及自动清理完成 Toast 均流畅准确。
- [ ] macOS 与 Windows 使用同一 Google Drive 账号登录：Mac 开启自动优化释放非在读书，Windows 保持本地全部下载，两台设备互不影响、批注与进度双向同步无异常。

---

## 8. 已确认决策（已拍板并落地）

1. **「自动释放非在读本地文件」的出厂默认值**：采用**选项 A（保守推荐）**。`autoOffloadEnabled` 默认 `false`；首次连接 Google Drive 同步成功后，在书架展示轻量引导卡片询问是否开启自动优化（「开启自动优化」/「暂不开启」），选择后持久化 `autoOffloadGuideDismissed`。开启时若当前下载策略为 ≤50MB/全部自动下载，联动切换为「仅按需下载」并提示。
2. **跨设备「仅云端」书籍的封面同步**：**首期纳入**。在 `My Drive/TauriView/data/covers/` 增加固定目录（`tv_dir=covers`，成为布局第 8 个固定目录），上传压缩 WebP 缩略图（最大宽 420px、质量 80，按 `tv_file_hash` 命名去重）；本机环回消费时写入 `state/covers/<canonicalBookId>.cover`，无封面时保留排版占位兜底。
3. **PDF 未来云同步与按需释放节奏**：本期 PDF **永不释放**（自动与手动硬锁 `pdf_hard_lock`），PDF 云同步不纳入本期，另立项处理。
4. **手动释放单本的「不再提示」记忆开关**：**保留**。单本确认 Sheet 中提供「下次不再询问（仅单本释放）」勾选，持久化于设备私有 `state/drive-sync/config.json` 的 `skipSingleEvictConfirm`；即使跳过确认，释放前仍强制执行实时远端 SHA-256/大小复检。

---

## 9. 实现落地说明（Item #209）

本节记录最终实现与本提案首稿的合理细化/偏差，与原型 `docs/prototypes/cloud-ondemand-books.html` 保持同步。

### 9.1 状态模型与本地存储

- `LocalEditionState` 新增 `availability: "evicted"` 以及设备私有字段：`pinnedLocal`、`lastOpenedLocalAt`、`downloadedAt`、`evictedAt`、`evictedBy`、`remote.{verifiedSha256,verifiedSize,verifiedAt}`。全部仅存于 `state/library.v2.json`，不进入 `books/sync/**`，不改变 v2 分片 schema / 迁移 / 既有备份格式。
- 释放动作实现为 `evictLocalEditionFile()`：**仅删除** `books/files/<fileHash>.epub`；先确认封面存在（不存在时调用共享封面抽取器落盘后再删），删除失败回滚 `availability="local"`；不写 `hiddenOnThisDevice`、不写 `meta.deleted`、不写 Outbox、不触碰封面/进度/批注/书签/统计/同步分片。手动释放会按提示解除 `pinnedLocal` 固定。
- 自动释放与手动释放共享纯函数 `evaluateEvictionEligibility()`（`src/shared/drive-sync/eviction.ts`）：四道安全门（格式/同步健康、Outbox 全清、远端 SHA-256+大小、释放前实时复检）与在读保护（当前阅读器打开书、活跃在读 Hero、固定本地、14 天/最近 3 本、24h 冷却、已读完/未开始策略）全部可离线单测。自动释放资格独立于总开关，保证默认关闭时设置页仍可预览与手动清理。

### 9.2 同步核心与防乒乓

- `DriveSyncConfig` 扩展：`autoOffloadEnabled(false)`、`keepReadingDays(14)`、`keepReadingCount(3)`、`donePolicy(after_sync)`、`unstartedPolicy(after_24h)`、`autoDownloadPolicy(up_to_50mb)`、`wifiOnlyAutoDownload(true)`、`autoOffloadGuideDismissed(false)`、`skipSingleEvictConfirm(false)`；旧配置缺失字段自动按默认补齐。
- 下载策略与同步合并协调：`on_demand / reading_only / up_to_50mb / all` 取代单纯阈值（仍兼容旧 `autoDownloadMaxMb` 字段）；**已释放（evicted）版本无论策略如何永不被后台自动重新下载**，仅用户点击打开/云朵下载/批量下载时走 `priorityDownloads` 按需拉取；下载成功清除 `evictedAt/evictedBy` 并写 `downloadedAt` 启动 24h 冷却。
- 门禁 4 实现为**每次释放前强制调用 Drive `files.get` 实时复检**（比首稿「超过 5 分钟才复检」更严格）：校验非回收站、`sha256Checksum===fileHash`、`size===本地文件大小`；发现云端已删/回收站立即中止、保留本地并记录 `cloud_file_missing` 告警；当前环境无法实时复检时保守拒绝释放。
- 当前阅读器打开的书通过 `engine.setOpenReaderBookId()` 实时告知引擎，自动与手动释放均保护；Reader 正在阅读的书籍不会被自动释放。
- 下载失败/取消：逐版本记录 `downloadErrors`、清理 `.part`、云端缺失记 `cloud_file_missing`、保留 `cloud_only` 与本地批注；支持 `cancelDownload()` 干净恢复 `cloud_only`；网络错误走既有 `paused_offline` 退避；所有错误均有重试入口。
- 跨设备封面同步：`DriveLayout` 增加可选 `coversFolderId`（Rust 每次 `ensure_layout` 创建/复用 `data/covers/`；旧 `state.json` 中 7 目录布局在下一次同步自动补齐，旧协议与备份兼容），`DriveTransport` 新增 `getFile/uploadCover/downloadCover/isMeteredNetwork`。云端封面命名 `cover__<fileHash12>.webp`、`appProperties={tv_type:"cover", tv_file_hash, tv_schema:"2"}`。

### 9.3 UI 与双端

- 书架卡片改为「完整纯封面 + 标题/作者 + 底部状态行（左：新增/已读%/已读完/PDF·仅本机；右：线框云朵/下载进度环/失败重试/固定图钉 + `···` 菜单）+ 细进度条」；移除封面上的旧蓝色 `☁ XXM` 胶囊与默认格式水印，仅下载中显示底部磨砂进度层（可取消），失败显示重试层。
- 点击仅云端卡片：先做离线/授权/同步状态降级判断（离线 Sheet 可查看批注与进度、授权失效直达重新登录），通过后进入阅读器加载层并显示真实进度/百分比/转后台/取消，下载完成自动打开到上次进度；点击云朵图标原地静默下载不跳转；卡片/菜单提供「下载到本地」「释放本地文件（保留云端）」「始终保留在本地」、单本确认 Sheet（含「下次不再询问」）与批量清理预览弹窗（逐本勾选、受保护清单、原因标签与体积）。
- 全部图书筛选段调整为 `全部 / 正在阅读 / 收藏 / 本机已下载 / 仅云端`；首页 Hero 对仅云端主书显示「下载并继续阅读 (大小)」；全部图书/已下载顶部提供轻量空间条与一键释放/策略设置；多选栏新增「下载到本地」「释放本地文件」；批注视图显示「仅云端 · 批注离线可用」标签；侧边栏「仅在云端」计数与空间统计实时联动。
- 设置 → 云同步新增「本地空间优化」分组（空间统计条、立即清理、自动释放开关、保留天数/本数、已读完/未开始策略、云端新书下载策略、非计量网络偏好、安全红线说明）；未连接/未启用云同步时全部置灰并显示说明。
- 顶栏最终采用方案 A：顶栏只做控制条、不显示页面标题；全部图书的筛选分段控件位于顶栏左侧，内容区保留唯一 H1（`所有图书 N 本`，随筛选变化）；首页内容区用 `继续阅读` / `我的书架` 作为唯一标题；批注页将书籍筛选、`全部/高亮/笔记` 分段和只看收藏移入顶栏左侧，顶栏右侧只保留「导出批注」上下文操作，内容区唯一 H1 为 `批注与笔记` + 批注计数 + 「离线完整可读」徽章；阅读统计的年份/范围筛选同步移入顶栏；设置页保持整页式布局并隐藏顶栏；清理空间按钮仅在有书库视图时显示。
- 平台隔离：共享样式位于 `src/shared/styles.css`（Windows 可用）；macOS 原生视觉覆盖仅位于 `src/macos/native.css` 与 `src/macos/settings-mac.css`，不引入共享层平台嗅探。Rust 平台桥新增 `is_metered_network()` trait 与 `drive_is_metered_network` 命令；macOS/Windows 当前在无法确定时安全返回未知（按非计量处理，不误拦），但已接入偏好链路，后续可替换为 `NWPath.isExpensive` / WinRT `ConnectionCost` 探测。
- 原型同步更新：首屏自动优化默认关闭并新增首次连接轻量引导卡片（与实现一致）。

### 9.4 自动化验证增补

- 新增 `tests/cloud-ondemand.test.cjs`：纯策略/安全门/保留策略/引导卡片条件、真实存储释放（Sync 分片零字节变化、封面/批注/书签/进度/统计保留、封面缺失先抽取、删除失败回滚、PDF 硬锁）、引擎端到端（实时 `getFile` 拦截云端误删/回收站/hash 缺失或不匹配/大小不符；自动冷却与防乒乓 3 轮同步；打开阅读器保护；按需下载清除释放态；跨设备 WebP 封面同步；校验失败/网络失败/取消/重试；计量网络偏好）。
- 新增 `tests/cloud-ondemand-ui.test.cjs`：设置页禁用态/统计渲染/策略持久化/联动提示、清理事件、卡片/菜单/Sheet/筛选/双端 CSS 源码契约。
- Rust 新增 `p4_cover_paths_and_live_cover_file_contracts` 覆盖封面路径约束、`drive_get_file` 与 WebP multipart 上传元数据。
- 全量验证：`npm ci`、`npm run typecheck`、`npm test`（198 项）、`npm run test:mac`（PASS）、browser/macOS/Windows Vite builds（Windows 产物零 macOS CSS/JS 泄漏）、`cargo check --locked`、`cargo test --locked`（42 passed / 1 ignored）。

