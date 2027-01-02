# 构建 TauriView

在仓库根目录使用 Node.js 22 或更高版本和 Rust stable，先执行 `npm ci`。安装脚本会应用项目的 epub.js 目录解析补丁。源码按[共享、Windows、macOS 三层](architecture.md)组织。通用检查命令如下。

```sh
npm run typecheck
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

`npm run tauri dev` 启动当前平台的桌面应用。通用配置和文件关联在 `src-tauri/tauri.conf.json`，平台差异在同目录的 `tauri.windows.conf.json` 和 `tauri.macos.conf.json`。修改窗口尺寸时需同步两个窗口配置，平台配置中的数组会替换通用数组。词典资源共用，CUDA 语音资源和 NSIS 钩子只进入 Windows 构建。

## 官方 Google Drive 登录凭据

macOS 与 Windows 打包工作流会在构建时把 GitHub Actions Secrets `TAURIVIEW_GDRIVE_CLIENT_ID` 和 `TAURIVIEW_GDRIVE_CLIENT_SECRET` 透传给 Rust 编译，通过 `option_env!` 写入内置 Google OAuth Client。本地构建可在编译 Tauri 前设置同名环境变量。未设置、为空或仅含空白字符时视为未配置，编译与运行不受影响，云同步设置页会回退到「高级：自定义 OAuth Client」的 BYO 模式。凭据只应保存在 Secrets 或本机构建环境中，不要写入仓库、命令行参数或日志；完整 OAuth 配置见 [Google Drive 同步](google-drive-sync.md)。

## 自动更新签名密钥与 Release 发布

版本发布通过统一工作流 `.github/workflows/release.yml`（推送 `v*` tag 或手动触发）并行构建 macOS 与 Windows 产物，再由 `scripts/build-latest-json.mjs` 合并生成单一双端 `latest.json` 上传至 GitHub Release，避免两个平台工作流互相覆盖清单。

### 一次性生成 minisign 密钥并配置 Secrets

1. 在维护者本机生成一次更新签名密钥对（私钥仅保存在本机或 Secrets，切勿提交到仓库）：

   ```sh
   npx tauri signer generate -w ~/.tauri/tauriview-updater.key
   ```

2. 在 GitHub 仓库 `Settings → Secrets and variables → Actions` 配置以下三项 Secrets：
   - `TAURI_SIGNING_PRIVATE_KEY`：私钥文件完整内容（或 base64 编码）
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：生成密钥时设置的密码（无密码可留空）
   - `TAURIVIEW_UPDATER_PUBKEY`：对应的 `.pub` 公钥内容（构建期通过 `option_env!` 注入 Rust；也可直接写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`）

3. **未配置密钥时的优雅降级**：
   - 日常 PR、`main` 分支验证（`build-macos.yml` / `build-windows.yml`）以及本地 `npm run build:mac` / `npm run build:desktop` 无需配置任何更新签名密钥，默认不开启 `createUpdaterArtifacts`，可正常编译通过。
   - 若发版时未配置 `TAURI_SIGNING_PRIVATE_KEY`，`release.yml` 仍会正常发布 macOS `.dmg` 与 Windows NSIS `-setup.exe`，应用内「设置 → 关于我」会自动降级为 GitHub Releases API 检查版本并一键跳转下载页。
   - 配置完成后，推送与 `package.json` / `src-tauri/tauri.conf.json` / `src-tauri/Cargo.toml` 一致的 `v*` tag 即可自动产出 `.app.tar.gz` + `.sig`、`-setup.exe` + `.sig` 及合并后的 `latest.json`。更多细节见 [「关于我」与自动更新设计方案](about-and-updater.md)。

## macOS

安装 Xcode 命令行工具并确保可运行 Swift。当前配置的最低系统版本为 macOS 13，实际兼容性还取决于系统 WebKit。默认按当前 Mac 的 CPU 架构构建，Apple Silicon 生成 arm64 版本。

```sh
npm run test:mac
npm run build:mac:app
npm run build:mac -- --ci
codesign --verify --deep --strict src-tauri/target/release/bundle/macos/TauriView.app
hdiutil verify src-tauri/target/release/bundle/dmg/*.dmg
```

- `test:mac` 构建前端，检查 Mac 控件装配，并在临时 WKWebView 中打开仓库内的 Sherlock EPUB。检查双栏分页、搜索、选词高亮、正文翻页、携带分页缓存重开时的定位事件和本机语音可用性。测试需要图形会话及至少一个本地系统声音，使用独立临时 WebKit 存储。
- `build:mac:app` 只生成应用，`build:mac` 同时生成 APP 与 DMG，`--ci` 适合无人值守打包。
- 默认使用 ad hoc 本地签名。公开分发需另行配置 Developer ID 签名和公证。macOS 工作流只生成构建产物。
- 本机书库在 `~/Library/Application Support/com.tauriview.reader/books`。手工验收可通过 Finder 打开 EPUB，翻页并高亮，关闭窗口后重开原书，检查位置、批注和去重。另检查系统全屏、改变字体、中文排版、听书及切换书籍后停止朗读。

## Windows 安装包

### 推荐命令

```powershell
npm run build:desktop
```

它等价于先执行 `tauri build --bundles nsis`，再执行 `scripts/fix-installer-integrity.ps1`。

这里显式只打 NSIS，是因为默认的 MSI 构建仍会因 WiX 代码页 1252 不支持中文产品字符串而失败；MSI 失败会让后面自动修复步骤不执行。

### 为什么需要后处理

如果打包终端本身处于低完整性级别（例如某些沙箱或受限 shell），新生成的 `tauriview.exe` 和 NSIS `setup.exe` 会继承 Low 完整性标签。双击安装时，安装器以 Low 运行，无法写入 Medium 的 `%LOCALAPPDATA%\TauriView`，会在安装中途报：

```text
Error opening file for writing:
C:\Users\<用户>\AppData\Local\TauriView\tauriview.exe
```

脚本会对以下文件执行 `icacls <文件> /setintegritylevel M`：

- `src-tauri\target\release\tauriview.exe`
- `src-tauri\target\release\bundle\nsis\*.exe`

随后检查 SDDL 中不再出现 Low 标签（`;;;LW)`）。已经是 Medium 或没有显式标签的文件不会被改坏。

### 手动构建

如果已经直接运行过 `npm run tauri build -- --bundles nsis`，可以补跑：

```powershell
npm run fix:installer
```

### 说明

- 当前发布使用 NSIS；MSI 仍受 WiX 代码页 1252 对中文产品字符串的限制，脚本不处理 MSI。
- 该步骤只调整构建产物的完整性标签，不改变安装包内容或签名。
