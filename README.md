# Pixiu Shell

面向服务器远程管理的跨平台 SSH 客户端，集成终端、主机监控、文件管理、AI 助手与网络抓包。

[![Release][release-image]][release-url]
[![Platform][platform-image]][platform-url]
[![License][license-image]][license-url]
[![Tauri][tauri-image]][tauri-url]

## 高级特性

- 主机管理：支持分组、搜索、批量导入（Excel / YAML）、按分组折叠、连通性检测，主机信息与凭据分离存储
- 本机终端：无需 SSH，直接打开本机 Shell，与远程会话共用同一套终端能力
- 多标签终端：同一窗口并行多个 SSH 会话，支持左右 / 上下分屏，分屏比例可拖拽调整
- 命令补全：输入时按历史记录与常用片段给出候选，`Tab` / `→` 补全、`↑` `↓` 切换、`Shift+Enter` 直接执行、`Esc` 关闭
- 终端搜索：会话内搜索与命中高亮，可在多个结果之间前后跳转
- 断线重连：连接中断时保留滚动缓冲与断开原因，一键重新连接并恢复交互
- 主机监控：CPU / 内存 / 磁盘 / 磁盘 IO / TCP 连接 / 网络速率的实时曲线，附进程 Top 200（可搜索、可排序）
- 文件管理：交互式上传下载、目录创建、重命名、权限修改，多文件传输排队、进度实时可见
- 在线编辑：远程文本文件直接在应用内编辑，保存前比对远端基线并原子替换，避免覆盖他人改动
- 主机 AI：独立问答、终端问答、自动排查三种模式，可携带选区或最近输出作为上下文，会话历史本地留存、保留期限可配
- 网络抓包：基于远端 tcpdump 的实时抓包，支持网卡选择、BPF 表达式、包数 / 超时 / 截断控制，结果可导出 pcap
- 批量命令：一次向多个已打开的终端下发同一条命令（全部或指定窗口），逐个回显执行结果
- SSH 密钥管理：内置密钥对生成、公私钥定位与公钥查看
- 外观与安全：多套终端配色（深 / 浅双面，跟随界面自动切换）、窗口透明度、空闲自动锁屏，界面风格与 Pixiu 控制台保持一致
- 凭据安全：密码与 Token 写入系统钥匙串（Windows 凭据管理器 / macOS Keychain），不落明文
- 纯本地运行：主机清单与偏好存本机 SQLite，不上传任何业务数据

## 功能展示

<table>
  <tr>
    <th width="50%">主机管理</th>
    <th width="50%">主机监控</th>
  </tr>
  <tr>
    <td width="50%"><img src="./docs/images/hosts.png" width="100%" alt="主机管理"></td>
    <td width="50%"><img src="./docs/images/monitor.png" width="100%" alt="主机监控"></td>
  </tr>
  <tr>
    <th width="50%">文件管理</th>
    <th width="50%">主机 AI</th>
  </tr>
  <tr>
    <td width="50%"><img src="./docs/images/files.png" width="100%" alt="文件管理"></td>
    <td width="50%"><img src="./docs/images/ai.png" width="100%" alt="主机 AI"></td>
  </tr>
  <tr>
    <th width="50%">网络抓包</th>
    <th width="50%">终端与命令补全</th>
  </tr>
  <tr>
    <td width="50%"><img src="./docs/images/capture.png" width="100%" alt="网络抓包"></td>
    <td width="50%"><img src="./docs/images/terminal.png" width="100%" alt="终端与命令补全"></td>
  </tr>
  <tr>
    <th width="50%">会话分屏</th>
    <th width="50%">批量命令</th>
  </tr>
  <tr>
    <td width="50%"><img src="./docs/images/split.png" width="100%" alt="会话分屏"></td>
    <td width="50%"><img src="./docs/images/batch.png" width="100%" alt="批量命令"></td>
  </tr>
</table>

## 快速开始

### 环境要求

- Node.js 20.19+ / 22.13+ / 24+
- Rust stable（使用 `Cargo.lock` 锁定依赖，CI 同样使用 stable 工具链）
- 对应平台的系统依赖

| 平台 | 依赖 |
|---|---|
| Windows | Visual Studio Build Tools（C++ 工作负载）+ WebView2 Runtime |
| macOS | Xcode Command Line Tools |
| Linux | `webkit2gtk-4.1`、`libappindicator3`、`librsvg2-dev` 等 Tauri 系统依赖 |

### 本地开发

```bash
npm install
npm run tauri dev
```

### 构建安装包

```bash
npm run tauri build
```

产物位于 `src-tauri/target/release/bundle`，包含 Windows（NSIS / MSI）、macOS（dmg / app）、Linux（deb / AppImage）对应格式。

### 校验与测试

```bash
npm run lint        # oxlint
npm run build       # tsc + vite build
npm run test:rust   # Rust 单元测试
npm run test:unit   # 纯逻辑、IPC 契约与架构约束
npm run test:release # 发布产物、清单及签名校验
npm run release:check # 版本、锁文件与更新配置检查
```

## 项目结构

```
pixiu-shell/
├── src/                    # React 19 前端
│   ├── components/         # 终端、监控、文件、AI、抓包等界面组件
│   └── lib/                # Tauri 命令封装与本地状态
├── src-tauri/              # Rust 后端
│   └── src/
│       ├── app/            # 启动装配、跨功能编排、生命周期
│       ├── ipc/            # 命令注册、控制器、桌面适配
│       ├── features/       # 按功能划分的模型、服务、repository
│       ├── storage/        # SQLite 连接与 schema 迁移
│       └── infra/          # SSH/SFTP、凭据、事件与平台适配
└── scripts/                # 发布脚本
```

## 数据与隐私

- 主机连接密码、AI 网关 Key、代理凭据统一存放于系统钥匙串，数据库中只保留引用
- 主机清单、会话历史、界面偏好存放于本机 SQLite（应用数据目录）
- 应用不上传主机信息、命令输出或文件内容；AI 问答只请求用户自行配置的网关地址
- 抓包依赖远端主机已安装 `tcpdump`，非 root 用户需配置 `sudo -n` 免密

## 沟通交流

- 搜索微信号 `shouji132076317499`，备注（pixiu），验证通过会加入群聊

## 许可证

本项目基于 [Apache License 2.0](./LICENSE) 发布。

Copyright 2026 chenghongxi

[release-image]: https://img.shields.io/github/v/release/chenghongxi/pixiu-shell?style=flat-square
[release-url]: https://github.com/chenghongxi/pixiu-shell/releases
[platform-image]: https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-4EB1BA.svg
[platform-url]: https://github.com/chenghongxi/pixiu-shell
[license-image]: https://img.shields.io/badge/license-Apache%202-4EB1BA.svg
[license-url]: https://www.apache.org/licenses/LICENSE-2.0.html
[tauri-image]: https://img.shields.io/badge/Tauri-2-24C8DB.svg
[tauri-url]: https://tauri.app
