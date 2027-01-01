# TauriView 跨设备数据合并基座设计（EPUB / schema v2）

> 状态：设计修订稿（按 93522fb 复核报告 P2-1 与 P3-N1～P3-N4 修订；继承此前 R1～R4、P3-N1～P3-N7 与阅读时长统计同步设计）；本阶段只修订本文档，不改源码。
> 基线：`main @ 3849b20`（双平台拆分后的目录结构：`src/shared`、`src-tauri/src/shared`）。
> 范围：未来 Google Drive 同步的**本地数据模型、合并规则、重定位算法、迁移与备份、代码落点与验收**。本阶段**不实现** Drive 授权、API 调用、云端同步引擎，也**不实现** PDF 同步。

---

## 0. 结论摘要与关键决策

| 编号 | 决策 | 理由 / 备选 |
| --- | --- | --- |
| D1 | 同步根定在 `appDataDir/books/`；本机状态、缓存、备份放在 `appDataDir/state/`、`appDataDir/backups/`、`appDataDir/device.json`（均在 `books/` 之外） | Drive 只同步 `books/` 就不会把本机绝对路径、分页缓存、设备 ID 上传。备选“继续全放 `books/` 下”会让 `library.json` 被两端同时改写并在 Drive 产生冲突副本。 |
| D2 | EPUB 文件本体按内容寻址：`books/files/<fileHash>.epub`，`fileHash = SHA-256(文件全部字节)` | 同一文件在不同设备文件名天然一致，可去重；不再用随机 UUID 或本地路径作为文件身份。 |
| D3 | `bookId` 由内容派生，但**同 `fileHash` 是硬不变量**：任何共享同一 `fileHash` 的书记录/分片必须归并为一个工作组件；正文指纹有效时按章节集合分组，指纹失败/版本差异/算法升级通过 `fileHash` 硬边与组件归并确定收敛；v1 随机 UUID 降级为本地别名。 | 满足“同文件自动同一本、不同版本正文一致自动同一本”，也避免一端指纹失败/版本差异把同一文件裂成两本。备选“只用 text digest”不满足 SHA-256 硬保证；只用 fileHash 则失去跨版本正文一致自动同书。 |
| D4 | 批注是可合并的**逻辑实体** + 追加式**版本 DAG（revisions）**；变更不覆盖旧版本，删除写成墓碑版本 | 满足“两端改同一条笔记保留两个版本”“删除 vs 修改保留修改并提示”“绝不静默覆盖或丢弃笔记”。 |
| D5 | 每个设备只写自己的同步分片：`books/sync/books/<bookId>/<deviceId>.json` 与 `progress.<deviceId>.json` | 两端离线编辑不会改同一个 JSON 文件，Drive 文件级同步不会把 A 的整份批注覆盖成 B 的；合并器在读取时做纯函数合并。 |
| D6 | 合并器是纯函数、无 I/O、无 `Date.now()`/随机数；**除 `progress.local` 这一由 `localDeviceId` 投影出的本机读数外**，共享合并视图只取决于输入分片集合，满足交换律、结合律、幂等 | 两端看到同一组分片必然收敛到相同共享视图；`progress.local` 只是 `byDevice[localDeviceId]` 的只读投影，不参与跨端逐字节比较。测试可完全离线、可重复。 |
| D7 | 规范文本哈希用 NFKC、去 Unicode 格式字符、去全部空白后 SHA-256；用于重定位的搜索文本保留单个空格 | 对齐“标记/压缩/空白差异不影响正文一致”，同时保留中英文词边界供重定位。备选 NFC 只归一组合字符，无法处理兼容字符；不做空白折叠会被 `p`/`div` 差异误判成不同正文。 |
| D8 | 无法唯一确定的定位一律不猜：进入“待定位批注”（`placement.status = "pending"`），原文/笔记/锚点全部保留，等待人工定位或下次重试 | 符合“无法重新定位 → 进入待定位批注，保留内容不丢失”。 |
| D9 | 墓碑默认不自动清除；只有满足“超过 180 天 + 所有已知设备水位已覆盖该墓碑”才允许清理，无法确认的设备一律不清理 | 防止长期离线设备回来后把已删批注复活。代价是少量历史 JSON 常驻，可接受。 |
| D10 | 读/写、哈希、指纹计算全部留在共享层：TS 纯逻辑放 `src/shared/sync/`，Rust 重计算放 `src-tauri/src/shared/sync.rs`；平台目录不参与身份与合并 | 符合 `docs/architecture.md` 的依赖方向；`tests/platform.test.cjs` 会扫描新文件的分层约束。 |
| D11 | 导入/迁移时 Rust 在 `spawn_blocking` 中流式计算 SHA-256 + EPUB 章节指纹；阅读器打开已校验的本地副本时不重算整本哈希 | 避免大文件阻塞窗口主线程；也避免每次翻页/打开书重复读盘。 |
| D12 | 删除书籍与删除批注分开：默认“从书架移除”是本机移除（按**组件**隐藏全部成员、删本机全部 edition 副本，不写全局墓碑）；“所有设备删除书籍”对组件全部成员写书籍墓碑，不连带写批注墓碑，除非用户显式选择同时清除批注 | 需求明确区分“删除书籍 vs 删批注”；避免删一本书误删另一台设备或历史笔记；组件卡片下作用范围覆盖全部成员。 |
| D13 | 用户确认指纹不同的两本书是同一本 = 建立真实**同书组件**：合并 editions、跨版本按原文+上下文重定位批注/书签/进度，并按“同一 edition 定位结果”合并/去重批注；不是只做并排展示，也不是不可逆地改写原 `bookId` 或删除任一方数据 | 闭合“核对后合并”需求。备选“仅聚合展示”不满足需求；备选“强制改写 bookId”会破坏旧分片定位与可撤销性。 |
| D14 | 同一 `deviceId` 出现多份内容不同的分片（Drive 冲突副本/整机拷贝）时，按 revision / 字段 / edition 并集确定性合并；**禁止按 mtime、文件名或整文件 HLC 丢弃任一份** | 保证冲突不静默丢失批注；把 Drive 冲突处理保持在纯合并层，不需要云端引擎先介入。 |
| D15 | 阅读时长统计按设备分桶同步：每设备只写 `books/sync/stats/<deviceId>.json` 的每日秒数桶，合并时按日期跨设备求和；旧 v1 `stats.json` 归入迁移设备桶；本机只累加自己的桶，UI 读取跨设备总量 | 符合“按设备分桶求和、不覆盖其他设备”，也与 Drive 按设备分分区的存储思路一致；避免把合并总量写回本机桶导致重复计数。 |
| D16 | 工作组件作为书架/删除单位：组件 `deleted` 采用**粘性组件删除**——对全部成员 `meta.deleted` stamp 按 `compareVersion` 取最新一条的 `value`（无 stamp 视为活跃）；新成员缺 stamp 不改变删除态；已全局删除组件**关闭新成员入口**，不接受新链接/新成员，须先恢复；本机移除隐藏全部成员并删组件全部本机 edition，不写全局墓碑；跨版本 `placedKey` 归并保留全部来源锚点 `originAnchors`，不受 §3.8 同版本拆开规则约束 | 闭合复核 R1/R4/P2-1；组件化后删除/隐藏不只作用 canonical 成员，且成员增长/离线并发链接不会让已删卡片复活；跨版本合并不丢来源锚点。 |

---

## 1. 现状基线核对

以下内容已在 `3849b20` 的代码中逐项确认，后续设计只在此基础上增量演进。

### 1.1 双平台分层边界

- `docs/architecture.md` 规定：`src/shared` / `src-tauri/src/shared` 是共享业务层；`src/windows|macos`、`src-tauri/src/windows|macos` 是平台层；共享业务只调用 `src/contracts.ts` 的接口，不自行识别系统或 WebView。
- `src/contracts.ts` 定义 `DesktopPlatform`、`ReaderHooks`、`WindowBindings`、`MenuActions`、`ListeningContext/Controller`；`src/platform.ts` 在构建期按 `__DESKTOP_TARGET__` 选择实现。
- `tests/platform.test.cjs` 会递归扫描：
  - TS：`src/shared` 不得相对导入 `windows`/`macos`，且不得出现 `navigator.platform|userAgent`、`isMac`、`isWebKit`、`isWindows` 等平台判断；
  - Rust：`src-tauri/src/shared` 不得出现 `crate::windows|macos` 引用，也不得出现 `#[cfg(...windows|target_os...)]`；
  - 还会分别以 `TAURI_ENV_PLATFORM=windows|macos` 构建前端，验证另一个平台的菜单/窗口/语音代码被裁剪。
- `src/windows/index.ts` 的 `sourceKey(path)` 只用于**本机导入去重**（Windows 归一化大小写/斜杠，macOS 原样）；不能把它或任何本地路径写进同步记录或身份键。

### 1.2 存储层现状

`src/shared/storage.ts` 是唯一持久化入口（文件头注释即如此约定），提供两套后端：

- Tauri 后端：`appDataDir/books/` 下：
  - `<id>.<ext>`：书籍正文副本（`putBytes` / Rust `import_book` 复制进来）；
  - `library.json`：`{ version: 1, books: BookMeta[], progress: Record<bookId, { loc?: string; percent?: number; at: number }> }`；
  - `<id>.annotations.json`：`Highlight[]`，由 `writeJsonAtomic` 按文件名串行、临时文件 + rename 原子落盘；
  - `<id>.bookmarks.json`：`Bookmark[]`，同上；
  - `<id>.cover`：封面缓存；
  - `stats.json`：阅读统计；
  - 阅读前文索引存 IndexedDB `tauriview-reading-index`（本机）。
- 浏览器后端（`npm run dev`）：`localStorage["tauriview.library.v1"]`、`tauriview.progress.v1`，IndexedDB `tauriview` 的 `files`/`covers`/`annotations`/`bookmarks` store。
- 写入约束：
  - `writeJsonAtomic(filename, snapshot)` 通过 `fileWrites: Map<filename, Promise>` 串行化，走 `<filename>.tmp` + rename；
  - `writeLibraryFile` 通过 `libraryWrites` 串行化，入队时 `JSON.stringify` 取快照；
  - `flushStorage()` 等待 `libraryWrites` 和所有 `fileWrites`，窗口关闭前由 `main.ts` 调用。
- `BookMeta` 当前字段：`id`（`newId()` = `crypto.randomUUID()`，每次导入随机）、`title`、`author`、`kind: "epub" | "pdf"`、`size`、`addedAt`、`mtime?`、`filePath?`（Tauri 绝对路径）、`sourcePath?`（原始绝对路径）、`pagination?`（视口签名 → 各 spine 页数）、`pageMap?`、`fav?`、`folder?`、`tocMap?`、`titleEdited?`、`originalTitle?`。

### 1.3 导入与查重现状

- `src/shared/main.ts`：
  - `importNativePath(src)` 先按 `findBySource(src)`（`platform.sourceKey`）查本机原始路径，再 `newId()`，调用 Rust `import_book`；
  - `import_book`（`src-tauri/src/shared/library.rs`）在 `spawn_blocking` 中扫描 `books/`：先按扩展名和大小筛选，再用 64 KiB 分块逐字节 `same_content` 比较，命中返回 `duplicateId`；未命中就复制到 `<id>.<ext>`；`validate_book_id` 只允许字母/数字/`-`/`_` 且长度 ≤ 80；
  - 导入后 `main.ts` 读副本、提取封面，写 `upsertBook` 并 `openBook`。
- 现有查重完全在本地、逐字节比较，没有 SHA-256，没有章节正文指纹，也没有跨设备身份。

### 1.4 批注 / 书签 / 进度 / 阅读器的现状

- `Highlight`：`{ dictionary?: DictionarySnapshot; id; cfi; text; color; note?; chapter?; percent?; fav?; createdAt; updatedAt? }`。
- `Bookmark`：`{ id; cfi; chapter?; percent; createdAt }`。
- 进度：`{ loc?: string; percent?: number; at: number }`，按书籍 id 存在 `library.json.progress`；EPUB 的 `loc` 是 CFI，PDF 的 `loc` 是页码字符串。
- `annotations-ui.ts`：
  - `annLoadFor(id)` 并行 `loadAnnotations` / `loadBookmarks`；
  - 新建高亮 `createHighlight` 随机 `newId()`，只写 `cfi/text/color/note/chapter/percent/createdAt`；修改颜色/笔记/收藏更新字段并 `updatedAt`，然后整份 `saveAnnotations(bookId, highlights)` 覆盖写；
  - 删除直接从数组 filter 后整份覆盖；
  - 点击批注调用 `handle.display(cfi)`，高亮绘制由 `epub.ts` 的 `rendition.annotations.highlight` 完成。
- `epub.ts`：
  - `onSelect` 上报 `{ cfi, text, passage/loadPassage/loadContext, rect }`；选区 CFI 由 `new EpubCFI(range, cfiBase).toString()` 生成；
  - `percentFor(cfi)` 用 `/^epubcfi\(\/(\d+)\/(\d+)/` 取**第二段**数字计算 `spinePos = N/2 - 1`；按 epub.js 惯例第二段通常是 `/6/N` 中的 `N`，但现有代码本身**并未校验第一段一定是 6**；
  - `buildContextLoaders` 已能对选区做前文/后文提取；
  - `paintHighlight` 直接按 `h.cfi` 画高亮，无效 CFI 在 try/catch 中静默跳过。
- `ai/context.ts` 的 `capturePassageContext(range)`：已实现“取选区前/后正文、剔除 `script/style/noscript/nav/rt/rp/[hidden]/aria-hidden/display:none`、把块级元素换行、折叠空白”的 DOM 逻辑，上限 24000 字符。本设计会复用它的规则并抽出**有界、可同步**的锚点上下文。
- `reading-index.ts`：已有 `readingBlocks` 的文本块抽取规则（`OMIT`/`BLOCK` 常量）、`clean`（去软连字符/零宽字符、折叠空白）、`searchable`（`NFKC` + 小写），以及 IndexedDB 缓存。章节指纹的规范化规则与它保持同一来源，避免三处各写一套。
- `stats.ts` 阅读统计现状：`SecondsLog = Record<"YYYY-MM-DD", number>`（本地时区日期键）；`localStorage["tauriview.readseconds"]` 保存本机热账本；`loadReadingStats/saveReadingStats` 读写 `books/stats.json` 整份快照（`stats.ts` 300ms 防抖落盘）；`initStats()` 启动时对 localStorage 与磁盘按天取 `max`；`loadSeconds()` 被首页“今日阅读”和 `insights-ui.ts` 直接调用。v2 需把“本机累账簿”与“跨设备展示总量”拆开，避免把合并后的总量写回本机桶造成重复计数。

### 1.5 现状缺口（本设计要补的）

1. 没有跨设备稳定身份（`id` 随机；没有 `SHA-256`、`size` 之外的正文身份）。
2. 没有版本化/墓碑/多版本/来源设备/逻辑时钟；整份数组覆盖写，天然无法合并。
3. 没有选区前后文锚点（`passage` 只在 AI/词典调用时懒加载，不落库），CFI 跨版本无校验、无重定位。
4. 没有设备 ID、没有 schema v2、没有迁移与备份机制。
5. 本机绝对路径、分页缓存、统计与书库元数据混在 `books/` 下，不适合作为 Drive 同步目录。

---

## 2. 目标数据模型 / Schema v2

### 2.1 书籍识别三层

三层识别严格按可信度排序，**只有第 1、2 层可以自动视为同一本书**，第 3 层只用于提示。

#### 第 1 层：文件字节身份

- `fileHash = lowercaseHex(SHA-256(完整文件字节))`，`size` 同时记录并校验。
- 完全相同字节的文件自动视为同一 **edition**（同一本书的同一文件版本）。
- 文件名使用内容寻址：`books/files/<fileHash>.epub`，不依赖 UUID 或本地路径。

#### 第 2 层：章节正文指纹（`ContentIdentity`，算法版本 `epub-text-v1`）

对 EPUB 的 spine 逐章提取可见正文并规范化后哈希，再聚合为正文身份。详细规范化规则见 §4.1；这里先固定关键公式与常量：

- 每章：
  - `textHash = sha256Hex("tv:chapter-text:v1\n" + normalizeForChapterHash(visibleText))`
  - `charCount` = `normalizeForChapterHash(visibleText)`（即去空白后、参与哈希的同一文本）的 Unicode 标量（code point）数量
- `significantChapters = chapters.filter(c => c.charCount >= MIN_CHAPTER_CHARS)`，其中 `MIN_CHAPTER_CHARS = 40`（过滤封面、扉页、版权页、纯图片页等短页；阈值是常量，可版本化调整，不要散落硬编码）。
- `strong = significantChapters.length > 0 && sum(significant.charCount) >= MIN_BOOK_CHARS`，其中 `MIN_BOOK_CHARS = 200`。
- 聚合：
  - `chapterSetDigest = sha256Hex("tv:chapter-set:v1\n" + significant.map(c => `${c.charCount}:${c.textHash}`).sort().join("\n"))`（排序按 ASCII 字节序；内容相同而 spine 顺序或附加短页不同不影响）。
  - `textDigest = sha256Hex("tv:text:v1\n" + chapters.map(c => `${c.index}:${c.charCount}:${c.textHash}`).join("\n"))`（有序诊断用，不参与 `bookId`）。
- 若 `strong = false`（指纹抽取成功，但纯漫画/无正文/极短文本），不把正文指纹作为身份，回退到文件身份，避免把两本不同画册/空白书误并；**若指纹抽取过程本身失败，不发布任何同步身份**（见 §2.2 / P1-2），避免同一文件被一端回退成 file 身份、另一端成 text 身份。

#### 第 3 层：辅助信息（只提示，绝不自动合并）

- `IdentityHints = { title?, author?, language?, isbn10?, isbn13?, publisher?, sourceFileName? }`。
- 归一化：
  - `normHint(s) = NFKC(s).trim().replace(/\s+/gu, " ").toLowerCase()`（Rust/TS 共用 golden 向量，避免大小写/空白差异）；
  - ISBN：去掉 `-` 和空白，`X` 转大写；校验 ISBN-10/ISBN-13 校验位；ISBN-10 能转换时统一转成 ISBN-13（978 前缀）再比较；只保存校验通过的值；
  - `publisher`、`language`、`sourceFileName` 仅作为展示/诊断，不触发提示。

**强提示判定表**（严格按条件，绝不自动合并；只用于 UI 询问是否视为同一本）：

| 条件 | 级别 | 行为 |
| --- | --- | --- |
| 双方都有有效 ISBN，且归一化后的 ISBN-13 相同（或双方有效 ISBN-10 相同） | **强提示** | 书架/导入 UI 弹出“可能是同一本书（ISBN 相同），是否确认为同一本？”；等待用户确认 |
| 双方标题非空且 `normHint(title)` 完全相同，且作者非空且 `normHint(author)` 完全相同 | **强提示** | 同上（书名+作者都命中） |
| 仅标题相同，作者不同、缺失或无法比较；或仅作者相同；或仅出版社/语言相同 | 弱提示 | 不弹确认、不阻止导入；仅可在详情/日志展示；不自动合并 |
| 以上都不满足 | 无提示 | 各自独立 |

命中强提示且两本书的指纹/文件身份不同时，UI 列出差异依据；**默认不合并**。用户确认后按 §3.10 建立真实同书组件（`ManualWorkLink`），执行跨版本重定位与批注/书签/进度合并闭环（不是仅做并排展示）；用户拒绝则保持两本独立书。确认前绝不自动合并，同名不同译本即使标题+作者相同也必须等待用户确认。

### 2.2 稳定 `bookId` 与本地随机 id 的关系

新增跨设备稳定身份：

```text
bookId = "bk_" + sha256Hex("tv:book-id:v1\n" + (strong ? "text:" + chapterSetDigest : "file:" + fileHash)).slice(0, 32)
```

- 长度 35，字符集 `bk_[0-9a-f]{32}`，满足 Rust `validate_book_id`（≤80、字母数字 `-_`），可直接作目录名。
- **指纹成功才允许发布同步身份**：`strong = false` 的 `file:` 回退只用于“解析成功但确实没有足够正文”的文件（纯漫画/极短文本），且是文件字节的确定性函数；若 EPUB ZIP/OPF/章节抽取过程**失败**（`fingerprintStatus = "failed"`），不得回退成 `file:` 身份并发布到同步根，而是保持本地待指纹状态（`LocalBook.fingerprintPending`），不写 `DeviceBookShard`、不分配可同步的 `bookId`，等指纹成功后再补算。这样不会出现“一端失败回退 file 身份、另一端算出 text 身份”造成正常路径分裂。
- **硬不变量（P1-2）**：任何两条记录/分片只要共享同一个 `fileHash`，必须被归并到**同一个逻辑书/工作组件**，无论其 `bookId` 是 text 派生、file 派生、指纹失败还是不同 `normalizerVersion` 的结果。实现上：
  - 本机导入、书架物化、`getBytes`、批注加载和合并入口都先按 `fileHash` 建查找表，再按组件归并；不能只按目录名/`bookId` 查找；
  - 相同 `fileHash` 的 `EditionManifest` 合并为同一个 edition，`ContentIdentity` 冲突按 §3.6 的固定比较键选取并记诊断，绝不因此把文件拆成两本书；
  - 若历史/异常数据已经落在不同 `books/sync/books/<bookId>/` 目录，组件解析阶段通过共享 `fileHash` 边把它们纳入同一组件（见 §3.10）；因此 `bookId` 是“分片的目录键 + 第一识别结果”，**逻辑书归并的最终裁决以 `fileHash` 硬不变量 + 组件归并为准**。
- 同一文件在不同设备：`fileHash` 相同 → 即使指纹/版本不同也由硬不变量归为同一逻辑书；正常情况 `chapterSetDigest` 也相同 → `bookId` 相同。
- 不同 EPUB 版本（封面/元数据/压缩/HTML 结构不同）但显著章节正文一致：`chapterSetDigest` 相同 → `bookId` 相同，成为同一逻辑书下的多个 **edition**。
- **已删组件上的重新导入（P2-1）**：因为同 `chapterSetDigest` 会派生出同一个 `bookId`（以及同 `fileHash` 硬不变量），已全局删除组件上的重新导入**不能另造独立新 `bookId`**：命中同 `fileHash` 或同 `bookId`（含同 `chapterSetDigest` 派生的同一 `bookId`）的已删组件时，必须先提示恢复整个组件（§7.3）；确认恢复后再打开或追加 edition；取消则不导入、不改墓碑、不另建 `bookId`。只有极少数“`chapterSetDigest` 相同但 `bookId` 确实不同（如 identity 冲突/旧版本派生）”且 §3.10.1 阶段 2 因一端已删而忽略 text-digest 边时，活跃新书才允许保持独立。
- 两端**完全离线**各自导入也能独立算出同一个 `bookId`（或经组件归并在同步汇合后得到同一个规范组件），不需要先联网协调。
- `normalizerVersion` 升级导致同文件重算指纹变化时，同一 `fileHash` 仍由硬不变量归并；组件 `canonicalBookId` 取成员 `bookId` 的字典序最小值，旧 id 进入别名表（见 §3.10）。

本地随机 id 的处理（v1 → v2 映射）：

- v1 的 `BookMeta.id`（`crypto.randomUUID()`）不再作为同步身份，迁移时保留为 `legacyIds: string[]`，并记录映射 `legacyId -> bookId`（保存在本机 `state/library.v2.json` 的 `LocalBook.legacyIds`，同时可用于把老书签/老导出/老引用定位到新书）。
- 若两个 v1 书籍迁移后落到同一个 `bookId` 或同一个工作组件（同文件副本/正文一致的不同版本），合并成一个 `LocalBook`/组件，`legacyIds` 保存所有旧 id，editions 保留所有文件。
- 若 v1 的 EPUB 文件缺失/损坏导致算不出身份（见 §5.4），生成临时本地 id `bk_local_<sha256("legacy:"+legacyId).slice(0,24)>`，标记 `syncable = false`；之后文件重新出现/重新下载时再补算真实 `bookId`，通过 `legacyIds` 合并。
- 新代码对外仍以 `BookMeta.id === bookId` 作为 UI 键（`listBooks`/`openBook`/`loadAnnotations` 等沿用），所以 UI 层大部分按 id 的调用无需改签名；同步分片和磁盘目录以新的稳定 `bookId` 命名。
- 当同书组件包含多个成员 `bookId` 时，UI 对外暴露的 `BookMeta.id` 是组件规范 id（成员 id 字典序最小者，见 §3.10），所有成员旧 id 与 `legacyIds` 都进入别名映射；本机对分片的写入按“该 edition 所属成员书 + 当前 deviceId”落盘，不因组件归并移动/改写历史目录。

### 2.3 TypeScript 接口（可直接落到 `src/shared/sync/schema.ts`）

```ts
// ---------- 基础常量 ----------
export const SCHEMA_VERSION = 2 as const;
export const DEVICE_FILE_SCHEMA_VERSION = 2 as const;
export const BOOK_SHARD_SCHEMA_VERSION = 2 as const;
export const NORMALIZER_VERSION = 1 as const;

export const MIN_CHAPTER_CHARS = 40;
export const MIN_BOOK_CHARS = 200;
export const ANCHOR_CONTEXT_LIMIT = 48; // Unicode 标量长度
export const TOMBSTONE_MIN_AGE_DAYS = 180;
export const BACKUP_KEEP_MIGRATION = 3;
export const BACKUP_KEEP_SYNC = 5;
export const BACKUP_SYNC_MAX_AGE_DAYS = 30;

export type HashHex = string; // lowercase 64 hex
export type DeviceId = string; // "dev_" + uuid v4
export type BookId = string; // "bk_" + 32 hex
export type BookKind = "epub" | "pdf";

// ---------- 身份 / 指纹 ----------
export interface ChapterFingerprint {
  index: number;      // 0-based spine index
  href: string;       // 规范化后的逻辑路径，仅定位提示
  textHash: HashHex;  // "tv:chapter-text:v1\n" + 规范化正文
  charCount: number;  // 规范化正文的 Unicode 标量数
}

export interface ContentIdentity {
  scheme: "epub-text-v1";
  normalizerVersion: typeof NORMALIZER_VERSION;
  spineCount: number;
  chapters: ChapterFingerprint[];
  chapterSetDigest: HashHex;
  textDigest: HashHex;
  totalChars: number;
  strong: boolean;
  /** 仅调试/展示时间；不参与任何排序、比较或合并选择 */
  computedAt: number;
}

export interface IdentityHints {
  title?: string;
  author?: string;
  language?: string;
  isbn10?: string;
  isbn13?: string;
  publisher?: string;
  sourceFileName?: string;
}

export interface EpubIdentity {
  bookId: BookId;
  fileHash: HashHex;
  size: number;
  content: ContentIdentity;
  hints: IdentityHints;
}

// ---------- 时钟 / 版本 ----------
export interface HybridClock {
  wall: number;    // 毫秒时间戳
  counter: number; // 同一 wall 内的单调计数器
}

/** 字段级 LWW 容器；比较顺序 = hlc.wall, hlc.counter, deviceId 字典序 */
export interface FieldStamp<T> {
  value: T;
  hlc: HybridClock;
  deviceId: DeviceId;
  updatedAt: number;
}

// ---------- 锚点 / 定位 ----------
export interface Anchor {
  /** 用户选中的原文（展示/导出用，保持原样或仅 trim） */
  quote: string;
  /** normalizeForMatch(quote)，用于搜索比较 */
  quoteNorm: string;
  /** sha256("tv:quote:v1\n" + normalizeForChapterHash(quote)) */
  quoteHash: HashHex;
  /** 所在章节的正文指纹章节 hash；旧数据补算前可为空 */
  chapterHash?: HashHex;
  chapterIndexHint?: number;
  chapterHrefHint?: string;
  chapterTitle?: string;
  /** 在目标章节 normalizeForMatch 全文中的位置（Unicode 标量偏移，0-based） */
  position?: { offset: number; occurrence: number; charLength: number };
  /** 选区前/后文，normalizeForMatch 后各取最多 48 个标量 */
  contextBefore?: string;
  contextAfter?: string;
  contextBeforeKey?: HashHex;
  contextAfterKey?: HashHex;
  /** 生成此锚点时的版本和 CFI；CFI 只属于这一版本 */
  originFileHash?: HashHex;
  originCfi?: string;
  originPercent?: number;
  normalizerVersion: typeof NORMALIZER_VERSION;
}

export type PlacementStatus = "located" | "relocated" | "pending";
export type RelocationFailureReason =
  | "edition-missing"
  | "chapter-missing"
  | "chapter-unreadable"
  | "invalid-cfi"
  | "text-not-found"
  | "ambiguous-context"
  | "ambiguous-occurrence"
  | "insufficient-anchor";

export interface Placement {
  editionFileHash: HashHex;
  status: PlacementStatus;
  /** status 为 located/relocated 时必填 */
  cfi?: string;
  chapterIndex?: number;
  chapterHash?: HashHex;
  chapterHref?: string;
  chapterTitle?: string;
  percent?: number;
  method?:
    | "exact-cfi"
    | "text-context"
    | "text-unique"
    | "cross-chapter-text"
    | "manual"
    | "legacy-cfi";
  /**
   * 同一 edition 内该选区的规范化定位键：
   * sha256("tv:placed:v1\n" + [editionFileHash, chapterHash, positionKey, quoteHash].join("\n"))
   * 仅在成功 placement 且已计算目标章节规范化位置时写入；用于已确认同书组件内跨版本身份合并。
   */
  placedKey?: HashHex;
  reason?: RelocationFailureReason;
  /**
   * 合并规则：成功定位（status = located/relocated）永远优先于 pending；
   * 成功之间先按 method 优先级（manual > exact-cfi/legacy-cfi > text-context > text-unique/cross-chapter-text），
   * 再按 hlc/deviceId；pending 之间按 hlc/deviceId。绝不允许更晚的 pending 遮住成功定位。
   */
  hlc: HybridClock;
  deviceId: DeviceId;
  updatedAt: number;
}

// ---------- 批注版本 DAG ----------
export type RevisionOp = "create" | "edit" | "delete" | "merge";
export type RevisionSource =
  | "reader"
  | "annotation-panel"
  | "ai"
  | "dictionary"
  | "migration-v1"
  | "manual-merge";

export interface AnnotationRevision {
  /** 全局唯一且只增：`${deviceId}:${seq}` */
  revId: string;
  deviceId: DeviceId;
  hlc: HybridClock;
  updatedAt: number;
  createdAt?: number; // 仅 create 时有意义；其它版本沿用逻辑实体的创建时间
  source: RevisionSource;
  /** 本版本基于哪些版本修改；创建时 []；普通编辑 [当前看到的 head]；手动合并 [所有 heads] */
  parents: string[];
  op: RevisionOp;
  /** 非 delete 时的完整可变字段快照 */
  color?: string;
  note?: string;
  fav?: boolean;
  dictionary?: import("../dictionary/stardict").DictionarySnapshot;
  mergedFrom?: string[];
}

export interface AnnotationConflict {
  kind: "note-diverged" | "delete-vs-edit";
  /** 当前所有彼此不覆盖的 head 版本 id，排序后输出 */
  heads: string[];
  deletionRevIds?: string[];
  /** 冲突涉及的不同笔记文本（去重后，按确定性顺序） */
  noteVersions?: string[];
}

export interface Annotation {
  /** 逻辑 id：新记录 = "ann_" + selectionKey.slice(0,32)；旧记录可能保留原 id 并记入 aliases */
  id: string;
  /**
   * 主锚点（展示/兼容字段）：同版本合并按 §3.8 产出；跨版本 placedKey 归并时从 originAnchors
   * 按确定性规则选一份作为主锚点，绝不改写各来源锚点本身。
   */
  anchor: Anchor;
  /**
   * 全部来源锚点（R1）：同一逻辑批注在不同版本/成员书上的原始选区锚点集合，按确定性顺序去重保存；
   * 每个来源锚点保留自己的 chapterHash/position/originFileHash/originCfi，可回到原版本。
   */
  originAnchors: Anchor[];
  /** 主锚点由章节/原文/位置计算出的选择键（见 §3.2）；跨版本归并时保留来源锚点各自的键 */
  selectionKey: string;
  /** 所有分片合并后的版本并集，按 revId 排序 */
  revisions: AnnotationRevision[];
  /** 各版本（edition）的定位缓存，同一 edition 按 §2.3 Placement 的状态优先规则合并 */
  placements: Record<HashHex, Placement>;
  /** 合并后该批注归属哪本成员书的同步分片目录（merges 时确定性选出；新建/编辑写回这里） */
  homeBookId?: BookId;
  /** 迁移/去重前的旧 id 别名 */
  aliases?: string[];
  createdAt: number;
  createdBy: DeviceId;
  /** 仅当存在冲突时出现；不存“单一当前版本”，由 resolver 按 heads 计算 */
  conflict?: AnnotationConflict;
}

// ---------- 书签 ----------
export type BookmarkRevisionOp = "create" | "delete";
export interface BookmarkRevision {
  revId: string;
  deviceId: DeviceId;
  hlc: HybridClock;
  updatedAt: number;
  parents: string[];
  op: BookmarkRevisionOp;
}

export interface Bookmark {
  id: string; // "bm_" + bookmarkKey.slice(0,32)
  anchor: Anchor; // 点位置时 quote/position 可为点锚
  bookmarkKey: string;
  revisions: BookmarkRevision[];
  placements: Record<HashHex, Placement>;
  /** 归属哪本成员书的同步分片目录（与批注相同的确定性规则：最早 create 所在分片的 bookId；P3-1） */
  homeBookId?: BookId;
  aliases?: string[];
  createdAt: number;
  createdBy: DeviceId;
  deletedAt?: number;
}

// ---------- 进度 ----------
export interface ProgressRecord {
  deviceId: DeviceId;
  hlc: HybridClock;
  at: number;
  /** EPUB 为 CFI；所属版本由 editionFileHash 标明 */
  loc: string;
  percent: number;
  editionFileHash?: HashHex;
  chapterHash?: HashHex;
  /** 可选的跨版本定位锚点（设置进度时若有章节文本缓存可顺便生成） */
  anchor?: Pick<Anchor, "quote" | "quoteNorm" | "quoteHash" | "chapterHash" | "position" | "contextBefore" | "contextAfter">;
  updatedAt: number;
}

export interface ProgressState {
  byDevice: Record<DeviceId, ProgressRecord>;
  latest?: ProgressRecord; // 按 (hlc.wall, hlc.counter, deviceId) 最大
  local?: ProgressRecord;
}

// ---------- 同步分片（每个设备只写自己的文件） ----------
export interface EditionManifest {
  fileHash: HashHex;
  size: number;
  content: ContentIdentity;
  hints: IdentityHints;
  addedAt: number;
  addedBy: DeviceId;
  /** 预留 Drive 扩展位，本阶段不写入 */
  remote?: RemoteFileRef;
}

export interface RemoteFileRef {
  provider: "google-drive";
  fileId?: string;
  revision?: string;
  modifiedTime?: number;
  lastSyncedAt?: number;
}

export interface BookMetaContribution {
  /** 只有用户手改标题才写这里；自动提取的元数据放 EditionManifest.hints */
  titleOverride?: FieldStamp<{ title: string; originalTitle?: string } | null>;
  authorOverride?: FieldStamp<string>;
  fav?: FieldStamp<boolean>;
  folder?: FieldStamp<string | null>;
  /**
   * 缺省省略（新建/导入/普通元数据更新绝不主动写 false）；只有“所有设备删除”写 true，
   * 只有显式 restoreBookEverywhere 才写 false（P3-N1）。
   */
  deleted?: FieldStamp<boolean>;
}

/** 用户确认的“同一本书”手工链接；默认不创建，可撤销。只由用户在强提示/导入确认时写入 */
export interface ManualWorkLink {
  kind: "confirmed-same-work";
  /** 创建来源，便于 UI 说明与诊断：强提示弹窗确认 / 显式“添加为本书另一版本” */
  source?: "hint-prompt" | "explicit-add-edition";
  id: string;          // "wl_" + sha256(sorted(bookIdA, bookIdB)).slice(0, 32)
  bookIdA: BookId;
  bookIdB: BookId;
  hlc: HybridClock;
  deviceId: DeviceId;
  updatedAt: number;
  deleted?: boolean;
}

export interface AuthoredAnnotationRecord {
  id: string;
  /** 有 revisions 的普通记录必填；placement-only 记录（revisions 为空）可为空，读取时不得凭空创建批注 */
  anchor?: Anchor;
  /**
   * 本设备新增/编辑/删除过的版本（只存本设备 auth 的 revisions）；空数组表示 placement-only 补定位记录：
   * 必须写入该批注 homeBookId 对应目录的当前设备分片，只补充 placements，不产生新批注；
   * 撤销同书链接后不得把不属于该成员书的 placement-only 记录物化成该成员书批注（R3）。
   */
  revisions: AnnotationRevision[];
  /** 本设备算出的定位缓存，按 editionFileHash 存 */
  placements?: Record<HashHex, Placement>;
  aliases?: string[];
}

export interface AuthoredBookmarkRecord {
  id: string;
  anchor?: Anchor; // placement-only 书签补定位记录可为空
  revisions: BookmarkRevision[];
  placements?: Record<HashHex, Placement>;
  aliases?: string[];
}

export interface DeviceBookShard {
  schemaVersion: typeof BOOK_SHARD_SCHEMA_VERSION;
  kind: "device-book";
  bookId: BookId;
  deviceId: DeviceId;
  updatedAt: number;
  hlc: HybridClock;
  meta: BookMetaContribution;
  editions: EditionManifest[];
  annotations: AuthoredAnnotationRecord[];
  bookmarks: AuthoredBookmarkRecord[];
}

/** 每设备一份，独立于单本书目录；存放用户确认的同书链接关系 */
export interface DeviceLinksShard {
  schemaVersion: typeof BOOK_SHARD_SCHEMA_VERSION;
  kind: "device-links";
  deviceId: DeviceId;
  updatedAt: number;
  hlc: HybridClock;
  links: ManualWorkLink[];
}

export interface DeviceProgressShard {
  schemaVersion: typeof BOOK_SHARD_SCHEMA_VERSION;
  kind: "device-progress";
  bookId: BookId;
  deviceId: DeviceId;
  updatedAt: number;
  hlc: HybridClock;
  progress: ProgressRecord;
}

/** 每设备一份阅读时长分桶；只写本设备桶，合并时按日期跨设备求和 */
export interface DeviceStatsShard {
  schemaVersion: typeof BOOK_SHARD_SCHEMA_VERSION;
  kind: "device-stats";
  deviceId: DeviceId;
  updatedAt: number;
  hlc: HybridClock;
  /** 本设备按本地日期（YYYY-MM-DD）累计的阅读秒数；非负整数 */
  days: Record<string, number>;
}

export interface ReadingStatsMerge {
  byDevice: Record<DeviceId, Record<string, number>>;
  /** 每日期跨设备求和（只含合法日期键、非负整数秒；同设备冲突分片按日期取 max） */
  totalByDate: Record<string, number>;
  diagnostics: string[];
}

// ---------- 合并结果 ----------
export interface MergedBook {
  bookId: BookId;
  baseTitle: string;
  baseAuthor: string;
  titleOverride?: FieldStamp<{ title: string; originalTitle?: string } | null>;
  authorOverride?: FieldStamp<string>;
  fav: boolean;
  folder?: string;
  /** 组件级粘性删除态（§7.2）：全部成员 deleted stamp 按 compareVersion 取最大者，其 value 即组件 deleted；无 stamp 为 false */
  deleted: boolean;
  deletedHlc?: HybridClock;
  editions: EditionManifest[];
}

export interface MergedEdition extends EditionManifest {
  /** 该 edition 在同步根里归属的成员书 bookId（组件合并后可唯一回溯写入位置） */
  homeBookId: BookId;
}

export interface BookComponent {
  canonicalBookId: BookId; // 成员 bookId 字典序最小者
  memberBookIds: BookId[];
  /** 所有成员 bookId（含 canonical 自身）→ canonicalBookId；旧 UI/分片引用按此解析 */
  aliasBookIds: Record<BookId, BookId>;
  fileHashes: HashHex[];
  /** 归并来源：共享 fileHash / 共享正文 digest / 用户确认同书链接 */
  reasons: Array<"file-hash" | "text-digest" | "confirmed-link">;
  /** 粘性组件删除态（§7.2）：全部成员 deleted stamp 的 LWW 最大值；已删组件关闭新成员入口 */
  deleted: boolean;
}

export interface MergeInput {
  bookId: BookId;
  shards: DeviceBookShard[];
  progressShards: DeviceProgressShard[];
  localDeviceId: DeviceId;
}

export interface MergeOutput {
  book: MergedBook;
  editions: MergedEdition[];
  annotations: Annotation[];
  bookmarks: Bookmark[];
  progress: ProgressState;
  /** 旧 id / 别名 → 规范 id */
  aliasMap: Record<string, string>;
  /** 合并过程中发现的数据完整性问题（不静默丢弃） */
  diagnostics: string[];
}

/** 对一个工作组件（§3.10）的合并输入：写入来自所有成员书目录的分片，仍保持纯函数 */
export interface WorkMergeInput {
  component: BookComponent;
  shards: DeviceBookShard[];
  progressShards: DeviceProgressShard[];
  workLinks: ManualWorkLink[];
  localDeviceId: DeviceId;
}

export interface WorkMergeOutput {
  component: BookComponent;
  book: MergedBook;
  editions: MergedEdition[];
  annotations: Annotation[];
  bookmarks: Bookmark[];
  progress: ProgressState;
  workLinks: ManualWorkLink[];
  aliasMap: Record<string, string>;
  diagnostics: string[];
}

```

### 2.4 设备本地元数据

- 文件：`appDataDir/device.json`（**在同步根 `books/` 之外**，不上传 Drive）。
- 字段：

```ts
export interface DeviceFile {
  schemaVersion: 2;
  kind: "device";
  deviceId: DeviceId;        // "dev_" + crypto.randomUUID()
  createdAt: number;
  hlc: HybridClock;          // 本机已发出的最大 HLC
  nextSeq: number;           // 下一个 revision 序号（从 1 开始）
}
```

- 生成时机：v2 启动/迁移最先执行 `ensureDevice()`；不存在则生成并原子写入（临时文件 + rename），已存在则直接复用，永不因重启/升级改变。
- 逻辑时钟（HLC）：
  - 本机每次写 revision 时：`wall = max(Date.now(), last.wall)`；若 `wall === last.wall` 则 `counter = last.counter + 1`，否则 `counter = 0`；写回 `device.json`（可与数据写入一起批量落盘，注意失败时不丢单调性）。
  - 读取远端分片时 `observe(hlc)`：`wall = max(local.wall, remote.wall)`；相等时 `counter = max(local.counter, remote.counter)`。
  - 比较：`compareVersion(a, b)` 依次比较 `hlc.wall`、`hlc.counter`、`deviceId` 字典序，结果完全确定。
- `revId = `${deviceId}:${nextSeq}``；`deviceId` 含 `dev_` 和 UUID，JSON 字符串中安全；不用于文件名（分片文件名用 `deviceId` 是安全的：字母数字、`-`、`_`）。
- **禁止**在 `device.json` 或任何同步分片保存平台路径、`navigator.platform` 之类的平台判断；共享层不得新增平台检测（`tests/platform.test.cjs` 会失败）。
- 备份恢复/整机复制导致两台机器共用同一个 `device.json` 时，两端会写同一个分片文件，甚至可能生成相同的 `deviceId:seq`（`revId`）。已拍板：手动恢复备份到另一台机器时在设置里“重置设备标识”（一次性重新生成 `deviceId`，旧分片保留只读合并）；未重置前产生的冲突由 §3.1 的同设备分片并集规则保留两份 revision 并记诊断，不静默丢弃；不做自动硬件指纹检测（见 §9.1）。
- 若 Drive 冲突副本/拷贝仍导致同一 `deviceId` 出现多份内容不同的分片，不得丢弃任一份：所有读分片的入口按目录扫描 JSON 内容并按其内 `deviceId` 分组，交给 §3.1 的分片级并集规则处理。

### 2.5 Schema v2 存储文件布局

```text
appDataDir/
├── device.json                              # 本机设备元数据（不上传）
├── state/                                   # 本机状态/缓存（不上传）
│   ├── library.v2.json                      # 本地书架物化视图 + 本机字段（路径、可用性、缓存）
│   ├── migration.json                       # v2 迁移完成标记 / 备份引用 / 最近检查时间
│   ├── migrate.lock                         # 迁移期间存在；崩溃恢复用
│   └── covers/<bookId>.cover                # 本地封面缓存（可从本地文件重新生成）
├── backups/                                 # 本机备份（不上传）
│   ├── v1-20261105T091500Z/
│   │   ├── manifest.json
│   │   └── source/                          # 迁移前的 v1 books/ 原始文件
│   └── sync-20261105T091500Z/
│       ├── manifest.json
│       ├── device.json
│       ├── state/library.v2.json
│       └── sync/                            # 同步分片 JSON 快照（不含 .epub 二进制）
└── books/                                   # 同步根（未来的 Drive 同步/上传范围）
    ├── files/
    │   └── <fileHash>.epub                  # 内容寻址的 EPUB 正文；不可变
    └── sync/
        ├── links/
        │   └── <deviceId>.json              # DeviceLinksShard：用户确认的同书链接
        ├── stats/
        │   └── <deviceId>.json              # DeviceStatsShard：该设备按日的阅读秒数桶
        └── books/
            └── <bookId>/
                ├── <deviceId>.json          # DeviceBookShard（meta/editions/annotations/bookmarks）
                └── progress.<deviceId>.json # DeviceProgressShard（该设备最近进度）
```

说明：

1. **`books/library.json`（v1）在 v2 不再使用**：本地书架索引移到 `state/library.v2.json`；同步的书目元数据在各设备的 `DeviceBookShard.meta` 中。这样 Drive 同步 `books/` 时不会有两端同时覆盖同一份 `library.json`。
2. **空目录/临时文件**：所有写入都先写 `*.tmp.<pid>.<rand>` 再 rename；写 JSON 时按逻辑路径串行化（沿用并扩展现有 `fileWrites` 队列）。`.tmp` 文件不应留在同步根最终状态；提交前清理/忽略。
3. **本地只读缓存**：`pagination`、`pageMap`、`tocMap`、封面、`legacyId`、`sourcePath`、`filePath`、`availability` 全部属于 `state/library.v2.json` / `state/covers/`，绝不写入 `DeviceBookShard`。这样 `DeviceBookShard` 可安全跨 Windows/macOS/Drive 传输。
4. **本地 `state/library.v2.json` 形态**：

```ts
export type EditionAvailability = "local" | "missing" | "pending-download";

export interface LocalEditionState {
  fileHash: HashHex;
  /** 本机绝对路径，仅本机状态；不写入同步分片 */
  localPath?: string;
  sourcePath?: string;
  mtime?: number;
  size?: number;
  availability: EditionAvailability;
  lastVerifiedAt?: number;
  remote?: RemoteFileRef; // 为 Drive 文件状态预留
}

export interface LocalBook {
  bookId: BookId;
  legacyIds: string[];
  activeEditionHash?: HashHex;
  /** 组件级本机移除会写全部成员；组件在书架隐藏当且仅当全部成员 hiddenOnThisDevice === true */
  hiddenOnThisDevice?: boolean;
  /** EPUB 指纹计算失败时的本机待处理状态：不发布同步分片、不生成同步 bookId，修复/重试后补算 */
  fingerprintPending?: { fileHash: HashHex; reason: string; detectedAt: number };
  editions: Record<HashHex, LocalEditionState>;
  caches?: {
    pagination?: { editionFileHash: HashHex; signature: string; perSpine: number[] };
    pageMap?: { editionFileHash: HashHex; sig: string; paths: string[]; multi?: number[] };
    tocMap?: Record<string, string>;
  };
  /** v1 PDF 或迁移失败的本地遗留书：不参与同步 */
  legacyLocal?: {
    kind: BookKind;
    legacyId: string;
    title: string;
    author: string;
    filePath?: string;
    annotations?: Highlight[];
    bookmarks?: Bookmark[];
    progress?: { loc?: string; percent?: number; at: number };
  };
}

export interface LocalLibraryState {
  schemaVersion: 2;
  deviceId: DeviceId;
  updatedAt: number;
  books: Record<BookId, LocalBook>;
}
```

书籍文件同步状态只存在本机 `LocalBook.editions[fileHash].availability`（不写进同步分片，因为“本机有没有这个文件”是设备事实）：

- `local`：本机 `books/files/<fileHash>.epub` 存在且通过 `sync_verify_edition`（或刚安装时验过的哈希）；
- `missing`：同步分片/书架元数据里有这个 edition，但本机没有对应文件；
- `pending-download`：未来 Drive 集成已知道远端有该文件、等待下载/占位（本阶段只保留枚举、`remote?: RemoteFileRef` 字段与 UI 文案位置，不实现下载）。

转换时机：导入/迁移/下载完成并校验 → `local`；本机移除/文件被外部删除/校验失败 → `missing` 或 `pending-download`；Drive 同步引擎后续在 `LocalBook.editions[fileHash].remote`（即 `LocalEditionState.remote`）写入 `fileId/revision/modifiedTime` 并更新 `availability`。

5. **浏览器开发后端**（非桌面主路径）：仍保持 `isTauri === false` 分支，用 `localStorage` / IndexedDB 模拟上述 shard 与本地状态（键名如 `tauriview.library.v2`、IndexedDB `sync-shards`）；不参与 Drive 同步，不要求生产迁移；但纯转换/合并函数与桌面端共用。

6. **兼容视图 `BookMeta`**：`listBooks()` 返回的仍是原 `BookMeta` 形状（`id` 即稳定 `bookId`），附加 v2 字段：

```ts
export interface BookMeta {
  // v1 兼容字段（含义保持）
  id: string;                 // = bookId
  title: string;
  author: string;
  kind: BookKind;
  size: number;
  addedAt: number;
  mtime?: number;
  filePath?: string;          // 本机激活 edition 的绝对路径（仅本机）
  sourcePath?: string;
  pagination?: { signature: string; perSpine: number[] };
  pageMap?: { sig: string; paths: string[]; multi?: number[] };
  fav?: boolean;
  folder?: string;
  tocMap?: Record<string, string>;
  titleEdited?: boolean;
  originalTitle?: string;
  // v2 新增
  legacyIds?: string[];
  syncable: boolean;          // EPUB = true；PDF/遗留 = false
  activeEditionHash?: HashHex;
  content?: ContentIdentity;
  hints?: IdentityHints;
  editions: Array<{
    fileHash: HashHex;
    size: number;
    availability: EditionAvailability;
    addedAt: number;
    hints: IdentityHints;
  }>;
}
```

`Highlight` / `Bookmark` 保持 v1 字段不变，v2 只追加**可选** `sync` 字段，旧代码不读它也能正常工作；新 UI 通过它读取锚点、冲突、多版本与待定位状态：

```ts
export interface NoteVersionView {
  revId: string;
  note?: string;
  deviceId: DeviceId;
  updatedAt: number;
  isHead: boolean;
}

export interface HighlightSyncView {
  anchor: Anchor;
  /** 跨版本 placedKey 归并时保存的全部来源锚点（R1） */
  originAnchors?: Anchor[];
  selectionKey: string;
  placements?: Record<HashHex, Placement>;
  pending?: boolean;
  pendingReason?: RelocationFailureReason;
  conflict?: AnnotationConflict;
  noteVersions?: NoteVersionView[];
  aliases?: string[];
}

export interface BookmarkSyncView {
  anchor: Anchor;
  bookmarkKey: string;
  placements?: Record<HashHex, Placement>;
  pending?: boolean;
  pendingReason?: RelocationFailureReason;
  aliases?: string[];
  /** 并发删除/新建提示，不阻塞展示 */
  deleteConflict?: boolean;
}
```

即：

```ts
export interface Highlight {
  dictionary?: import("../dictionary/stardict").DictionarySnapshot;
  id: string;
  cfi: string;
  text: string;
  color: string;
  note?: string;
  chapter?: string;
  percent?: number;
  fav?: boolean;
  createdAt: number;
  updatedAt?: number;
  sync?: HighlightSyncView; // v2 追加
}

export interface Bookmark {
  id: string;
  cfi: string;
  chapter?: string;
  percent: number;
  createdAt: number;
  sync?: BookmarkSyncView; // v2 追加
}
```

7. **阅读统计**：v2 不再使用 `books/stats.json` 或 `state/stats.json`；改为每设备只写自己的 `books/sync/stats/<deviceId>.json`（`DeviceStatsShard.days: Record<YYYY-MM-DD, seconds>`），与 Drive 按设备分分区的存储一致。合并见 §3.11，v1 迁移见 §5.4；本机 `localStorage["tauriview.readseconds"]` 继续作为本设备热账本（只含本机秒数），`loadSeconds()` 展示跨设备合计。

---

## 3. 合并与冲突判定算法

### 3.1 纯函数契约与不变量

```ts
export function mergeBook(input: MergeInput): MergeOutput;
```

要求（实现和测试都要覆盖）：

- **无副作用**：不读文件、不调用 `Date.now()`、`crypto.randomUUID()`、不访问 localStorage/网络/平台 API。
- **顺序无关（交换律/结合律）**：对任意分片顺序、重复分片（相同 `deviceId` 的同一分片重复传入，或 Drive 冲突副本两份都传入）输出语义相同；内部先按 `deviceId` + 分片规范化内容排序，再按 `revId` 去重。**同一 `deviceId` 的多个内容不同分片也按同一规则并集合并，不允许按文件名/mtime/整文件 HLC 丢弃任一份**（见下面“同设备分歧分片规则”）。
- **幂等**：同一组输入（同一 `localDeviceId`）重复调用得到逐字节相同的规范 JSON；把合并结果再次与同一组输入合并不产生新版本/新墓碑/新重复记录。
- **跨端收敛**：两端分片集合相同但 `localDeviceId` 不同时，除 `progress.local`（以及包含它的显式本机投影字段）外，规范共享视图逐字节相同；测试比较时应按 `MergeOutput` 去掉 `progress.local` 后比较，或固定 `localDeviceId` 后比较全量。
- **不丢内容**：任何输入分片中的 `note` 文本要么出现在结果的有效 heads / `conflict.noteVersions` 中，要么作为 `delete` 之前的祖先版本保留在 `revisions` 中；任何无法归类的损坏记录进入 `diagnostics`，不静默丢弃。
- **输出排序确定**：`annotations` 按 `(createdAt, id)` 升序；`bookmarks` 按 `(createdAt, id)` 升序；`editions` 按 `fileHash` 升序；`revisions` 按 `revId` 字典序；`diagnostics` 排序；`aliasMap` 键排序。
- **输入校验**：`schemaVersion > 2` 的分片不能被当前版本误读，应拒绝并返回诊断（升级应用前只读/提示），不尝试猜测新字段语义；缺字段的旧分片按默认值补齐。

**同 `deviceId` 分歧分片规则（P1-3）**：

- 发现方式：扫描 `books/sync/books/<bookId>/*.json`、`books/sync/links/*.json`、`books/sync/stats/*.json`（包括 Drive 生成的 `<deviceId> (conflict).json`、`<deviceId>__drv_*.json` 等冲突落盘文件名），读取 JSON 内的 `kind`/`deviceId` 并按 `deviceId` 分组；**不能假定文件名与 `deviceId` 一一对应，也不能只取第一个文件**（P3-2）。
- 合并方式（书籍分片）：
  1. 对同 `deviceId` 的每份书籍分片先按 `schemaVersion` 校验并规范化；非法分片整体保留到 `diagnostics`/隔离区，不丢弃合法分片中的 revision。
  2. `meta`：收集所有分片的字段 `FieldStamp` 取逐字段 LWW，不整份覆盖。
  3. `editions`：按 `fileHash` 并集；同 `fileHash` 的 `ContentIdentity` 冲突按 §3.6 固定比较键选取，其余候选记诊断。
  4. `annotations`/`bookmarks`：按 id/selection 归组后做 revision 并集；同一 `revId` 且规范化 payload 完全相同 → 去重；同一 `revId` 但 payload 不同 → 两条版本都保留并写诊断，使用确定性 `effectiveRevId`（`${revId}#${canonicalPayloadHash.slice(0,8)}`）区分，任何以原 `revId` 为 parent 的子版本视为同时连接这些冲突版本；绝不因为 revId 冲突丢掉任一条。
  5. `placements`：按 edition 逐 key 用 §2.3 的状态优先规则合并。
  6. 分片排序键使用 `(deviceId, canonicalShardJson)` 的字典序，保证输入顺序无关。
- 进度分片同 `deviceId` 多份：按 `(hlc.wall, hlc.counter, deviceId, canonicalJson)` 取最大者作为该设备最新进度，其他候选写入 `diagnostics`（进度记录不是 revision 历史，不会被合并进 revision 集合）。
- 链接分片同 `deviceId` 多份：`links` 按 id 并集，按 HLC LWW `deleted`/字段；不整份丢弃。
- 统计分片同 `deviceId` 多份（含 `stats/<deviceId>__drv_*.json`）：按 `DeviceStatsShard` 校验后，对同一日期取 `max` 合并（见 §3.11.1），不同日期并集；文件扫描与分组规则同书籍分片，禁止只认规范文件名 `<deviceId>.json`（P3-2）。
- **placement-only 记录（`revisions` 为空，仅含 `placements`）**：必须写在批注/书签所属 `homeBookId` 对应目录的 `books/sync/books/<homeBookId>/<deviceId>.json` 中，并保留原 `id`；读取某成员书/组件时，placement-only 记录只能附加到同一 `homeBookId` 下已存在（至少有一条 revision）的批注/书签上，若在自身目录找不到对应基础记录（例如误写到别的成员书目录）→ 忽略且记 `diagnostics`，**绝不据 placement-only 记录凭空创建新批注/书签**。撤销同书链接后只读取剩余组件成员目录，因此不会把其他成员书的 placement-only 记录物化到本成员书（R3）。

### 3.2 去重键：同一条高亮/笔记怎么判定相等

把一个“选区”看作不可变事实：原文 + 所在章节正文 + 在章节中的位置。由此定义：

```text
positionKey =
  position ? `${position.offset}:${position.occurrence}:${position.charLength}`
  : (originFileHash && originCfi) ? `legacy:${originFileHash}:${originCfi}`
  : `unpositioned:${quoteHash}`   // 仅兼容无位置旧数据；不用于无 position 的跨端合并

selectionKey = sha256Hex("tv:selection:v1\n" + [
  anchor.chapterHash ?? "unknown",
  anchor.quoteHash,
  positionKey
].join("\n"))

annotation.id = "ann_" + selectionKey.slice(0, 32)   // 新记录确定性 id
```

- `quoteHash = sha256Hex("tv:quote:v1\n" + normalizeForChapterHash(quote))`（空白差异不敏感）。
- `position.offset`/`occurrence`/`charLength` 都基于目标章节 `normalizeForMatch` 后的文本，用 **Unicode 标量偏移**（JS 侧用 `[...str]`/码点数组换算，避免 UTF-16 与 Rust 标量计数不一致）。`occurrence` 是该 quote 在章节中第几次出现（0-based），解决同一句在同一章重复出现时被误去重的问题。
  - `sameSelection(a, b)`（兼容 v1/旧锚点）按以下优先级判定，命中即视为同一选区：
  0. **完整锚点优先决断**：若两者都有完整 `chapterHash + quoteHash + position`（即 `selectionKey` 可计算），则 `selectionKey` 相等才可能为同一选区；若 `selectionKey` 不相等，后续 legacy 规则不再合并它们（避免完整锚点互相矛盾时被别的规则误并）。**例外（R1，仅限跨版本确认同书组件）**：当 §3.10.2 已依据共同 edition 上的相同 `placedKey` 判定两条批注为跨版本同一选区时，**允许其来源锚点的 `chapterHash`/`position`/`selectionKey` 不同**；此时跳过本条与 §3.8 的章节/位置/selectionKey 拆开条件，按跨版本归并规则合并（见 §3.8 / §3.10.2）。未取得共同 edition 相同 `placedKey` 证据时，本例外不生效，仍按本条拆开/保留两条；
  1. 两者都有完整 `chapterHash + quoteHash + position` 且 `selectionKey` 相等 → 相等；
  2. 两者 `chapterHash`、`quoteHash` 相等，且都有 `position` 且 `position` 相等 → 相等；
  3. 两者 `originFileHash`、`originCfi`、`quoteHash` 相等（同一版本上的同一 CFI 选区）→ 相等；
  4. **无 `position` 时不得仅凭上下文 key 合并（P2-3）**：即使 `chapterHash`、`quoteHash` 和 `contextBefore/After` key 相同，纯合并器没有章节全文，无法证明重复句/重复段落的唯一出现次数，必须保持两条独立批注（不误并）。待 `enrichment` 补出 `position` 后，下一次合并按规则 0/1/2 去重；`enrichment` 只在配置了章节全文的读取/页面层执行。
  5. 否则视为不同选区（宁可保留两条，也不误并丢内容）。
- 因此 `sameSelection` 只作用于**同版本/同 bookId 内**的选区判定；跨版本（已确认同书组件）请使用 §3.10.2 的 `placedKey` 等价判定，其优先级高于 §3.8 的锚点兼容性拆分；二者不要混用（R1）。
- 书签的 key：
  ```text
  bookmarkKey = sha256Hex("tv:bookmark:v1\n" + [anchor.chapterHash ?? "unknown", positionKey].join("\n"))
  bookmark.id = "bm_" + bookmarkKey.slice(0, 32)
  ```
  其中 `positionKey` 使用与 §3.2 相同的定义（点书签的 `position.charLength` 取 1 或按实际规范化区间长度；旧书签无位置时落到 `legacy:<fileHash>:<cfi>`，再没有 CFI 时为 `unpositioned:` 且**不参与**去重）。同一位置两端都加书签 → 同 id 自动去重；不同位置/章节/无位置的同文句 → 各自保留。旧书签打开书后补算位置再升级 key（迁移映射保留 alias）。
- 当合并遇到 `sameSelection` 但 id 不同的记录（典型是 v1 随机 id 或一端锚点不完整）：
  - 若能由完整锚点算出确定性 id，用该 id；否则取所有候选 id 中字典序最小者作为规范 id；
  - 其余 id 进入 `aliases`（以及 `aliasMap`），保证 UI/导出对旧 id 的引用仍可解析；
  - 若之后补全锚点导致规范 id 变化，所有设备用同一规则重算会得到相同结果（输入集合相同时）。
- 完整性冲突：同 `id` 但选区明显不同（同一 `selectionKey` 不可能发生，除非损坏/手工改文件）→ 不合并，保留两条并各加诊断；同 `revId` 但内容不同 → 不静默覆盖，两条都保留并加诊断（按内容哈希后缀区分）。

### 3.3 批注的 revision DAG、有效状态与冲突

每个批注是一个版本有向无环图（DAG）：

- 创建：`op: "create", parents: []`；
- 编辑（颜色/笔记/收藏/词典快照）：`op: "edit", parents: [当前看到的 head revId]`（或 `[heads]` 若用户在冲突面板基于全部版本合并前先做编辑，推荐用显式 API 传 `baseRevIds`）；
- 删除：`op: "delete", parents: [当前看到的 heads]`（不携带内容，但祖先仍保留在 DAG 中）；
- 手动合并：`op: "merge", parents: [所有分歧 heads 的 revId]，mergedFrom: [...]`，payload 是用户合并后的快照。

合并器对同一逻辑批注的所有分片 revisions 做：

1. 按 `revId` 并集；校验 `parents`（父版本不存在/已被清理时视作外部根，继续解析并在诊断记录，不崩溃）。
2. **heads** = 在并集中没有被任何版本作为 `parents` 引用的版本；按 `(hlc.wall, hlc.counter, deviceId, revId)` 排序。
3. 分类：`activeHeads = heads.filter(op !== "delete")`，`deleteHeads = heads.filter(op === "delete")`。
4. 状态判定（对应需求规则）：

| 情况 | 判定 | 展示/后续 |
| --- | --- | --- |
| `activeHeads` 为空且 `deleteHeads` 非空 | 已删除（墓碑生效） | `loadAnnotations` 默认不返回；墓碑保留，供合并不复活 |
| `activeHeads` 非空且 `deleteHeads` 为空 | 正常活跃 | 见下面多 head 判定 |
| 同时有 `activeHeads` 与 `deleteHeads` | **删除 vs 修改冲突**：不执行删除，保留所有活跃内容；`conflict.kind = "delete-vs-edit"`，列出 `deletionRevIds` | UI 提示“另一端已删除这条批注，是否仍删除？”。用户选“保留修改”→ 写 `edit`/`merge` 版本，`parents = 所有 heads`（含删除 head）；用户选“确认删除”→ 写 `delete` 版本，`parents = 所有 heads`；两者都会成为唯一新 head，冲突消除 |
| 多个活跃 heads 且内容快照相同（忽略 HLC/来源） | 无内容冲突，收敛 | 颜色/fav 等字段若不同按字段 LWW（见下） |
| 多个活跃 heads，`note` 文本存在 ≥2 个不同值（含“有人清空/没有笔记”与“有笔记”的差异时，以非空笔记为冲突内容） | **笔记分歧**：保留所有不同笔记版本，`conflict.kind = "note-diverged"`；`noteVersions` 列出不同非空文本；不选单一“正确笔记”覆盖 | UI 显示多个版本，提供“选用此版本 / 合并编辑 / 保留全部”；“合并编辑”写 `op: "merge", parents: heads` |
| 多个活跃 heads，仅 `color/fav/dictionary` 不同而 `note` 一致 | 非内容冲突：`note` 取一致值；`color/fav` 按 `(hlc, deviceId)` 最大的 head 取值；所有版本仍保留在 `revisions` | 无弹窗；`fav` 可同样按 LWW，或 `fav = OR(heads)`？默认 LWW，理由：取消收藏也是明确操作，需可逆 |

补充细节：

- 笔记内容比较使用**原始文本**（不 trim 掉用户换行/空格），空串与 `undefined` 视为“无笔记”；`note = ""` 也归一化为 `undefined`（当前 UI 保存时 `trim() || undefined`）。
- 多版本的具体返回方式：`Annotation.revisions` 保留全量；`materializeHighlight` 额外生成：

```ts
export interface AnnotationView {
  id: string;
  /** 仅无冲突（存在唯一活跃 head）时给出完整快照；任何内容冲突时为 null，绝不静默取某一个 head */
  effective: { color: string; note?: string; fav: boolean; dictionary?: DictionarySnapshot } | null;
  noteVersions: NoteVersionView[];
  conflict?: AnnotationConflict;
  placements: Record<HashHex, Placement>;
  pending: boolean;
}
```

  - 单 head 时 `noteVersions` 只有一个 head；分歧时列出所有不同 notes 对应的 heads（同文本的多个 heads 只展示一份但 `conflict.heads` 保留全部）。
  - `effective`：单 head 用该 head；发生 `note-diverged` 或 `delete-vs-edit` 时 `effective = null`，`loadAnnotations` 返回的兼容 `Highlight` 也不得把任一 head 的笔记冒充唯一 `note`（`note` 为空/不展示，实际内容由 `sync.noteVersions` 与 `sync.conflict` 完整给出）；数据层不丢任何版本。
  - **同阶段强约束（P2-4）**：一旦 v2 的 `loadAnnotations` 可能在结果中返回 `conflict`，必须在**同一实现步骤/同一发布单元**同时落地两件事，不允许“先接兼容读取、后做 UI”：
    1. `annotations-ui.ts` / `main.ts` 批注列表与笔记编辑器能显示全部 `sync.noteVersions`、冲突原因（笔记分歧/删除对修改）及“选用版本/合并编辑/保留全部/确认删除”操作；
    2. `saveAnnotations`（以及 `saveBookmarks`）的兼容 diff 适配器对任何含未解决冲突（含 `delete-vs-edit`）的批次**整体拒绝**，抛出 `ConflictError` 且**不写任何分片/状态**（磁盘保持原样）；现有 `annotations-ui.ts` 的整表 `saveAnnotations` 写法必须在同一阶段替换为显式 revision API。
  - 验收用例覆盖：冲突批注经旧 `saveAnnotations` 保存必然失败/no-op，磁盘上两份笔记与 revisions 不变；UI 能看到全部版本。未完成此项前，v2 读取层不得对含冲突数据启用 `materializeHighlight` 的兼容路径（保留功能开关关闭，避免旧面板只显示第一份笔记）。
- 删除墓碑保留规则见 §3.7。
- 词典/AI 快照（`dictionary`）跟随完整快照保留在 revision 中；不参与冲突判定，取最大 head 的值，旧版本仍留在 DAG。

### 3.4 书签合并

- 每设备分片的 `AuthoredBookmarkRecord` 只放本设备创建的 `create`/`delete` 版本。
- 按 `sameSelection`/`bookmarkKey` 分组，revisions 并集，计算 heads：
  - 有活跃 head → 书签存在；`createdAt` 取所有 `create` 版本中最早；`createdBy` 取对应设备；
  - 只有 delete heads → 墓碑删除，不展示（保留直到墓碑清理条件满足）；
  - 活跃 head + delete head 并存（两端并发：一端删除、一端新建/未删）→ 保留书签，并在 UI 标记一次“另一设备曾删除”，用户删除时再写一个覆盖全部 heads 的 `delete` 版本。书签没有用户文本，不阻塞阅读；但不会静默丢失新加的书签。
- 同一位置两端都加书签：同 `bookmarkKey`/同 id，合并为一条，取最早 `createdAt`。
- 不同位置全部保留，按 `createdAt` 排序供 UI 展示。
- **点书签（空 `quote`）跨版本规则（P3-N5）**：书签锚点允许 `quote = ""` / `quoteNorm = ""`。跨版本重定位**禁止用空 `quote` 做全文搜索**；只允许：① 同 edition `fileHash` 下原 CFI 校验可映射；② 目标 edition 存在匹配 `anchor.chapterHash` 的章节且 `anchor.position`/上下文可确定点位置；③ 在已确认同书组件内、有非空 `contextBefore`/`contextAfter` 且拼接上下文唯一匹配；否则一律 `pending/insufficient-anchor` 或 `pending/ambiguous-context`（细节见 §4.2 步骤 2b）。书签没有用户文本，pending 不阻塞阅读，但不得用空串误命中其他位置。
- 已确认同书组件中的书签跨版本归并：与批注相同，仅当共同 edition 上成功 placement 的 `placedKey` 相同才归并；归并只合并各 edition 的 placements/aliases，不产生“空 quote 匹配”的假归并（见 §3.10.2）。

### 3.5 进度合并与展示（保留两端阅读位置）

- 进度是**按设备各自的最新位置**，不是单一冲突字段：
  - 每个 `progress.<deviceId>.json` 只保存该设备自己的最新 `ProgressRecord`；
  - 合并 `byDevice`：同一 `deviceId` 取按 `(hlc.wall, hlc.counter, deviceId, canonicalJson)` 最大的一条（同 device 正常只会有一个文件；若因 Drive 冲突副本/复制出现多个，其余候选写入 `diagnostics`，不参与 `local` 投影覆盖）；
  - 不同设备全部保留在 `byDevice` 中。
- **组件跨成员书同一设备进度（P3-N4）**：确认同书/组件合并后，同一 `deviceId` 可能在多个成员书目录各有一份 `progress.<deviceId>.json`；按 §3.1 的进度比较键 `(hlc.wall, hlc.counter, deviceId, canonicalJson)` 取最大者作为该设备在组件中的唯一进度，其余候选写入 `diagnostics`（不丢失记录、不静默取拼接顺序），`progress.local` 从合并后的 `byDevice` 派生。
- `progress.latest` = 所有设备中按 `(hlc.wall, hlc.counter, deviceId)` 最大的记录。
- `progress.local` = `byDevice[localDeviceId]`（没有则为空）。它是**本机投影字段**，不是共享状态；不同 `localDeviceId` 的两端 `MergeOutput` 在这个字段上可以不同，其余共享视图必须相同（见 §3.1 / D6）。
- UI 展示/衔接：
  - 书架卡片进度条、首页“继续阅读”：单设备时与现状一致；多设备时默认显示 `latest`（最新阅读位置），并可提示设备数；
  - 打开书时的起始位置：本机有 `local` 进度时优先从本机位置继续（符合“在哪个设备读到哪”），没有本机进度时用 `latest`；
  - 若本机当前激活 edition 与进度记录的 `editionFileHash` 不同：优先用 `progress.anchor` 重定位；没有锚点则退回到按 `percent` 映射到当前版本（标记为近似，不修改进度数据）；重定位逻辑复用 §4 的点位置重定位；
  - 批注页/进度详情预留 `listProgress(bookId)` 返回各设备 `{deviceId, percent, at, isLocal}`，后续 UI 可以列出“设备 A 读到 32%、本机读到 58%”；本阶段至少保证数据结构不丢任一端。
- 写入频率：现有 `onRelocated` 每次翻页都调 `setProgress`。v2 中 `setProgress` 写入自己的 `progress.<deviceId>.json`，必须做内存合并 + 防抖（建议 1000–1500ms）并在 `flushStorage()`/切书/关窗时强制落盘；避免每个翻页都写完整书 shard 或整份 `library.json`。

### 3.6 书目元数据合并

- `EditionManifest` 按 `fileHash` 并集；**同 `fileHash` 永远视为同一个 edition、同一逻辑书**（P1-2），不会因指纹不同拆分。同 `fileHash` 的多个 `ContentIdentity` 候选按以下**固定比较键**排序（忽略 `computedAt`，它只是调试时间戳），取最大者作为该 edition 的 `content`，其余候选写入 `diagnostics`（不删除文件/不丢 shard）：
  1. 有效性：有合法 `ContentIdentity` 优于缺失/失败；
  2. `normalizerVersion` 更大者优先；
  3. `chapters.length` 更多者优先；
  4. `strong === true` 优先于 `false`；
  5. `chapterSetDigest` 字典序较小者优先；
  6. `textDigest` 字典序较小者优先；
  7. 仍相同则对规范化 `ContentIdentity` JSON 字符串取字典序较小者。
  该比较必须在所有设备上产生相同结果；同 `fileHash` 的分片即使暂时选到不同候选，也因硬不变量在同一组件内，下一次按同一比较键收敛，绝不裂成两本。下文把上述 1–7 比较统称为 `identityComparator`（值越大越优先）。
- **主 edition 选取（组件内外统一，P3-N2）**：`compareEditionPrimary(a, b)` 先比较 `identityComparator`，再比较 `fileHash` 字典序较小者；**不使用 `addedAt`/时间戳**。`§3.10.2` 组件合并与单书合并都使用同一函数选取主 edition，基础 `title/author` 取其 `hints`，不存自动提取值到 `meta`，避免两端打开时自动元数据互相覆盖。
- 用户编辑只写入 `titleOverride` / `authorOverride` 的 `FieldStamp`；合并按字段取 `(hlc.wall, hlc.counter, deviceId)` 最大者。`originalTitle` 随 `titleOverride` 一起保存；重置标题也产生一个新 stamp，`titleOverride.value = null` 表示“恢复自动标题”，更新 HLC 的 `null` stamp 会覆盖旧 override。
- `fav`、`folder` 各自独立 `FieldStamp`（LWW）。
- `deleted` 书籍墓碑同样用 `FieldStamp<boolean>`：true 隐藏书；**只有用户显式 `restoreBookEverywhere` 才对全部当前成员写更新的 false stamp 复活**；普通重新导入命中已删组件时只提示恢复整个组件，取消不导入不改墓碑（§7.3）；新建/普通导入/追加 edition 默认省略 `meta.deleted`，不得写 false（P3-N1）。删书墓碑只影响书架显示和同步存在性，不自动删除任何批注/书签/进度分片（见 §7）。
- 组件内 `deleted` 按 §3.10.1/§7.2 聚合：对组件全部成员的 `meta.deleted` `FieldStamp` 按 `compareVersion`（`hlc` 再 `deviceId`）取**最新一条**的 `value` 作为组件 `deleted`；没有任何成员有 deleted stamp 时为 `false`。因此对全部成员写 true 即整组件删除；对全部成员写更新的 false 即恢复；**新成员没有 deleted stamp 不会改变组件删除态**（已删除组件仍保持删除，不会因新成员默认 false 复活）。成员 stamp 不一致时以最新版本为准并写 `diagnostics`。全局删除/恢复是对全部成员写同一语义 stamp 的组件级操作，不是只写 canonical 成员。**默认省略规则（P3-N1）**：新建书籍、普通导入、元数据/封面/编辑更新、新 edition 追加都**不得**写入 `meta.deleted`（保持字段缺省）；只有“所有设备删除”写 `true`，只有显式 `restoreBookEverywhere` 写 `false`；任何其他路径写 `false` 都视为违反粘性删除契约。
- 手工同书链接（`ManualWorkLink`，需用户确认才写）：按 `id`（两个 bookId 排序后哈希）去重，按 HLC LWW 其 `deleted` 状态。它**不是仅展示**：有效链接与共享 `fileHash`/正文 digest 边共同构成同书组件，执行 editions 合并、跨版本重定位、批注/书签/进度合并与去重；不改写磁盘上任何历史分片目录，也不删除任一方数据；可撤销（写 `deleted: true` 新记录）。完整闭环见 §3.10 与 §4.2。

### 3.7 墓碑保留多久与清理

- 批注删除版本与书签删除版本都是墓碑，保留在对应设备分片的 `revisions` 中。
- 默认策略：**不自动清理**（体积很小，换来绝对不会把离线设备的旧批注复活）。
- 可选的 `pruneTombstones(shard, { now, knownDevices, force? })`（用户主动“清理历史”或维护任务）满足以下**全部**条件才移除：
  1. 墓碑版本及其祖先链的最早时间距 `now` ≥ `TOMBSTONE_MIN_AGE_DAYS`（180 天）；
  2. 所有已知设备（`knownDevices` 来自本机观察到的全部 `deviceId` 分片及其 `updatedAt`/最大 HLC）的最新水位 HLC 都 ≥ 该墓碑 HLC；
  3. 该墓碑不是当前唯一让某活跃版本被覆盖的解析依据（即清理后不会有旧 create 版本重新成为 head；实现上先计算“若删除墓碑，保留的 create 版本集合”，若会产生复活则拒绝清理）。
- 不满足条件（尤其存在未知/长期离线设备）时一律保留；不设会强制删除未知设备的硬超时。用户可在设置中显式“强制清理已同步设备的旧墓碑”，执行前做一次本地备份并列出数量。

### 3.8 合并器伪代码

**锚点合并规则（P2-1 + R1）**：合并器对归入同一逻辑批注的锚点按以下确定性规则处理，禁止“随便取较完整/时间较新的一侧”；先区分归组原因：

- **同版本/同 bookId 归组**（`groupReason = "same-selection"`）：执行下列 1–3 的兼容性检查/拆分/字段选取；
- **跨版本已确认同书归组**（`groupReason = "placed-key"`，仅当共同 edition 上成功 placement 的 `placedKey` 相同，见 §3.10.2）：**跳过第 1 条里 `chapterHash`/`position`/`selectionKey` 的不可兼容判定与第 2 条拆开**（R1）。此时：
  1. 各来源锚点原样保留：`Annotation.originAnchors` = 组内所有来源锚点去重后的集合，按 `(originFileHash ?? "\uffff", selectionKey(a), canonicalAnchorJson)` 字典序排序；每个锚点保留自己的 `chapterHash`/`position`/`originFileHash`/`originCfi`/上下文，**不改写为对方版本的章节/位置**；
  2. 主锚点 `Annotation.anchor` = `originAnchors` 中排序第一项；`Annotation.selectionKey` = 主锚点按 §3.2 计算的 `selectionKey`（仅用于主锚点/兼容视图；来源锚点各自的键仍可复算，禁止把主锚点的 `chapterHash`/`position` 当成其他版本锚点）；
  3. 各 edition 的位置只放在 `placements[editionFileHash]`（成功 placement 含该 edition 的 `cfi`/`chapterHash`/`placedKey`）；`originAnchors` 只保存来源选区事实，不承载其他版本位置；
  4. 规范 `id` 取组内已有 `Annotation.id` 的字典序最小者，其余 id 全部进 `aliases`；不按主锚点重算出与来源 id 冲突的新 id；若后续又有新来源经 `placedKey` 加入，`originAnchors` 并集、主锚点重选、id 仍取最小，结果确定且稳定；
  5. 该归组的 revisions 并集/heads/冲突/删除仍按本节与 §3.3 处理（笔记分歧仍保留多版本）；切勿因为来源锚点 `chapterHash` 不同再走第 1/2 条拆回两条。

对 `groupReason = "same-selection"`（以及非放置键归组）的兼容性规则：

1. **兼容性检查**（任一冲突即判定为不同选区/不可合并）：
   - 双方都有 `chapterHash` 且不相等；
   - 双方都有 `position` 且 `{offset, occurrence, charLength}` 不完全相等；
   - 双方 `quoteHash` 不相等；
   - 双方都是完整锚点（`chapterHash + quoteHash + position` 都有）且 `selectionKey` 不相等。
2. **不可兼容**：即使两个记录有相同 `id`、别名或 legacy CFI，也不合并成一条。先按每条 authored record 的锚点兼容类分区，再在各自分区内并集 revisions（同一 revision 同时出现在多个分区则两处都保留并记诊断）。输出拆成多条独立逻辑批注，id 确定性加后缀区分（`${id}~${selectionKey.slice(0,8)}`，若仍冲突再按规范化锚点 JSON 字典序后缀），各自保留该分区的全部 revisions/aliases/anchor，并写 `diagnostics`；`aliasMap` 把原 id 映射到拆分后集合的确定性代表（通常是字典序最小的新 id）。这保证不静默挑一侧、不丢任何版本。
3. **可兼容**时的字段选择（全部确定、与设备/时间无关）：
   - `chapterHash`：两侧都有且相等则取该值；一侧缺失用另一侧；
   - `quote`/`quoteNorm`/`quoteHash`：`quoteHash` 必然相等；原始 `quote` 若两侧文本不同（仅空白/规范化差异），取字典序较小者，另一份原文可在诊断/历史中保留；`quoteNorm` 同样取字典序较小者；
   - `position`：相等或一侧缺失（填入已存在的一侧）；
   - `contextBefore`/`contextAfter` 及其 key：一侧缺失用另一侧；两侧都有且不等时，取 Unicode 标量长度较大者；长度相同取字典序较小者；同时写一条非致命 `diagnostics`；
   - `chapterIndexHint`/`chapterHrefHint`/`chapterTitle`/`originFileHash`/`originCfi`/`originPercent`：优先取与合并后 `originFileHash` 一致的锚点；否则非空优先，都非空取字典序较小者；`originCfi` 只保留同一 `originFileHash` 下的值；
   - `normalizerVersion`：取较大值（记录差异诊断）；
   - 合并后若得到完整锚点，重新计算 `selectionKey`；规范 `id` 优先取由完整 `selectionKey` 推导的 `"ann_" + sha256(selectionKey).slice(0,32)`，否则取组内字典序最小 id；其余进入 `aliases`。

`mergeWorkGroup` 在跨版本 `placedKey` 归组时调用“跨版本分支”（上面的 1–5），输出仍带 `originAnchors` 全部来源；同版本路径输出的 `originAnchors` 可只含合并后的主锚点（或等价去重单元素）。

```text
mergeBook(input):
  normalize/validate shards (schemaVersion <= 2), sort by (deviceId, canonicalShardJson)
  mergeSameDeviceShards(shards):             # P1-3
      meta = per-field LWW stamps (not whole-file HLC)
      editions = union by fileHash; resolve ContentIdentity by fixed comparator (§3.6)
      annotations/bookmarks = union by id/selection + revision union
      revision id collision with different canonical payload:
          keep BOTH with effectiveRevId = `${revId}#${payloadHash.slice(0,8)}`
          parent refs to old revId attach to all colliding variants; diagnostics
      placements = per editionFileHash mergePlacement (state priority)
  group diagnostics
  bookMeta = mergeMeta(shards)                # field stamps + edition union + deleted
  annotations = groupBySelectionLegacyAware(flatten shards.annotations, compatible anchors only)
  # 组件合并：在 same-selection 分组后，再按共同 edition 的成功 placedKey 归并（§3.10.2），
  # 标记 groupReason="placed-key" 的组跳过下面的 incompatible-anchor 拆分（R1）
  for each annotation group:
      if groupReason == "same-selection":
          split incompatible complete anchors into separate logical entries (deterministic suffix + diagnostics)
      union revisions by effectiveRevId (identical payload dedupe; conflicting keep both)
      if groupReason == "placed-key": merge via cross-version branch (originAnchors union; primary anchor; no split)
      else: merge anchors by deterministic compatibility rules (§3.8)
      merge placements per editionFileHash: success > pending; within tier by
          (methodPriority, hlc.wall, hlc.counter, deviceId) for success; pending by (hlc, deviceId)
      compute heads / activeHeads / deleteHeads
      deleted = activeHeads.empty && deleteHeads.nonempty
      if deleted: mark tombstone; keep revisions
      else:
          if deleteHeads.nonempty -> conflict delete-vs-edit (active kept)
          if activeHeads.length > 1:
              notes = distinct non-empty note values
              if notes.size > 1 -> conflict note-diverged; keep all revision info
              else resolve color/fav/dict by deterministic field LWW
          compute effective snapshot only when no content conflict; else effective = null
          if groupReason == "placed-key": id = lexicographically smallest existing id
          else: id = deterministic selection id if complete anchor else lexicographically smallest id
          aliases = remaining ids; homeBookId = deterministic home (shard.bookId of earliest create rev)
          originAnchors = groupReason == "placed-key" ? sorted union of source anchors : [primary anchor]
  bookmarks = mergeBookmarks(flatten)
  progress = mergeProgress(progressShards)   # per device latest; shared view excludes local projection
  return deterministic ordering of all arrays
```

### 3.9 合并触发时机与写回

- 本地每次写操作只追加自己的版本到自己的分片（`sync/books/<bookId>/<deviceId>.json`），不修改其他设备文件。
- Drive 同步把其他设备的 `<deviceId>.json` 拉到本地后，`initStorage()`、打开书、以及未来的同步回调调用 `resolveBookComponents` + `mergeWorkGroup`（单书时等价 `mergeBook`）重新物化本地视图；不重写远端分片。
- 合并结果不直接回写为新的数据记录（否则重复合并不幂等）；它只缓存到内存/`state/library.v2.json` 的物化部分，下次继续从分片计算。若需要“本机补齐远端版本”，那是后续同步引擎/手动操作创建的显式 revision，不属于纯合并器。

### 3.10 工作组件：fileHash 硬归并 + 用户确认同书闭环（P1-1 / P1-2）

这一节把两条需求闭合为同一个模型：**同文件必同书**（硬边）与**用户确认同书后真正合并/重定位**（确认边）。逻辑书不再等价于单个目录名，而是“成员 bookId 的等价组件”。

#### 3.10.1 组件解析（纯函数 `resolveBookComponents`）

- 声明：
  ```ts
  export function resolveBookComponents(
    shards: DeviceBookShard[],
    workLinks: ManualWorkLink[],
  ): BookComponent[];
  ```
- 输入：所有成员书籍分片的摘要清单（`bookId`、每个 edition 的 `fileHash`、先按 §3.6 固定比较键对同 `fileHash` 选出的 canonical `ContentIdentity` 的强 `chapterSetDigest`、每个 `bookId` 经 §3.1 同设备合并后的 `meta.deleted` `FieldStamp`）与全部有效 `ManualWorkLink`（`deleted !== true`）。
- **两阶段建图（P2-1）**：节点 = 当前观察到的 `bookId`；先算每节点贡献的 `deleted` stamp（没有则 absent）。
  1. **阶段 1（确定性边）**：共享任一 `fileHash` → `reason: "file-hash"`（**硬边**，P1-2；指纹失败/版本差异/identity 冲突都不能阻断）；有效 `ManualWorkLink` → `reason: "confirmed-link"`（P1-1）。按这两类边求连通分量，并计算每个临时分量的粘性 `deleted`（§7.2：合并分量内所有成员 `meta.deleted` stamp，按 `compareVersion` 取最大者的 `value`；无 stamp 为 false）。
  2. **阶段 2（自动正文边，尊重已删除组件关闭）**：`chapterSetDigest` 相同的临时分量之间可加 `reason: "text-digest"` 边，但**仅当两端临时分量的 `deleted` 状态相同**（都活跃或都已删除）；若一端已删除、另一端活跃 → **忽略该 text-digest 边**，已删组件保持关闭。注意正常情况下同 `chapterSetDigest` 会派生出同一个 `bookId`（阶段 1 已是同一节点）；阶段 2 的忽略仅处理“digest 相同但 `bookId` 确实不同（identity 冲突/旧版本派生）”的异常/迁移分量，此时活跃新书才能保持独立（P2-1）。同 `fileHash` 或同 `bookId`（含同 digest 派生的同一 `bookId`）命中已删组件时**不走本阶段、也不得另建新 `bookId`**，必须按 §7.3 走“提示恢复整个组件”流程；两端都删除时合并后仍删除，两端都活跃时合并后仍活跃。
- 输出：最终连通分量按 `canonicalBookId` 排序。`canonicalBookId` = 该分量内成员 `bookId` 的**字典序最小值**（确定、离线可复算；不做不可逆身份改写；不移动磁盘目录）。`memberBookIds` 排序保存；所有其他 id 在 `aliasBookIds`（组件级）及 `WorkMergeOutput.aliasMap`（含批注 id 别名）指向 canonical id；`BookComponent.deleted` 为最终粘性删除态。
- 输入相同则组件划分与 canonical id 在所有设备上完全相同；新成员加入使 canonical 变小时，旧 id 进入别名，UI/导出使用当前 canonical id。
- 任何本地导入/打开/查询入口先查 `fileHash -> components` 与 `bookId -> components` 两张索引：同 `fileHash`/同 `bookId` 存在于活跃组件则加入该组件，不再新建独立书；若命中**已删组件**则先走 §7.3 的整组件恢复确认（确认后写全部当前成员更新的 false，再打开或追加 edition；取消不导入不建新 `bookId`），不得直接作为独立新书加入。

#### 3.10.2 合并（`mergeWorkGroup`）

- 声明：
  ```ts
  export function mergeWorkGroup(input: WorkMergeInput): WorkMergeOutput;
  ```
- 输入该组件所有成员 `bookId` 目录下的 `DeviceBookShard`/`DeviceProgressShard` + 有效链接；对每个成员先做 §3.1 的同设备分片合并，再合并为一个 `WorkMergeOutput`：
  - `MergedBook`：标题/作者基础值取组件内按 §3.6 的统一主 edition 规则 `compareEditionPrimary`（先 `identityComparator`，再 `fileHash` 字典序，**不用 addedAt**）选出的主 edition；用户字段 stamps 跨成员按字段 LWW；`editions` 并集并记录 `MergedEdition.homeBookId`（该 edition 原始所属成员书，按包含它的 shard.bookId 确定性最小者）；没有任何成员存在时组件不会存在。组件级 `deleted` 按 §7.2 粘性规则计算：全部成员的 `meta.deleted` stamp 按 `compareVersion` 取最新一条的 `value`（无 stamp 为 false）；新成员没有 deleted stamp 不改变组件删除态，成员 stamp 不一致时以最新为准并写 `diagnostics`；本机 `hiddenOnThisDevice` 不进入同步合并（见 §7.2 R4）。
  - `annotations`/`bookmarks`：把成员书的记录合并为组件视图，按下面的跨版本等价规则进一步归组：
    1. 先在每个成员书内按 `sameSelection`/`id` 归组（`groupReason = "same-selection"`，同版本规则仍执行 §3.8 兼容性拆分）；
    2. 再按**共同 edition 上的成功定位**归组（`groupReason = "placed-key"`，不限是否跨成员书）：若两条记录都有成功 placement（`status` 为 `located` 或 `relocated`）指向同一个 `editionFileHash` 且该 placement 的 `placedKey` 相同（同一 edition 的同一规范化位置+原文），视为同一选区；**仅此情形允许两条批注的来源锚点 `chapterHash`/`position`/`selectionKey` 不同，并禁止 §3.8 的对应拆分条件再把它们拆开（R1）**。对全部初始分组两两检查上述条件并建无向边，用**并查集求连通分量（传递闭包，P3-6）**：例如 A/B 在 edition1 的 `placedKey` 相同、B/C 在 edition2 的 `placedKey` 相同 → A/B/C 归为同一逻辑批注；结果只取决于成功 placements 集合，与边检查/输入顺序无关，重复执行幂等；
    3. 归组后做 revisions 并集；`placed-key` 组（连通分量含跨版本/多来源锚点）按 §3.8 的跨版本分支合并：`originAnchors` 保存全部来源锚点（排序去重），`anchor` 取确定性主锚点，每个来源保留自己 `originFileHash/originCfi/chapterHash/position`，各 edition 位置只放 `placements`；规范 `id` 取组内已有 id 字典序最小者（所有旧 id 进 `aliases`）；`same-selection` 单组按 §3.8 同版本规则合并，`originAnchors` 为合并后的主锚点；placements 按状态优先合并；`homeBookId` 取最早 `create` revision 所在分片的 `bookId`（按 HLC/deviceId/bookId 确定性排序），新 revision 编辑写回该 `homeBookId` 的当前设备分片；
    4. **placement-only 记录归属（R3）**：placement-only 记录（`revisions: []`）只能附加到同一 `homeBookId` 目录下已存在基础 revision 的批注上；若某成员书目录里出现 `homeBookId` 不属于当前组件成员、或在该目录找不到基础批注的 placement-only 记录，**不得物化成该成员书批注**，忽略并写 `diagnostics`；
    5. 若两条记录暂时没有共同 edition 的成功 placement（例如两端都还没下载到同一文件，或跨版本重定位尚未运行），**暂不合并为一条**（避免猜测），保留为两条；一旦有设备完成重定位并写入 `placedKey`，下一次组件合并自动归并/去重，所有设备按同一 placement 数据收敛；重复执行 `resolveBookComponents + mergeWorkGroup` 在 placement 固定后输出稳定（R1 回归）；
    6. 批注的笔记冲突仍按 §3.3 的 DAG/`note-diverged`/删除对修改规则；跨书合并不会覆盖任何笔记。
  - `bookmarks`：同上用 placement 的 `placedKey`（点位置锚点）跨书归组并做传递闭包；`placed-key` 书签组只合并 placements/aliases，不因空 `quote` 做假归并（§3.4 / P3-N5）；书签 `homeBookId` 与批注相同（取最早 `create` revision 所在分片的 `bookId`，按 HLC/deviceId/bookId 确定性排序），编辑/删除与 placement-only 补定位都写回该书签 `homeBookId` 目录的当前设备分片（P3-1）。
  - `progress`：按设备保留；同一 `deviceId` 跨成员书的多份进度按 §3.5 / §3.1 比较键取最大者，其余进 diagnostics；打开任意 edition 时使用本机进度优先，否则 `latest`，若 edition 不同则按 §4 重定位（跨章回退在组件内启用，空 quote 书签除外）。
  - `workLinks`：合并后的有效链接（去重、LWW `deleted`）。

#### 3.10.3 确认同书后的重定位与合并闭环（P1-1）

用户确认两本指纹不同的书为同一本时（写入或撤销 `ManualWorkLink` 的设备分片 `books/sync/links/<deviceId>.json`）：

1. **组件重算**：`resolveBookComponents` 将该链接变成 `confirmed-link` 边；两本书成为同一组件（一个书架卡片，规范 id 为成员最小值，另一 id 进入 alias）。
2. **跨版本重定位**：组件内任意 edition 上打开书/后台整理时，对每个活跃批注/书签（以及进度锚点）向**该组件内所有本地可用 editions** 计算 placement；当 `anchor.chapterHash` 在目标 edition 中不存在时，**不直接判 `chapter-missing`**，而是走 §4.2 的“跨章节全文回退搜索”（原文 + 前后文唯一匹配才接受，失败落 pending；空 `quote` 点书签走 §4.2 步骤 2b，不空串全文搜索）。**落盘规则（P3-N4/R3）**：
   - **批注 placement-only**：写入该批注 `homeBookId` 目录 `books/sync/books/<annotation.homeBookId>/<deviceId>.json` 的当前设备分片（`revisions: []` + `placements`，保留原 `annotation.id` 与锚点），不得写到当前打开 edition 所属目录或 canonical 目录（除非 `homeBookId` 正是该目录）；
   - **书签 placement-only**：写入该书签 `homeBookId` 目录 `books/sync/books/<bookmark.homeBookId>/<deviceId>.json` 的当前设备分片（规则、保留原 `bookmark.id` 与批注相同）；
   - **进度**：进度没有 placement-only 记录；跨版本重定位结果只用于当前展示/起始位置缓存。只有本机实际写入进度时才写当前设备自己的 `progress.<deviceId>.json`，且写到**当前打开 edition 所属成员书 `homeBookId` 目录**（记录 `editionFileHash` 为当前版本）；不得写入其他成员书或改写其他设备的 `progress.<deviceId>.json`；撤销同书链接后进度仍留在各自成员书目录，按组件合并规则处理；
   - 批注/书签 placement-only 记录必须包含目标 edition 的 `chapterHash` 与 `placedKey`。
3. **合并/去重（R1）**：重定位结果同步后，`mergeWorkGroup` 按共同 edition 上相同 `placedKey` 把“同一选区在不同版本/不同成员书中的批注”归并为 `groupReason = "placed-key"` 的一条逻辑批注——即使来源锚点 `chapterHash`/`position`/`selectionKey` 不同也不再被 §3.8 拆开；**全部来源锚点保留在 `originAnchors`，主锚点确定选取，各 edition 位置只在 `placements`**，两边原始版本仍可借各自锚点/placement 回到原版本渲染；同一原文不同笔记保留多版本；无法匹配的保持独立；无法定位的进入待定位（`placements[editionFileHash].status = "pending"`，内容保留）。
4. **后续导入与“另一版本 vs 无关新书”判定（R2 + P2-1，删去跳过确认）**：**任何普通导入（文件选择、Finder/命令行打开、拖拽）都按下方身份规则独立评估，绝不复用当前打开的组件上下文，也绝不因“已存在确认同书组件”而跳过确认或跳过已删组件恢复**。判定顺序：
   1. 先算 `fileHash`：若与某已有 edition/组件同 `fileHash` 且该组件未删除 → 硬不变量，直接复用/打开该 edition/组件（无需提示）；若命中**已全局删除**组件 → **只提示恢复整个组件**（§7.3）：确认后对全部当前成员写更新的 `deleted=false` 再打开；取消则不导入、不改墓碑、不创建新书/新 `bookId`，不得直接打开已删书；
   2. 否则算强 `ContentIdentity` 的 `chapterSetDigest` 与派生 `bookId`：正常情况下同 digest 即同 `bookId`（第 2 层身份），若该 `bookId`/所属组件**未删除** → 作为该逻辑书/组件的新 edition 自动加入（“正文一致自动同书”，不是靠书名猜测）；若该 `bookId`/组件**已全局删除** → **只提示恢复整个组件**：确认后对全部当前成员写更新的 `deleted=false` 再追加 edition/打开；取消则不导入、不改墓碑、不另建 `bookId`；**不得在未确认时另造独立新书**。仅当 digest 相同但 `bookId` 确实不同（identity 冲突/旧版本派生）且 §3.10.1 阶段 2 因一端已删忽略 text-digest 边时，活跃新书才允许保持独立；
   3. 否则指纹不同：新建独立 `bookId`/书，并按 §2.1 的强提示判定表与该书/**所有未全局删除的**已有组件成员 edition 的 `hints`（及基础标题）比较强提示；**已删除组件不进入强提示候选、不提供“确认同书”操作**（如需与其合并须先恢复该组件）；若有多个活跃候选组件，按 `canonicalBookId` 字典序列出由用户选择目标（不自动选）；命中则在导入完成前弹出确认框“可能是《目标》的另一版本（依据：ISBN 相同 / 书名+作者均相同）”，提供“确认为同一本（加入组件）”“作为新书导入”“取消”；只有用户选择确认才写 `ManualWorkLink`（`source: "hint-prompt"`）连接新书与目标组件（若目标是组件，则 `bookIdA/B` 取新书 `bookId` 与目标组件 `canonicalBookId`）并触发重定位/合并；拒绝/取消则保持独立新书。未命中强提示则直接作为独立新书，不弹提示、不并入任何组件；
   4. **显式“添加为本书另一版本”**：用户从目标书卡片/书详情菜单选择该动作并亲自选中文件时，才可绕过强提示候选搜索，直接以该目标书/组件为预期对象；目标选择器**只列未删除组件**；若目标组件已全局删除，必须先执行显式“恢复整个组件”后再操作，不能直接写链接；仍须在确认框展示目标书名与文件并要求确认，确认后写 `ManualWorkLink`（`source: "explicit-add-edition"`，目标组件取 `canonicalBookId`）或同 `bookId`/同 digest 直接加 edition；普通导入入口不得调用这一上下文；
   4a. **已全局删除组件关闭新成员入口（P2-1）**：`confirmSameWork`/写入 `ManualWorkLink` 的 API 在任何一端发现目标组件 `deleted=true`（含本地未同步最新删除 stamp 时）时拒绝并返回 `COMPONENT_DELETED_RESTORE_FIRST`；必须先显式 `restoreBookEverywhere(component)`（对全部成员写更新的 `deleted=false` stamp）使组件活跃，之后才允许链接/添加版本。离线并发产生的旧链接或异常新成员不会复活组件：新成员没有更新的显式 `deleted=false` stamp，§7.2 的粘性删除 LWW 取全部成员最新 stamp 仍为 true，组件保持删除；恢复必须由用户显式触发并覆盖全部当前成员。**新建书籍/普通导入/新 edition 追加默认省略 `meta.deleted`，禁止写 `deleted=false`；只有 `deleteBookEverywhere` 写 true、`restoreBookEverywhere` 写 false（P3-N1）**；
   5. 新 edition 的 `EditionManifest` 始终写入其导入身份对应的 `bookId` 目录的当前设备分片（同 `bookId` 合并写该目录；指纹不同的新文件先以自己新建的 `bookId` 写入，再由 `ManualWorkLink` 连入组件；**不因链接移动/改写已写分片或 manifest 的目录**，`MergedEdition.homeBookId` 随组件解析得出）；在任一 edition 上新建批注都写入当前 edition 所属成员书的 shard，组件视图立即可见并重定位到其他 edition。
5. **撤销合并（unlink）与 placement-only 归属（R3 + P3-N3）**：
   - 活跃组件：用户可点“取消视为同一本”，写 `ManualWorkLink.deleted = true` 新记录；下一次组件重算拆成原成员书。所有 revisions 仍在各自 `homeBookId` 分片；批注与书签的 placement-only 记录只允许留在各自 `homeBookId` 目录，撤销后读取某成员书时不会把其他成员目录的 placement-only 记录或不属于该成员的基础记录物化出来；已缓存的跨版本 placement 仍留在 `homeBookId` 分片中，不丢数据；曾合并显示过的批注/书签按 `homeBookId` 回到原书展示，`originAnchors` 保留各自原版本锚点；可再次确认重新合并（合并结果确定一致）。
   - **已全局删除组件（P3-N3）**：`deleted=true` 期间 `unlinkSameWork` 与 UI“取消视为同一本”被拒绝（`COMPONENT_DELETED_RESTORE_FIRST`），须先显式恢复整个组件；若离线/修复工具产生旧 `ManualWorkLink.deleted=true` 并与删除并发，组件重算按剩余有效链接拆分后，各成员/子组件保留原 `meta.deleted` stamp 并按各自粘性 LWW 最新 stamp 判定，最新仍为 true 的部分继续保持隐藏、不会复活；待用户恢复对应组件后再允许正常 unlink/重合并。
6. **确认/拒绝边界**：确认前两本书完全独立，不显示对方批注、不自动合并；确认只由用户在强提示弹窗（§2.1）或显式“添加为本书另一版本”确认框中触发，且写入的是可撤销关系，不自动推断。

### 3.11 阅读时长统计同步（按设备分桶求和）

**目标**：满足新需求“阅读时长统计要同步，按设备分桶求和”。每个设备只写自己的每日阅读秒数桶（按日期），合并时按日期跨设备求和，不覆盖其他设备；旧 v1 `stats.json` 迁移进本机设备桶并保持本地读取兼容；与 Drive 按设备分分区的存储思路一致。

#### 3.11.1 数据模型与纯合并器

- 同步文件：`books/sync/stats/<deviceId>.json`，类型 `DeviceStatsShard`（见 §2.3）：
  ```ts
  {
    schemaVersion: 2,
    kind: "device-stats",
    deviceId: "dev_…",
    updatedAt: 177…,
    hlc: { wall: 177…, counter: 0 },
    days: { "2026-11-05": 1234, "2026-11-06": 300 }
  }
  ```
- 纯合并函数（`src/shared/sync/stats.ts`）：
  ```ts
  export function mergeReadingStats(shards: DeviceStatsShard[]): ReadingStatsMerge;
  ```
  合并规则：
  1. 校验 `kind === "device-stats"`、`schemaVersion <= 2`、`deviceId` 合法；非法分片不参与求和，写入 `diagnostics`，不崩溃；
  2. 同一 `deviceId` 出现多份分片（Drive 冲突副本/整机拷贝/复制）：先按规范化分片 JSON 字典序排序，再对每个日期键取**最大值**（每设备每日本地秒数单调不减；取 max 避免同设备冲突副本被重复计入），出现不同值写入 `diagnostics`；各分片独有的日期键并集保留；
  3. 不同 `deviceId` 的分桶全部保留在 `byDevice[deviceId]`，**不覆盖、不删除其他设备桶**；
  4. 只接受合法 `YYYY-MM-DD` 日期键（真实日历日期，通过日期 round-trip 校验）与非负整数秒（`Math.floor(Number(v))`，`<=0`/NaN/Infinity 忽略并记诊断）；
  5. `totalByDate[date] = Σ_device byDevice[device][date]`（按日期跨设备求和，整数；不设上限截断但建议合理上限防脏数据，如单日单设备 ≤ 86400×N 可配置）；
  6. 输出键按日期字典序；输入顺序、重复分片不影响结果；重复调用幂等；共享输出不包含 `localDeviceId` 投影。
- 读取/展示与本机账本分离（避免重复计数）：
  - 本机热账本 `localStorage["tauriview.readseconds"]` 只保存**本设备自己的**每日秒数；`stats.ts` 的 `loadReadingStats/saveReadingStats` 旧 API 兼容映射到本机 `DeviceStatsShard`；
  - `loadOwnSeconds()`/本机累加：以本机桶与 localStorage 按天取 `max`（沿用现有 `initStats` 防丢语义），`addReadingRange` 只对本机账本做加法，然后写 localStorage 并防抖写本机 `books/sync/stats/<deviceId>.json`；**绝不把 `loadSeconds()` 的跨设备合计写回本机桶**；
  - `loadSeconds()`（首页“今日阅读”、`insights-ui.ts` 等既有调用）返回跨设备合并总量：`otherDays + ownDays`，其中 `otherDays` 来自其他设备桶求和，`ownDays` 取 `max(本机分片, localStorage 本机热账本)`；`storage` 新增 `loadMergedReadingStats()` 返回 `ReadingStatsMerge`、`loadOwnReadingStats()/saveOwnReadingStats(log)` 读写本机桶，`initStorage()/initStats()` 启动或同步刷新后重建合并缓存；
  - 日期键继续使用设备本地时区 `YYYY-MM-DD`（与现有 `dayKey` 一致），不同时区设备按各自本地日期归桶后按日期字符串相加（见 §9.2 风险说明）；
  - 阅读统计与书籍删除解耦：删除书/批注不影响任何设备的统计桶；Drive 同步拉取其他设备 `stats/<deviceId>.json` 后立即能合并到展示；本机写统计只触碰自己的文件，不产生并发写冲突。

#### 3.11.2 兼容与边界

- **必须拆开现状累加底账（P3-3）**：现状 `stats.ts` 的 `addReadingRange()` 先 `loadSeconds()` 作为累加底账，再经 `saveSeconds → saveReadingStats()` 写整份 `books/stats.json`；v2 不能只把 `loadSeconds()` 改成跨设备合计而不改内部路径。必须改为：`addReadingRange()` / `initStats()` / localStorage 热账本只读写**本机秒数**（`loadOwnSeconds()` / `saveOwnReadingStats()` → 本机 `DeviceStatsShard`）；`loadSeconds()` 只用于 UI/insights 展示合并合计；**禁止任何路径把合并总量写入 `DeviceStatsShard` 或 `localStorage["tauriview.readseconds"]`**。对外导出函数名/UI 调用可以保持兼容，但内部底账必须按此拆开；`initStats()` 合并 localStorage 时也只对本机桶按天 `max`，不得 sums 到本机账本。
- `stats.ts` 对外导出 `loadSeconds/addReadingRange/initStats/...` 签名尽量不变，UI 无需改调用方式；内部拆成“本机累加账本”和“跨设备展示总量”；`localStorage` 键 `tauriview.readseconds` 继续保留但只承载本机秒数（与旧数据兼容）。
- 若本机 localStorage 里仍有旧 v1 本地累计值：迁移/启动时按天 `max` 合并进本机桶（不会重复计）；旧 `books/stats.json` 由迁移写入本机桶（§5.4），迁移后删除活动 `books/stats.json`（保留在备份），不再读 `state/stats.json`。
- **未重置 `deviceId` 的少计与重置交互（P3-5）**：两台真机整机拷贝后共用同一 `deviceId` 且尚未在设置里“重置设备标识”时，两台机器都写同一个 `stats/<deviceId>.json`；合并对该 `deviceId` 的每日秒数按 `max` 去重（与 Drive 冲突副本同一规则），**较小一端的同日阅读秒数会少计、不会相加**（书籍分片靠并集保留，统计桶无法区分两个真机，见 §9.2 已知限制）。重置 `deviceId` 后：旧 `books/sync/stats/<oldDeviceId>.json` **保留不删不改写**，重置设备不再写旧桶、旧桶继续参与 `mergeReadingStats` 的跨设备求和；之后的新阅读只写入 `books/sync/stats/<newDeviceId>.json`，旧桶与新桶按不同 `deviceId` 相加，重置后的新计时不再少计；历史已少计部分需用户知悉，不自动补偿。
- **Drive 适配器契约（P3-7）**：Drive 同步层只透传/落盘基座定义的 `DeviceStatsShard`（字段名 `days`），合并必须调用基座的 `mergeReadingStats(shards)`，展示读其 `totalByDate`；不得使用另一套字段/函数名（如 `dailySeconds`/`mergeStatsShards`/`MergedStatsOutput`），也不得把合并总量物化写入 `state/stats.json` 或 localStorage；Drive 文档需按本契约对齐后再实现。
- 浏览器开发后端无 Drive 同步：可继续用 localStorage 本机账本模拟单设备桶（`byDevice` 只有当前设备），接口与合并函数共用。
- 验收：两台设备同一日期各累计秒数，各自只写自己的桶，双方合并后 `totalByDate` 为两者之和；同设备冲突副本不重复计；任意顺序/重复调用结果一致；旧 `stats.json` 迁移后本机读取与 UI 合计兼容。

---

## 4. EPUB 重定位方案

### 4.1 章节正文指纹与规范化的精确规则

**目标**：同一本书不同 EPUB 版本只要正文文字实质一致，即使封面、OPF 元数据、压缩方式、HTML 标签/空白/实体写法不同，也能得到相同章节 `textHash` 和相同 `bookId`；同时为选区匹配提供保留词边界的搜索文本。

#### 4.1.1 章节抽取流程（Rust `shared/sync.rs` 与 TS 测试向量共用规范）

1. 打开 EPUB ZIP，读 `META-INF/container.xml` 找 OPF；解析 OPF 的 `<manifest>`/`<spine>`，按 spine 顺序得到章节条目（`linear` 也要保留，`index` 为 0-based）。
2. 路径解析：相对 OPF 所在目录，处理 `.`/`..` 与 `%XX` 解码；先在 ZIP 条目中精确匹配；找不到时尝试大小写不敏感匹配一次；仍缺则记该章空文本并在诊断标记。
3. 解码 XHTML 字节：
   - 有 UTF-8/UTF-16 BOM 按 BOM；XML 声明有 `encoding` 则按声明（支持 UTF-8/UTF-16LE/BE/ISO-8859-1/GB18030 常见编码）；否则默认 UTF-8；
   - 解码失败按 UTF-8 lossy（替换为 U+FFFD）；结果必须确定，不能因平台不同而不同。
4. 解析为容错 XML/HTML 树；解析失败则退化为去标签文本抽取（先剥离 `<!-- -->`、`<script>`/`<style>` 内容，再解码实体、去标签）。解析成功时：
   - 跳过元素及其子树：`head, script, style, noscript, template, nav, rt, rp`；
   - 跳过带 `hidden` 属性、`aria-hidden="true"`、内联样式含 `display:none`/`display: none` 的元素（与 `reading-index.ts` 的 `OMIT` 对齐）；
   - 文本节点原样收集；`<br>` 与块级边界（`p, div, li, h1..h6, blockquote, pre, td, th, tr, section, article, header, footer, aside, figure, figcaption, dt, dd` 等）在文本中插入一个空格分隔符（供 `normalizeForMatch` 保留词边界；哈希规范化随后会去掉空白，因此边界插入差异不影响 `textHash`）；
   - 解码实体（`&nbsp;`、`&#x...;`、命名实体等）为对应字符；不收集 `img` 的 `alt`/`title`（避免不同版本图片元数据影响正文）。
5. 两个规范化函数（顺序固定）：

```text
normalizeForMatch(s):
  s = Unicode NFKC(s)
  remove all chars with Unicode General Category Cf (soft hyphen, ZWJ, BOM...) and Cc
  replace every run of Unicode whitespace (\s, NBSP) with single ASCII space
  trim leading/trailing ASCII space
  return s

normalizeForChapterHash(s):
  s = normalizeForMatch(s)
  remove all ASCII spaces and any remaining whitespace
  return s
```

说明与取舍：

- **NFKC**（不是 NFC/NFKC_Casefold）：兼容全角/半角、连字、兼容汉字等跨版本排版差异；不做大小写折叠，避免把不同大小写正文当成相同（重定位搜索可做“区分大小写优先、失败后不区分大小写唯一匹配”的二次尝试，但不改变指纹）。显示给用户的 `text`/`quote` 始终保存原始文本（仅 `trim()`），不把 NFKC 结果展示给用户。
- **去除全部空白后哈希**：HTML 换行、`<span>` 拆分、`p`/`div` 选择差异不会让章节指纹变化；代价是“a b”与“ab”哈希相同，仅用于身份/去重，对阅读内容无害。
- **`normalizeForMatch` 保留单空格**：用于章节内搜索、选区前后文与 CFI 映射，保留英文词边界和中日韩分段可读性；位置偏移以该字符串的 Unicode 标量计。
- 字符计数：`charCount` 按 `normalizeForChapterHash(visibleText)`（去空白后、参与 `textHash` 的同一字符串）的 Unicode 标量计数，因此空白/标记差异不会改变 `charCount` 和 `chapterSetDigest`；`position.offset/charLength` 按 `normalizeForMatch` 文本的 Unicode 标量计数。Rust 用 `chars().count()`，TS 用 `[...s].length` / 码点数组；这样 Windows/macOS、Rust/WebView 结果一致（JS 的 `.length` 是 UTF-16 code unit，不能直接用）。
- 排序：`chapterSetDigest` 中 `${charCount}:${textHash}` 全是 ASCII，按码点/字节序排序结果相同，JS `.sort()` 与 Rust `sort()` 一致。

#### 4.1.2 CFI 与章节锚点的跨版本关系

- CFI 字符串（例如 `epubcfi(/6/6!/4/2/1:0,/6/6!/4/2/1:12)`）只对**生成它的那个 edition 文件字节**有效：它编码了 spine 顺序、XML 路径、节点偏移。
- 本机读取逻辑继续兼容现状：`percentFor` / `display` / 高亮绘制用当前 edition 的 CFI；但同步记录中 CFI 放在 `Placement.cfi`，并绑定 `Placement.editionFileHash`，**绝不把 CFI 当跨设备/跨版本身份键**。
- 章节级身份用 `Anchor.chapterHash`（对应目标版本 `ContentIdentity.chapters[].textHash`）；若同一 `bookId` 下两版本正文一致，章节 hash 相同，但 spine 下标/`href` 可能不同，因此定位时必须先在目标版本中按 `chapterHash` 找到章节，再在章节内部定位选区。

### 4.2 重定位步骤（输入：Anchor + 目标 Edition；输出：Placement）

核心纯函数（`src/shared/sync/relocate.ts`）：

```ts
export interface ChapterTextIndex {
  /** normalizeForMatch 后的整章文本（保留单空格） */
  searchText: string;
  /** 规范化标量边界 → 调用方可映射回 DOM Range/CFI 的句柄（由 DOM 适配器注入） */
  codePointCount: number;
}

export interface RelocationCandidate {
  offset: number;      // 标量偏移
  occurrence: number;  // 第几次出现
  before: string;      // 候选处向前取到的已规范化上下文（最多 ANCHOR_CONTEXT_LIMIT 标量）
  after: string;
  positionMatch: boolean;
  contextMatch: "full" | "strong" | "weak" | "none";
}

export function findRelocationCandidates(
  anchor: Anchor,
  chapter: ChapterTextIndex,
): RelocationCandidate[];

/** 仅当目标 edition 与锚点所属 edition 在同一工作组件（同 bookId 或已确认同书）时允许调用 */
export function findRelocationCandidatesAcrossChapters(
  anchor: Anchor,
  chapters: Array<{ chapterIndex: number; chapterHash: HashHex; index: ChapterTextIndex }>,
): Array<RelocationCandidate & { chapterIndex: number; chapterHash: HashHex }>;
```

DOM/CFI 适配器（`src/shared/reader/anchor.ts`，可在 `epub.ts` 中调用）：

- `buildChapterTextIndex(doc: Document): { normalized: string; map: TextBoundaryMap }`：按 §4.1 的剔元素/块边界规则遍历 `doc.body`，得到 `normalizeForMatch` 文本，同时记录每个规范化标量边界对应的 `(Node, offset)`，用于把匹配区间还原为 DOM `Range`。
- `rangeToCfi(range, section)`：用 `new EpubCFI(range, section.cfiBase).toString()` 生成当前版本 CFI。
- `captureAnchorFromRange(...)`：生成 `Anchor`（含 quote/quoteNorm/quoteHash、章节 hash、position、前后文）供新建批注/书签/进度使用。

完整步骤：

1. **同版本快路径**
   - 若 `anchor.originFileHash === target.fileHash` 且 `anchor.originCfi` 存在：
     - 用 `EpubCFI` 解析结构，取 `spinePos`（`/6/N` 时 `N/2 - 1`），确认 `0 <= spinePos < spineCount`；
     - 在目标章节 `normalizeForMatch` 文本中按 CFI 取对应 DOM Range 文本（或通过 `contents.range(cfi)`），与 `anchor.quote` 的 `normalizeForMatch` 结果比较；
     - 匹配且 CFI 合法 → `Placement{ status: "located", method: "exact-cfi", cfi }`（若锚点已有 `position`，同时写入 `chapterHash` 与 `placedKey`；旧数据无 `position` 时 `placedKey` 留空，待 enrichment 补写）。
     - CFI 不合法/文本不匹配 → 不直接判失败，进入下面重定位（视为 `invalid-cfi` 原因记录候选失败）。
2. **章节选择**
   - 目标 edition 的 `content.chapters` 中找 `textHash === anchor.chapterHash` 的章节；
   - 若找不到：
      - 若调用方标志 `allowCrossChapter = true`（仅当目标 edition 与锚点所属 edition 在同一工作组件：同 `bookId` 或经 `ManualWorkLink` 确认同书，见 §3.10）**或**锚点没有 `chapterHash`（极旧数据但仍属于同一组件）→ 退化为**跨章节全文回退搜索**（步骤 2a），不直接判 `chapter-missing`；
      - 否则（不同书、未确认同书）→ `chapter-missing` → pending，不跨书猜测。
    - 若同 hash 章节有多个（例如重复的“目录/标题页”hash 相同）：优先用 `anchor.chapterIndexHint`（同 edition 时）或 `originCfi` 映射的 spine 索引；否则逐个章节搜索并继续打分，最终只有唯一候选章节命中才接受，否则 `ambiguous-context`。
   - **2a. 跨章节全文回退（P1-1）**：对目标 edition 的所有可读非空章节（按 `content.chapters` 顺序，建议排除 `charCount < MIN_CHAPTER_CHARS` 的封面/扉页短页，除非全书没有显著章节）分别构建 `ChapterTextIndex` 并搜索 `anchor.quoteNorm`，汇总所有候选：
     - 候选的 `positionMatch` 恒为 false（正文不同版本位置会变）；`contextMatch` 仍按步骤 3 的 `full/strong/weak/none` 计算；
     - 仅当存在**全局唯一**的 `contextMatch === "full"` 候选，或不存在 full 但**全局唯一**的 `contextMatch === "strong"` 候选时接受，`method: "cross-chapter-text"`；
     - 若锚点没有任何上下文（旧数据）：只有 `quoteNorm` 在整个目标 edition 中**恰好出现一次**时才接受，`method: "cross-chapter-text"`；出现多次 → `ambiguous-context`；出现 0 次 → `text-not-found`；
   - 多于一个 full/strong 候选 → `ambiguous-context`；有上下文但最好只有 weak/none → `ambiguous-context`（不猜）；全部章节不可读 → `chapter-unreadable`；
   - 跨章节搜索必须分块让出主线程并缓存章节文本索引，不阻塞首屏。
   - **2b. 空 `quote` 点书签专用规则（P3-N5）**：当 `anchor.quoteNorm === ""`（书签是点位置，不是文本范围）时，**禁止用空字符串执行步骤 2a/3 的全文搜索**；只允许以下定位路径：
     1. 同 edition 快路径：`originFileHash === target.fileHash` 且 `originCfi` 经 `EpubCFI` 校验映射成功 → `located/exact-cfi`；
     2. 目标 edition 存在 `textHash === anchor.chapterHash` 的章节，且 `anchor.position` 为该章节有效点偏移（`charLength = 0/1`）→ 用 `TextBoundaryMap` 把偏移转成点 CFI；若带上下文，要求 `contextMatch` 为 `full/strong`，否则仅在章节正文 hash 相同且位置有效时接受（`method: "text-context"` / `"text-unique"`）；
     3. 已确认同书组件内跨章节：只有当 `contextBefore` 与 `contextAfter` 都非空时，才用“前文+后文”拼接在目标章节中寻找唯一边界（`contextMatch` 必须为 `full` 且全局唯一，或 `strong` 且全局唯一）；接受时把点落在前后文边界并生成点 CFI，`method: "cross-chapter-text"`；多个/仅有 weak/none → `ambiguous-context`；
     4. 其余情况（包括有空 quote 但无 position/上下文、跨版本无法验证）→ `pending`，原因 `insufficient-anchor` 或 `ambiguous-context`；**绝不把空 quote 当成可全文匹配的文本**。
3. **章节内搜索**
   - 若 `anchor.quoteNorm === ""`（点书签）：跳过本步骤，按步骤 2b 的点定位路径处理；
   - 用章节原始 XHTML（`book.load(section.href)` 得到未渲染的源文档，不依赖当前分页/视口）构建 `ChapterTextIndex` 和 DOM 边界映射；
   - 搜索 `anchor.quoteNorm`（已 `normalizeForMatch`）在 `searchText` 中的全部出现位置（记录 offset/occurrence）。先区分大小写搜索；若 0 个结果且锚点有上下文，可再用不区分大小写搜索一次（仅当唯一匹配才接受，方法标记 `text-context`）；
   - 对每个候选计算：
     - `positionMatch`：`anchor.position` 与候选的 `{offset, occurrence, charLength}` 完全一致；
     - `before`/`after`：候选区间前后各取最多 `ANCHOR_CONTEXT_LIMIT`（48）个标量的规范化文本（与采集锚点时的规则一致）；
     - `contextMatch`：
       - `full`：`anchor.contextBefore` 与 `anchor.contextAfter`（若存在）均与候选对应文本完全相等（缺失的一侧视为空/跳过比较）；
       - `strong`：有上下文的一侧匹配长度 ≥ `min(12, storedLength)` 且两侧（若都存了）都达到各自阈值；
       - `weak`：至少一侧有 ≥ `min(8, storedLength)` 的公共后缀/前缀；
       - `none`：没有上下文或都没有匹配。
4. **唯一性决策**（按顺序短路）：
   1. 若存在候选满足 `positionMatch`（且 quote 原文当然匹配），且这样的候选唯一 → 接受，`method: "text-context"`（若位置/上下文都匹配）或 `method: "text-unique"`；若同 position 有多个（章节重复 hash 场景未消歧）→ `ambiguous-occurrence` 失败。
   2. 否则若 `contextMatch === "full"` 的候选唯一 → 接受，`method: "text-context"`；多于一个 → `ambiguous-context`。
   3. 否则若 `contextMatch === "strong"` 的候选唯一 → 接受；多于一个 → `ambiguous-context`。
   4. 否则若总共恰好一个候选：
      - 若锚点有上下文但只是 `weak/none`：仍可能有版本文字变化，记 `ambiguous-context`（不自动猜）；
      - 若锚点完全没有上下文（旧数据）且章节是唯一且 quote 唯一出现 → 接受，`method: "text-unique"`；
      - 若章节有多个相同 hash 且已消歧到唯一章节，规则相同。
   5. 其余情况失败，不猜测。
   6. 接受时（含跨章节回退接受的候选）：
      - 用 `TextBoundaryMap` 把匹配区间起点/终点还原为 `Range`，调 `rangeToCfi` 生成当前 edition 的 CFI；
      - 若生成失败/区间折叠 → `invalid-cfi` 失败；
      - 计算目标章节内的规范化位置 `{ offset, occurrence, charLength }`（offset/occurrence 基于该章节 `normalizeForMatch` 文本；charLength = `quoteNorm` 的 Unicode 标量长度）和：
        `placedKey = sha256Hex("tv:placed:v1\n" + [target.fileHash, chapterHash, `${offset}:${occurrence}:${charLength}`, anchor.quoteHash].join("\n"))`
      - 产出 `Placement{ status: "relocated", method, cfi, chapterIndex, chapterHash, chapterHref, chapterTitle, placedKey, reason: undefined, ... }`。
5. **失败条件汇总**（全部落为 `Placement.status = "pending"` 并保留 `reason`）：
   - `edition-missing`：本机没有目标 edition 文件（还没下载/被移除）；
   - `chapter-unreadable`：章节 XHTML 无法加载/解析且无法提取文本；
   - `chapter-missing`：目标版本没有 `anchor.chapterHash` 对应正文，且目标 edition 不在同一工作组件/不允许跨章节回退（同组件时继续做 2a，不落这个原因）；
   - `text-not-found`：原文规范化后找不到；
   - `ambiguous-context`：多个候选且上下文不能唯一消歧（含上下文缺失但原文重复、跨章节中多个 full/strong 候选或仅有 weak/none）；
   - `ambiguous-occurrence`：位置相同/同 hash 多章节无法消歧；
   - `insufficient-anchor`：旧批注/点书签缺章节 hash、位置、上下文且 CFI 不可用（含空 quote 书签无可用点定位信息）；
   - `invalid-cfi`：同版本 CFI 非法且重定位也失败。
6. **待定位落库与 placement 合并（P1-4）**
   - 不修改 `anchor`，不修改任何 `AnnotationRevision`（笔记/颜色/收藏原样保留）；
   - 仅向 `placements[target.fileHash]` 写入 `{ status: "pending", reason, hlc, deviceId, updatedAt }`；若该 edition 已有成功 placement，则**不得**用 pending 覆盖它（合并规则如下，pending 候选只记入 diagnostics/重试记录）；
   - 同一 edition 的 placement 合并采用**状态优先**而非单纯 HLC LWW：
     1. 状态优先级：`located`/`relocated`（成功）**永远高于** `pending`；即使 pending 的 HLC 更晚（另一端尚未下载文件、解析失败或 `edition-missing`）也不能覆盖成功定位；
     2. 成功 placement 之间按 `(methodPriority, hlc.wall, hlc.counter, deviceId, canonicalPlacementJson)` 比较，`methodPriority`：`manual` > `exact-cfi`/`legacy-cfi` > `text-context` > `text-unique`/`cross-chapter-text`；同方法取 HLC 较新，再按 deviceId/JSON 字典序；这样用户手动定位不会被自动结果盖掉，自动结果不一致也确定收敛；
     3. pending 之间按 `(hlc.wall, hlc.counter, deviceId, canonicalPlacementJson)` 取较新者作为 `reason` 展示；被成功 placement 压过的 pending 候选进入 `diagnostics`，不改变成功结果；
     4. `edition-missing` 是 pending 原因，同样不得覆盖已有成功定位；合并/打开书时只要该 edition 存在成功 placement，UI `pending` 就为 false。
   - 新版本成功定位会覆盖该 edition 的 pending 状态（成功 tier 胜出），并同步广播到其他设备。
7. **触发时机**
   - 打开书时：对当前 edition 下尚未有 `located/relocated` placement（或锚点在上次定位后补充了信息）的活跃批注做一次重定位；
   - 首次获得/重新下载一个 edition 文件后：后台分批对所有批注/书签/进度补充该 edition 的 placement；
   - **用户确认同书/组件发生变化后**（§3.10）：后台对组件内所有成员书的活跃批注/书签/进度向所有本地可用 edition 重定位（跨章节回退开启；空 quote 书签按 2b）；胜出的 placement-only 记录必须写入该批注/书签各自 `homeBookId` 对应目录的当前设备分片（`books/sync/books/<homeBookId>/<deviceId>.json`，保留原 id），不得写到当前打开 edition 所属目录或 canonical 目录，驱动组件合并去重（R3）；进度无 placement-only 记录，只有实际设置进度时写当前打开 edition 所属成员书目录的 `progress.<deviceId>.json`（P3-N4）；
   - 锚点补全（旧 v1 批注首次打开）后触发一次；
   - 重定位必须分块让出主线程（例如按章节分组，每章处理完 `await yieldToMain()` / `setTimeout(0)`），且不得阻塞首屏绘制；失败项只写一次 pending 并记录 `reason`，除非用户重试或 edition 变化，不要每次打开都反复重算所有失败项。

### 4.3 待定位批注的状态与 UI 接口预留

- 数据状态：`Annotation.placements[editionFileHash].status === "pending"`，且 anchor/revisions 完整保留；合并/读取前先应用 §4.2 的状态优先规则（成功定位永远覆盖 pending）。`AnnotationView.pending` 为派生值：
  - 打开当前 edition 时：若该 edition 没有 `located/relocated` placement（或合并后仍为 pending）→ 待定位（`edition-missing` 时显示“等待文件下载”而非“定位失败”）；
  - 未打开书/书架级：若该批注在所有已知 editions 上都没有有效 placement 且存在 pending → 归入待定位清单。
- `loadAnnotations(bookId)` 对 pending 项的兼容返回：
  - 仍返回一个 `Highlight`-shaped 对象，保留 `id/text/color/note/fav/createdAt/updatedAt` 等；
  - `sync` 扩展字段带上 `pending: true`、`pendingReason`、原 `anchor`、`noteVersions/conflict`；
  - `cfi` 只填当前 edition 的有效 CFI；pending 时为空字符串或保留原 `originCfi` 但不用于绘制（UI 依据 `sync.pending` 判断）。
- 预留的 storage/UI API（实现阶段在 `storage.ts` 增加，具体命名可微调但语义固定）：

```ts
export interface PendingAnnotationItem {
  annotationId: string;
  quote: string;
  note?: string;
  chapterTitle?: string;
  reason: RelocationFailureReason;
  triedEditions: HashHex[];
}
export function listPendingAnnotations(bookId: BookId, editionFileHash?: HashHex): Promise<PendingAnnotationItem[]>;
export function retryRelocation(bookId: BookId, annotationId: string, editionFileHash: HashHex): Promise<Placement>;
export function setManualPlacement(
  bookId: BookId, annotationId: string, editionFileHash: HashHex,
  cfi: string, method?: "manual",
): Promise<Placement>;
export function listNoteVersions(bookId: BookId, annotationId: string): Promise<NoteVersionView[]>;
```

- UI（`annotations-ui.ts` / `main.ts`）预留：
  - 批注面板增加“待定位”筛选项/角标，行内显示原因与原文/笔记；
  - 点击待定位项打开信息框：展示原文、上下文、全部笔记版本，提供“重新定位”“在当前书中手动定位”（进入点选/全文查找）、“稍后再说”；不提供静默删除；
  - 阅读器绘制 `paintHighlight` 对 `sync.pending` 跳过；`annOnClick`/`highlightRow` 不调用 `display(invalidCfi)`；
  - 笔记编辑在 pending 状态下仍可编辑（写入新 revision），内容不因定位失败而丢失。

### 4.4 新批注锚点的采集与旧批注锚点补全

- **新批注**：`epub.ts` 在 `reportSelection` 拿到 `range` 后，额外用当前 edition 的 `ContentIdentity` 和章节源文档生成 `Anchor`：
  - `quote = selectedText.trim()`；
  - `quoteNorm/quoteHash` 按 §4.1；
  - `chapterHash = content.chapters[spineIndex]?.textHash`；
  - `position = { offset, occurrence, charLength }`：在源章节的 `normalizeForMatch` 全文中定位选区（需使用 `TextBoundaryMap` 将 DOM Range 转成规范化标量起止；选区落点/终点映射到规范化文本的边界，记录 charLength 为规范化后的选中标量长度）；
  - `contextBefore/After`：规范化前/后文各取最多 48 个标量，并计算 `contextBeforeKey/AfterKey = sha256("tv:context:v1\n" + normalizeForChapterHash(context))`；
  - `originFileHash`、`originCfi`、`originPercent`。
  - **新同步批注的锚点必须完整**（有 `chapterHash + quoteHash + position`）：若 DOM Range→规范化边界映射失败，先退化为在源章节全文搜索 `quoteNorm` 并用当前选区前后文消歧；仍失败则本次创建报错并提示重试，不允许把不完整锚点写成新的同步批注（旧 v1 迁移孤例除外）。
  - **`originAnchors` 初值（P3-4）**：新建批注时 `Annotation.originAnchors` 必须初始化为 `[anchor]`（来源锚点单元素，按 §3.8 排序规则存储）；同版本后续合并后可保持去重单元素，跨版本 `placedKey` 归并时再并集扩为多来源。
  - 创建批注/书签时同时写入当前 edition 的 `placements[originFileHash] = { status: "located", method: "exact-cfi", cfi: originCfi, chapterHash, placedKey: sha256("tv:placed:v1\n" + [originFileHash, chapterHash, positionKey, quoteHash].join("\n")), ... }`，这样同版本打开无需重定位且可参与同书组件跨版本身份合并；后续其他 edition 再按 §4.2 计算并追加对应 placement。
  - `annotations-ui.ts` 的 `annOnSelect` 把 `anchor` 随选区传递并传给新建 API；书签同理用点位置锚点（`quote=""`，`position` 为点偏移，并采集点位置前后文 `contextBefore/After` 供 §4.2 步骤 2b 跨版本定位）。
- **v1 旧批注迁移**：迁移时可从 CFI `/6/N!` 得到 `chapterIndexHint`，结合当前文件指纹填 `chapterHash`、`originFileHash`、`originCfi`，`quote/text` 直接复用；`position` 与上下文无法在纯 Rust 迁移阶段由 CFI 精确取得，先留空，`selectionKey` 使用 legacy 形式（仍能按同 edition 的 CFI+quote 去重）。
- **旧批注补全（enrichment）**：首次打开该书当前 edition 时，对锚点不完整的旧批注按 CFI/章节在源 DOM 中解析选区，补出 `position` 和 `contextBefore/After`，并更新该批注记录中的 `anchor`（anchor 补全不是笔记修改，不新建 revision；更新写入本设备分片）。补全只填缺失字段：若某字段已存在且不同，**不静默覆盖**，保留原值并在诊断记录差异；合并器按 §3.8 的确定性锚点兼容/合并规则处理（完整锚点互相矛盾则拆成两条并诊断）。补全后重新计算 `selectionKey` 并参与后续去重；若两个设备各自补全的同一条旧批注得到相同完整锚点，合并器按 `sameSelection` 合并；若得到不同完整锚点，按 §3.8 保留为两条并诊断。锚点补全同时补写对应成功 placement 的 `placedKey`，供 §3.10 组件级合并使用。
- 锚点补全失败（CFI 在原版本都解析不了）：保留 `legacy` 形式，不丢批注；在诊断/待定位中体现，等待用户手动定位。

---

## 5. v1 → v2 自动迁移与备份

### 5.1 触发、扫描与顺序

**触发**：`initStorage()` 最开始（渲染书架、注册导入队列之前）调用 `ensureDevice()` + `migrateV1IfNeeded()`；由 storage 单一入口串行执行，`flushStorage()` 期间不接受新写入。

**判断是否迁移**：

**先恢复、再判断；绝不在中断态上按全新安装初始化空 v2（P1-5）**：

1. **迁移恢复优先**：若存在 `state/migrate.lock`，或 `backups/v1-*/manifest.json` 状态不是终态（`done`/`rolled-back`），或存在任意 `backups/v1-*/manifest.json` 但缺少合法 v2 标记，或 `state/library.v2.json` 存在但 `state/migration.json` 不合法/缺失，或 `books/files/`、`books/sync/` 存在（含部分存在）但没有合法 v2 标记 → 先执行 §5.3 的 `recoverMigration()`。恢复成功只可能落到“完整 v1”或“完整 v2”之一；**若无法验证任何一侧完整，停止迁移并向 UI 报错（带备份路径与手工恢复指引），绝不创建空 v2**。
2. **已是 v2**：若 `state/migration.json` 存在且 `schemaVersion === 2`，且 `state/library.v2.json` 可解析、`books/files/`/`books/sync/` 结构一致 → 直接加载 v2；若此时 `books/library.json`（v1）又出现（例如从旧备份/Drive 恢复），**不要覆盖 v2**，将其移动到 `backups/v1-reimport-<ts>/` 并在诊断日志记录（或提示用户选择恢复），保持 v2 优先。
3. **需要迁移**：无上述恢复态，且 `books/library.json` 存在且 `version === 1`，或 `books/` 下存在 v1 形态文件（`<uuid>.<ext>`、`<uuid>.annotations.json`、`<uuid>.bookmarks.json`）→ 执行自动迁移。
4. **才允许按全新安装处理**：仅当同时满足——无 `state/migrate.lock`、无任何 `backups/v1-*/manifest.json`（含非终态/历史）、无 `state/library.v2.json`、`books/` 下既无 v1 形态文件也无 v2 的 `files/`/`sync/` 残留——才初始化空 v2：写 `device.json`、`state/library.v2.json`、创建 `books/files/`、`books/sync/books/`、`books/sync/links/`、`books/sync/stats/`、写 `state/migration.json`（标记 `freshInstall: true`，无备份）以及空的 `books/sync/stats/<deviceId>.json`，不创建空备份。**空 `books/` + lock/迁移备份/部分 v2 残留 = 迁移中断或恢复未完成，不是全新安装**。

**扫描文件（顺序固定）**：

1. `appDataDir/books/library.json`：读取 `BookMeta[]`、`progress`；
2. 对每个 `BookMeta`：
   - EPUB：定位源文件（优先 `books/<id>.epub`，其次 `book.filePath`（若存在于允许路径），都对不上则标记 `missing`）；调用 Rust 指纹/哈希；收集 `books/<id>.cover`、`books/<id>.annotations.json`、`books/<id>.bookmarks.json`、`progress[id]`；
   - PDF：不纳入同步，作为本地遗留书保留（见 §5.4）；
3. 未被 `library.json` 引用的孤儿文件（`books/<uuid>.annotations.json` 等）：不静默丢弃；作为 `manifest.plan` 条目一并移入 `backup/source/` 保存（不参与转换），并在 `manifest` 孤儿清单/诊断记录相对路径，同时扫描 `books/*.json` 中的其他已知 v1 文件（如 `stats.json`）；
4. `books/stats.json`（v1 阅读统计）：读取并按 §5.4 转换为当前设备的 `DeviceStatsShard` 写入 v2 的 `books/sync/stats/<deviceId>.json`；旧 `stats.json` 随 v1 备份保存，不在活动 `state/` 保留新文件（`localStorage["tauriview.readseconds"]` 本机热账本启动时按天 max 合并进本机桶）；
5. 封面：`<legacyId>.cover` → `state/covers/<bookId>.cover`（同 bookId 多个取第一个）；如无封面后续可由本地 EPUB 重新提取。

### 5.2 备份命名、内容与保留策略

- 迁移备份目录：`appDataDir/backups/v1-<UTC 紧凑时间戳>/`，例如 `v1-20261105T091500Z/`。
  - `manifest.json`：
    ```ts
    type MigrationStatus =
      | "planned"         // 完整计划清单已原子写盘；尚未移动任何 v1 文件
      | "backup-moving"   // 正在按计划清单移动/复制 v1 文件
      | "staged"          // backup/source 已按计划实扫校验完整；staging 构建/验证中
      | "committing"      // v2 已写出并验证，books 切换点即将/正在发生
      | "committed"       // books 已切换为 v2，等待写完成标记
      | "done"            // 完成标记已写，迁移完成
      | "rolling-back"    // 正在按计划失败回滚
      | "rolled-back";    // 已恢复到完整 v1

    interface V1BackupManifest {
      schemaVersion: 1;
      kind: "migration-v1-backup";
      backupId: string;             // 目录名去掉 v1-
      createdAt: number;
      deviceId: DeviceId;
      appDataDir: string;           // 仅本机 manifest 记录，不上传
      status: MigrationStatus;
      stageDir?: string;
      /** 移动前一次性写全的计划清单（books/ 下所有文件的相对路径、大小、sha256；恢复的唯一依据） */
      plan: {
        entries: Array<{
          relPath: string; // 相对 books/，统一用 /
          type: "file" | "dir";
          size?: number;
          sha256?: string;
        }>;
        totalFiles: number;
        totalBytes: number;
      };
      /** 仅供诊断加速，恢复时必须用 plan + 实际文件系统扫描校验，不得只信这个列表 */
      movedEntries?: string[];
      /** committing 阶段写入：用于判断 books/stage 是否完整、能否前滚 */
      stageVerification?: {
        v2Files: Array<{ relPath: string; size: number; sha256: string }>;
        libraryV2Sha256: string;
      };
      migrationSummary?: { books: number; epub: number; pdfLegacy: number; missing: number; skipped: number; mergedDuplicateBooks: number };
      error?: string;
    }
    ```
    迁移完成标记 `state/migration.json`：
    ```ts
    interface MigrationMarker {
      schemaVersion: 2;
      migratedAt: number;
      freshInstall?: boolean;
      backupId?: string;
      counts: { books: number; epub: number; pdfLegacy: number; missing: number; skipped: number; mergedDuplicateBooks: number };
    }
    ```
  - `source/`：**按 `plan.entries` 移动**（同一 `appDataDir` 卷上的 rename，不额外占用一份 EPUB 空间）v1 `books/` 下的原始文件到这里，保留相对路径；若跨卷/rename 失败则退化为流式复制到临时名→校验 sha256→rename 到目标→再删除源文件。
  - 备份目录创建、`manifest.json(status="planned", plan=...)` 写入**必须先于任何 v1 文件移动**完成；任一失败立即中止并清理 lock，`books/` 字节级不动。计划清单必须包含 `books/` 下全部文件（含孤儿 JSON、未知文件、空目录），移动按 `relPath` 字典序逐项执行。
- 同步前备份（未来同步引擎调用）：`appDataDir/backups/sync-<UTC 时间戳>/`
  - 内容：`manifest.json`（列出 `books/files/<fileHash>.epub` 的 hash/size 引用，**不复制二进制**，因为 content-addressed 文件不可变）、`device.json` 副本、`state/library.v2.json` 副本、`sync/` 下所有本机可见 JSON 分片副本；
  - 在首次连接 Drive、执行大合并/批量导入、或用户手动“备份”前调用；恢复时复制回 JSON+device，并校验 `files/<hash>.epub` 存在性。
- 保留策略：
  - `v1-*`：至少保留最近 `BACKUP_KEEP_MIGRATION = 3` 份；**最新一份永远不自动删**；超过 3 份的旧备份在下次启动/手动清理时删除（删除前清单记录到 `state/migration.json`）。由于 v1 原文件被移动进备份，删除旧备份即真正释放那些旧 EPUB；实现要给出提示/可配置关闭自动清理。非终态/`rolling-back` 的备份永远不删除。
  - `sync-*`：保留最近 `BACKUP_KEEP_SYNC = 5` 份，且自动清理早于 `BACKUP_SYNC_MAX_AGE_DAYS = 30` 天的同步备份；最新一份永不自动删。
- 所有备份都在 `books/` 之外，不会上传 Drive。

### 5.3 迁移步骤、原子性与失败回滚

采用“只读扫描/计划清单 → 备份（按清单移动并实扫校验）→ 构建 staging → 验证 → 提交（先写 v2 状态/清单，再原子 rename，最后写标记）”的流程。

**一致性表述更正（P1-5）**：不承诺迁移中途 `books/` 始终是完整 v1 或完整 v2。协议保证的是：
1. 备份目录与 `manifest.plan`（含每个文件的 `relPath/size/sha256`）在**移动任何文件之前**完整落盘；备份失败立即中止，`books/` 字节级不变；
2. 移动开始后任一崩溃点都能根据 `manifest.status + plan + 对 backup/source 与 books/ 的实际扫描` 唯一判定回滚到完整 v1 或前滚到完整 v2；
3. `state/migration.json` 写完前，任何“空/部分 `books/`”都**不是**全新安装；恢复失败时停止并保留现场，绝不初始化空 v2；
4. 每个 JSON 写入走临时文件 + rename，且在 lock 持有期间没有其他应用写入。

```
Step 0 前置：flushStorage()；若存在 lock/未终态备份/部分 v2 残留，先执行 recoverMigration()，
             未恢复成明确 v1 或 v2 则停止，不进入迁移也不按全新安装初始化。
             确认可迁移后创建 state/migrate.lock（含 pid、startedAt、backupId）。
Step 1 只读扫描与计划（不改写 books/）：
  - 读取 library.json v1 与 books/ 目录全部条目（含孤儿文件、未知文件、空目录）；
  - 对每个文件调用 Rust sync_hash_file 流式计算 sha256/size；得到完整 plan.entries
    （relPath/type/size/sha256）与 totalFiles/totalBytes；
  - 此阶段任何失败：只清理 lock（与可能尚未写成的空备份目录），books/ 保持原样。
Step 2 备份（P1-5）：
  a. 创建 backups/v1-<ts>/；原子写入 manifest.json(status="planned", plan=完整条目清单)；
     若创建目录或写计划清单失败 → 中止，books/ 未动；
  b. manifest 原子更新为 status="backup-moving"；
  c. 按 relPath 字典序对 plan.entries 逐项移动/复制 books/<rel> -> backup/source/<rel>：
     同一卷用 rename；跨卷/rename 失败用“复制到临时名→校验 sha256→rename 到目标→删除源”；
     movedEntries 可追加记录用于诊断，但恢复不依赖它；
  d. 移动完成后**实扫** backup/source 与 books/ 对照 plan：
     每个 file 条目在 backup/source 中存在且 size/sha256 与 plan 一致；
     books/ 中不再有未迁移/未计划的残留文件；空目录清单一致；
     校验通过后 manifest 原子更新为 status="staged"，并移除已空的 books/（确认仅空目录才删）。
     校验不通过或出现搬运错误 → 进入 “失败回滚（Rollback）”。
Step 3 构建 staging（只写 staging 与 state 暂存，不写 books/）：
  - 创建 appDataDir/books.stage.<backupId>/（与 books/ 同级，保证 rename 原子）
  - 对每个 EPUB：优先从 backup/source 读取源文件；若 v1 记录只有仍存在的外部 `book.filePath` 且 books/ 内无副本，则以只读方式使用该外部源（不移动/不改写外部文件，也不进备份清单）；ensureDevice 后调用 Rust sync_install_epub(src, destBooksRoot=books.stage.<backupId>)：
      计算/复用 fileHash、ContentIdentity、hints；
      文件放入 books.stage.<backupId>/files/<fileHash>.epub（校验哈希）；
      按 fileHash/正文 digest 归并到同一逻辑书/组件（相同 fileHash 必同书，见 §2.2/§3.10）；
      生成该设备的分片 DeviceBookShard / DeviceProgressShard（见 §5.4）；
      生成 state/library.v2.json.tmp（含 legacyIds、local 字段、缓存迁移）
  - 对每个 PDF：把 backup/source 中的 v1 PDF 文件与 annotations/bookmarks 原样复制到 state/legacy/pdf/<legacyId>/（不进 staging；备份中仍保留原件），
      生成 LocalBook.legacyLocal，syncable=false；不计算章节目录指纹。
  - 对缺失/损坏/指纹失败的 EPUB：仍生成 LocalBook（syncable=false；文件在时写 fingerprintPending），原文件留在 backup，
      记录 migrationSummary.skipped；不因单本失败回滚整库。
  - **阅读统计**：读取 backup/source 中的 v1 `stats.json`（若存在；不存在则空桶），按 §5.4 清洗为 `DeviceStatsShard`（`deviceId` = 当前设备，`days` = 合法日期/正秒数），原子写入 `books.stage.<backupId>/sync/stats/<deviceId>.json`；v1 旧文件不在活动 `books/`/`state/` 保留。
Step 4 验证 staging：
  - 所有 staging JSON 可解析，schemaVersion=2，bookId/fileHash 格式合法；
  - `sync/stats/<deviceId>.json` 可解析、`kind === "device-stats"`、`days` 仅含合法日期与非负整数；
  - 每个 v1 书 id 都能在迁移结果中映射到某个 bookId（或 legacyLocal）；
  - staging/files 中每个文件的 (size, sha256) 与 manifest 记录一致（建议对 hardlink 快速校验，完整校验可配置）；
  - 无绝对路径字符串（扫描同步分片 JSON 不含 filePath/sourcePath/盘符/`/Users` 等）。
  - 计算并原子写入 manifest.stageVerification { v2Files(relPath,size,sha256), libraryV2Sha256 }；
    验证失败 → 失败回滚。
Step 5 提交（commit）：
  a. 原子写 state/library.v2.json（tmp + rename；此时 manifest 仍为 staged）；
  b. manifest 原子更新为 status="committing"（带 stageDir、stageVerification、libraryV2Sha256）；
  c. rename books.stage.<backupId> -> books（books 在上一步已为空/不存在，这是唯一提交点）；
  d. manifest 原子更新为 status="committed"；
  e. 原子写 state/migration.json（schemaVersion=2, backupId, migratedAt, counts）；
  f. 清理 staging 残留；manifest 更新为 status="done"；删除 lock。
Step 6 加载 v2，启动 UI。
```

**失败回滚（Rollback）**：

- **回滚依据 = `manifest.plan` + 实扫 backup/source 与 books/，绝不只信 `movedEntries`/事后列表**。对每个 plan 条目：
  1. 若 `books/<rel>` 存在且 size/sha256 与 plan 一致 → 保留在 books（若 backup 也有一致副本可保留在备份，不删）；
  2. 若 `books/<rel>` 缺失/不一致，且 `backup/source/<rel>` 存在且 size/sha256 与 plan 一致 → 原子复制到 `books/<rel>.tmp` → rename 到 `books/<rel>`；
  3. 若两边都缺失/损坏 → **停止回滚**，不删除任何文件/不创建空 v2，标记恢复失败并把备份路径与缺失条目报给 UI；
  4. 按 plan 恢复空目录，最后再次全量核对所有 file 条目 size/sha256；核对通过后删除 staging、本次生成的派生目录（`state/legacy`、`state/covers` 等 staging 产物）、`state/library.v2.json`、`state/migration.json`、`state/migrate.lock`，manifest 改 `rolled-back`。
- **崩溃/中断恢复 `recoverMigration()`**（启动时发现锁/非终态备份/部分 v2 残留）：
  - 取最新非终态备份 manifest（锁中记录的 `backupId` 优先）；若锁存在但尚无任何 manifest（崩溃于 Step 1/计划写入前）→ 本协议尚未移动任何 v1 文件，确认 v1 完整后删除 lock 与空备份目录，回到正常迁移流程；
  - `planned` / `backup-moving` / `staged` / `rolling-back`：按上面 `plan + 实扫` 回滚到完整 v1；即使崩溃发生在移动第 k 个文件后、`movedEntries` 为空或不完整，也能根据 plan 和两边实际文件恢复；
  - `committing` / `committed`：优先验证并**前滚**到 v2——若 `books/` 存在且与 `stageVerification.v2Files` 逐项 size/sha256 一致、`state/library.v2.json` 匹配 `libraryV2Sha256` → 补写 `manifest=committed`、`state/migration.json`、清理 staging/lock；若 `books/` 不存在而 `books.stage.<backupId>` 完整匹配 → 重试 rename 后前滚；若 `books/`/staging 不完整但 backup plan 完整 → 清理残缺 v2 目录（`books`、staging、`state/library.v2.json`、`state/migration.json`）后按 plan 回滚 v1；两边都无法验证 → 停止并报错；
  - `done`：v2 已生效；校验 v2 完整后若 `state/migration.json` 缺失则补写，再清理残留 lock/staging；校验不通过则停止报错（不降级为空 v2）；`rolled-back`：确认 v1 完整后清理 lock，下次启动重新走正常迁移流程；
  - **任何恢复失败都不得进入“全新安装”分支**：保持 lock/备份/现场不变，报错并提示从 `backups/` 手工恢复。
- 失败时**不删除备份**；单本 EPUB 无法解析不会让其他书失败，它作为 `legacyLocal` 保留，可在后续重试指纹或用户重新导入。

### 5.4 迁移时如何补算 SHA-256 / 章节指纹 / deviceId / 批注结构

- **deviceId**：Step 0 或 Step 3 之前 `ensureDevice()` 生成/复用 `device.json`；迁移产生的所有 revision 归属于该 `deviceId`，`nextSeq` 从 1 递增。
- **SHA-256 / 章节指纹**：
  - 每个 EPUB 调 Rust `sync_install_epub(backupSourcePath, stagingRoot)`（在 `spawn_blocking` 中流式哈希 + 复制 + 解析 ZIP/spine + 指纹；需要先只读检查时可先调 `sync_inspect_epub(path)`）；迁移阶段顺序处理（或最多并发 2），逐本 `await`，避免占满磁盘 IO 和 CPU；可为未来迁移进度 UI 预留事件/回调。
  - 文件缺失/损坏或指纹计算失败（ZIP/OPF/章节解析错误）→ **不生成同步 `bookId`、不写同步分片**；保留为本地 `legacyLocal` / `fingerprintPending`（记录 `fileHash` 若可算、失败原因、时间），备份中的原文件保留；启动或用户重试成功后补算并加入组件。只有“解析成功但正文不足”（`strong=false`）才允许使用确定性的 `file:fileHash` 回退身份（见 §2.2 / P1-2）。
  - 多个 v1 书解析出相同 `fileHash` 或相同 `chapterSetDigest` 时，按 §3.10 归并到同一工作组件/LocalBook（`legacyIds` 记录全部旧 id，UI 对外 id 取组件规范 id）；不允许同 `fileHash` 拆成两本。
- **v1 Highlight → v2 Annotation**：
  - `id`：保留 v1 `id` 作记录初始 id（若两个 v1 id 合并到同一 bookId，分片里可保留两条，合并器按 `sameSelection` 合并并记 aliases）；`selectionKey` 用 legacy 锚点计算；
  - `anchor`：`quote=text`、`quoteNorm/quoteHash` 计算；从 `cfi` 解析 `spinePos` 得 `chapterIndexHint` 并取 `content.chapters[spineIndex].textHash` 填 `chapterHash`；`originFileHash=fileHash`、`originCfi=cfi`、`originPercent=percent`、`normalizerVersion=1`；`context/position` 留空待 enrichment；
  - `originAnchors`：初始化为 `[anchor]`（该 v1 来源锚点单元素；P3-4），后续 enrichment 更新锚点时同步更新该单元素；跨版本归并时再并集。
  - `revisions`：创建一条 `create` 版本：`revId=${deviceId}:${seq++}`，`source="migration-v1"`，`parents=[]`，`color/note/fav/dictionary` 原样，`createdAt/updatedAt` 保留 v1（若 v1 无 `updatedAt` 用 `createdAt`）；HLC 取 `max(now, v1.updatedAt/createdAt)` 顺序 tick，保证之后的新编辑 HLC 更大；
  - `placements[fileHash]`：初始写入 `{ status:"located", method:"legacy-cfi", cfi, chapterHash, reason: undefined }`（若 CFI 解析失败写 pending + `invalid-cfi`）；此时锚点无 `position`，`placedKey` 留空，待 §4.4 enrichment 后补写；该 placement 只在同版本直接使用，换版本会触发重定位（同组件内可跨章节回退）；
  - `createdBy = deviceId`。
- **v1 Bookmark → v2 Bookmark**：同理，`anchor` 从 `cfi` 取 `chapterHash`、`originFileHash/originCfi`、`chapterTitle`、`percent`；`create` 修订保留 `createdAt`；无笔记内容。
- **v1 进度 → ProgressRecord**：`{ deviceId, hlc, at, loc, percent, editionFileHash=fileHash, chapterHash（从 loc CFI 解析，若可）, updatedAt=at }`；同一 `bookId` 多个 v1 id 合并时取 `at` 最大的一条作为本机进度（并在诊断记录其他被覆盖的旧进度，原文件仍在备份）。
- **v1 元数据 → LocalBook + DeviceBookShard.meta**：
  - `titleEdited` 为 true 时写 `titleOverride = { title, originalTitle }`；否则只放 hint 基础标题（不写 override）；
  - `author` 若用户改过（v1 无 `authorEdited` 标记；只有在打开时自动提取，无法区分是否手改，保守做法：v1 的 `author` 仅在非空且与 EPUB hint 不同时视为 override，或直接不迁移 override、仅保留 hint；默认：不创建 authorOverride，避免把未区分来源的值锁死）；
  - `fav/folder` 若存在写 `FieldStamp`（HLC 迁移时钟）；`addedAt` 保留；
  - `pagination/pageMap/tocMap/filePath/sourcePath/mtime` 只放 `state/library.v2.json` 的 `LocalBook` 缓存，绝不进 `DeviceBookShard`。
- **v1 `stats.json` → 本机 `DeviceStatsShard`（阅读时长统计同步）**：
  - 读取 `backup/source/stats.json`（旧格式 `Record<YYYY-MM-DD, seconds>`），用与 `stats.ts` 相同的清洗规则（合法日期、`floor` 后非负整数秒、忽略非法/`<=0`）生成 `{ schemaVersion: 2, kind: "device-stats", deviceId: 当前 deviceId, updatedAt: now, hlc: tick(), days }`，写入 staging `sync/stats/<deviceId>.json`；旧 `stats.json` 留在 `backups/v1-<ts>/source/`，不再写入 `state/stats.json`。
  - v1 `stats.json` 没有设备归属信息，默认全部归入**迁移设备**的桶（一台设备自己的旧统计）；若另一端设备也有自己的旧 `stats.json`，两端迁移后各成自己的桶，按日期相加不会双计；若用户曾手工把同一份 v1 `stats.json` 拷到两台设备再迁移，会被当成两台设备的旧账本相加（v1 无 provenance，无法自动区分，见 §9.2 风险）。
  - 迁移提交后 `initStats()` 读取本机桶并与 `localStorage["tauriview.readseconds"]` 按天取 `max`（保留旧版本地热账本中比磁盘更新的增量），写回本机桶；随后合并所有设备桶生成展示总量，旧 `loadSeconds()` 仍返回 `Record<date, seconds>` 兼容视图。
- **文件名安全**：`bookId`、`fileHash`、`deviceId` 写盘前全部按正则校验（同步书 `^bk_[0-9a-f]{32}$`、`^[0-9a-f]{64}$`、`^dev_[0-9a-f-]{36}$`）；迁移临时本地 id `^bk_local_[0-9a-f]{24}$` 只允许出现在本地 `state/library.v2.json`，绝不写入同步分片或用于同步目录名。防止路径穿越。
- **迁移后阅读索引与导出衔接（P3-4）**：
  - 现有 IndexedDB `tauriview-reading-index` 的 `terms` store 以旧 v1 UUID 为 key（`storage.ts` 的 `loadReadingIndex/saveReadingIndexSection`），迁移后这些旧 key 不会再命中并且占用空间。迁移成功并提交 v2 后，清理旧 UUID key（按 `legacyIds` 删除对应 range，或删除整个 `terms` store 内容；索引是派生缓存，不涉及用户数据），之后按新稳定 `bookId` 在首次打开书时由 `EarlierReadingIndex` 自动重建；重建期间阅读/高亮/批注不受影响（只是前文检索上下文暂时为空），下次落盘恢复。
  - Obsidian 导出继续使用当前 `BookMeta.id`（规范 `bookId`）作为书籍标识；旧版本导出到 Obsidian 的卡片文件名/内容不会自动改写，新导出以新 id 生成，历史导出内容仍在用户仓库中，不丢用户数据。

### 5.5 重复执行幂等与旧文件去留

- 完成后 `state/migration.json` 是唯一完成标记；再次启动命中 `schemaVersion===2` 直接跳过，不产生第二次备份、不重算、不重复追加 revision。
- 迁移函数本身对“已迁移”输入应是 no-op；对同一 v1 源目录重复运行（例如手动删除标记后重跑）会生成相同 `bookId`、相同内容哈希，但 revision id 会因 `nextSeq` 递增而不同——因此**正常路径绝不允许重跑**；若需重新迁移，应恢复到 v1 备份并清理 v2 标记。
- 旧文件去留：
  - 迁移成功：v1 原始文件在 `backups/v1-<ts>/source/`（移动而非复制），`books/` 中只剩 v2 的 `files/` 和 `sync/`；旧 `library.json`、`<uuid>.annotations.json` 等不再留在同步根，避免被 Drive 同步或误读。
  - 保留策略见 §5.2；最新备份不自动删除，用户明确确认后才清理旧备份。
  - PDF 遗留文件复制到 `state/legacy/pdf/<legacyId>/`（备份中保留一份），不进入同步根。
  - v1 `stats.json` 保留在迁移备份 `source/`，v2 统计落盘为设备桶 `books/sync/stats/<deviceId>.json`；活动根不再保留旧 `stats.json` 或 `state/stats.json`（旧文件可在备份恢复时还原）。

### 5.6 同步前本地备份机制

在 `src/shared/sync/backup.ts` 提供统一入口，供迁移和未来同步引擎调用：

```ts
export type BackupKind = "migration-v1" | "pre-sync";

export interface StoragePort {
  // 由 storage.ts 实现，屏蔽 Tauri plugin-fs / 浏览器 IndexedDB；同步模块不直接 import fs/plugin
  readText(relOrAbs: string): Promise<string | undefined>;
  writeTextAtomic(path: string, text: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  move(src: string, dest: string): Promise<void>;
  copy(src: string, dest: string): Promise<void>;
  list(dir: string): Promise<string[]>;
  ... // 以及 Rust 指纹/安装命令的封装
}

export function createBackup(port: StoragePort, kind: BackupKind, now: number): Promise<{ backupId: string; path: string }>;
export function restoreBackup(port: StoragePort, backupId: string): Promise<void>;
```

- 未来同步引擎在**第一次执行任何拉取/合并写入之前**调用 `createBackup("pre-sync")`；即使它只写本机状态，也保留回滚点。
- 备份失败（磁盘满/权限）时同步/迁移必须中止，不继续修改活动数据；错误上抛给 UI。

---

## 6. 代码落点与分层

### 6.1 TypeScript 模块清单（`src/shared/`）

| 新文件 | 职责 | 纯函数/IO | 关键导出 |
| --- | --- | --- | --- |
| `src/shared/sync/schema.ts` | v2 类型、常量、默认值、schema 校验/规范化 | 纯 | 上节所有接口、`SCHEMA_VERSION`、`validateShard`、`emptyLocalLibrary` |
| `src/shared/sync/text.ts` | 文本规范化、Unicode 标量计数/切片、哈希工具（`crypto.subtle` 抽象为可注入 HashFn，测试可用 Node crypto） | 纯 | `normalizeForMatch`、`normalizeForChapterHash`、`sha256Hex`、`countCodePoints`、`sliceCodePoints` |
| `src/shared/sync/clock.ts` | HLC tick/observe/compare、`nextRevId` 辅助 | 纯 | `tickHlc`、`observeHlc`、`compareHlc`、`compareVersion` |
| `src/shared/sync/identity.ts` | `bookId`/`fileHash` 派生、章节集合聚合、`selectionKey`/`annotationId`/`bookmarkKey`、`sameSelection`、`compareAnchorCompleteness`、`compareContentIdentity`、`compareEditionPrimary`、`resolveBookComponents`（或放 merge.ts） | 纯 | `bookIdFromIdentity`、`buildSelectionKey`、`sameSelection`、`compareContentIdentity`、`compareEditionPrimary`、`resolveBookComponents` |
| `src/shared/sync/merge.ts` | 合并器：meta/edition/annotation/bookmark/progress、同设备分片并集、`mergeWorkGroup` 组件合并、`groupReason=placed-key` 跨版本归并（`originAnchors`）、placement-only 过滤、DAG/冲突/墓碑、placement 状态优先、同版本锚点确定性合并、组件 deleted 聚合、确定性排序 | 纯 | `mergeBook`、`mergeWorkGroup`、`resolveAnnotationHeads`、`mergePlacement`、`mergeProgress`、`buildAliasMap`、`filterPlacementOnly` |
| `src/shared/sync/stats.ts` | 阅读时长统计按设备分桶合并（同设备冲突副本按日期 max、跨设备按日期求和）、日期/秒数清洗、`localDeviceId` 无关的共享视图 | 纯 | `mergeReadingStats`、`sanitizeStatsDays`、`statsTotalForDate` |
| `src/shared/sync/relocate.ts` | 章节内/跨章节文本匹配、候选打分、唯一性与失败原因判定（不依赖 DOM） | 纯 | `findRelocationCandidates`、`findRelocationCandidatesAcrossChapters`、`decidePlacement`、`buildPlacedKey`、`anchorContextScore` |
| `src/shared/sync/layout.ts` | 逻辑相对路径（统一 `/`）与命名规则：`files/<hash>.epub`、`sync/books/<bookId>/<deviceId>.json`、`sync/links/<deviceId>.json`、`sync/stats/<deviceId>.json` 等；不拼平台绝对路径 | 纯 | `bookFileRelPath`、`shardRelPath`、`progressShardRelPath`、`linksShardRelPath`、`statsShardRelPath` |
| `src/shared/sync/backup.ts` | 备份清单、目录命名、保留策略、迁移/恢复协调 | 依赖注入的 `StoragePort` | `createBackup`、`pruneBackups`、`migrationBackupName` |
| `src/shared/sync/migrate.ts` | v1→v2 转换的纯逻辑 + 迁移状态机（staging/验证/commit/rollback/recover），通过 `StoragePort` 操作磁盘 | 纯转换 + port | `convertV1ToV2`（纯）、`runMigrationV1ToV2(port)`、`recoverMigration(port)` |
| `src/shared/reader/anchor.ts` | DOM 适配：构建章节规范化文本与边界映射，捕获选区 Anchor，把重定位区间转为 CFI | DOM/epubjs（共享阅读层） | `buildChapterTextIndex`、`captureAnchorFromRange`、`anchorToCfi`、`enrichLegacyAnchor` |

现有 `src/shared/storage.ts` 仍是**唯一对外持久化入口**，新增/改造的职责：

- 内部实现一个 `StoragePort`（Tauri `@tauri-apps/plugin-fs` + `@tauri-apps/api/core` invoke；浏览器 localStorage/IndexedDB），传给 `sync/migrate`/`sync/backup`，保证所有文件系统写操作仍集中在一个模块，同步模块本身不 import `@tauri-apps/*`、不 import 平台目录。
- 新增 v2 读写 API：
  - `initStorage()`：`ensureDevice()` → 迁移/恢复（§5.1 顺序）→ 加载 `state/library.v2.json` → 扫描 `books/sync/books/*/*.json`、`progress.*.json`、`books/sync/links/*.json`、`books/sync/stats/*.json`（含 Drive `__drv_`/冲突副本文件名，按 JSON 内 `deviceId/bookId` 分组）并做同设备分片并集 → `resolveBookComponents` 得到组件表（按 §3.10.1 两阶段含粘性删除关闭规则）→ `mergeWorkGroup` 构建内存 shelf；对 `DeviceStatsShard` 调 `mergeReadingStats` 建跨设备统计缓存；`flushStorage()` 等待分片/本地状态/进度/统计写入队列。
  - `loadBookSyncView(bookId)`：先把 `bookId` 解析到组件（`fileHash -> component`、`bookId -> component`），扫描该组件所有成员 `bookId` 目录下的分片（含同 `deviceId` 的 Drive 冲突副本文件）与进度/链接，调 `mergeWorkGroup`，返回 `WorkMergeOutput`；placement-only 记录只按 §3.1 规则附加到同 `homeBookId` 基础批注，不凭空生成；缓存按文件内容/规范化摘要失效，不能只按文件名缓存。
  - 写入：`writeOwnBookShard(homeBookId, mutate)`、`appendAnnotationRevision(...)`、`appendBookmarkRevision(...)`、`appendPlacementOnly(homeBookId, annotationId, placements)`、`appendBookmarkPlacementOnly(homeBookId, bookmarkId, placements)`（两者都必须写各自条目 `homeBookId` 目录的当前设备分片，保留原 id，不凭空创建批注/书签）、`writeOwnProgress(homeBookId, record)`（当前打开 edition 所属成员书的 `progress.<deviceId>.json`，无跨成员 placement-only）、`writeMetaStamp(homeBookId, ...)`（新建/普通导入/追加 edition 默认不写 `meta.deleted`；全局删除写 true、显式恢复写 false，其余路径不得写 false；P3-N1）、`appendWorkLink(link)`、`writeOwnStats(log)`（只写 `books/sync/stats/<deviceId>.json`）。全部只写当前 `deviceId` 的 shard；用现有 `writeJsonAtomic` 思路按文件名串行 + 临时文件 rename。组件规范 id → 成员 `homeBookId` 的映射由组件表/`MergedEdition.homeBookId`/`Annotation.homeBookId`/`Bookmark.homeBookId` 决定：新建批注/书签写当前打开 edition 的 `homeBookId`，编辑/删除已有批注/书签与 placement-only 补定位写该条目 `homeBookId` 的当前设备分片，不移动/改写其他设备分片；`link` 写 `books/sync/links/<deviceId>.json`。
  - `resolveBookComponents()` 在每次启动、导入/删除、收到同步分片或链接变更后重算；同一 `fileHash` 硬归并、用户确认链接生效前不合并。
  - 新显式 API（供 UI 升级用）：
    ```ts
    createAnnotation(bookId: BookId, input: { anchor: Anchor; color: string; note?: string; fav?: boolean; dictionary?: DictionarySnapshot; }): Promise<Highlight>; // originAnchors 初始化为 [anchor]
    editAnnotation(bookId: BookId, id: string, patch: { color?: string; note?: string; fav?: boolean; dictionary?: DictionarySnapshot }, baseRevIds: string[]): Promise<Highlight>;
    deleteAnnotation(bookId: BookId, id: string, baseRevIds: string[]): Promise<void>;
    mergeAnnotationVersions(bookId: BookId, id: string, merged: { color?: string; note?: string; fav?: boolean }, baseRevIds: string[]): Promise<Highlight>;
    confirmDeleteConflict(bookId: BookId, id: string, choice: "keep-edit" | "delete"): Promise<void>;
    addBookmark(bookId: BookId, anchor: Anchor): Promise<Bookmark>;
    removeBookmark(bookId: BookId, id: string, baseRevIds: string[]): Promise<void>;
    setProgressV2(bookId: BookId, record: Omit<ProgressRecord, "deviceId" | "hlc" | "updatedAt">): Promise<void>;
    listProgress(bookId: BookId): Promise<ProgressState>;
    removeLocalBook(componentOrBookId: BookId): Promise<void>; // 隐藏全部成员 + 删全部本机 edition，不写全局墓碑
    deleteBookEverywhere(componentOrBookId: BookId, options?: { purgeAnnotations?: boolean }): Promise<void>; // 对全部成员写 deleted=true stamp
    restoreBookEverywhere(componentOrBookId: BookId): Promise<void>; // 对全部当前成员写更新的 deleted=false stamp，覆盖粘性删除
    confirmSameWork(bookA: BookId, bookB: BookId, source: "hint-prompt" | "explicit-add-edition"): Promise<void>; // 目标组件 deleted=true 时抛 COMPONENT_DELETED_RESTORE_FIRST
    unlinkSameWork(bookA: BookId, bookB: BookId): Promise<void>; // 目标组件 deleted=true 时抛 COMPONENT_DELETED_RESTORE_FIRST（P3-N3）
    loadOwnReadingStats(): Promise<Record<string, number>>;
    saveOwnReadingStats(log: Record<string, number>): Promise<void>;
    loadMergedReadingStats(): Promise<ReadingStatsMerge>;
    ```
- 现有 API 兼容映射（保证 UI 可渐进迁移）：

| 现有 API | v2 行为 |
| --- | --- |
| `listBooks()` | 先按 `resolveBookComponents` 把同 `fileHash`/已确认同书的成员合并成一张逻辑书卡片（`id = canonicalBookId`，成员 id 进别名），再合并各组件 shard + 本地状态；**组件全局 deleted = 全部成员 `meta.deleted` stamp 按 `compareVersion` 最新的 value（无 stamp/false 为活跃，新成员不改变删除态）；组件本机 hidden = 全部成员 `hiddenOnThisDevice` 均 true**；按这两个聚合布尔过滤 epub，已删除组件不进入强提示/添加候选；PDF 遗留书照常返回（本地）；返回 `BookMeta` 兼容形状（`id=bookId`） |
| `upsertBook(meta)` | 仅作兼容：只有 `titleEdited === true`（或显式 `renameBook` API）才写 `titleOverride` stamp，自动提取的标题/作者只更新 edition hints（不覆盖用户 override）；`fav/folder` 写对应 stamp；`pagination/pageMap/tocMap/filePath/sourcePath/mtime` 写 `LocalBook` 本地；不写整份 `library.json` |
| `removeBook(id)` | 兼容别名 → `removeLocalBook(id)`：对组件**全部成员**写 `LocalBook.hiddenOnThisDevice = true`（成员无本地记录则创建），删除组件全部本机 edition 文件（`files/<fileHash>.epub`）、封面与本地缓存；不写全局墓碑、不删同步分片/批注；恢复显示或重新导入同 `fileHash` 时清除全部成员 hidden；新 UI 仍提供本机移除/所有设备删除两个显式操作 |
| `putBytes/getBytes` | `getBytes` 遍历 `editions` 中本机可用且 `availability="local"` 的文件（优先 `activeEditionHash`），校验通过后返回字节；`putBytes` 仅留给浏览器/PDF 旧路径；新导入走 `storage.ts` 的 `installEpub`（调 Rust `sync_install_epub`） |
| `setProgress(id, loc, percent)` | 兼容层写本机 `progress.<deviceId>.json`（取当前 `activeEditionHash` 作为 `editionFileHash`）；防抖合并；`flushStorage()` 强制落盘 |
| `getProgress/progressAt/lastRead` | 读取合并后的 `ProgressState`：`getProgress(id)` 本机优先 else `latest`；`progressAt` 取本机/最新；`lastRead` 取所有书中按本机优先/latest 的最近记录（展示规则见 §3.5） |
| `loadAnnotations(bookId)` | 将 `bookId` 解析到组件后 `mergeWorkGroup`，过滤墓碑批注，materialize 成 `Highlight[]`，附加 `sync` 扩展（anchor/conflict/noteVersions/placements/pending）；冲突项的 `Highlight.note` 不得冒充单一版本（`effective=null`，内容在 `sync.noteVersions`） |
| `saveAnnotations(bookId, list)` | 兼容 diff 适配器：与当前合并视图比较，新增项→`create`；修改项→`edit`（`parents`=该批注当前 heads）；移除项→`delete`；**只要批次中任一目标批注存在未解决冲突（`note-diverged` 或 `delete-vs-edit`），整批抛 `ConflictError` 且不写任何分片/状态**，要求 UI 走显式合并/确认 API；正常单 head 路径才允许 diff 写入。它必须与冲突 UI 同一实现阶段落地（见 §3.3 P2-4） |
| `loadBookmarks/saveBookmarks` | 同上：合并读取 + diff 写 create/delete revision；兼容单 head 正常路径 |
| `fileSignature(meta)` | 基于 `activeEditionHash` 对应本地文件的 `{size}:{mtime}`；分页缓存迁移到 `state/library.v2.json` 的 `LocalBook.caches.pagination/pageMap`，切换 edition 自动失效 |
| `loadReadingIndex/saveReadingIndexSection` | IndexedDB 本地缓存保持，key 仍为稳定 `bookId`，signature 改为 `${editionFileHash}:${size}:${mtime}`；迁移成功提交后清理旧 v1 UUID 的 `terms` 记录（派生缓存），打开书时按新 `bookId` 自动重建（P3-4） |
| `loadReadingStats/saveReadingStats` | 兼容映射到本机 `DeviceStatsShard`（`books/sync/stats/<deviceId>.json`），只读写本机桶；`loadReadingStats()` 返回本机账本供统计累加，`loadMergedReadingStats()` 返回 `{ byDevice, totalByDate }` 供跨设备展示；不写 `state/stats.json`、不覆盖其他设备桶（§3.11） |
| `flushStorage()` | 等待分片写入、`state/library.v2.json` 写入、进度防抖、统计防抖/本机桶写入；关闭窗口前 `main.ts` 现有 `beforeClose` 调用继续有效 |

### 6.2 Rust 共享层新增内容（`src-tauri/src/shared/`）

新增 `src-tauri/src/shared/sync.rs`（在 `src-tauri/src/shared/mod.rs` 加 `pub mod sync;`，在 `lib.rs` `generate_handler!` 注册命令）。依赖（仅在共享层、纯 Rust、无平台 cfg）：

- `sha2 = "0.10"`（流式 SHA-256；也可用 `ring`，选 `sha2` 因为纯 Rust、跨平台、实现简单）
- `zip = { version = "2", default-features = false, features = ["deflate"] }`（读取 EPUB ZIP；已有 `flate2` 可复用压缩算法）
- `quick-xml = "0.37"`（或等价 XML 流式解析器，解析 container/OPF/spine/XHTML）
- 实现阶段需同步更新 `src-tauri/Cargo.lock`（CI 用 `cargo test --locked`）。

命令（全部 `async`，内部把重计算放入 `tauri::async_runtime::spawn_blocking`，命令体不在主线程做同步大 IO）：

| 命令 | 输入 | 输出 | 说明 |
| --- | --- | --- | --- |
| `sync_inspect_epub` | `path: String` | `EpubIdentityDto`（`bookId/fileHash/size/content/hints`） | 只读；流式 SHA-256（1 MiB buffer）+ ZIP 章节抽取/指纹；用于迁移补算、校验、测试 |
| `sync_hash_file` | `path: String` | `{ sha256: String, size: u64 }` | 只读流式 SHA-256；迁移计划阶段为 `books/` 下所有文件（library.json、批注/书签、封面、统计、PDF、EPUB）生成 plan 的 `size/sha256`；对 EPUB 结果必须与 `sync_inspect_epub` 的 `fileHash` 一致 |
| `sync_install_epub` | `src: String, destBooksRoot: String` | `EpubIdentityDto` | 导入/迁移用：`destBooksRoot` 必须位于 `appDataDir` 内（导入时为 `appDataDir/books`，迁移时为 `appDataDir/books.stage.<backupId>`）；流式读源文件哈希的同时复制到 `destBooksRoot/files/` 内的临时文件，计算章节指纹并校验后原子 rename 到 `<destBooksRoot>/files/<fileHash>.epub`；目标已存在则校验 `size+sha256` 后复用；返回同一 identity；不触碰 `library.json` |
| `sync_verify_edition` | `path: String, expectedHash: String` | `{ ok: bool, size: u64, sha256: String }` | 流式校验本地 edition 文件是否仍匹配 `files/<hash>.epub`；也可用于下载完成后校验 |
| `sync_validate_ids` 或内部校验函数 | `bookId/fileHash/deviceId` | `Result<(), String>` | 写盘前正则校验，防路径穿越；`validate_book_id` 已有，新增更严格的 `bookId/fileHash` 校验 |

- 旧 `import_book` 保留用于 PDF/旧路径；v2 EPUB 导入改走 `sync_install_epub` + 前端 `ingestEpub`（写 identity/edition/meta 到本机状态与自己的分片）。Rust 命令不直接写 `library.v2.json` 或任何同步 shard，保持“TS 业务层决定数据结果，Rust 只做重计算/文件安装”的边界，符合 `docs/architecture.md`。
- **哈希/指纹计算时机**：
  - 导入时：`sync_install_epub` 一次复制+哈希，并在阻塞线程中计算章节指纹；完成后才把书加入书架，避免半成品记录；大文件期间 UI 用现有 toast/loading 反馈，主线程不阻塞。
  - 迁移时：`runMigrationV1ToV2` 顺序调 `sync_install_epub(src, stagingRoot)`（每本 `await`，失败保留在备份并按 `legacyLocal` 记录）；千本书启动迁移较慢时应提供迁移进度 UI（可放后台任务，但完成前不切换 v2 根）。
  - 日常打开：不重算整本哈希；仅使用本地缓存 identity；文件 `size/mtime` 与记录不一致时用 `sync_verify_edition` 校验/重新指纹。
  - 章节正文提取在 Rust 内按 spine 逐章处理，哈希后释放文本缓冲；IPC 只返回摘要哈希，不返回整本正文（避免大 JSON 穿过 IPC）。
- 为什么不用前端 `epub.js` 做迁移指纹：需要 DOM/WebView 解析与主线程参与，且迁移发生在 UI 渲染前；Rust 可在 blocking 线程池无 UI 运行，并在 Windows/macOS 两端共享同一实现。TS 只保留与 Rust 规范一致的 `normalizeForChapterHash`/`normalizeForMatch` 用于少数字符串运算，二者用同一组固定测试向量校验。

### 6.3 UI 层兼容衔接（`annotations-ui.ts`、`main.ts`、`epub.ts`）

- **`epub.ts`**：
  - `EpubOptions` 增加 `editionFileHash`、`contentIdentity`（或章节 hash 查询）、`allowCrossChapter`（同书组件内为 true）与 `onSelectionAnchor` 能力；`reportSelection` 除现有 `cfi/text/...` 外产出完整 `anchor`（调用 `src/shared/reader/anchor.ts`，含 `position`/上下文/`placedKey` 所需信息），并继续兼容 AI/词典/听书的 `passage/loadPassage/loadContext` 字段。
  - `paintHighlight` 若 `h.sync?.pending` 或 CFI 为空则跳过绘制；`display` 不接受 pending 的假 CFI；打开书时接收 `relocate` 回调/在 `main.ts` 协调后台重定位（`anchor.ts` + `relocate.ts`）。
  - 高亮点击/悬浮返回的 `HighlightClickHit` 继续带现有 `id/rect/openNote/loadPassage/loadContext`，并增加 `sync` 信息供冲突/待定位弹层使用。
- **`annotations-ui.ts`**：
  - `annLoadFor` 保持签名，读取 `loadAnnotations` 的兼容 `Highlight[]`；新增逻辑读取 `sync.noteVersions/conflict/pending` 展示角标/多版本编辑器/待定位项；
  - 跨版本归并批注（`sync.originAnchors` 多项）按当前打开 edition 的 `placements[editionFileHash]` 渲染/跳转，保留的 `originAnchors` 仅作来源展示/诊断，不把来源 `chapterHash` 当成当前版本位置（R1）；
  - 新建调用 `createAnnotation`（传 anchor），笔记保存/颜色/收藏调用 `editAnnotation`（传当前 head 的 `baseRevIds`）；删除调用 `deleteAnnotation`；冲突面板提供“保留全部/选一个/合并编辑/确认删除”；pending 项不调用 `display`；
  - **P2-4 同阶段强制**：冲突 UI（展示全部 `noteVersions` + 冲突原因/操作）必须与 v2 `loadAnnotations` 冲突返回、`saveAnnotations` 整批拒绝静默保存在同一实现步骤完成；现有整表 `persistHighlights → saveAnnotations`（`annotations-ui.ts` L305-308、L674-688）在该阶段替换为显式 revision API，禁止只让旧 UI 读取冲突数据而只显示第一份笔记；
  - 书签 `toggleBookmarkHere` 改用 `addBookmark/removeBookmark`（仍按点锚点/key 去重）；书签列表/高亮列表继续用现有 DOM 结构与 `chapterPath`。
- **`main.ts`**：
  - `importNativePath`/`importBytes`（R2 + P2-1）：v2 走 `sync_install_epub`（Rust）或 `storage.installEpub`，**普通导入一律先做身份判定，绝不复用当前打开的组件上下文**：① 按 `fileHash` 查：活跃组件同文件硬复用；命中**已删组件**→ 只提示恢复整个组件（确认后对全部当前成员写更新的 `deleted=false` 再打开；取消不导入/不改墓碑/不建新 `bookId`）；② 按强 `chapterSetDigest` 派生 `bookId` 查：正常同 digest 即同 `bookId`，活跃则自动加 edition；若命中**已删组件**→ 同样只提示恢复整个组件，确认恢复后再追加 edition/打开，取消不导入/不改墓碑/不另建 `bookId`；仅当 digest 相同但 `bookId` 确实不同（identity 冲突/旧版本派生）且阶段 2 因一端已删忽略 text-digest 边时，活跃新书才独立；③ 指纹不同才新建独立书，仅在**未删除**候选命中 §2.1 强提示时弹“可能是《目标》的另一版本”确认框（候选列表排除已删除组件），确认才写 `ManualWorkLink`（`hint-prompt`）并触发 §3.10 重定位/合并，拒绝则独立新书；书卡片/详情菜单的显式“添加为本书另一版本”目标选择器同样只列活跃组件，确认后写 `source: "explicit-add-edition"` 链接或同身份加到 edition；删除组件需先显式恢复；新建/导入分片默认省略 `meta.deleted`，不得写 `deleted=false`；**不会因存在已确认组件就跳过确认**；封面仍提取并写本地 `state/covers/`；
  - `openBook`：解析当前可用 edition（`activeEditionHash` 或本地可用 edition）与所属组件；把 `editionFileHash`、`component`、`allowCrossChapter` 传给 `openEpub`/`annLoadFor`；同书组件内列表/alias 映射到规范 `BookMeta.id`；进度写入走 `setProgressV2`（含 edition/anchor 可选）；`getProgress` 本机优先 else latest；
  - `refreshAvailability`：按 `meta.editions` 检查 `books/files/<fileHash>.epub` 或记录本地路径；缺失标 `missing`/`pending-download`（为 Drive 下载占位）；
  - 书架删除（R4 + P2-1，按组件为单位）：卡片“移除本机副本/隐藏”调用 `removeLocalBook(canonical)`：对组件全部成员写 `hiddenOnThisDevice = true`、删除全部本机 edition 文件/封面/缓存，不写全局墓碑；新增“从所有设备删除”调用 `deleteBookEverywhere(canonical, options)`：对组件全部成员当前设备分片写 `deleted=true` stamp（可选对全部成员批注写删除墓碑），组件按粘性 LWW 最新 stamp 隐藏；已删除组件期间链接/添加版本入口禁用并提示先恢复，强提示/添加目标排除已删组件；重新导入命中该组件时对**整个组件**提示恢复，确认后对全部成员写更新的 `deleted=false` / 清除全部成员 hidden；
  - `onReady` 的自动标题/作者抽取改为更新当前 edition 的 hints（不写 `titleOverride`）；`applyRename` 调用显式 `renameBook` 写 `titleOverride`（含 `titleEdited` 语义）；`collectAnnGroups/toggleAnnFav/deleteAnnotation` 改用组件合并视图及新 API；批注总览显示冲突/待定位数量；确认同书/取消同书操作写 `books/sync/links/<deviceId>.json` 并触发组件重算与后台重定位；
  - `boot`：`initStorage()` 内部完成迁移/恢复/设备初始化；迁移失败时显示明确错误并保留 v1。
- **`toc-ui.ts` / `stats.ts` / `obsidian-export.ts`**：
  - `tocMap/pagination/pageMap` 仍通过 `upsertBook` 写入，但 v2 适配器只落到 `LocalBook.caches`；
  - `stats.ts`（§3.11）：保留 `localStorage["tauriview.readseconds"]` 作为**本机热账本**与既有导出函数名；**必须拆分现状 `addReadingRange → loadSeconds() → saveSeconds → saveReadingStats` 的累加底账**：新增 `loadOwnSeconds()/saveOwnReadingStats()` 只读写本机 `DeviceStatsShard`，`addReadingRange`/`initStats`/localStorage 只处理本机秒数；`loadSeconds()` 只返回 `storage` 合并后的跨设备每日总量（其他设备求和 + `max(本机桶, localStorage)`）供展示；禁止把合并总量写入本机桶或 localStorage；`insights-ui.ts`/`main.ts` 调用方式不变即可看到跨设备合计；
  - `normalize/merge/identity` 的 `Highlight` 兼容字段不变，导出不中断；冲突批注导出时导出全部笔记版本或按 UI 当前选择，不丢笔记；
  - `obsidian-export.ts` 继续把当前 `BookMeta.id`（组件规范 `bookId`）传给 Rust；旧版本已导出到 Obsidian 的卡片文件不会自动改名，后续导出以新规范 id 为准（P3-4）；
  - 迁移完成后的旧 UUID 阅读索引清理/按新 `bookId` 重建由 storage 层处理（见 §5.4 与 §6.1 `loadReadingIndex`）。
- **`contracts.ts` / `platform.ts`**：无需为同步新增平台接口；`sourceKey` 仍留在平台适配器中仅作本机导入提示；所有身份/路径逻辑在共享层完成，Windows/macOS 同时受益。

### 6.4 为什么符合 `docs/architecture.md` 的分层

- 新增 TS 核心都在 `src/shared/sync` 与 `src/shared/reader`，不导入 `../windows` 或 `../macos`，不出现 `navigator.platform/userAgent/isMac/isWebKit/isWindows`；路径统一用逻辑相对路径 `/`，绝对路径只在 `storage.ts` 的 Tauri 适配层出现，由平台原生 API 提供。
- Rust 新命令在 `src-tauri/src/shared/sync.rs`，无 `#[cfg(target_os/windows)]`、无 `crate::windows/macos` 引用；文件哈希/指纹/安装逻辑两端共用，平台层不新增任何分支。
- 层级方向保持：平台层 → 共享业务层；共享业务通过 `storage.ts` 单一入口访问持久化，通过 `StoragePort` 注入 I/O；`sync/*` 纯模块不依赖 Tauri/WebView；未来 Drive 同步引擎只需调用共享层 API 与读写 `books/` 布局，不反向侵入阅读/批注逻辑，并须遵循 §3.11.2 的统计契约（透传 `DeviceStatsShard`、调 `mergeReadingStats`、读 `totalByDate`，不物化 `state/stats.json` 或把合计写入 localStorage）。
- 与现有防错测试一致：`tests/platform.test.cjs` 递归扫描新目录，会自动检查上述约束；实现时不要为图方便在共享模块里引入平台目录或平台检测。

---

## 7. 规则与边界

### 7.1 书籍身份冲突与判定

| 情况 | 自动/提示 | 规则 |
| --- | --- | --- |
| 同 `fileHash`、不同元数据（title/author/封面） | 自动同一 edition/同一书 | 字节相同即同一文件；元数据差异只体现在 edition 的 hints/封面缓存，基础标题由确定性主 edition 提供，不覆盖用户 `titleOverride`；若命中的组件已全局删除，重新导入不直接打开，先按 §7.3 提示恢复整个组件 |
| 同 `fileHash`、不同 `ContentIdentity`（算法版本差异/一端解析异常/数据损坏） | **强制归为同一 edition、同一逻辑书**，并记诊断 | 由 `fileHash` 硬边加入同一工作组件（§3.10），绝不拆成两本；`ContentIdentity` 按 §3.6 固定比较键（有效性、`normalizerVersion`、`chapters.length`、`strong`、`chapterSetDigest`、`textDigest`、规范化 JSON）选取并保留其余候选为诊断；不覆盖文件 |
| 不同 `fileHash`、`chapterSetDigest` 相同（不同版本 EPUB，正文一致） | 自动合并为同一 `bookId` 的多个 editions（已删组件除外） | 正常活跃书：自动同一 `bookId` 加 edition；批注/书签/进度按 §4 重定位，成功自动更新 placement，失败进 pending；旧笔记永不按位置差异删除。若派生的同一 `bookId` 组件已全局删除：不另建新 `bookId`、不自动加入，按 §7.3 提示恢复整个组件，确认后对全部当前成员写更新的 `deleted=false` 再追加 edition/打开，取消不导入不改墓碑 |
| 不同 `fileHash`、章节指纹不同、但强提示命中（§2.1 判定表） | **提示用户确认**，绝不自动合并 | 显示“可能是同一本书的不同版本”（列出差异依据/标题）；用户拒绝→作为两本独立书；用户确认→写入 `ManualWorkLink`（`books/sync/links/<deviceId>.json`）形成真实同书组件：合并 editions、跨版本重定位（`chapterHash` 不命中时走 §4.2 跨章节全文回退）、按 `placedKey` 合并/去重批注、失败进 pending，可撤销；无确认时不合并、不跨书搜索 |
| 同名、不同内容（不同译本） | 不自动合并，仅提示 | 即使标题/作者完全相同也不自动合并；不满足第 2 层指纹就不合并 |
| 同一本书不同版本且批注无法重定位 | 自动重定位失败→pending | 保留批注及原文/上下文，不丢弃；不因定位失败阻止书/版本身份合并 |
| 一个 `bookId` 下多个 edition 同时存在 | 自动 | 本地书架仍是一张卡片；`activeEditionHash` 由本机用户选择/最近打开决定；本地没有 active edition 时选任一可用 edition；都缺失则 `availability` 标缺失/待下载（为 Drive 占位） |

### 7.2 删除书籍 vs 删除批注

- **删除批注（高亮/笔记）**：写 `delete` revision 墓碑（带 `parents` = 当时看到的 heads），不管其他设备是否修改；合并时若发现并发修改则保留修改并提示确认（§3.3）。数据文件不物理删除版本。
- **删除书签**：写 `delete` revision；合并规则同 §3.4。
- **本机移除书籍（`removeBook` 兼容行为，组件级 R4）**：
  - 先解析目标组件全部 `memberBookIds` 与全部 editions；对**每个成员**（没有本地 `LocalBook` 的也创建）写 `LocalBook.hiddenOnThisDevice = true`，并删除该组件全部本机 edition 文件（`books/files/<fileHash>.epub`）、全部成员封面（`state/covers/<...>`）与本地分页/`pageMap`/`tocMap` 缓存；如有 fingerprintPending/legacyLocal 文件也一并移除；
  - 保留同步分片（`books/sync/**`，含批注/书签/进度/统计），不写任何全局 `meta.deleted` stamp，也不写批注墓碑；其他设备不受影响；
  - **组件在书架隐藏当且仅当全部成员 `hiddenOnThisDevice === true`**；若组件已全部隐藏后又有新成员通过链接/同 digest 加入，本机自动给新成员写 `hiddenOnThisDevice = true` 以保持隐藏，避免组件卡片复活；
  - 用户“恢复显示”或重新导入同一 `fileHash`（命中隐藏组件）时，清除该组件**全部成员**的 `hiddenOnThisDevice`，不创建新书。
- **所有设备删除书籍（组件级 R4）**：
  - 对组件**全部成员 `bookId`** 的当前设备分片各写入 `meta.deleted = FieldStamp(true)`（同一删除操作按 HLC tick 逐成员写入；每个成员至少一条 true stamp）；组件级 `MergedBook.deleted` 按 §3.6/§3.10.2 的**粘性 LWW** 计算：合并全部成员 `meta.deleted` stamp，按 `compareVersion(hlc,deviceId)` 取最新一条的 `value`（无 stamp 为 false）；成员 stamp 不一致时以最新为准并写 `diagnostics`。`listBooks` 在组件 deleted 为 true 时从所有设备书架隐藏——一次全局删除写入全部 true stamp，之后**新成员没有 deleted stamp 或旧 false stamp 不会改变最新 true，组件保持删除**（P2-1）；
  - **不自动删除**组件全部成员的批注/书签/进度/统计分片，历史数据仍在；用户显式选择“同时清除批注”时，对组件全部成员分片内的批注写覆盖全部 heads 的 `delete` revision，再写书籍墓碑；
  - 恢复：检测到组件 `deleted=true` 时提示“该书已从其他设备删除，是否恢复？”；确认后对组件**全部成员**当前设备分片写 `meta.deleted = FieldStamp(false)`（覆盖全部成员），恢复书架与原有批注；取消则不导入/不改变墓碑。
  - **默认省略与写入权限（P3-N1）**：新建书籍、普通导入、新 edition 追加、普通元数据/封面/编辑更新都**保持 `meta.deleted` 字段缺省，不得写入 `deleted=false`**；只有全局删除写 `true`，只有显式恢复写 `false`。这保证新成员不会用更新的 false stamp 绕过已删组件的粘性删除。
  - **已删除组件关闭新成员入口（P2-1）**：组件 `deleted=true` 期间，`confirmSameWork`/新增 `ManualWorkLink`/显式“添加为本书另一版本”全部拒绝（`COMPONENT_DELETED_RESTORE_FIRST`）；同 `fileHash`/同 `bookId`（含同 `chapterSetDigest` 派生的同一 `bookId`）的重新导入只提示恢复整个组件，不另建 `bookId`；§3.10.1 阶段 2 的 `text-digest` 自动边也不会把活跃新书并入已删组件（仅处理 digest 同而 `bookId` 不同的异常分量）；强提示候选列表与显式添加目标列表排除已删除组件（可只读标注“已从所有设备删除”并提供“先恢复”动作）。必须先显式恢复整个组件（对全部当前成员写更新的 false stamp，直到最新 stamp 为 false），之后才允许链接/导入新成员；若离线并发产生旧链接/无 deleted stamp 的新成员，粘性 LWW 仍取最新 true，组件不复活，直到用户显式恢复全部当前成员。已删组件上的 `unlinkSameWork` 同样拒绝，须先恢复；离线旧 unlink 拆分后各成员保留原 stamp，最新 true 的子组件/单书继续隐藏（P3-N3）。
- 删除书籍与批注是两条独立数据流：任何一边的删除都不会隐式把所有笔记硬删；`legacyLocal` PDF 删除仅本机删除，不参与同步。

### 7.3 本地重复导入已存在的跨设备书籍

1. 计算导入文件 `fileHash` 与 `ContentIdentity`（`sync_install_epub` 返回；若指纹计算失败，不生成同步身份，按 §2.2 作为本地待重试，不写入同步分片）。
2. 在本地书架/组件视图里**先按 `fileHash` 查找（查找范围包含活跃组件与已全局删除组件）**，再按 `bookId`/`chapterSetDigest` 查找；命中活跃组件按下列活跃分支处理，命中已全局删除组件（无论按 `fileHash` 还是 `bookId`/同 digest 派生 `bookId`）一律先走“提示恢复整个组件”，不得直接打开或另建书：
   - 已有同 edition：先查所属组件 `deleted`。若组件活跃 → 直接打开该书，只更新本地 `LocalBook` 的路径/可用性/`legacyIds`；不新增卡片、不写新 shard、不产生重复 revision、不重置批注。若组件已全局删除 → **不直接打开**，按 §7.3 提示恢复整个组件；确认后对全部当前成员写更新的 `deleted=false` 再打开；取消则不导入、不改墓碑、不另建 `bookId`。
   - 无同 edition 但有同 `bookId`（含不同版本 EPUB 及同 `chapterSetDigest` 派生的同一 `bookId`，P2-1）：若该 `bookId`/组件 `deleted=true` → **只提示恢复整个组件**，确认后对全部当前成员写更新的 `deleted=false` 再加 edition/打开；取消则不导入、不改墓碑、不另建 `bookId`；若活跃 → 把 edition 加入同一本 `bookId` 的 `editions` 并写本地状态/自己的分片（edition manifest）；打开时选择该 edition；批注/进度按 §4 重定位（失败进 pending）；不新增书籍卡片。
   - 仅当强 `chapterSetDigest` 相同但 `bookId` 确实不同（identity 冲突/旧版本派生）且 §3.10.1 阶段 2 因一端已删忽略 text-digest 边时，活跃新书才允许保持独立书籍；正常同 digest 必得同 `bookId`，不得借“独立新书”绕过已删组件恢复。
   - 其他指纹不同的情况（**即使当前已存在某个确认同书组件**）：一律先作为独立新书评估，**不得自动并入任何已确认组件**；强提示候选与显式添加目标排除 `deleted=true` 的组件（可只读标注“已从所有设备删除”）；仅当命中活跃组件强提示时提示用户确认，确认才写 `ManualWorkLink`（`source: "hint-prompt"`）加入目标组件，拒绝/取消则独立新书；另可由用户在该活跃目标书/组件上显式执行“添加为本书另一版本”并亲自选文件，确认后写 `source: "explicit-add-edition"` 链接（§3.10.3 R2）；未确认前不读取对方批注。新 edition 的 manifest 写入其自身/目标同 `bookId` 目录的当前设备分片，不因链接移动历史目录；新建/导入默认不写 `meta.deleted`（P3-N1）。
3. 命中本机 hidden 组件（全部成员 hidden）：清除该组件**全部成员**的 `hiddenOnThisDevice` 并打开；命中全局删除组件（粘性 `deleted=true`）：提示恢复**整个组件**，确认后对全部当前成员写更新的 `deleted=false` stamp 并清除全部 hidden、打开书；取消则不导入、不改墓碑/不创建重复书。
4. 若本地有同 `fileHash` 但文件实际损坏/被替换（`sync_verify_edition` 不通过）：不覆盖记录，提示重新导入并用新文件重新安装/校验；保留旧记录与备份。

### 7.4 本机旧批注与待定位批注的读取兼容

- **v1 迁移后的旧批注**：
  - 兼容 `Highlight` 字段齐全；`anchor` 初始可能缺 `position/context`，但 `originCfi`/`chapterHash` 存在；同 edition 打开时 CFI 可直接使用（`method: "legacy-cfi"`）；首次打开时尽量补齐 anchor；跨 edition 时按 §4 重定位，缺上下文且重复/不唯一则 pending。
  - 旧批注的 `createdAt/updatedAt` 原样显示；`note` 若只有一条版本正常显示；旧 `fav` 转为 revision 快照并保留。
- **待定位批注**：
  - 列表仍能看到原文/笔记/章节/创建时间；`sync.pending=true` 时 UI 不绘制到正文、不调用 `display` 假 CFI、不误删；
  - 编辑笔记/收藏仍可写新 revision（内容不会因 pending 丢失）；
  - 手动定位/重试成功写入该 edition 的 `located/relocated` placement，后续合并按 §2.3/§4.2 的状态优先规则生效：成功定位永远高于 pending，更晚的 pending（含 `edition-missing`）不会把批注重新变成待定位。
- **点书签与 placement-only 兼容**：空 `quote` 书签跨版本按 §4.2 步骤 2b 定位，无位置/上下文/同版本 CFI 可验证时保持 pending，绝不用空串全书搜索；读取成员书/组件时，placement-only 记录只能附加到同 `homeBookId` 目录已有基础 revision 的批注/书签，找不到基础记录的孤立 placement-only 忽略并记诊断，撤销同书链接后不会出现在另一成员书列表（R3）。
- **跨版本归并展示**：`loadAnnotations` 返回的兼容 `Highlight` 以 `sync.anchor` 为主锚点、`sync.originAnchors` 保留全部来源锚点、`sync.placements` 提供当前 edition 位置；列表/导出不丢任一来源锚点或笔记版本（R1）。
- **升级降级**：v2 读 v1 文件只发生在迁移阶段（或明确恢复备份时）；运行期不会同时读 v1 JSON。遇到 `schemaVersion > 2` 的同步分片时拒绝写入并提示升级应用；不覆盖/不删除未知版本文件。

### 7.5 明确哪些自动、哪些需要用户确认

| 判定 | 默认行为 |
| --- | --- |
| 同文件字节（SHA-256）视为同一本 | 命中活跃组件自动复用/打开；命中已全局删除组件时重新导入不直接打开，只提示恢复整个组件（确认恢复后对全部当前成员写更新的 `deleted=false` 再打开；取消不导入不改墓碑不另建 `bookId`） |
| 同文件字节（SHA-256）不同指纹/不同 metadata | 自动同一组件/同一 edition，记诊断，不拆书；命中已删组件时重新导入只提示恢复整个组件 |
| 不同文件但章节正文指纹一致，视为同一本的不同版本 | 活跃书自动同一 `bookId` 加 edition（按原文+上下文重定位；失败进待定位）；派生的同一 `bookId` 若所属组件已全局删除 → 只提示恢复整个组件，不另建 `bookId`；仅 digest 同而 `bookId` 确实不同的异常/旧版本分量在阶段 2 忽略 text-digest 边时才可保持独立 |
| 不同章节正文但 ISBN 相同或书名+作者均相同（强提示 §2.1） | 只提示，**必须用户确认**；确认后建立真实同书组件并执行跨版本重定位+批注合并/去重闭环；拒绝/无确认则保持独立 |
| 已存在确认同书组件时，普通导入另一 EPUB（R2 + P2-1） | 同 `fileHash` 或同 `bookId`（含同 `chapterSetDigest` 派生同一 `bookId`）命中活跃组件按前述自动复用/加 edition；命中**已删组件**只提示恢复整个组件（确认恢复后再打开/追加 edition；取消不导入不改墓碑不建新 `bookId`）；仅指纹不同才先当独立新书、强提示候选排除已删组件，确认才写链接；显式“添加为本书另一版本”目标只列活跃组件并确认 |
| 新建/普通导入/追加 edition 是否写 `meta.deleted`（P3-N1） | 默认省略字段；只有“所有设备删除”写 true，只有显式恢复写 false；任何其他路径禁止写 false |
| 已全局删除组件上的 unlink（P3-N3） | 拒绝并返回 `COMPONENT_DELETED_RESTORE_FIRST`，须先恢复整个组件；离线旧 unlink 拆分后各成员保留 stamp，按最新 true 继续隐藏 |
| 不同章节新增批注/书签/进度 | 自动合并保留 |
| 相同原文相同高亮（同一选区） | 自动去重 |
| 相同原文不同笔记（同选区不同笔记版本或独立创建的同一选区不同笔记） | 自动保留全部，不覆盖；UI 提供查看/合并 |
| 同一条笔记两端分别修改 | 自动保留两个版本并标 `note-diverged`；**手动合并/选用版本由用户触发** |
| 一端删除、一端修改（并发） | 自动保留修改内容并标 `delete-vs-edit`；**删除/保留由用户确认** |
| 一端删除、另一端无并发修改 | 自动墓碑删除（保留墓碑） |
| EPUB 不同版本导致原位置失效（含确认同书后章节指纹不同） | 自动按原文+前后文重定位（同组件内 `chapterHash` 不命中时跨章节全文回退；空 quote 书签按 §4.2 2b）；成功自动写新 edition 的 placement + `placedKey`；仅共同 edition 上 `placedKey` 相同可跨版本归并（保留 `originAnchors`，R1） |
| 重定位无法唯一确定 | 不猜，自动进入待定位批注；用户可重试/手动定位；成功定位不被更晚的 pending 覆盖；空 quote 书签无有效点定位信息也进 pending，不空串搜索 |
| 颜色/收藏等非笔记字段冲突 | 字段级 LWW 自动收敛（所有版本仍保留在 revision 历史） |
| 进度/书签冲突 | 各设备进度保留；书签位置不同保留、同位置去重；书签并发删/加保留新增并标记 |
| 删除书（本机 vs 所有设备，组件级 R4 + P2-1）/ 同时清除批注 | 需要用户明确选择操作：本机移除隐藏全部成员并删全部本机 edition、不写全局墓碑；全局删除对全部成员写 deleted=true，组件删除态按粘性 LWW 最新 stamp（新成员无 stamp 不复活、已删组件关闭新成员链接/候选）；恢复对全部当前成员写更新的 deleted=false 后才重新接受成员与链接 |
| 阅读时长统计跨设备（§3.11） | 自动：每设备只写自己的 `stats/<deviceId>.json`，合并按日期跨设备求和；同设备冲突副本按日期 max；本机累加只写本机账本，不覆盖其他设备 |
| 迁移/同步前备份 | 自动创建；失败中止操作 |
| 迁移单本 EPUB 损坏 | 不阻塞整库，保留为本地遗留并记录；不丢原文件 |

---

## 8. 测试与验收

### 8.1 单元测试（纯函数）

新增 `tests/sync-merge.test.cjs`（沿用现有 `node:test` + `typescript.transpileModule` 加载 TS 的测试风格；可加一个 `tests/helpers/load-ts-module.cjs` 解析相对 import，不新增运行依赖）。覆盖：

1. **身份与规范化**：
   - 相同正文不同 HTML 空白/标签/实体/NFKC 兼容字符/压缩 → 相同 `textHash`、相同 `chapterSetDigest`、相同 `bookId`；
   - 封面/短页差异不影响 `bookId`；无正文/短文本（fingerprint 成功且 `strong=false`）回退 `fileHash`；
   - **同 `fileHash`、一端 strong text 身份、一端 file 回退身份或身份缺失/版本不同** → `resolveBookComponents` 必归为同一组件、同一 edition，不裂成两本；组件 `canonicalBookId` 为成员最小 id（P1-2）；
   - 同 `fileHash` 两个不同 `ContentIdentity` → 按 §3.6 固定比较键（忽略 `computedAt`）选出唯一 canonical content，参数置换/输入顺序不影响结果，败者进 diagnostics（P2-2）；
   - 不同 `fileHash`、相同 `chapterSetDigest` → 自动同一 `bookId` 多 edition；若该 `bookId` 组件已全局删除，重新导入走整组件恢复确认、不另建新 `bookId`；不同 `fileHash`、不同 fingerprint、强提示命中 → 默认两本独立，确认 `ManualWorkLink` 后才成一个组件（P1-1）；仅 digest 同而 `bookId` 确实不同的异常分量在阶段 2 忽略 text-digest 边；
   - 重复章节 order 变化不影响 `chapterSetDigest`；`chapterSetDigest` 排序在 JS/Rust 向量一致；
   - 相同本机路径但不同内容不相等（路径不参与身份）；
   - Unicode 标量计数/偏移/上下文切片对 emoji、CJK、组合字符正确。
2. **选区/书签去重**：
   - 同 selection key（同章同原文同位置）合并；同原文不同位置（重复句）不误并；同位置同原文不同颜色/笔记合并为一个逻辑实体；
   - 旧锚点按同版本 CFI/完整 position 兼容匹配；**无 position 时即使上下文 key 相同也保持两条，不误并重复句**（P2-3）；
   - **同版本/同 bookId 内**两个完整锚点不一致（不同 chapterHash/position/quoteHash/selectionKey）时拆为两条并记诊断，不静默选一侧（P2-1）；**跨版本已确认同书且共同 edition 上 `placedKey` 相同**时不受此拆分约束，按跨版本规则合并（R1）；
   - 书签同位置去重、不同位置共存；空 quote 点书签不做空串全文匹配。
3. **批注合并规则（逐条对应需求）**：
   - 两端不同章节新增 → 全部保留；
   - 相同原文相同高亮 → 去重；
   - 相同原文不同笔记（两个独立 create 同 selection / 同 parent 分歧）→ 保留两个版本，不静默丢；
   - 同一条笔记两端分别修改（同 parent 两个 edit）→ 两个 head、`note-diverged`、`noteVersions` 两条；写 merge 版本后单一 head；
   - A 删除、B 修改（并发 delete + edit）→ 修改内容保留 + `delete-vs-edit`；分别 test 确认保留/确认删除后收敛；
   - A 修改后 B 看到修改再删除（顺序 revision parent）→ 删除生效；
   - 颜色/收藏冲突按确定性 LWW 收敛且历史完整；
   - 词典快照保留；
   - **同版本路径**：双方锚点都完整但不一致 → 按 §3.8 兼容性检查拆分/诊断；兼容但 context 不同的按确定规则选取并记诊断（P2-1）；
   - 同 `deviceId` 两份内容不同的书籍分片：`meta/editions/revisions/placements` 并集，两个 shard 的 note/revision 全部保留；同 `revId` 不同 payload 两条都保留并带诊断/`effectiveRevId`（P1-3）；
   - 同一 edition 一端成功 `located/relocated`、另一端更晚 HLC 的 `pending`（含 `edition-missing`）合并后仍为成功定位；pending 不遮住高亮（P1-4）；
   - 成功 placement 冲突按 `manual > exact/legacy > text-context > text-unique/cross-chapter`、再 HLC/deviceId 收敛。
   - **跨版本 placedKey 归并（R1 + P3-6）**：已确认同书组件内，同一 edition 上 `placedKey` 相同的跨版本批注合并为一条逻辑批注——即使来源锚点 `chapterHash`/`position`/`selectionKey` 不同；对全部初始分组两两建边后用并查集求**传递闭包**（A-B 在 edition1、B-C 在 edition2 → A/B/C 同一条），结果与边的处理顺序无关；合并后 `originAnchors` 保留所有来源锚点（各能回到原版本）、`placements` 保留各 edition 位置、`anchor` 为确定主锚点、规范 id 取组内最小已有 id；笔记不同仍走多版本保留；`placedKey` 不同或无共同 edition 成功定位时保持两条，不猜测；
   - **新建/迁移 `originAnchors` 初值（P3-4）**：新批注与 v1 迁移批注初始 `originAnchors = [anchor]`，合并输出必须非空；
   - **placement-only 记录（R3 + P3-1）**：批注与书签 placement-only 都只附加到同 `homeBookId` 目录下有基础 revision 的条目（书签也有确定性 `homeBookId`）；误写到别成员目录/找不到基础记录的 placement-only 不产生条目、进诊断；撤销链接后不泄漏到另一成员书；
   - **组件粘性删除与关闭入口（P2-1 + P3-N1）**：成员 stamp 取最新 LWW value 决定组件 deleted；新成员无 stamp 不复活已删组件；新建/普通导入/追加 edition 不写 `meta.deleted`，只有全局删除写 true、显式恢复写 false；已删组件在 `resolveBookComponents` 阶段 2 不与活跃新书建 text-digest 边；不一致写诊断；`MergedBook.deleted`/`BookComponent.deleted` 一致。
4. **进度/书签/元数据**：
   - 两端不同进度都保留在 `byDevice`，`latest`/`local` 正确；同设备更新取最新；
   - 同 `deviceId` 多份进度分片按 comparator 取最新，其他候选进 diagnostics；不同 `localDeviceId` 下共享输出（排除 `progress.local`）逐字节相同（P3-3）；
   - **同一 deviceId 跨成员书进度（P3-N4）**：成员 A/B 各有一份该设备进度，组件合并按 `(hlc.wall, hlc.counter, deviceId, canonicalJson)` 取最大者成一条，另一条进 diagnostics，结果与分片输入顺序无关；
   - 书签并发删/加规则；
   - `titleOverride`/`fav`/`folder` 字段 LWW 与 `titleOverride=null` 重置；书籍 `deleted` 墓碑与恢复；
   - 主 edition 选取件在单书/组件使用同一 `compareEditionPrimary`（`identityComparator` 后 `fileHash`，与 `addedAt` 无关）（P3-N2）。
5. **重定位纯逻辑**：
   - 同版本 CFI 合法+文本匹配 → `located/exact-cfi`；
   - 跨版本章节顺序/href 变化，用 `chapterHash` 找到章节，原文+上下文唯一 → `relocated/text-context`；
   - 仅原文唯一且无上下文 → `relocated/text-unique`；
   - **同 `bookId`/已确认同书组件内，目标 edition 找不到 `chapterHash`，跨章节原文+上下文唯一 → `relocated/cross-chapter-text`；非组件/未确认同书书籍 → `pending/chapter-missing`**（P1-1）；
   - 跨章节多个 full/strong 候选或仅有 weak/none → `pending/ambiguous-context`；全局不存在 → `pending/text-not-found`；组件内旧锚点无上下文且全局唯一出现才接受；
   - 同原文多处且上下文不足 → `pending/ambiguous-context`；错误 CFI 且锚点不足 → 对应失败原因；
   - **空 quote 点书签（P3-N5）**：同版本有效 CFI → located；章节 hash+position/上下文可验证 → relocated；跨章仅有唯一非空前后文拼接才接受；无 position/上下文或空 quote 不触发任何全文搜索 → pending；绝不因空串命中别处；
   - 成功 placement method 优先级三处一致：`manual > exact-cfi/legacy-cfi > text-context > text-unique/cross-chapter-text`（P3-N3）；同输入不同写法的比较结果一致；
   - 成功 placement 计算 `chapterHash`、`placedKey`；`placedKey` 在同 edition 同一规范化位置+原文时稳定相同；
   - 失败不改 anchor/revision，notes 完整保留；
   - `isPending` 判定与 UI 兼容 materialize。
6. **确定性/幂等/性质测试**：
   - 对每组分片（含同 `deviceId` 不同内容的两份 Drive 冲突副本）生成所有排列/重复组合，`mergeBook` 排除 `progress.local` 后规范 JSON 完全一致（交换律/结合律/幂等）；固定 `localDeviceId` 时全量一致（P3-3）；
   - 随机生成含冲突的批注分片集合，跑合并后检查“输入中所有 note 字符串在设计保证下仍可找回”（内容守恒不变量）；
   - 多次 `mergeBook`/`mergeWorkGroup` 不产生新 revision/墓碑；
   - `resolveBookComponents` 输入顺序/重复分片不影响组件划分与 canonical id；同 `fileHash` 必同组件；
   - **R1 稳定性回归**：两本指纹不同的书各有一条相同原文高亮，写入跨版本成功 placement 后，重复执行 `resolveBookComponents + mergeWorkGroup` 输出逻辑批注集合与 `originAnchors`、`placements` 不变（不因 anchor 不同被拆回两条、不反复改 id）。
7. **阅读统计合并（§3.11）**：
   - 每设备只写自己的 `stats/<deviceId>.json`；两设备同一天秒数相加、不同日期并集，`byDevice` 不覆盖；
   - 同 `deviceId` 两份冲突分片（含 Drive `stats/<deviceId>__drv_*.json`）按日期取 `max` 不重复计数；分片排列/重复输入结果确定、幂等；
   - 非法日期（不存在/格式错）、负数/NaN/非整数秒被清洗并记诊断；共享输出不含 `localDeviceId` 投影；
   - 本机展示合计 `other + max(ownShard, ownLocal)` 不把合计写回本机桶（防双计），`loadSeconds()` 兼容返回 `Record<date, seconds>`；
   - **累加底账拆分（P3-3）**：`loadSeconds()` 已返回跨设备合计后，调用 `addReadingRange` 只增加本机 `DeviceStatsShard.days` 的本机增量，结果不得是“合计+增量”；localStorage 也只存本机秒数；
   - **重置 deviceId（P3-5）**：重置后旧 `stats/<oldDeviceId>.json` 保留并仍参与 `totalByDate` 求和，新阅读只写 `stats/<newDeviceId>.json`，合并为旧+新之和；未重置前两真机共桶已知按 max 少计并记录文档限制。

### 8.2 迁移与备份测试

新增 `tests/sync-migration.test.cjs`，用临时目录 + `StoragePort` 的 Node `fs` 实现（或内存实现）+ 注入的假指纹函数（真实 Rust 测试另由 `cargo test` 覆盖）：

1. **happy path**：构造 v1 `books/`（library.json、多个 `<uuid>.epub`、annotations/bookmarks/cover/stats/PDF），运行 `runMigrationV1ToV2`：
   - 生成 `device.json`、`backups/v1-<ts>/manifest.json` + `source/`、`books/files/<hash>.epub`、`books/sync/books/<bookId>/<deviceId>.json`、`progress.<deviceId>.json`、`books/sync/links/`、`books/sync/stats/<deviceId>.json`、`state/library.v2.json`、`state/migration.json`；
   - v1 同副本/正文一致的不同版本合并到一个 `bookId` 多 editions；`legacyIds` 完整；
   - 同步分片 JSON 不含 `filePath/sourcePath`/绝对路径/本地缓存；`schemaVersion` 正确；批注/书签/进度字段逐条核对；
   - PDF 被复制到 `state/legacy/pdf/<legacyId>/`（备份仍有原文件）且可从兼容读取路径访问，不进 sync 分片；
   - v1 `stats.json` 清洗后写入当前设备 `DeviceStatsShard`（合法日期/正秒保留、非法项丢弃），活动根不再有 `state/stats.json`/`books/stats.json`，旧文件仍完整留在备份 `source/`。
2. **失败回滚**：在 Stage/Commit 各步骤注入 I/O 错误（临时文件写入失败、rename 失败、磁盘满模拟）→ v1 `books/` 内容字节级恢复、staging/lock 清理、无 v2 标记、备份保留且 manifest `rolled-back`。
3. **崩溃恢复**：
   - **备份目录创建失败/计划 manifest 写入失败/磁盘满发生在移动任何 v1 文件之前 → `books/` 字节级不变、无备份或缺省空备份被清理、lock 释放**（P1-5）；
   - **移动第 k 个文件后崩溃、`manifest.status` 仍为 `planned`/`backup-moving` 且 `movedEntries` 为空或不完整**：重启 `recoverMigration()` 按 `plan + backup/source 与 books/ 实扫` 把已搬走的文件全部归位，v1 字节级完整（P1-5）；
   - 模拟 `staged` 阶段崩溃 → 下次启动回滚 v1；模拟 `committing` 且 stage 完整 / books 已 rename / marker 未写 → 按规则前滚到 v2；模拟 `committed` 缺 marker → 补写 marker；
   - **回滚完成后再次启动：仍能识别并加载 v1，批注/书签/进度与迁移前一致，随后可重新迁移**；
   - **区分全新安装与迁移中断**：空 `books/` 但存在 lock 或非终态备份或部分 v2 残留 → 绝不初始化为空 v2；恢复失败时保持现场并报错；
   - 残留 `migrate.lock`（无任何已移动文件）不阻塞正常启动。
4. **幂等**：迁移成功后再次 `initStorage` 不创建新备份、不重算、不追加 revision、v2 文件时间/内容不变；v2 存在时出现 v1 文件会被隔离到 `backups/v1-reimport-*` 不覆盖 v2。
5. **边界**：缺失 EPUB、损坏 EPUB（指纹抛错）不阻塞其他书且数据不丢；单本修正后重新指纹；多个 v1 id 映射同 bookId；备份保留策略（保留 3 份、最新不删、sync 备份 5 份/30 天）。
6. **迁移后索引/导出与路径**：
   - 迁移成功后旧 UUID 的 IndexedDB 阅读索引条目被清理；首次打开书按新 `bookId` 重建索引（mock IndexedDB），阅读与高亮不依赖旧索引仍可用（P3-4）；
   - 扫描所有生成同步 JSON 递归断言无 `filePath|sourcePath|/Users/|C:\\\\` 等本机路径；`deviceId` 只生成一次；v1 备份文件数与大小校验；`manifest.plan` 覆盖所有 v1 文件且含 size/sha256。
7. **阅读统计迁移与兼容（§3.11）**：
   - 模拟 `books/stats.json` 含合法/非法日期与秒数；迁移后本机桶只含合法每日秒数；`localStorage["tauriview.readseconds"]` 中较新的本机增量在 `initStats()` 按天 `max` 合入本机桶，不重复相加；
   - 模拟另一端设备也有自己的 v1 stats 迁移（各自 deviceId 桶）：启动后 `mergeReadingStats` 的 `totalByDate` 为两设备各日之和；本机 `loadSeconds()` 返回该合计、`addReadingRange` 只增加本机桶，不把合计写回；
   - 完成迁移后 `stats.json` 不再被运行期读取（修改备份中旧文件不影响当前统计），备份中保留旧文件供恢复。
8. **组件级隐藏与删除（R4 + P2-1）**：构造含两个成员 `bookId` 的已确认同书组件，经 `StoragePort` 调用 `removeLocalBook(canonical)`：两成员 `LocalBook.hiddenOnThisDevice` 均写 true、两成员本机 edition 文件/封面/缓存全部删除、同步分片无任何 `deleted` stamp/批注墓碑、`listBooks` 隐藏卡片；`restore`/重新导入同 `fileHash` 后两成员 hidden 均清除。调用 `deleteBookEverywhere(canonical)`：两成员当前设备分片均新增 `deleted=true` stamp、组件 `MergedBook.deleted` 为 true、`listBooks` 隐藏、两成员批注/书签/进度/统计分片仍在；成员 stamp 不一致时最新版本 stamp 决定并记 `diagnostics`；`restoreBookEverywhere(canonical)` 对两成员写更新的 `deleted=false` 后恢复显示。
9. **已删组件关闭新成员（P2-1）**：两成员组件全局删除后，普通导入/强提示候选/显式“添加为本书另一版本”都不得把第三本指纹不同的书链入（`confirmSameWork` 抛 `COMPONENT_DELETED_RESTORE_FIRST`，候选列表不含该已删组件）；离线塞入第三本无 deleted stamp 的异常新成员（或 digest 同但 `bookId` 确实不同的异常分量）时粘性 LWW 仍取最新 true，`listBooks` 仍隐藏组件；只有 `restoreBookEverywhere` 对全部当前成员写更新的 false stamp 后，组件才重新可见并可接受链接。
10. **书签 placement-only 与统计重置/Drive 冲突（P3-1/P3-2/P3-5）**：书签跨版本补定位写该书签 `homeBookId` 目录当前设备分片，撤销链接后不在另一成员书签列表出现；扫描 `stats/<deviceId>__drv_*.json` 能按日期 max 合并；重置 `deviceId` 后旧桶仍在合并结果中、新增阅读只写新桶。
11. **已删组件上的重新导入（P2-1）**：两成员组件全局删除后，①导入同 `chapterSetDigest`、不同 `fileHash` 的 EPUB → 派生的仍是同一 `bookId`，只提示恢复整个组件；取消不导入/不改墓碑/不另建 `bookId`，确认后对全部当前成员写更新的 `deleted=false` 再追加 edition/打开；②导入同 `fileHash` → 同样必须先提示恢复整个组件，不得直接打开；③普通新建/导入分片 JSON 不含 `meta.deleted`，仅 `deleteBookEverywhere` 写 true、`restoreBookEverywhere` 写 false（P3-N1）；④已删组件 `unlinkSameWork` 拒绝 `COMPONENT_DELETED_RESTORE_FIRST`，离线旧 unlink 拆分后成员保留 stamp、最新 true 仍隐藏（P3-N3）。
12. **跨版本重定位 placement-only 落盘（P3-N4）**：批注 placement-only 写 annotation.homeBookId 目录、书签 placement-only 写 bookmark.homeBookId 目录的当前设备分片；进度无 placement-only，仅实际设置进度时写当前打开 edition 所属成员书 `progress.<deviceId>.json`；三者不互写目录、撤销后不跨成员泄漏。

### 8.3 Rust 测试

`src-tauri/src/shared/sync.rs` 内 `#[cfg(test)]` 或 `tests/`：

- 流式 SHA-256 与 `sha256sum` 已知向量一致；空文件/大文件跨 buffer 边界正确；`sync_verify_edition` 对篡改文件返回 false。
- `sync_hash_file` 对 JSON/PDF 等文件返回正确 size/sha256；`sync_inspect_epub` 对损坏 ZIP/缺失 OPF 返回错误而不是 `file:` 回退身份。
- 用 `tests/fixtures/sherlock.epub` 或测试内合成的 EPUB（含 cover、多个 spine、script/style/hidden/rt 元素、NFKC 变体、空白变化）验证：
  - `ContentIdentity` 可重复、跨两次运行一致；
  - 同正文不同 HTML/压缩/元数据的两个合成 EPUB 得到相同 `chapterSetDigest`/`bookId`；
  - 章节缺失/损坏 ZIP 返回可读错误，不 panic；
  - 标题/作者/ISBN hints 抽取。
- 与 TS 共享的 `tests/fixtures/sync-golden.json`（测试向量：输入文本/实体/空白/Unicode 字符 → 期望 `normalizeMatch`/`normalizeChapterHash`/hash）双向核对 Rust 与 TS，防止实现漂移。
- 校验 `bookId/fileHash/deviceId` 拒绝对路径/`..`/非法字符。
- `cargo test --locked --manifest-path src-tauri/Cargo.toml` 必须全绿（实现时记得更新 Cargo.lock）。

### 8.4 大文件与性能注意事项

- SHA-256 / 安装复制用 1 MiB 流式缓冲，不把整本 EPUB 读进 WebView JS 堆；Rust `spawn_blocking` 执行，异步命令不阻塞窗口。
- 章节指纹在 Rust 内逐章解析并即时丢弃文本缓冲，只保留 SHA-256 和 `charCount`；IPC 不传输全文。
- 迁移 N 本书按顺序/有限并发（默认 1，最多 2）执行，避免磁盘随机读打满；提供进度状态/可取消设计位（取消则回滚）。
- 日常打开书不重算文件 SHA-256；仅当本地文件 `size/mtime` 变化或记录缺失时调 `sync_verify_edition`。
- 重定位只在打开当前 edition 时按章节分批异步执行；已成功 placement 缓存复用；失败 pending 不重复重试到卡顿；`loadingReader` 首屏不被重定位阻塞。
- 进度写入防抖 + 关闭 flush；合并纯函数只处理 JSON（KB–MB 级），不触碰 EPUB 二进制；源分片数量通常 2–3 个设备。
- 建议目标（实现时用基准/手工验证，不设硬性断言）：100 MB EPUB 哈希在普通 SSD 上秒级完成且窗口可交互；几百条批注的重定位在后台不阻塞翻页。

### 8.5 平台分层检查与验收命令

实现阶段每一步至少运行：

```bash
npm run typecheck
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

其中 `npm test` 的 `package.json` scripts 需把新增测试加入现有列表（当前为 `node --test tests/ai.test.cjs tests/dictionary.test.cjs tests/obsidian-export.test.cjs tests/stats.test.cjs tests/regressions.test.cjs tests/platform.test.cjs`，实现时追加 `tests/sync-merge.test.cjs tests/sync-migration.test.cjs`）。`tests/platform.test.cjs` 会自动检查新加的 `src/shared/**` 与 `src-tauri/src/shared/**`，并分别用 `TAURI_ENV_PLATFORM=windows|macos` 构建前端验证平台裁剪；另外可显式跑：

```bash
TAURI_ENV_PLATFORM=windows npm run build
TAURI_ENV_PLATFORM=macos npm run build
```

（macOS 原生阅读器回归 `npm run test:mac` 仅在改动 `RendererHooks`/WebKit 交互时需要；Rust 命令需在两端编译通过，`cargo test` 在 macOS/Windows CI 均应通过。）

### 8.6 实现阶段拆分（每步可独立验收）

1. **纯数据层**：`sync/schema.ts`、`text.ts`、`clock.ts`、`identity.ts`、`stats.ts` + 身份/规范化/时间/组件归并/`compareContentIdentity`/`compareEditionPrimary`/`mergeReadingStats` 测试；不改 UI/存储。验收：`npm run typecheck` + 新增纯测试。
2. **纯合并器**：`sync/merge.ts` + 冲突/去重/墓碑/进度/同设备分歧分片/placement 状态优先/同版本锚点确定性合并/`placed-key` 跨版本 `originAnchors` 与传递闭包归并/批注与书签 placement-only 过滤/组件 `mergeWorkGroup` 粘性 `deleted` 与已删组件关闭规则/幂等测试；仍不接 UI。验收：`npm test` 中 `sync-merge` 全绿。
3. **Rust 共享哈希/指纹**：`sync.rs` + Cargo 依赖 + 命令注册 + 合成 EPUB/固定向量测试；演示 `sync_inspect_epub` 返回正确 identity。验收：`cargo test`、`tests/platform.test.cjs` 通过。
4. **存储 v2 读写层（与 P2-4 冲突 UI 同阶段门禁）**：`layout.ts`、storage v2 路径/分片读写/同设备冲突分片并集（含 stats 冲突副本）/设备初始化/组件归并与已删组件关闭/链接分片/stats 分片与读数 API（本机账本与展示合计拆分）/批注与书签 placement-only 过滤（各自 `homeBookId`）/组件级 `removeLocalBook`、`deleteBookEverywhere`、`restoreBookEverywhere`/`confirmSameWork` 与 `unlinkSameWork` 拒绝已删组件/同 `fileHash` 或同 `bookId` 重新导入已删组件只提示恢复不另建/新建导入默认省略 `meta.deleted`/兼容读取 `loadAnnotations` 返回旧形状 + `sync` 扩展；用内存/临时目录 `StoragePort` 测读写与串行原子；`saveAnnotations` diff 写 revision 与“冲突批次整批抛错且磁盘不变”测试；组件隐藏/删除跨全部成员及本机 edition 清理、已删组件拒绝第三本确认、同 digest/同 fileHash 恢复、默认省略 stamp 测试。**本阶段一旦启用可能返回 `conflict` 的读取路径，必须在同一提交/同一发布单元内同时完成 `annotations-ui.ts` 展示全部 `noteVersions`/冲突操作与 `main.ts` 概览展示，并把旧整表保存替换掉；未完成则用功能开关保持 v2 冲突读取关闭。**
5. **迁移与备份**：`backup.ts`、`migrate.ts` 计划清单先行状态机 + 按 plan 实扫回滚/前滚/恢复/幂等/与全新安装区分测试；旧 `stats.json` 迁入本机设备桶；在 `initStorage` 接入自动迁移（可先以环境变量/开关验证），手工验证 v1 fixture 书库迁移成功；迁移提交后清理旧阅读索引。
6. **重定位与锚点补全**：`relocate.ts` 纯逻辑（含跨章节回退、空 quote 书签 2b、placedKey、placement 状态优先）；`reader/anchor.ts` DOM 适配接入 `epub.ts` 选区采集；打开书时后台重定位、组件确认同书后跨版本重定位、placement-only 写 `homeBookId` 目录与读取过滤；可用现有浏览器/阅读器回归脚本验证不崩溃。
7. **UI 衔接与导入/删除语义**：`annotations-ui.ts`（多版本/冲突/待定位 UI + 拒绝静默保存 + `originAnchors` 展示）、`main.ts`（v2 导入：同 fileHash/同 bookId 活跃复用、命中已删组件只弹整组件恢复确认且不另建 bookId、仅指纹不同才新书评估/强提示确认/显式“添加为本书另一版本”；强提示与目标选择器排除已删组件；组件本机移除与粘性全局删除/恢复；已删组件不提供 unlink；新建/导入不写 `meta.deleted`；进度/可用性）、`stats.ts`（本机账本累加与展示合计彻底拆分、旧 `loadSeconds` 兼容、驱动 `deviceId` 重置旧桶保留）、`toc/stats` 路径；更新 `regressions.test.cjs`。
8. **收尾验收**：更新 `package.json` test 列表；全量 `npm run typecheck && npm test && npm run build`、`cargo test --locked`；平台构建；确认没有引入 Drive 授权/API、没有 PDF 同步实现、没有改动无关文件。

### 8.7 评审意见对应验收用例（逐条闭合）

| 用例 | 对应意见 | 通过标准 |
| --- | --- | --- |
| 1. 同文件一端指纹失败/回退 file 身份、一端 strong text 身份 | P1-2 / P2-2 | 归入同一工作组件与同一 edition；`bookId` 别名映射一致；不同 `ContentIdentity` 按固定键选 canonical 并记诊断；不出现两本独立书 |
| 2. 不同 `fileHash`、相同 `chapterSetDigest` | 第 2 层 / P2-1 | 活跃书：自动同一 `bookId`、两个 edition，批注按 `chapterHash` 重定位成功、失败进 pending；若派生的同一 `bookId` 组件已全局删除：只提示恢复整个组件，不另建 `bookId`，取消不导入不改墓碑，确认后对全部当前成员写更新的 `deleted=false` 再追加 edition/打开 |
| 3. 不同 `fileHash`、不同章节指纹、强提示命中 | P3-1 / 第 3 层 | 确认前书架仍两本、批注互不可见；强提示判定表按 ISBN 或“书名+作者”两者都相同才弹出；弱提示不弹 |
| 4. 用户确认两本指纹不同书为同一本 | P1-1 / P3-2 / R1 / R3 | 写 `ManualWorkLink` 后成一个组件：跨章节按原文+上下文重定位成功写 `placedKey`；共同 edition `placedKey` 相同的两条（即使来源 chapterHash/position/selectionKey 不同）合成一条且 `originAnchors` 保留双方锚点、各能回原版本；笔记多版本保留；失败项两边原文/笔记都在且进 pending；placement-only 只写 `homeBookId` 目录；撤销链接后数据不丢且不泄漏到另一成员书 |
| 5. 同 `deviceId` 两份内容不同书籍分片 | P1-3 | 两份的 note/revision 全部出现在合并结果（并集+诊断），同 `revId` 不同 payload 两条都保留；不按 mtime/整文件 HLC 丢分片 |
| 6. 一端 `located`、另一端更晚 `pending`（含 `edition-missing`） | P1-4 | 合并后 placement 仍为成功定位；高亮仍可绘制；pending 候选进 diagnostics |
| 7. 迁移移动 v1 文件过程中崩溃，manifest 仍 `planned`/`backup-moving`、`movedEntries` 不完整 | P1-5 | 重启恢复按 `plan + 实扫` 回滚到字节级完整 v1；批注/书签/进度与迁移前一致 |
| 8. 备份目录创建/计划 manifest 写入失败/磁盘满发生在移动前 | P1-5 | `books/` 字节级不变；无 stale lock；无半成品 v2 |
| 9. 回滚完成后再次启动 | P1-5 | 识别为 v1（不是全新安装、不初始化空 v2）；能正常打开旧书架与批注，随后可按新备份重试迁移 |
| 10. 无 `position`、上下文相同的重复句 | P2-3 | 不合并为一条；补全 position 后按完整 `selectionKey` 才可能去重 |
| 11. 冲突批注经旧 `saveAnnotations` 保存 | P2-4 | 抛 `ConflictError` 且无任何磁盘/状态写入；两份笔记与 revisions 仍在；同时冲突 UI 可显示全部 `noteVersions` |
| 12. 迁移后打开旧书 | P3-4 | 旧 UUID 阅读索引清理；按新 `bookId` 重建；阅读、高亮、批注正常；Obsidian 导出使用当前 `BookMeta.id` 不报错 |
| 13. 同版本双方完整锚点不一致 / 兼容但 context 不同 | P2-1 / R1 | 同版本路径：不兼容锚点拆成两条并写诊断，兼容锚点 context 按长度/字典序确定选取并写诊断；跨版本已确认组件仅当共同 edition `placedKey` 相同才合并并保留 `originAnchors`（不被本条拆开）；输入顺序不影响输出 |
| 14. 同一组分片、不同 `localDeviceId` 合并 | P3-3 | 排除 `progress.local` 后规范 JSON 完全一致；固定 `localDeviceId` 后全量逐字节一致；`progress.local` 只等于 `byDevice[localDeviceId]` |
| 15. 文档交叉引用与现状核对 | P3-2 / P3-5 | §2.1 强提示引用指向 §2.1/§3.10/§7.1；`remote` 字段路径为 `LocalBook.editions[fileHash].remote`（`LocalEditionState.remote`）；§1.4 `percentFor` 描述与代码一致（取第二段数字、不校验第一段为 6） |
| 16. 两本指纹不同书确认同书后各有一条相同原文高亮（R1） | R1 | 重定位成功取得共同 edition 相同 `placedKey` 后合成一条逻辑批注：`originAnchors` 同时含两个来源锚点、`placements` 含两个 edition 位置、主锚点确定、id 取最小已有 id；§3.8 不得因 chapterHash/position/selectionKey 不同拆开；两边原版本仍可高亮/跳转；重复 `resolveBookComponents + mergeWorkGroup` 结果稳定 |
| 17. 已确认组件存在时普通导入另一 EPUB（R2 + P2-1） | R2 / P2-1 | 同 `fileHash` 或同 `bookId`（含同 `chapterSetDigest` 派生）命中活跃组件按自动规则复用/加 edition；命中已删组件只提示恢复整个组件（取消不导入/不改墓碑/不建新 `bookId`；确认后对全部当前成员写更新的 `deleted=false` 再打开/追加 edition）；仅指纹不同才新建独立书，强提示候选排除已删组件，命中活跃候选才确认写 `ManualWorkLink`；显式“添加为本书另一版本”须选定活跃目标并确认（source 记录正确） |
| 18. 确认同书后的 placement-only 记录与撤销链接（R3 + P3-1） | R3 / P3-1 | 批注与书签 placement-only 都只写在各自 `homeBookId` 目录的当前设备分片，保留原 id；误写其他成员目录或找不到基础记录的 placement-only 被忽略并记诊断；撤销链接后不物化到另一成员书，原书已算 placement 仍保留不丢 |
| 19. 对已确认同书组件卡片执行本机移除（R4） | R4 | 全部成员 `LocalBook.hiddenOnThisDevice=true`；组件全部本机 edition 文件/封面/缓存被删除（`books/sync/**` 保留）；不写任何成员全局 `meta.deleted` 或批注墓碑；`listBooks` 隐藏该卡片；恢复显示/重新导入同 fileHash 清除全部成员 hidden；后续新成员加入已隐藏组件时自动 hidden |
| 20. 对同一组件执行所有设备删除与恢复（R4 + P2-1） | R4 / P2-1 | 组件全部成员分片各写入 `deleted=true` stamp；组件删除态为全部成员 stamp 按 `compareVersion` 最新的 value，成员不一致以最新为准并记诊断；全设备隐藏后组件成员批注/书签/进度/统计分片仍在；重新导入提示恢复整个组件，确认对全部成员写更新的 `deleted=false` 后书架恢复、批注仍在 |
| 21. 同一组件重复执行 `resolveBookComponents + mergeWorkGroup`（R1 回归） | R1 | 写入跨版本 placement 后重复合并，逻辑批注集合/`originAnchors`/`placements`/id 保持稳定，不反复拆并改 id，输入顺序无关 |
| 22. 阅读时长统计双设备同步（§3.11） | 新需求 / P3-3 | 两台设备各只写自己的 `stats/<deviceId>.json`；同一天秒数合并后 `totalByDate` 为两设备之和、不同日期并集；`byDevice` 不覆盖；本机 `loadSeconds()` 展示合计；在 `loadSeconds()` 已返回合计后调用 `addReadingRange`，本机桶/localStorage 只增本次本机秒数（不得变成合计+增量，不双计）；Drive 拉取新设备桶后无需迁移即可合并 |
| 23. 同设备统计冲突副本与非法数据（§3.11） | 新需求 | 同 `deviceId` 两份分片按日期取 max 不重复计；负数/NaN/非法日期被清洗进 diagnostics；分片排列/重复输入输出确定、幂等 |
| 24. v1 stats.json 迁移与本地读取兼容（§3.11） | 新需求 | 旧 `stats.json` 清洗后写入迁移设备桶并留在备份；活动 `books/state` 不再有旧 stats 文件；`localStorage` 本机增量按天 max 合入本机桶不双计；旧 `loadSeconds()`/insights/main 展示跨设备合计；其他设备独立迁移后求和 |
| 25. P3 汇总核对 | P3-N1..N5 | §9.1 已改为已拍板/暂缓记录；§3.6 与 §3.10.2 共用 `compareEditionPrimary`；§2.3/§4.2/§10 placement method 次序一致；同 deviceId 跨成员进度取 comparator 最大；空 quote 书签无 position/上下文/同版 CFI 时 pending、绝不空串全书搜索 |
| 26. 两成员组件全局删除后确认第三本指纹不同的书为同书（P2-1） | P2-1 | 未恢复前：强提示候选/显式添加目标不含该已删组件，`confirmSameWork` 拒绝并返回 `COMPONENT_DELETED_RESTORE_FIRST`；即使写入旧/离线链接或第三本无 deleted stamp 新成员，粘性 LWW 仍取最新 true，`listBooks` 卡片不得重新出现；用户显式 `restoreBookEverywhere` 对全部当前成员写更新的 false 后，才可再次确认同书并显示卡片 |
| 27. 已删组件出现在强提示/重导入场景（P2-1） | P2-1 | 强提示候选/显式添加目标排除已删组件或仅只读标注“已从所有设备删除”；第三本指纹不同的同名书普通导入保持独立新书、不写 `ManualWorkLink`；同 `chapterSetDigest` 重新导入派生同一 `bookId`，只提示恢复整个组件、不另造 `bookId`/不当独立新书；仅 digest 同而 `bookId` 确实不同的异常分量才可能在阶段 2 忽略 text-digest 边保持独立 |
| 28. 书签跨版本 placement-only（P3-1） | P3-1 | 书签 `homeBookId` 取最早 create 分片 bookId；跨版本补定位只写该书签 `homeBookId` 目录的当前设备分片；撤销链接后另一成员书签列表不出现该 placement-only 记录/假书签，原书 placements 保留 |
| 29. Drive 统计冲突副本（P3-2） | P3-2 | `books/sync/stats/<deviceId>__drv_*.json` 等非规范文件名能被扫描并按 JSON 内 deviceId 分组，同日期取 max 不重复计，不同日期并集；`mergeReadingStats` 输出确定 |
| 30. `loadSeconds()` 合计后调用 `addReadingRange`（P3-3） | P3-3 | 本机 `DeviceStatsShard.days` 与 `localStorage["tauriview.readseconds"]` 只增加本次本机秒数，不包含其他设备秒数；跨设备合计不变为合计+增量；重放迁移/initStats 也不把合计写回本机桶 |
| 31. 重置 `deviceId` 后统计（P3-5） | P3-5 | 设置重置后旧 `stats/<oldDeviceId>.json` 保留且继续计入 `totalByDate`；新阅读只写新 `<newDeviceId>` 桶；`totalByDate = 旧桶 + 新桶 + 其他设备`；未重置前两真机共桶按 max 少计写入 §9.2 已知限制 |
| 32. 新建/迁移批注 `originAnchors` 初值（P3-4） | P3-4 | 新批注与 v1 迁移批注创建后 `originAnchors` 为 `[anchor]` 单元素且与主锚点一致；同版本合并保持去重单元素；跨版本 placedKey 归并并集保留全部来源 |
| 33. placedKey 传递闭包（P3-6） | P3-6 | A-B 在 edition1 的 `placedKey` 相同、B-C 在 edition2 的 `placedKey` 相同 → A/B/C 归为一条逻辑批注；任意边输入顺序与重复执行输出稳定、幂等，`originAnchors` 含三方来源 |
| 34. Drive 适配器契约绑定（P3-7） | P3-7 | 文档契约声明 Drive 层只透传 `DeviceStatsShard`（`days`）、调用 `mergeReadingStats`、展示 `totalByDate`；不得使用 `dailySeconds`/`mergeStatsShards`/`MergedStatsOutput` 或物化 `state/stats.json`/把合计写入 localStorage；Drive 文档需按此对齐 |
| 35. 已删组件再导入同 `chapterSetDigest`、不同 `fileHash`（P2-1） | P2-1 | 派生的仍是同一 `bookId`：只提示恢复整个组件；取消不导入/不改墓碑/不另建 `bookId`/不出现新卡片；确认后对全部当前成员写更新的 `deleted=false`，再追加 edition/打开；不得在未确认时写 edition 或 false stamp 复活 |
| 36. 已删组件再导入同 `fileHash`（P2-1） | P2-1 | 不得按“已有同 edition 直接打开”；必须走整组件恢复确认；取消不改任何状态/不另建 `bookId`；确认恢复全部当前成员后打开 |
| 37. 新建/导入默认不写 `meta.deleted`（P3-N1） | P3-N1 | 新建书籍、普通导入、追加 edition、普通编辑/封面更新的分片 JSON 均无 `meta.deleted` 字段；仅全局删除写 true、显式恢复写 false；活跃书缺省不视为 false stamp 参与 LWW 覆盖 true |
| 38. 已删组件上的 unlink（P3-N3） | P3-N3 | `deleted=true` 时 `unlinkSameWork` 拒绝并返回 `COMPONENT_DELETED_RESTORE_FIRST`；离线旧 `ManualWorkLink.deleted=true` 拆分后各成员保留原 stamp，最新 true 的子组件/单书继续隐藏不复活；恢复对应组件后才允许正常 unlink |

---

## 9. 风险与决策记录

### 9.1 已拍板事项与暂缓事项（无阻塞待确认项）

以下均已拍板并落入正文规则，实现时按正文执行，不再等待确认（P3-N1）：

1. **书架移除与全局删除（组件级）**：默认“从书架移除”= 仅移除本机——写全部成员 `hiddenOnThisDevice = true`、删除该组件全部本机 edition 文件/封面/缓存，不写全局墓碑；不删同步批注/书签/进度/统计。“从所有设备删除”= 对组件全部成员写 `deleted=true` stamp，默认保留批注（可显式选择同时清除批注）；组件删除态按粘性 LWW 最新 stamp 判定，新成员默认省略 `meta.deleted`（不写 false）因而不复活，已删组件关闭新链接/新成员/同 `fileHash` 或同 `bookId` 重新导入的直接打开或另建书入口（强提示与添加候选排除、unlink 拒绝），须先显式恢复整个组件（对全部当前成员写更新的 `deleted=false`）后才能再合并/添加版本/重新导入。详见 D12 / D16 / §7.2 / §7.3 / §3.10.1 / R4 / P2-1 / P3-N1 / P3-N3。
2. **确认同书后的合并闭环**：按 D13 与 §3.10，用户确认指纹不同的两本书为同一本后，必须完成 editions 归并、跨版本重定位（含跨章节回退）、按共同 edition 的 `placedKey` 合并/去重批注并保留全部 `originAnchors`；通过可撤销 `ManualWorkLink` 实现，不自动推断、不改写磁盘 `bookId`/历史分片、不删除任一方数据。后续普通导入仍需再次提示/显式确认（R2）。
3. **`deviceId` 重复处理**：`deviceId` 存 `device.json` 跟随安装；整机拷贝/恢复备份到另一台机器时，用户在设置里手动“重置设备标识”（重新生成 `deviceId`，旧书籍/链接/统计分片保留只读合并）；不做自动硬件指纹。未重置前由 §3.1 同设备分片并集保留冲突 revision；统计桶在未重置期间按同设备冲突规则取日期 max（可能少计较小一端，见 §9.2）；重置后旧 `stats/<oldDeviceId>.json` 仍参与跨设备求和、不再被重置设备写入，新阅读只写 `stats/<newDeviceId>.json`。
4. **阅读时长统计同步**：按 §3.11 / D15 执行——每设备只写自己的 `books/sync/stats/<deviceId>.json` 每日秒数桶，合并按日期跨设备求和；旧 `stats.json` 迁入本机设备桶；本机累加只写本机桶，UI 展示跨设备总量；Drive 层必须使用本文件 `DeviceStatsShard.days`/`mergeReadingStats`/`totalByDate` 契约，不得物化 `state/stats.json` 或把合计写入 localStorage（P3-7）。

**暂缓事项（不阻塞本基座实现）**：

- **Google Drive 同步根最终位置**：等 Drive 同步方案确定用户可见目录还是 AppData；本阶段保持 D1 的默认推荐方案 `appDataDir/books/`（`state/`、`backups/`、`device.json` 在其外），Drive 集成只处理 `books/` 下的 `files/` 与 `sync/`。将来若改变同步根，只影响路径常量/迁移目标与 Drive 引擎，不改本设计的 schema/合并规则。

### 9.2 其他风险与默认缓解（无需拍板）

- **Drive 同名内容寻址文件并发创建**：两端离线同时导入同一 EPUB 时，可能各自创建 `files/<fileHash>.epub`，Drive 桌面端可能生成 “conflicted copy”；未来同步引擎应按内容哈希校验并清理重复副本（本基座只保证路径确定/内容一致，不实现 Drive 冲突清理）。若 Drive 冲突副本出现在同步 JSON 分片/链接分片，合并器按 §3.1 的同 `deviceId` 并集规则处理，不丢 revision（P1-3）。
- **Rust/TS 规范化漂移与版本升级**：指纹在 Rust、锚点字符串在 TS，二者共享同一规范；通过 `tests/fixtures/sync-golden.json` 双向测试固定行为；任何规范化规则修改必须提升 `normalizerVersion`（旧指纹仍保留，新指纹用新版本比较，不能直接把不同版本指纹当相等）；升级导致同文件重算 `bookId` 变化时，由 `fileHash` 硬不变量归入同一组件（§3.10），不拆书，并在组件内按 §3.6 选择较新 `normalizerVersion` 的 identity。
- **文件被外部替换/损坏**：`files/<hash>.epub` 不可变约定被破坏时，打开前/启动抽查用 `sync_verify_edition` 校验；失败则标记该 edition 损坏并提示重新导入/下载，不覆盖用户记录。
- **墓碑长期保留导致分片膨胀**：默认不自动清理、只有明确条件和显式操作才清理；单本书的批注 JSON 通常 KB–MB 级，可接受；后续可加基于基线的压缩（契约要求保持 merge 纯函数不丢失 heads/祖先信息）。
- **迁移期间崩溃/磁盘不足**：计划清单先行 + 按清单移动 + 实扫校验 + staging 校验 + 状态机恢复；备份最新一份永不自动删除；迁移失败/恢复失败时不创建空 v2，保留现场并保留完整 v1 或给出备份恢复路径。
- **大书库迁移耗时**：迁移在启动时串行执行，首次可能耗时；需 UI 加载状态/进度提示；若后续书库很大可在完成前保持 v1 可用并把迁移做成可恢复后台任务（状态机已支持重入，不改变数据格式）。
- **旧 v1 浏览器开发数据**：浏览器后端仅开发用，v2 迁移实现可复用纯转换函数并写入 localStorage 备份键；不要求与桌面同步完全一致，但不得在桌面端丢失任何数据。
- **迁移后旧阅读索引与导出**：旧 UUID 的 IndexedDB 阅读索引条目按派生缓存清理后重建；旧 Obsidian 导出卡片不自动改名；两者不影响批注/书读数据完整性（P3-4）。
- **阅读统计时区与 v1 归属**：`dayKey` 继续按设备本地时区生成 `YYYY-MM-DD`，跨设备按日期字符串相加；跨时区午夜的会话可能归到不同日期，但保留既有本地体验且不丢秒数。v1 `stats.json` 无设备 provenance，迁移时全部归入迁移设备桶；若用户手工把同一份 v1 stats 拷到两台设备再分别迁移会按两个设备桶相加，属已知限制（v2 每设备只写自己桶后不再发生）。
- **组件删除的 stamp 状态与新成员增长（P2-1 / P3-N1）**：全局删除写全部成员 `deleted=true`，恢复写全部当前成员更新的 `deleted=false`；新建/普通导入/追加 edition 默认省略 `meta.deleted`（不写 false）；组件删除态取全部成员最新 stamp 的 value，成员 stamp 不一致时以最新为准并记诊断。已删组件 `deleted=true` 期间拒绝新链接/显式添加版本/同 `fileHash` 或同 `bookId` 直接打开或另建新书、unlink 拒绝、强提示与添加候选排除；仅 digest 同但 `bookId` 确实不同的异常分量在阶段 2 忽略 text-digest 边；新成员缺 deleted stamp 不改变最新 true，组件保持删除；离线并发旧链接/旧 unlink 仍不能复活，须用户显式恢复整个组件。
- **未重置 `deviceId` 时统计少计（P3-5）**：两台真机共用 `deviceId` 且未重置时，统计桶按同设备冲突规则对每日秒数取 max，较小一端的同日秒数会少计（无法与 Drive 冲突副本区分；书籍分片是并集保留）。重置 `deviceId` 后旧桶保留只读参与求和、新桶继续累加，之后不再少计；历史已少计部分不自动补偿，属已知限制。
- **placement-only 记录与撤销**：若异常数据把 placement-only 写错目录，读取过滤会忽略并记诊断；不因该记录生成跨成员书假批注，也不会删除原书已有 revisions/placements。
- **空 quote 书签跨版本**：无位置/上下文/同版本 CFI 可验证时保持 pending，不猜也不空串搜索；确认同书后部分旧书签可能需用户手动定位，属预期。

---

## 10. 附：常量与默认值速查

```text
SCHEMA_VERSION = 2
NORMALIZER_VERSION = 1
MIN_CHAPTER_CHARS = 40
MIN_BOOK_CHARS = 200
ANCHOR_CONTEXT_LIMIT = 48 (Unicode scalars)
BOOK_ID = "bk_" + sha256("tv:book-id:v1\n" + ("text:"+chapterSetDigest | "file:"+fileHash)).slice(0,32)
COMPONENT_CANONICAL_BOOK_ID = min(memberBookIds)   # 同 fileHash 硬边 + 同 text digest + 有效 ManualWorkLink
ANNOTATION_ID = "ann_" + selectionKey.slice(0,32)
BOOKMARK_ID = "bm_" + bookmarkKey.slice(0,32)
REVID = `${deviceId}:${nextSeq}`
PLACEMENT_MERGE = success(located/relocated) > pending; method manual > exact/legacy > text-context > text-unique/cross-chapter
PLACED_KEY = sha256("tv:placed:v1\n" + editionFileHash + "\n" + chapterHash + "\n" + positionKey + "\n" + quoteHash)
TOMBSTONE_MIN_AGE_DAYS = 180
BACKUP_KEEP_MIGRATION = 3
BACKUP_KEEP_SYNC = 5
BACKUP_SYNC_MAX_AGE_DAYS = 30
PROGRESS_DEBOUNCE_MS = 1000–1500
STATS_DEBOUNCE_MS = 300–1000 (本机桶；localStorage 热写)
STATS_MERGE = 同设备同日 max；跨设备同日 sum；日期键 YYYY-MM-DD；Drive 层只用 DeviceStatsShard.days + mergeReadingStats + totalByDate
STATS_LEDGER = addReadingRange/initStats/localStorage 只写本机秒数；loadSeconds 只读合并合计；禁止合计回写本机桶/state/stats.json
EDITION_PRIMARY_COMPARE = identityComparator 后 fileHash 字典序（不用 addedAt）
COMPONENT_DELETED = maxVersion(member meta.deleted stamps).value (无 stamp=false；粘性；新成员缺 stamp 不改删除态；已删组件关闭新链接/候选)
META_DELETED_DEFAULT = 新建/普通导入/追加 edition 缺省省略；仅 deleteBookEverywhere 写 true，仅 restoreBookEverywhere 写 false（P3-N1）
DELETED_COMPONENT_REIMPORT = 同 fileHash 或同 bookId（含同 digest 派生）只提示恢复整个组件；不另建 bookId；仅 digest 同而 bookId 不同异常分量才可能独立
PLACEMENT_METHOD_ORDER = manual > exact-cfi/legacy-cfi > text-context > text-unique/cross-chapter-text
EMPTY_QUOTE_BOOKMARK = 禁止空串全文搜索；仅 CFI/同章 position+context/唯一前后文拼接，否则 pending
PLACEMENT_ONLY = 写批注/书签各自 homeBookId 目录当前设备分片；只补充已有基础 revision 的 placements
PLACED_KEY_GROUP = 两两共同 edition 同 placedKey 边 + 并查集传递闭包（P3-6）
BOOKMARK_HOME = 最早 create revision 所在分片 bookId，与批注相同的确定性规则（P3-1）
```
