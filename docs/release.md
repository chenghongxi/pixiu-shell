# 发布 Pixiu Shell

首个正式版本为 `1.0.0`，标签为 `v1.0.0`。GitHub Release 是发布和更新的唯一正式来源。
构建工作流只生成草稿；公开发布需要单独确认，不会在推送标签后自动执行。

## 发布矩阵

| 平台键           | Rust target                | 手动安装            | 自动更新                |
| ---------------- | -------------------------- | ------------------- | ----------------------- |
| `windows-x86_64` | `x86_64-pc-windows-msvc`   | NSIS `.exe`         | 同一个 `.exe` 和 `.sig` |
| `darwin-aarch64` | `aarch64-apple-darwin`     | `.dmg`              | `.app.tar.gz` 和 `.sig` |
| `darwin-x86_64`  | `x86_64-apple-darwin`      | `.dmg`              | `.app.tar.gz` 和 `.sig` |
| `linux-x86_64`   | `x86_64-unknown-linux-gnu` | `.AppImage`、`.deb` | `.AppImage` 和 `.sig`   |

每次正式发布必须包含全部四个目标。Windows ARM64、Linux ARM64 和便携版不在本期发布承诺内。
Linux DEB 使用手动更新，不能把 AppImage 更新包用于 DEB 安装。
Windows 的更新签名不是 Authenticode 代码签名，当前流程不消除系统的未知发布者提示。
macOS 默认使用 ad-hoc 签名，不经过 Apple 开发者签名和公证，首次启动可能需要用户手动放行。
两种 macOS 架构由 GitHub 的 macOS runner 构建，发布者无需自备 Mac 或 Apple 开发者证书。
ARM64 使用 `macos-15`，Intel 使用 `macos-15-intel`，避免跨架构链接系统依赖。
macOS 安装包静态链接 OpenSSL，并检查主程序不依赖构建机的 Homebrew 动态库。

## 一次性配置

在仓库 `Settings > Secrets and variables > Actions` 添加以下 repository secrets。
构建任务使用仓库级 secrets；仅放在 `release` environment 内的 secrets 不会传给构建任务。

| Secret                               | 内容                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `TAURI_SIGNING_PRIVATE_KEY`          | 与 `tauri.conf.json` 现有公钥配套的 Tauri 更新私钥文件内容，不是文件路径 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 更新私钥密码；无密码时可以为空                                           |

当前工作流不需要任何 `APPLE_*` Secrets。ad-hoc 应用签名与 Tauri 更新包签名用途不同：
前者不提供开发者身份认证，后者仍必须校验，以防止客户端安装未经授权或被篡改的更新。
私钥和密码不得提交到仓库。更新私钥需在密码管理器或离线介质中另外备份。
不要为了通过预检直接生成新密钥覆盖旧公钥；已有安装版本只信任原公钥。
工作流会签一个临时探测文件并验签，在构建前检查私钥是否与应用公钥匹配。

在 `Settings > Environments` 创建 `release`，按团队要求配置 required reviewers。
独立的 `Publish release` 工作流使用该 environment。未配置审批规则时，仍需手动运行工作流并勾选验收确认，但没有额外审核人关卡。

需要允许 GitHub Actions 写入仓库 Release；工作流已只为创建草稿、上传和公开发布的任务申请 `contents: write`。
PR 检查不会获得签名 secrets。Fork 不允许运行正式发布任务。

### 实际配置步骤

1. 找到与当前应用公钥配套的更新私钥，将文件完整内容填入 `TAURI_SIGNING_PRIVATE_KEY`；有密码则一并配置密码 secret。不能填写你电脑上的文件路径，GitHub runner 无法访问它。
2. 在 GitHub 仓库的 `Settings > Secrets and variables > Actions > Secrets > New repository secret`，逐项输入表格中的名称和值，点击 `Add secret`。不要建成 Variables，也不要仅配置为 environment secrets。
3. 将发布相关修改合入默认分支，按下文推送版本标签，观察 `Build release draft` 工作流执行结果。

如果找不到配套的更新私钥，应先处理密钥恢复或迁移，不能跳过验签强行发布。
不要把私钥或密码粘贴到聊天或构建日志中。
当前工作流使用 GitHub 自动提供的 token，无需额外创建 `GITHUB_TOKEN` secret。

## 准备版本

同步修改以下版本，保持一致：

- `package.json`
- `package-lock.json` 顶层和根 package 的版本
- `src-tauri/tauri.conf.json`
- `src-tauri/Cargo.toml`
- `src-tauri/Cargo.lock` 中 `pixiu-shell` package 的版本

在 `docs/releases/<版本>.md` 编写面向用户的更新说明，与版本变更一起提交。
不要为发布修改应用标识 `com.xiaobai.pixiu-shell`，以保持数据目录和凭据引用兼容。

本地检查：

```bash
npm ci
npm run lint
npm run build
npm run test:unit
npm run test:release
npm run test:rust -- --locked
npm run release:check -- --tag v1.0.0
```

发布脚本签名测试需要官方 Minisign CLI；Linux 可通过系统包安装，macOS 可通过 Homebrew 安装。
安装 Minisign 的前端检查、发布预检和汇总任务使用 Ubuntu 24.04；Ubuntu 22.04 软件源不提供该包。
Linux 原生测试和安装包构建仍使用 Ubuntu 22.04，不随校验工具的运行环境升级。
Windows 安装包在 PowerShell 中使用 Visual Studio 工具链构建，避免 Git Bash 的同名 `link.exe` 抢先解析。
Linux 原生测试会在独立 D-Bus 会话中启动临时 GNOME Keyring，并先验证凭据读写和删除；
不依赖 runner 的桌面登录会话，不跳过凭据相关测试，测试后清理临时存储。
Windows 可以安装 Minisign，或者将环境变量 `MINISIGN` 设置为可信的 `minisign.exe` 绝对路径。
本地缺少该工具时只跳过真实签名集成测试；CI 必须安装该工具，不能跳过这项测试。

## 构建草稿

版本提交通过审核并合入后，从已提交、工作区干净的代码创建标签。
以下是发布者手动执行的操作，不是开发脚本自动执行的操作：

```bash
git tag -a v1.0.0 -m "Pixiu Shell v1.0.0"
git push origin refs/tags/v1.0.0
```

`Build release draft` 工作流执行：

1. 校验标签、版本、锁文件、更新说明和签名配置，创建或复用草稿 Release。
2. 固定标签提交，针对该提交运行前端检查、发布脚本测试及三平台 Rust 测试。
3. 并行构建 Windows x64、macOS ARM64、macOS Intel、Linux x64。
4. macOS 使用 ad-hoc 签名，校验应用标识、版本和架构，生成 DMG 及使用 Tauri 私钥签名的更新归档；不执行 Apple 公证。
5. 各平台暂存产物，记录明确的平台、Rust target、文件大小和 SHA256。
6. 集中汇总 `latest.json` 和 `SHA256SUMS`，检查完整矩阵，用应用内公钥验证四份更新签名及其绑定的版本。
7. 上传到草稿，重新下载已上传附件，再检查一次完整性和签名。

应用源码始终固定到标签提交。macOS 打包脚本单独检出自当前工作流的固定提交，
通过 `PIXIU_RELEASE_ROOT` 指向标签源码，不覆盖标签内文件；构建摘要记录两者的提交 SHA。
这样可修复发布工具而不移动版本标签，也不会把默认分支的应用代码混入安装包。

产物都使用 `pixiu-shell_<版本>_<平台键>` 命名，避免 macOS 两种架构的更新归档互相覆盖。
最终应有 13 个附件：7 个安装或更新产物、4 个 `.sig`、`latest.json` 和 `SHA256SUMS`。
缺失、重复、额外文件、版本不符、SHA256 不符或签名不通过时均停止，不公开版本。

首次发布前，Actions 列表可能需要先合入默认分支才能看到手动工作流。
重新构建尚未公开的版本，可运行 `Build release draft`，输入现有标签。
修复源代码后应使用新的版本和标签，不要移动已用于发布验收的标签。

GitHub 页面操作：`Actions > Build release draft > Run workflow`，选择已合入发布工作流的默认分支，
在 `tag` 输入已推送的 `v1.0.0`，再点击 `Run workflow`。推送标签已自动触发时无需重复点击。
成功后在仓库 `Releases` 检查标记为 `Draft` 的 `Pixiu Shell v1.0.0`，应包含上述 13 个附件。
如果界面没有 `Run workflow`，先确认工作流已经在默认分支、Actions 已启用，且当前账户具有仓库写权限。
此时不要点击 Release 页面的公开发布按钮；完成验收后再使用独立的 `Publish release` 工作流。

## 验收与公开发布

草稿附件只对具有仓库权限的人可见。可以用已登录的 GitHub CLI 下载：

```bash
gh release download v1.0.0 --repo chenghongxi/pixiu-shell --dir release
npm run release:verify -- --tag v1.0.0 --dir release
```

下载和验证时使用标签对应的源码。输出目录应为空；脚本不会清空已有文件。

公开前在四个目标环境检查：

- 全新安装后可以启动、退出和再次打开，版本显示为 `1.0.0`。
- macOS 两种架构都能从 DMG 安装，按下文手动放行后可启动；不能把预期的未公证提示误认为通过了 Gatekeeper 认证。
- SSH 连接、终端重连、文件上传下载和在线编辑正常。
- 在备份及隔离测试数据后，从已有 `0.9.x` 覆盖安装，检查主机、分组、设置及凭据引用保留。
- AppImage 在支持的 Linux 环境正常启动，DEB 能安装并运行。
- 更新包验签通过，篡改后的文件和错误密钥均被拒绝。

草稿不会出现在正式更新端点，不能通过正式版的“检查更新”下载草稿。
公开前的自动更新预演需要独立 HTTPS 测试源与测试构建，同时对齐展示检查源和安装源；不要为了测试提前公开正式版。
首发公开后，再用保留的旧版本验证正式更新端点、下载进度、安装重启及数据保留。
使用 DEB 安装的 Linux 用户应验证手动覆盖安装，不把 AppImage 自动更新作为 DEB 的验收项。
GitHub runner 构建成功不等于真实安装验收通过；发布者没有 Mac 时，需要请对应架构的 Mac 用户协助检查。

全部验收通过后，手动运行 `Publish release`，输入 `v1.0.0`，勾选验收确认；如配置了 environment 审批，还需审核人批准。
该任务重新下载草稿并校验标题、更新说明、完整矩阵、SHA256 和更新签名，之后才将草稿公开并设为 latest。
公开发布任务串行执行，且拒绝重复发布或将 latest 指回已有的旧版本。
因为更新入口是 `releases/latest/download/latest.json`，所有附件必须先在草稿阶段齐全，不能先公开再补清单。

## macOS 首次安装

1. 从本仓库的 Release 下载对应架构的 DMG，将应用拖入“应用程序”，推出 DMG，再从“应用程序”启动。
2. 如果 macOS 因无法验证开发者而阻止启动，先关闭提示，打开“系统设置 > 隐私与安全性”。
3. 找到刚被阻止的 Pixiu Shell，点击“仍要打开”，按系统要求认证并确认打开。

仅对确认来自本仓库、校验无误的安装包执行上述操作，不要关闭系统整体的 Gatekeeper 防护。
受组织策略管理的设备可能不允许手动放行，应联系设备管理员。
恶意软件告警或包损坏不属于普通的未公证提示，应停止安装并检查下载和校验结果，不要绕过。

## 本地分平台打包

非 macOS 平台先设置 `TAURI_SIGNING_PRIVATE_KEY` 和相应密码，再运行 Tauri 构建。
下面以 Windows x64 为例：

```bash
npm run tauri -- build --target x86_64-pc-windows-msvc --bundles nsis -- --locked
npm run release:assets -- --platform windows-x86_64 --bundle src-tauri/target/x86_64-pc-windows-msvc/release/bundle --output release-artifacts/windows-x86_64
```

`--locked` 属于 Cargo 参数，必须放在 Tauri 参数分隔符 `--` 之后。

macOS 命令需要在 Mac 上执行；没有本机 Mac 时直接使用 GitHub 工作流。
设置更新签名密钥后，默认使用 ad-hoc 签名，无需证书或公证凭据：

```bash
npm run release:macos -- --target aarch64-apple-darwin
npm run release:assets -- --platform darwin-aarch64 --bundle src-tauri/target/aarch64-apple-darwin/release/bundle --output release-artifacts/darwin-aarch64
```

Intel Mac 使用 `x86_64-apple-darwin` 和 `darwin-x86_64`。
省略 `--target` 时采用 Rust host target，产物同样放在 `src-tauri/target/<target>/release/bundle`。
命令会生成用于手动安装的 DMG，以及 `.app.tar.gz` 更新包和 `.sig`，需按上文手动放行。
不要修改生成后的 `.app`；需要变更时从新的干净构建开始。

### 可选的 Developer ID 签名与公证

脚本保留了正式签名路径，但当前 GitHub 工作流固定使用 ad-hoc 签名，仅新增 Apple Secrets 不会启用公证。
将来取得证书后，先在 Mac 的钥匙串中安装包含私钥的 Developer ID Application 证书，
并用 `xcrun notarytool store-credentials` 配好公证 profile。
设置 `APPLE_SIGNING_IDENTITY` 为完整签名身份、`APPLE_SIGNING_TEAM_ID` 为证书团队，
以及 `APPLE_NOTARY_PROFILE` 和 Tauri 更新签名密钥后：

```bash
npm run release:macos -- --target aarch64-apple-darwin
npm run release:macos -- --notarize --target aarch64-apple-darwin
```

使用 Developer ID 身份时，首条命令仅生成签名候选包，不可直接分发；
第二条完成公证、装订和最终归档，再执行对应的 `release:assets`。
ad-hoc 签名不支持 `--notarize`，脚本会明确拒绝，而不是静默降级。

将各平台暂存目录集中到 `release-artifacts/<平台键>/` 后：

```bash
npm run release:manifest -- --tag v1.0.0
npm run release:verify -- --tag v1.0.0
```

汇总结果在 `release/`。以上命令只操作本地文件，不创建标签、不上传，也不公开发布。

## 失败恢复

- 构建、签名、公证或校验失败：草稿保留，正式更新入口不变。修复配置后重跑失败任务或完整工作流。
- 仅工作流运行环境或独立 macOS 打包脚本需要修复、标签内应用源码及本地构建动作无需修改时：将修复合入默认分支，从该分支手动运行 `Build release draft` 并输入原标签；应用仍构建和验证原标签提交，打包工具取自当前工作流提交，不移动标签。
- 暂存目录出现多份旧包：换用干净构建目录，不要让脚本随意选取第一份产物。
- 草稿有历史遗留附件：先核对并移除非本版本文件，再重新上传；公开前必须只剩约定的 13 个附件。
- 公开发布失败：确认仍为草稿后重跑 `Publish release`，不必重新构建。
- 已公开版本有问题：发布新的补丁版本，不覆盖附件、不移动标签，也不让已安装客户端自动降级。
- 更新私钥遗失：停止发布并处理密钥迁移；更换仓库 secret 不会让旧客户端自动信任新公钥。
