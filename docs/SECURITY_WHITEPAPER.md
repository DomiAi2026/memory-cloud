# Memory Cloud Local Data Access & Security Whitepaper

[English](SECURITY_WHITEPAPER.md) · [简体中文](SECURITY_WHITEPAPER.zh.md)

This document details what Memory Cloud's local connector reads on your workstation, how confidential directories are excluded before leaving the machine, how credentials are stored, and where the Phase 1 open-source boundary lies.

---

## 1. Phase 1 Open-Source Boundary & Phase 2 Roadmap

### Auditable Open-Source Thin Client (in this repository)
- **Installer Templates**: `scripts/install.sh`, `scripts/install.ps1`
- **Pure-Cloud MCP Server**: `memhub/packages/host-bridge/src/mcp*.ts` (stdio JSON-RPC exposing `MemoryCloud_recall` and `MemoryCloud_write`)
- **CLI & Device Auth**: `memhub/apps/cli/` (`memcloud login`, `whoami`, `logout`, `connect`, `exclude`, `status`, `doctor`, `uninstall`, `delete-data`)
- **Host Wiring & Path Exclusion Logic**: `memhub/packages/host-bridge/` & `memhub/packages/runtime-control/`
- **Standalone Plugins**: `plugins/antigravity/` & `plugins/hermes/`

### Prebuilt Background Sync Engine in the Full One-Line Installer (Phase 1)
- The full bundle installed via `https://www.memcloud.app/install.sh` or `install.ps1` currently includes a precompiled local background session-sync engine that handles incremental transcript watching and upload batching for connected agents.
- **Phase 2 Roadmap**: Decouple and rewrite the local session sync daemon as a slim, 100% open-source local client in this same repository, significantly shrinking the installer footprint.

### License Scope
- The Apache-2.0 license in `LICENSE` applies exclusively to the client code published in `DomiAi2026/memory-cloud`. The hosted cloud service (`https://www.memcloud.app`) remains proprietary.

---

## 2. Zero Background Collection Commitment

Memory Cloud and the `memcloud` connector read **only** conversation logs from AI coding/workspace tools you explicitly authorize. We never capture or request OS permissions for:

- Screenshots, screen recordings, or display buffers
- OS Accessibility trees (`AXTree` / `AXUIElement`) or active-window tracking
- Optical Character Recognition (OCR) over images or screens
- Global keyboard or mouse input hooks
- System clipboard contents
- Background microphone or ambient audio streams

Automated release gates in the upstream repository verify source trees, dependency manifests, and OS permission descriptors before every release.

---

## 3. Exact Local Directories Accessed by Client

Memory Cloud accesses only specific allowlisted session paths when you explicitly connect and enable sync for a client:

| Client | Authorized Local Session Source | Notes |
|---|---|---|
| **Claude Code** | `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`) | Hooks only notify/trigger; unrelated `~/.claude` secrets are ignored. |
| **Cursor** | Cursor local chat/project session storage (`~/.cursor` or platform app storage) | Never writes plaintext tokens into `~/.cursor/mcp.json`. |
| **Codex** | `~/.codex/sessions` (or `$CODEX_HOME/sessions`) | Never modifies Codex's native hook trust state. |
| **Google Antigravity** | `~/.gemini/antigravity` + `~/.gemini/antigravity-cli` | **Strict least-privilege boundary**: never authorizes `~/.gemini` root, never reads `~/.gemini/oauth_creds.json`, `google_accounts.json`, `sandbox/`, or edits `~/.gemini/config/config.json`. Filters subagent/swarm traces by default (`ONE_MEMORY_IMPORT_SUBAGENT_TRACE=1` to opt in). |
| **Hermes** | `~/.hermes` (`state.db` / sessions; or `$HERMES_HOME`) | `hy_memory` provider is strictly read-only and strips `<memhub_memory_context>` tags. |
| **OpenCode** | `~/.local/share/opencode` (or `$OPENCODE_DATA_DIR` / `$XDG_DATA_HOME/opencode`) | Local DB + lightweight JS capture plugin. |
| **Qwen Code** | `~/.qwen/projects` (or `$QWEN_HOME/projects`) | Preserves existing `~/.qwen/settings.json` keys. |
| **DeepSeek Harness** | `~/.dsh/sessions` (or `$DSH_HOME/sessions`) | Profile-scoped sentinel block in `cordis.patch.yml`. |
| **WorkBuddy** | `~/.workbuddy/projects` (or `$WORKBUDDY_CONFIG_DIR/projects`) | Atomic `.codebuddy-plugin` installation. |
| **Pi** | `~/.pi/agent/sessions` (or `$PI_CODING_AGENT_DIR/sessions`) | Uses revocable CLI channel; no MCP required. |
| **Noomy** | `~/.noomy/sessions` (legacy `~/.n-code/sessions`; or `$NOOMY_DATA_DIR`) | Excludes Noomy's built-in `agent_memories`, compaction summaries, and thinking blocks. |

### History Sync Boundaries
- Automated/non-interactive runs never silently upload historical conversations (`--no-sync-history`, `--sync-history`, or `--full-history` must be chosen explicitly, or confirmed interactively).
- Turning off sync halts new capture ingestion immediately while preserving recall over already-synced cloud memories.

---

## 4. Excluding Confidential Directories Locally

Confidential folders can be blocked locally **before** any session or workspace identifier leaves your machine via two mechanisms implemented in [`memhub/packages/host-bridge/src/path-exclusions.ts`](../memhub/packages/host-bridge/src/path-exclusions.ts):

1. **Global Exclusion List (`~/.memcloud-data/sync-excludes.json`)**:
   ```sh
   memcloud exclude add /path/to/confidential-repo
   memcloud exclude list
   memcloud exclude remove /path/to/confidential-repo
   ```
   - Matches both logical path and symlink-resolved `realpath`, covering the directory and all descendants.
2. **Per-Directory Marker File (`.memcloudignore`)**:
   - Place an empty `.memcloudignore` file inside any sensitive repository or parent directory.
   - The connector walks upward (up to 32 levels, stopping at `$HOME` or filesystem root) checking only for file existence (`existsSync`) without reading file contents.
3. **Enforcement Points**:
   - Local session ingestion skips excluded workspaces before queuing or uploading.
   - Pure-cloud MCP (`CloudMcpSession`) and CLI/hook recall strip `current_project` whenever the active workspace is excluded.

---

## 5. Credential Storage & Transport Security

### Local Credential Isolation
Device tokens are **never** written into third-party AI client config files (such as `~/.claude.json`, `~/.cursor/mcp.json`, or `~/.codex/config.toml`). They are origin-bound (`base_url` matched) and stored using:

| Backend | Location & Protection | Recommended For |
|---|---|---|
| `file` (default) | `~/.memcloud-data/cloud-credential.json` (`0600` in `0700` dir on POSIX; current-user SID + `SYSTEM` exclusive NTFS DACL on Windows; automatic fallback to existing `~/.one-memory`) | Single-user personal laptops and workstations |
| `keychain` / `secret-service` / `auto` | macOS Keychain (`memcloud:<origin>`) or Linux `libsecret` (`auto` falls back to restricted file on headless hosts & Windows) | Shared macOS/Linux workstations |
| `MEMCLOUD_DEVICE_TOKEN` | Process environment variable only (zero disk writes) | Docker containers, CI runners, ephemeral sandboxes |

### Transport & Installer Integrity
- **HTTPS Enforcement**: Pure-cloud MCP (`normalizeCloudBaseUrl` in `cloud-target.ts`) rejects plaintext `http://` URLs for all non-loopback hosts, preventing credential leakage over unencrypted connections.
- **Redirect Refusal**: API calls use `redirect: "error"` so Bearer tokens are never replayed to redirected origins.
- **All Cloud Traffic Target**: Data syncs exclusively to the user-authorized cloud origin (default `https://www.memcloud.app`).
- **Installer Integrity**: `install.sh` and `install.ps1` verify downloaded connector archives against **SHA-256 checksums** with primary + fallback release mirrors. Cross-platform OS code signing and notarization are not yet claimed in Phase 1.

---

## 6. Honest Non-E2EE / Non-DLP Disclosure & User Rights

- **Not End-to-End Encrypted (E2EE)**: Because Memory Cloud invokes cloud LLMs to distill memories and builds semantic search indexes, authorized conversations are processed in server-readable form.
- **No Automated Secret Redaction (DLP)**: Do **not** paste `.env` secrets, SSH private keys, database passwords, or regulated confidential data into connected AI chats.
- **User Control**: You can search, edit, or delete individual memories, purge an entire client source, revoke any device token, or permanently delete your account (which triggers physical erasure of memories and stored keys) via the web console at `https://www.memcloud.app`.

For security reports, email **`support@memcloud.app`** or use [GitHub Security Advisories](https://github.com/DomiAi2026/memory-cloud/security/advisories/new).
