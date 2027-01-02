# 本地听书实现

## macOS

打开「设置 → 听书」。顶层「语音引擎」平级提供三项：

1. **CosyVoice 3（默认）**：Apple Silicon Mac 的离线语音。复用现有 `mlx-audio-plus` 工程的 `.venv/bin/python` 与模型权重（自动检测工程、应用默认模型目录、`~/.lmstudio/models/mlx-community/Fun-CosyVoice3-0.5B-2512-8bit` 与 HF 缓存），不另建独立工程。未配置时显示「尚未配置 CosyVoice 3」，可「选择工程…」或「下载模型」；就绪态显示「本地工程」、当前授权路径、「音色详情」、「取消授权」与「更换工程」。下载支持 Range 断点续传、取消与 SHA-256 校验，失败可重试。推理脚本随仓库内置于 `resources/tts/cosy_server.py`，在 `http://127.0.0.1:7861/v1` 按需启动，一次加载模型后按 `voice` 动态切换参考音频：
   - 内置参考音色 `references/Serena.wav`、`Uncle_Fu.wav`、`Fairy.wav`。
   - 扫描工程 `runtime/*/voice.json` 及其参考音频，并兼容无 `voice.json` 的旧目录（仅匹配 `reference.wav`、`*参考*.wav`、`zero_shot_prompt.wav`）；严格过滤试听输出 WAV、`output(s)`/`test(s)` 目录、失效引用、绝对路径、`..` 路径穿越与符号链接，参考音频必须位于所属音色目录内。写入服务清单时附带 `ref_dir`，`cosy_server.py` 启动时通过 `--allowed-root` 接收工程 runtime、导入目录与内置 references 允许根，启动时固定已有可信父目录的规范路径，尚未出现的 runtime/导入目录从该固定父目录派生并在出现时逐段拒绝符号链接；加载清单时再次校验 `ref_dir` 与参考文件均位于允许根内，篡改清单指向目录外真实目录会被忽略；启动后才新增的 runtime 也可被运行中的服务识别。取消工程授权后不再扫描旧 `cosyvoice.json` 的 runtime 音色，并在读取旧配置前短路。
   - 「导入音色…」把参考音频与 `voice.json` 写入应用数据目录 `tts/voices/`，立即出现在下拉列表并可持久化选中。每个音色的参考音频内容、逐字稿与语速计算指纹并计入缓存键，修改同名参考音频不会串音。重新导入相同内容（包括从已导入的目标文件本身重导入）会保留原音频文件与 inode 仅更新 `voice.json`；需要替换时先写同目录唯一临时文件再原子替换，失败保留原音频。选择与导入都通过单个不跟随符号链接的文件句柄限量读取并核对选择时记录的大小与 SHA-256，降低选择到复制之间的 TOCTOU。
   - 内置 CosyVoice 3（含旧版单音色服务兼容）走 Rust 固定 `http://127.0.0.1:7861/v1` 的独立合成命令，绝不附带自定义 TTS API Key；启动失败后的服务探测使用不带凭证的 `cosy_service_probe`。开发模式下资源路径会先规范化为无 `..` 的真实路径再写入清单。
   - 兼容自行启动的原 `try-soft-voice.py` 服务：服务探测区分应用内多音色服务（`cosyvoice3`）、旧单音色服务（仅 `cosyvoice3-soft`）与其他占用 7861 的服务。旧服务占用时界面锁定仅 `soft` 并使用 `cosyvoice3-soft`/`soft`，停止旧服务后恢复多音色；其他服务占用时明确报错；合成遇 400/422 也会同步回退模型与音色为旧服务兼容值。
   - 导入音色必须来自系统文件选择器刚选中的规范化文件；后端不信任前端传入的任意路径。
2. **自定义 TTS**：支持本机回环（`http://`/`https://`，允许 `127.0.0.1`、`localhost`、`[::1]`）与公网加密接口（仅限 `https://`），拒绝私网、链路本地、组播、元数据与单标签主机名，禁止 `file://`、URL 内嵌凭据、查询参数与误填 `/audio/speech`。可选 API Key 发送 `Authorization: Bearer`，仅由 Rust 侧读取且绑定到用户保存时的规范化自定义服务地址：自定义请求只有在存储记录地址与请求基地址规范化后完全一致时才附带 `Authorization`，换地址不会沿用旧 Key；界面在地址变更时自动清除旧 Key 并提示重新填写。优先保存到 macOS 钥匙串，失败时回退到 `~/Library/Preferences/<id>.tts-secrets/api-key`（目录 0700、文件 0600；读/写/删均拒绝父目录或自身符号链接，使用目录句柄与 `openat`/`renameat`/`unlinkat` 相对操作，读回拒绝 group/other 可读文件与权限异常目录；兼容迁移旧单文件路径）。升级启动时若发现旧版 `tauriview.mac.tts.apiKey`，会先立即从 WebView 存储删除，再调用 Rust 的条件迁移命令：只有确认当前无已绑定密钥且能读取存储状态时才写入，状态读取失败、旧版未绑定地址或已有配置都不会覆盖，迁移与保存/删除串行化；前端合并并发迁移请求并丢弃编辑后的过期状态，旧版未绑定地址的密钥会提示重新填写。前端只获取「是否已配置」、存储位置与绑定地址，不读取密钥本身；缓存键不含密钥。点击「检测连接」后探测 `GET /models` 及 `GET /audio/voices` → `/voices` →（仅本机）`/healthz`，兼容字符串数组、`{"voices":[...]}`、`{"data":[...]}` 等返回；有列表时下拉可选且可编辑，无列表（或 `/models` 404 等）平滑退化为手动填写模型与音色 ID。合成请求默认 `response_format=wav`，播放兼容 WAV、MP3、OGG、FLAC、M4A 及 Content-Type 明确标注为 PCM/L16/RAW 的 PCM16 音频（自动封装为 WAV，最长 300 秒）。错误区分 401/403（检查 API Key）、服务未连接、超时、400/422 参数或音色不匹配，可手动「改用系统语音」。
3. **macOS 系统语音**：免下载、零占用。保留 `tauriview.mac.voice` 持久化与语言自动匹配，音色列表清洗后按「中文（常用）/ 英语（常用）/ 其他语言与系统音效」分组。

朗读速度由播放器倍速控制（0.8×–2.0×），1× 保留服务合成语速。朗读时默认提前合成三段。音频缓存单独存放在应用缓存目录的 `local-speech-v1` 中，上限 256 MB，按写入时间淘汰。缓存包含能听到正文的音频文件，关闭「保存在本机」后新的朗读跳过磁盘缓存，已有文件可以点击「清理缓存」移除。试听不写入缓存。系统语音不使用音频缓存。自行更换同名音色后，建议先清理缓存。

## Windows 语音组件

以下内容仅适用于 Windows 的 CUDA 听书组件。

本地语音使用 Faster-Qwen3-TTS 0.5.4 的 Torch / CUDA Graph 后端，Qwen3-TTS 12Hz 0.6B Base 权重，bfloat16、SDPA，24 kHz 单声道 PCM16。Base 没有内置说话人；应用内置三段参考音频，用零样本克隆保留 Serena、Uncle_Fu 两个音色名；童话女声没有参考文本，走 x-vector。Serena/Uncle_Fu 的中文目标走 ICL，英文目标走 x-vector，避免参考音素串到英文里。未启用风格指令。

## 界面

- 阅读工具栏的听书按钮紧接搜索按钮，沿用原有尺寸与颜色。
- 划线工具栏在 AI 理解右侧增加「从这里听」，按选区所在句子定位，继续朗读本章后文。
- 纸色小播放器提供播放/暂停、上一段/下一段、当前片段进度、倍速、定位原文。更多菜单提供从当前段开始、准备本章、暂停/继续准备、朗读设置。
- 设置只保留音色、模型与下载状态、缓存清理。没有 Python 路径、模型目录或最近听过列表。

服务使用单段恒定增益做温和音量匹配，目标 RMS 0.06，最大增益 6 dB、峰值不超过 -1 dBFS。它保持语速和波形形状，不改变音色，也不提供基于测试文本名称的风格预设。音量处理版本计入音频缓存标识。

## 定位与队列

只提取文字 EPUB 的章节原始 DOM；过滤脚本、隐藏内容、导航和 ruby 注音，保留正文原始节点偏移与 CFI。按句号等自然边界切分，过长句子再拆分，保持重复文本的不同位置可区分。不按可见页提取，也不使用估算逐字时间对齐。

听书任务记录完整章节、固定书籍内容指纹和起点。指定新位置时，原播放停止，旧任务暂停；正在合成的一段完成后缓存，其后的排队内容让位给新起点。首段完成即可播放，后续继续生成；无缓存的片段需要等待，缓存命中立即读取。第一版到本章末尾结束，不会自动生成整本书。

任务、听书段落索引和段内时间保存在独立的 listening.json，翻页与返回书架不改变听书任务。只有用户主动点定位原文才跳转阅读器。

## 进程与默认位置

生产环境使用 Tauri 的应用数据目录下 `tts/`，包含 `runtime/`、`python/`、`models/`、`audio/`、`listening.json`；界面无需配置位置。开发环境缓存位于 `.local-tts/dev-tts`，可复用已经验证的 `.local-tts/fast-venv` 与模型。

缺少运行环境时，用户点击「下载并准备」，Windows 安装器在默认目录下载校验固定版本 uv，准备独立 Python 3.12.9、固定 CUDA wheels 和依赖，然后检查 CUDA。无需系统安装 Python、修改 PATH 或管理员权限。依赖快照在 resources/tts/requirements.txt，安装进度与日志在 setup-status.json / setup.log。关闭应用会终止其安装进程树；再次点击可重试。此安装器的脚本解析、参数与当前依赖已检查，尚未在无 Python 的干净 Windows 机器上完成完整安装验收。

模型通过 ModelScope 下载，manifest 固定 11 个文件的大小和 SHA256；临时文件支持 Range 续传，完整校验后才发布。网络探测已验证配置文件与模型 Range 响应。没有重复下载本机已有的 2.5 GB 权重。

Python 工作进程通过 JSON-lines 通信，日志使用 stderr，与协议分开。生产由 Rust 持有进程，通过 Tauri IPC 调用；开发由 Vite 的仅限本机、校验 Origin 的适配器转发，生产不额外监听 HTTP 端口。模型首次生成时加载，单线程合成，闲置 5 分钟释放模型。没有 CPU 静默回退。

音频按模型全部推理文件与参考音频指纹、引擎版本、生成参数、处理版本、音色、语言、文本建立内容缓存，先校验 WAV 再原子发布；播放前校验音频校验和。缓存上限 2 GiB，回收未使用任务的旧片段，保留当前任务与排队任务。清理缓存需先暂停播放和生成；任务位置仍保留。

## 验证

- `node --test tests/macos-listening.test.cjs`：macOS 引擎迁移与默认值、自定义 TTS 地址校验/探测兜底/错误态、Keychain 与本地回退、API Key 绑定规范化地址/条件迁移单飞/过期结果丢弃、系统语音分组、音频 MIME 与设置页结构。
- `python3 tests/cosy-server-manifest.test.py`：`cosy_server.py` 清单参考路径边界，拒绝目录穿越、绝对路径、符号链接、篡改 `ref_dir` 到允许根之外、允许根祖先链接在启动后变化以及应用目录出现前/后与链接替换。
- `cargo test --locked --manifest-path src-tauri/Cargo.toml`：macOS 音色扫描过滤与路径穿越/符号链接拒绝、旧单音色服务分类与端口探测、内容指纹、导入音色与选择器路径绑定、模型目录校验、云端 HTTPS/私网拒绝/音色解析与 PCM16 封装。
- `python tests/listening.test.py`：队列优先级、定位、缓存复用、重启恢复、坏音频拒绝、下载续传/校验、音量增益与峰值约束。
- `node tests/listening-browser.cjs`：真实 EPUB 选区与 CFI、同文不同位置、等待与播放状态、独立阅读进度、控件与深浅色截图；生成队列用确定性响应，另检查真实 WAV 解码。
- `node tests/listening-bridge.cjs`：实际 Vite → Python 协议、默认路径、不加载 GPU 的状态查询、Origin 与非法操作拒绝。
- `python tests/listening-gpu.py`：实际 CUDA 短句、WAV、缓存命中、进程重启与位置恢复，不下载或替换模型。初次服务验证首段就绪约 16.83 秒，包含进程与模型加载，音频 4.08 秒；此数字不是预热后吞吐。
- `python tests/listening-download-probe.py`：主动网络探测，仅配置文件及模型前 16 字节。

上面的 Python 命令使用项目已经验证的 fast-venv。浏览器脚本需要 Playwright；AI 和词典测试使用 `tests/fixtures/sherlock.epub`，测试用书不随应用打包。语音的中文读音和长时间接缝仍需要实际听查，技术校验不替代主观音色评价。

来源：[Faster-Qwen3-TTS](https://github.com/andimarafioti/faster-qwen3-tts)、[Qwen 模型](https://modelscope.cn/models/Qwen/Qwen3-TTS-12Hz-0.6B-Base)、[uv 0.12.13](https://github.com/astral-sh/uv/releases/tag/0.12.13)。
