<div align="center">

# Memory Cloud — 客户端连接器、CLI 与纯云端 MCP 服务
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-domiai2026-memory-cloud-661ba129/badge.svg)](https://www.tensorblock.co/mcp/servers/github-domiai2026-memory-cloud-661ba129)


**所有 AI，共享你的云端记忆。**

[English](README.md) · [简体中文](README.zh.md) · [官方网站](https://www.memcloud.app) · [本地数据与安全白皮书](docs/SECURITY_WHITEPAPER.zh.md)

</div>

---

Memory Cloud 为你的 AI 编程与办公工具提供统一的云端进化记忆层，覆盖三大核心场景：

1. **多台电脑接力** — 在公司电脑定下项目规范，回到家打开 Mac 自动带入，无需重新交代。
2. **多个 AI 工具互通** — 在 Codex 或 Claude Code 约定的接口规范，切到 Cursor、Antigravity 或 OpenCode 继续开发时自动生效。
3. **单 AI 跨会话与项目记忆** — 将过往会话中的排障避坑经验与偏好习惯沉淀下来，在新会话和新项目中自动唤醒。

本公开仓库（`DomiAi2026/memory-cloud`）对外透明公开**客户端薄层源码**、**一键安装脚本模板**、**可独立编译运行的纯云端 stdio MCP 服务**、**`memcloud` 命令行工具**、**11 款主流 AI 工具接入与敏感目录排除源码**、**Antigravity / Hermes 官方插件**及**中英文安全白皮书**。

---

## 快速上手：两条路径

### 路径一：完整跨 AI 自动同步（主力推荐）

一键安装 Memory Cloud 本地连接器，自动校验安装包 SHA-256 哈希、通过浏览器完成设备授权，并自动接入本机已检测到的全部 AI 客户端：

**macOS / Linux：**

```sh
curl -fsSL https://www.memcloud.app/install.sh | sh
```

**Windows (PowerShell)：**

```powershell
irm https://www.memcloud.app/install.ps1 | iex
```

> **关于本仓库内安装脚本模板的提示**：
> 仓库中的 [`scripts/install.sh`](scripts/install.sh) 与 [`scripts/install.ps1`](scripts/install.ps1) 是供安全审计的原始脚本模板，内部保留 `__MEMCLOUD_MANIFEST_URL__` 与 `__MEMCLOUD_CLOUD_URL__` 占位符（由官网服务端在分发时动态注入）。如需直接执行仓库内的原始脚本文件，请显式传入 `--manifest-url` 与 `--cloud-url`（Windows 为 `-ManifestUrl` 与 `-CloudUrl`）。

---

### 路径二：纯云端 MCP 轻量运行（源码构建 / Docker）

如果你只需要连接云端读写记忆（`MemoryCloud_recall` 与 `MemoryCloud_write`），或希望完全从公开源码自行编译运行：

#### 从源码构建（需要 `Node.js >= 24`、`pnpm 11`）

```sh
git clone https://github.com/DomiAi2026/memory-cloud.git
cd memory-cloud/memhub
pnpm install --frozen-lockfile
pnpm build:mcp
```

启动纯云端 stdio MCP 服务（默认连接 `https://www.memcloud.app`）：

```sh
# 方式 A：自动复用本机 `memcloud login` 已登录的凭证（~/.memcloud-data/cloud-credential.json 或系统钥匙串）
node packages/host-bridge/dist/mcp.cjs

# 方式 B：通过环境变量显式传入设备凭证（无磁盘写入）
MEMCLOUD_DEVICE_TOKEN="your-device-token" node packages/host-bridge/dist/mcp.cjs
```

#### 使用 Docker 构建运行

```sh
docker build -t memory-cloud-mcp .
docker run -i --rm \
  -e MEMCLOUD_DEVICE_TOKEN="your-device-token" \
  memory-cloud-mcp
```

纯云端 MCP 支持的环境变量：

| 变量名 | 说明 | 默认值 |
|---|---|---|
| `MEMCLOUD_DEVICE_TOKEN` | 显式传入设备凭证（纯内存态，适合容器与 CI） | 读取本机 `cloud-credential.json` 或系统钥匙串 |
| `MEMCLOUD_CLOUD_URL` | 云端服务源地址（非本机回环地址强制要求 HTTPS） | `https://www.memcloud.app` |
| `ONE_MEMORY_HOST_ID` | 可选客户端来源标识（如 `cursor`、`claude-code`） | — |
| `MEMCLOUD_TIMEOUT_MS` | 云端请求超时时间（毫秒） | `30000` |

> **无凭证握手说明**：在未登录状态下，`initialize` 与 `tools/list` 握手均正常返回成功，且稳定列出 `MemoryCloud_recall` 与 `MemoryCloud_write` 两个工具；仅在实际调用记忆读写工具时返回明确的登录引导提示，绝不崩溃。

各主流客户端的 MCP 接入配置示例见 [docs/mcp-clients.md](docs/mcp-clients.md)。

---

## 支持的 AI 客户端（11 款）

| 客户端 | 接入方式 | 官方插件 / 源码目录 |
|---|---|---|
| **Claude Code** | Stdio MCP + Skill + `UserPromptSubmit` / `Stop` / `SubagentStop` Hook | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **Cursor** | Stdio MCP + Skill + `beforeSubmitPrompt` / `afterAgentResponse` Hook | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **Codex** | TOML MCP + Skill + `SessionStart` / `UserPromptSubmit` / `Stop` Hook | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **Google Antigravity** | 首轮直连 MCP（`eager: true`）+ `SessionStart`/`PreInvocation` 去重自动召回 + `Stop` 同步 | [`plugins/antigravity`](plugins/antigravity/README.md)（支持直接 `agy plugin install https://github.com/DomiAi2026/memory-cloud/tree/main/plugins/antigravity`） |
| **Hermes** | 原生只读 Python `MemoryProvider` 预取 + MCP + Skill | [`plugins/hermes`](plugins/hermes/README.md) |
| **OpenCode** | 本地 MCP + JS 实时捕获插件 | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **Qwen Code** | JSON MCP + Skill | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **DeepSeek Harness** | 按 Profile 注入 Cordis YAML 受管块 | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **WorkBuddy** | 原生 `.codebuddy-plugin` 市场与缓存插件包 | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **Pi** | 可吊销 CLI 召回 Skill + JS 捕获扩展 | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **Noomy** | 原生 stdio MCP 文档（`~/.agents/servers/memory-cloud.json`）+ Skill（`--host n-code`） | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |

---

## 坦诚声明：开源边界、数据安全与演进路线

我们公开本仓库是为了让每一位开发者在执行安装前都能清晰核查本地组件的行为边界。以下是**一期（当前版本）**的如实说明：

1. **本仓库 100% 源码公开可审计的范围**：
   - 一键安装脚本模板：`scripts/install.sh`、`scripts/install.ps1`
   - 纯云端 MCP 服务源码：`memhub/packages/host-bridge/src/mcp*.ts`
   - 客户端命令行工具（`memcloud`）与设备授权源码：`memhub/apps/cli/`
   - 本地运行时控制与敏感目录排除机制：`memhub/packages/runtime-control/`、`memhub/packages/host-bridge/src/path-exclusions.ts`
   - Antigravity 与 Hermes 独立官方插件：`plugins/antigravity/`、`plugins/hermes/`
2. **关于完整一键安装包内的后台采集引擎（一期现状）**：
   - 通过官网 `install.sh` / `install.ps1` 下载的完整连接器安装包中，目前仍包含预编译的后台本地会话采集引擎，用于持续发现并同步你显式授权的 AI 会话。
   - 它会读取哪些精确目录、敏感目录排除规则如何本地阻断、凭证如何隔离保存，以及零后台无感采集承诺，均在[《本地数据读取与安全白皮书》](docs/SECURITY_WHITEPAPER.zh.md)中逐项写明。
3. **关于安装包完整性校验**：
   - 当前一键安装脚本通过 **SHA-256 哈希校验** 与多源容灾机制确保下载文件未被篡改（目前尚未启用跨平台 OS 代码签名与公证，后续完善后将如实更新）。
4. **二期全开源演进路线**：
   - 后续二期规划将把后台本地会话采集守护进程彻底剥离拆分，使安装包大幅瘦身，并在同一公开仓库实现**本地客户端代码 100% 开源**。
5. **开源协议适用范围**：
   - 本仓库的 [Apache-2.0 协议](LICENSE)仅适用于本公开仓库分发的客户端、CLI、MCP 服务及插件源码，**不涵盖**闭源托管的云端服务端（`https://www.memcloud.app`）。

---

## 安全与支持

- **安全白皮书**：[中文版](docs/SECURITY_WHITEPAPER.zh.md) · [English](docs/SECURITY_WHITEPAPER.md)
- **安全漏洞上报**：请勿在公开 Issue 中披露漏洞或凭证，请通过 [GitHub Security Advisories](https://github.com/DomiAi2026/memory-cloud/security/advisories/new) 或发送邮件至 `support@memcloud.app` 私密上报（详见 [SECURITY.md](SECURITY.md)）。
- **功能建议与问题反馈**：[GitHub Issues](https://github.com/DomiAi2026/memory-cloud/issues)
