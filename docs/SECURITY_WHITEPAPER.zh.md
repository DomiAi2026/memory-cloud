# Memory Cloud 本地数据读取与安全白皮书

[English](SECURITY_WHITEPAPER.md) · [简体中文](SECURITY_WHITEPAPER.zh.md)

本文档如实说明 Memory Cloud 本地连接器在你的电脑上读取哪些目录、如何在本地排除涉密项目目录、如何隔离保存登录凭证，以及一期公开仓库的开源边界。

---

## 1. 一期开源边界与二期全开源路线

### 本仓库 100% 开源可审计的客户端范围
- **一键安装脚本模板**：`scripts/install.sh`、`scripts/install.ps1`
- **纯云端 MCP 服务**：`memhub/packages/host-bridge/src/mcp*.ts`（通过 stdio JSON-RPC 暴露 `MemoryCloud_recall` 与 `MemoryCloud_write`）
- **CLI 与设备授权客户端**：`memhub/apps/cli/`（`memcloud login`、`whoami`、`logout`、`connect`、`sync exclude`、`status`、`doctor`、`uninstall`、`delete-data`）
- **客户端接线与敏感目录排除逻辑**：`memhub/packages/host-bridge/`、`memhub/packages/runtime-control/`
- **独立官方插件**：`plugins/antigravity/`、`plugins/hermes/`

### 完整一键安装包内的后台采集引擎（一期现状）
- 通过官网 `https://www.memcloud.app/install.sh` 或 `install.ps1` 安装的完整连接器包，当前仍包含预编译的后台本地会话采集引擎，用于在你显式授权后增量扫描并同步各 AI 客户端的会话记录。
- **二期演进路线**：二期将把后台本地会话采集守护进程剥离重构，大幅缩减安装包体积，并在同一公开仓库实现**本地客户端代码 100% 开源**。

### 开源协议边界
- 根目录 `LICENSE` 中的 Apache-2.0 协议仅适用于 `DomiAi2026/memory-cloud` 公开仓库分发的客户端、CLI、MCP 服务与插件源码，**不涵盖**闭源托管的云端服务（`https://www.memcloud.app`）。

---

## 2. 零后台无感采集承诺

Memory Cloud 与 `memcloud` 连接器**仅读取**你显式授权接入的 AI 客户端会话日志，绝不采集也绝不申请以下系统权限：

- 屏幕截图、录屏或显存画面
- 操作系统辅助功能窗口树（`AXTree` / `AXUIElement`）或活动窗口监控
- 针对图像或屏幕内容的 OCR 文字识别抓取
- 全局键盘击键或鼠标输入监听
- 系统剪贴板内容读取
- 后台麦克风或环境音频录制

上游私有主仓每次发版均强制运行自动化安全门禁，扫描源码、依赖清单与系统权限声明，阻断任何未授权采集 API。

---

## 3. 各 AI 客户端读取的精确本地目录

仅当你显式连接并开启某个客户端的同步开关时，连接器才会按白名单读取对应会话路径：

| AI 客户端 | 白名单读取的本地会话目录 | 权限与安全说明 |
|---|---|---|
| **Claude Code** | `~/.claude/projects`（或 `$CLAUDE_CONFIG_DIR/projects`） | Hook 仅做触发与捕获通知，不读取 `~/.claude` 下其他无关凭据。 |
| **Cursor** | Cursor 本地会话存储（`~/.cursor` 或系统应用数据目录） | 绝不将明文 Token 写入 `~/.cursor/mcp.json`。 |
| **Codex** | `~/.codex/sessions`（或 `$CODEX_HOME/sessions`） | 绝不绕过或篡改 Codex 原生 Hook 信任状态。 |
| **Google Antigravity** | `~/.gemini/antigravity` + `~/.gemini/antigravity-cli` | **最小权限红线**：绝不请求授权 `~/.gemini` 顶层目录，绝不读取 `~/.gemini/oauth_creds.json`、`google_accounts.json`、`sandbox/` 或修改 `~/.gemini/config/config.json`；默认过滤子代理/Swarm 轨迹（需追踪时设 `ONE_MEMORY_IMPORT_SUBAGENT_TRACE=1`）。 |
| **Hermes** | `~/.hermes`（`state.db` 与会话文件，或 `$HERMES_HOME`） | `hy_memory` Provider 严格只读并剥离 `<memhub_memory_context>` 标签防止记忆套娃。 |
| **OpenCode** | `~/.local/share/opencode`（或 `$OPENCODE_DATA_DIR` / `$XDG_DATA_HOME/opencode`） | 本地数据库 + 轻量 JS 捕获插件。 |
| **Qwen Code** | `~/.qwen/projects`（或 `$QWEN_HOME/projects`） | 保留 `~/.qwen/settings.json` 中已有配置与其他 MCP。 |
| **DeepSeek Harness** | `~/.dsh/sessions`（或 `$DSH_HOME/sessions`） | 在 `cordis.patch.yml` 中使用哨兵块按 Profile 定向注入。 |
| **WorkBuddy** | `~/.workbuddy/projects`（或 `$WORKBUDDY_CONFIG_DIR/projects`） | 原生 `.codebuddy-plugin` 原子写入。 |
| **Pi** | `~/.pi/agent/sessions`（或 `$PI_CODING_AGENT_DIR/sessions`） | 基于可吊销 CLI 通道召回，无需 MCP。 |
| **Noomy** | `~/.noomy/sessions`（兼容旧 `~/.n-code/sessions` 或 `$NOOMY_DATA_DIR`） | 排除 Noomy 内置 `agent_memories`、压缩摘要与思考过程块。 |

### 历史会话同步边界
- 非交互/自动化执行绝不静默上传历史对话；需通过 `--no-sync-history`、`--sync-history` 或 `--full-history` 显式指定（或在交互终端现场选择）。
- 关闭某客户端同步开关会立即停止新对话写入，同时保留既有云端记忆的召回能力。

---

## 4. 本地排除涉密项目目录

你可以通过两种完全在本地生效的机制（源码见 [`memhub/packages/host-bridge/src/path-exclusions.ts`](../memhub/packages/host-bridge/src/path-exclusions.ts)）阻止涉密目录被扫描或上传：

1. **全局排除清单（`~/.memcloud-data/sync-excludes.json`）**：
   ```sh
   memcloud sync exclude /path/to/confidential-repo
   memcloud sync excludes
   memcloud sync unexclude /path/to/confidential-repo
   ```
   - 同时比对逻辑路径与 `realpath` 解析后的真实路径，覆盖该目录及其全部子目录。
2. **目录级标记文件（`.memcloudignore`）**：
   - 在任意涉密项目或父级目录下放置一个空的 `.memcloudignore` 文件即可生效。
   - 连接器在判断工作区路径时向上逐级检查是否存在该标记文件（最多 32 层，遇到 `$HOME` 或文件系统根目录即停），仅检查文件是否存在（`existsSync`），绝不读取文件正文。
3. **强制生效点**：
   - 本地会话同步会在入队与上传前直接跳过被排除的工作区；
   - 纯云端 MCP（`CloudMcpSession`）与 CLI/Hook 召回在命中排除规则时会自动清空 `current_project` 字段，不向云端发送涉密项目名称。

---

## 5. 凭证安全存放与传输防护

### 本地凭证隔离
设备凭证**绝不写入**任何第三方 AI 客户端的配置文件（如 `~/.claude.json`、`~/.cursor/mcp.json`、`~/.codex/config.toml`）。凭证严格与服务端 origin 绑定，支持三种存储后端：

| 后端 | 存储位置与权限保护 | 适用场景 |
|---|---|---|
| `file`（默认） | `~/.memcloud-data/cloud-credential.json`（POSIX 为 `0700` 目录内 `0600` 文件；Windows 为当前用户 SID 与 `SYSTEM` 专属 NTFS DACL；兼容已有 `~/.one-memory`） | 单人开发机与个人电脑 |
| `keychain` / `secret-service` / `auto` | macOS Keychain（`memcloud:<origin>`）或 Linux `libsecret`（`auto` 在无头主机及 Windows 上回退至用户隔离私有文件） | 多人共享的 macOS/Linux 主机 |
| `MEMCLOUD_DEVICE_TOKEN` | 仅进程环境变量（零磁盘写入） | Docker 容器、CI 流水线与临时沙箱 |

### 传输安全与下载完整性校验
- **非回环主机强制 HTTPS**：纯云端 MCP（`cloud-target.ts` 中的 `normalizeCloudBaseUrl`）对非 `localhost`/`127.0.0.1`/`::1` 地址拒绝明文 `http://`，防止设备凭证被诱导发往明文站点。
- **拒绝 HTTP 重定向**：所有携带 Bearer Token 的请求强制设置 `redirect: "error"`，避免凭证随跳转泄露至第三方域名。
- **唯一云端发送目标**：所有云端同步与召回请求仅发往用户明确授权的云端地址（默认 `https://www.memcloud.app`）。
- **安装包校验边界**：`install.sh` 与 `install.ps1` 通过 **SHA-256 校验和** 与主备镜像源保障下载完整性；当前一期尚未启用跨平台 OS 代码签名与公证，我们如实披露而不夸大。

---

## 6. 坦诚非 E2EE / 非 DLP 边界与用户数据权利

- **非端到端加密（Non-E2EE）**：由于云端需要调用大模型提炼记忆并构建语义检索索引，已授权会话与记忆在云端以服务端可计算形态处理与存储。
- **不做自动密钥脱敏（Non-DLP）**：请**勿**在已接入同步的 AI 会话中粘贴 `.env` 密钥、SSH 私钥、数据库密码等高敏凭据。
- **用户控制权**：你可随时在控制台检索、编辑或删除单条记忆，按来源清空会话，一键吊销丢失设备的 Token，或自助注销账号触发云端记忆与存储密钥的彻底物理擦除。

如发现安全漏洞，请勿在公开 Issue 披露，请发送邮件至 **`support@memcloud.app`** 或通过 [GitHub Security Advisories](https://github.com/DomiAi2026/memory-cloud/security/advisories/new) 私密报告。
