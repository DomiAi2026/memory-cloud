<div align="center">

# Memory Cloud — Client, CLI & Pure-Cloud MCP Server
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-domiai2026-memory-cloud-661ba129/badge.svg)](https://www.tensorblock.co/mcp/servers/github-domiai2026-memory-cloud-661ba129)


**Shared cloud memory across every AI.**

[English](README.md) · [简体中文](README.zh.md) · [Website](https://www.memcloud.app) · [Security Whitepaper](docs/SECURITY_WHITEPAPER.md)

</div>

---

Memory Cloud gives your AI Agents a single evolving memory layer across computers, Agents, and sessions:

1. **Multiple PCs** — Save a project convention on your work computer and recall it automatically on your home Mac.
2. **Multiple AIs** — Agree on an API contract in Codex or Claude Code, then continue in Cursor, Antigravity, or OpenCode without repeating context.
3. **Cross-Session** — Distill lessons, bug takeaways, and preferences from past sessions and bring them into new projects automatically.

This public repository (`DomiAi2026/memory-cloud`) publishes the **auditable client thin layer**, **one-line installer templates**, **pure-cloud stdio MCP server**, **`memcloud` CLI**, **11-client host adapters & path-exclusion safeguards**, **official Antigravity & Hermes plugins**, and **bilingual security whitepapers**.

---

## Quickstart: Choose Your Path

### Path 1 — Full Cross-AI Auto-Sync (Recommended)

Install the Memory Cloud connector on your machine, verify SHA-256 checksums, sign in via browser device authorization, and connect detected AI Agents automatically:

**macOS / Linux:**

```sh
curl -fsSL https://www.memcloud.app/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://www.memcloud.app/install.ps1 | iex
```

> **Note on installer templates in this repository**:
> [`scripts/install.sh`](scripts/install.sh) and [`scripts/install.ps1`](scripts/install.ps1) are the exact auditable source templates served by `https://www.memcloud.app`. They contain `__MEMCLOUD_MANIFEST_URL__` and `__MEMCLOUD_CLOUD_URL__` placeholders that the server fills in at download time. If you execute a raw file directly from GitHub, pass `--manifest-url` and `--cloud-url` (or `-ManifestUrl` and `-CloudUrl`) explicitly.

---

### Path 2 — Pure-Cloud MCP Server (Build from Source or Docker)

If you want only the lightweight pure-cloud stdio MCP server (`MemoryCloud_recall` & `MemoryCloud_write`) or prefer building from source:

#### Build from source (`Node.js >= 24`, `pnpm 11`)

```sh
git clone https://github.com/DomiAi2026/memory-cloud.git
cd memory-cloud/memhub
pnpm install --frozen-lockfile
pnpm build:mcp
```

Run the standalone pure-cloud MCP server (connects to `https://www.memcloud.app` by default):

```sh
# Option A: reuse credentials saved by `memcloud login` (~/.memcloud-data/cloud-credential.json or OS keychain)
node packages/host-bridge/dist/mcp.cjs

# Option B: pass a device token explicitly via environment variable
MEMCLOUD_DEVICE_TOKEN="your-device-token" node packages/host-bridge/dist/mcp.cjs
```

#### Run with Docker

```sh
docker build -t memory-cloud-mcp .
docker run -i --rm \
  -e MEMCLOUD_DEVICE_TOKEN="your-device-token" \
  memory-cloud-mcp
```

Supported environment variables for pure-cloud MCP:

| Variable | Purpose | Default |
|---|---|---|
| `MEMCLOUD_DEVICE_TOKEN` | Explicit device token (zero disk writes; ideal for containers/CI) | Reads `~/.memcloud-data/cloud-credential.json` or OS keychain |
| `MEMCLOUD_CLOUD_URL` | Hosted Memory Cloud origin (HTTPS required for remote origins) | `https://www.memcloud.app` |
| `ONE_MEMORY_HOST_ID` | Optional client identifier sent in recall/write headers (e.g. `cursor`, `claude-code`) | — |
| `MEMCLOUD_TIMEOUT_MS` | HTTP request timeout in milliseconds | `30000` |

> **Unauthenticated MCP inspection**: `initialize` and `tools/list` succeed without credentials and expose `MemoryCloud_recall` and `MemoryCloud_write` for client discovery and registry checks. Calling either tool without credentials returns a clear login prompt without crashing.

See [docs/mcp-clients.md](docs/mcp-clients.md) for ready-to-paste client configs (Claude Code, Cursor, Codex, Antigravity, Docker).

---

## Supported AI Agents (11 Integrations)

| Agent | Wiring Mode | Official Plugin / Docs |
|---|---|---|
| **Claude Code** | Stdio MCP + Skill + `UserPromptSubmit` / `Stop` / `SubagentStop` hooks | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **Cursor** | Stdio MCP + Skill + `beforeSubmitPrompt` / `afterAgentResponse` hooks | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **Codex** | TOML MCP + Skill + `SessionStart` / `UserPromptSubmit` / `Stop` hooks | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **Google Antigravity** | Eager MCP + `SessionStart`/`PreInvocation` auto-recall + `Stop` sync | [`plugins/antigravity`](plugins/antigravity/README.md) (`agy plugin install https://github.com/DomiAi2026/memory-cloud/tree/main/plugins/antigravity`) |
| **Hermes** | Read-only Python `MemoryProvider` prefetch + MCP + Skill | [`plugins/hermes`](plugins/hermes/README.md) |
| **OpenCode** | Local MCP + JS capture plugin | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **Qwen Code** | JSON MCP + Skill | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **DeepSeek Harness** | Profile-scoped Cordis YAML MCP patch | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **WorkBuddy** | Native `.codebuddy-plugin` marketplace & cache bundle | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **Pi** | Revocable CLI recall Skill + JS capture extension | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |
| **Noomy** | Native stdio MCP server document (`~/.agents/servers/memory-cloud.json`) + Skill (`--host n-code`) | [`memhub/packages/host-bridge`](memhub/packages/host-bridge) |

---

## Transparency, Open-Source Boundary & Security

We publish this repository so developers can inspect the exact local behavior before running anything on their machine. Here is the exact boundary in **Phase 1**:

1. **100% Open-Source & Auditable in This Repository**:
   - Installer templates: `scripts/install.sh`, `scripts/install.ps1`
   - Pure-cloud MCP server: `memhub/packages/host-bridge/src/mcp*.ts`
   - `memcloud` CLI & device-auth client: `memhub/apps/cli/`
   - Local runtime control & path-exclusion safeguards: `memhub/packages/runtime-control/`, `memhub/packages/host-bridge/src/path-exclusions.ts`
   - Standalone host plugins: `plugins/antigravity/`, `plugins/hermes/`
2. **Prebuilt Background Sync Engine in the Full One-Line Installer (Phase 1)**:
   - The full connector bundle installed by `https://www.memcloud.app/install.sh` / `install.ps1` still includes a precompiled background local session sync engine for automatic cross-app session ingestion.
   - Its exact allowlisted directories, confidential folder exclusions (`memcloud sync exclude` / `.memcloudignore`), credential storage (`0600` file / OS keychain, never inside AI host configs), and zero-background-collection guarantees are documented in [docs/SECURITY_WHITEPAPER.md](docs/SECURITY_WHITEPAPER.md).
3. **Download Integrity Verification**:
   - The installer verifies every downloaded archive with **SHA-256 checksums** and multi-source fallback. Cross-platform OS code signing and notarization are not yet claimed as active.
4. **Phase 2 Roadmap**:
   - In Phase 2, we plan to decouple the background session capture daemon from the heavy local engine so the one-line installer shrinks substantially and 100% of local client code lives open-source in this same repository.
5. **License Scope**:
   - The [Apache-2.0 License](LICENSE) applies solely to the client, CLI, MCP server, and plugin code distributed in this repository. It does not cover the closed-source hosted cloud service at `https://www.memcloud.app`.

---

## Security & Support

- **Security Whitepaper**: [English](docs/SECURITY_WHITEPAPER.md) · [简体中文](docs/SECURITY_WHITEPAPER.zh.md)
- **Vulnerability Reports**: Please report privately via [GitHub Security Advisories](https://github.com/DomiAi2026/memory-cloud/security/advisories/new) or email `support@memcloud.app` (see [SECURITY.md](SECURITY.md)).
- **Bug Reports & Feature Requests**: [GitHub Issues](https://github.com/DomiAi2026/memory-cloud/issues)
