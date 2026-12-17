# Memory Cloud Plugin for Google Antigravity

Official standalone Google Antigravity plugin packaging Memory Cloud's MCP server, automatic recall hooks, sub-second sync notifications, and concise usage rules into a single toggleable bundle.

> **Platform support**:
> - **macOS & Linux**: `mcp_config.json` and `hooks.json` invoke `scripts/memory-cloud-mcp.sh` and `scripts/memory-cloud-hook.sh` via POSIX `bash`/`sh`, locating Memory Cloud's bundled `node` binary automatically even when launched from GUI apps with a minimal `PATH`.
> - **Windows**: **Direct Mode (`memcloud connect --host antigravity`) is recommended on Windows**, as it wires Windows-native MCP & hook commands into `~/.gemini/config/` without requiring global `node` on `PATH`. Standalone Plugin users on Windows can invoke `scripts/memory-cloud-mcp.cmd` and `scripts/memory-cloud-hook.cmd` (which auto-locate Memory Cloud's bundled `node.exe` under `%USERPROFILE%\.memcloud\current\bin`, `%LOCALAPPDATA%\Memory Cloud\current\bin`, `%LOCALAPPDATA%\One Memory\current\bin`, or `PATH`) or run the `.mjs` scripts with Node.js.

## What This Plugin Includes

- **MCP Server (`mcp_config.json`)**: Server key `"mcp"` (runtime identifier `memory-cloud_mcp`) launching `bash ${PLUGIN_ROOT}/scripts/memory-cloud-mcp.sh` with `eager: true` on `MemoryCloud_recall` and `MemoryCloud_write` so both tools are available on the first turn without a lazy schema-read round-trip. On Windows, `scripts/memory-cloud-mcp.cmd` wraps `scripts/memory-cloud-mcp.mjs`.
- **Lifecycle Hooks (`hooks.json`)**: Top-level `"memory-cloud"` group using Antigravity's flat handler schema:
  - `SessionStart` (`timeout: 10`): injects initial memory context when `lastUserInput` is present; stays silent (`{}`) when no user prompt is provided so the first `PreInvocation` turn is never double-injected.
  - `PreInvocation` (`timeout: 10`): dynamically queries relevant memory with sharded per-conversation SHA-256 `(conversationId, initialNumSteps, prompt)` deduplication plus 0-indexed `invocationNum` guard, injecting hits via `injectSteps.systemMessage` (`<memhub_memory_context>`).
  - `Stop` (`timeout: 5`): when `fullyIdle === true`, stats `transcript_full.jsonl` (falling back to `transcriptPath`) to construct a multi-turn-safe `event_id` and notifies the local `RecallBroker` (`POST /source-changed`) for sub-second incremental session sync.
  - All hooks are strictly fail-open: if Memory Cloud is not installed, `HOME`/`USERPROFILE` is unset, or the runtime is offline, they emit `{}` and exit `0`.
- **Rules (`rules/AGENTS.md`)**: Compact (< 4 KB) always-on guidance for using automatic context, calling `MemoryCloud_recall` / `MemoryCloud_write`, and keeping receipts truthful.
  - This plugin **intentionally omits `skills/memcloud-recall`** to avoid dual-trigger conflicts between a namespaced plugin skill (`memory-cloud:memcloud-recall`) and a global cross-tool skill (`~/.agents/skills/memcloud-recall/SKILL.md`).

## Prerequisites

Install and initialize Memory Cloud (either local runtime or cloud mode):

- **Local mode**:
  1. Install and start the local runtime: `memcloud install --yes && memcloud start` (or run Memory Cloud Desktop App locally).
  2. Issue a credential-only host grant for the standalone plugin (writes only to `~/.memcloud-data/host-permissions/installations/<hash>/{installation.json,credential}` with `complete: true, credentialOnly: true` and **never** touches `~/.gemini/config/`):
     ```bash
     memcloud host authorize antigravity
     ```
- **Cloud mode**:
  1. Sign in with `memcloud login` (credentials remain in `~/.memcloud-data/cloud-credential.json` with `0600` permissions — never written into plugin files).
  2. To also enable sub-second local `Stop` sync notifications to the local `RecallBroker`, run `memcloud host authorize antigravity` (optional; cloud MCP & `PreInvocation` recall work immediately after `memcloud login`).
- **Session sync (optional, recommended)**: Enable session ingestion in Memory Cloud Desktop App or via CLI:
  ```bash
  memcloud sources connect antigravity --import
  # Optional companion source for Antigravity CLI (`agy`):
  memcloud sources connect antigravity-cli --import
  ```

Optional environment overrides supported by the launcher scripts:

| Variable | Purpose |
|---|---|
| `ONE_MEMORY_DATA_DIR` / `MEMCLOUD_DATA_DIR` | Override Memory Cloud data directory (default `~/.memcloud-data`, falling back to existing `~/.one-memory`) |
| `ONE_MEMORY_CLOUD_BASE_URL` / `MEMCLOUD_CLOUD_URL` | Explicit cloud origin (set to `""` to force local broker) |
| `ONE_MEMORY_HOST_CREDENTIAL_FILE` | Explicit path to the `0600` host credential file for local Broker auth |
| `ONE_MEMORY_RUNTIME_ROOT` | Explicit runtime root containing `host-bridge/{mcp.cjs,recall-cli.cjs}` |
| `ONE_MEMORY_MCP_ENTRY` / `ONE_MEMORY_RECALL_CLI` | Explicit path to `mcp.cjs` or `recall-cli.cjs` |
| `ONE_MEMORY_NODE` | Explicit Node.js executable path |

## Installation

### Install via Antigravity CLI (`agy`)

From a local checkout of this repository:

```bash
agy plugin install ./plugins/antigravity
```

Or directly from GitHub:

```bash
agy plugin install https://github.com/DomiAi2026/memory-cloud/tree/main/plugins/antigravity
```

You can also validate the bundle strictly before installing:

```bash
agy plugin validate --strict ./plugins/antigravity
```

Toggle or remove the plugin at any time via **Antigravity App > Customizations > Plugins** or `agy plugin enable/disable/uninstall`.

## Choose One: Standalone Plugin vs. Direct Connect

Use **either** this standalone plugin **or** Memory Cloud's direct managed connector (`memcloud connect --host antigravity` / Memory Cloud Desktop one-click connect) — **do not enable both at the same time**.

| Capability | Direct Connect (`memcloud connect --host antigravity`) | Standalone Plugin (`agy plugin install`) |
|---|---|---|
| MCP + Hooks + Guidance | Written directly to `~/.gemini/config/{mcp_config.json,hooks.json,skills/memcloud-recall/SKILL.md}` | Self-contained in `~/.gemini/config/plugins/memory-cloud/` |
| Host credential & sync source authorization | Automatically issues `antigravity` host credential and authorizes `~/.gemini/antigravity` (+ `~/.gemini/antigravity-cli` if present) | Run `memcloud host authorize antigravity` for local mode / `Stop` sync (or `memcloud login` for cloud mode); enable session sync separately via `memcloud sources connect antigravity --import` (and optionally `antigravity-cli`) or Desktop App |
| Lifecycle toggle | Managed via `memcloud host uninstall --host antigravity` or Desktop switch | Single toggle in Antigravity Customizations UI or `agy plugin` |

If you switch from direct connect to the standalone plugin (or vice versa), uninstall the other mode first so Antigravity does not register duplicate MCP servers or execute hooks twice per turn.

## Permissions Setup

Automatic recall via `SessionStart` and `PreInvocation` hooks runs without MCP confirmation prompts. On-demand MCP tools (`MemoryCloud_recall`, `MemoryCloud_write`) default to `Ask` in Antigravity until approved:

### Antigravity CLI (`~/.gemini/antigravity-cli/settings.json`)

To pre-allow Memory Cloud MCP tools in CLI sessions, add an allow rule to `~/.gemini/antigravity-cli/settings.json` (verify the active server identifier in `agy mcp list` / plugin view):

```json
{
  "permissions": {
    "allow": [
      "mcp(memory-cloud/*)",
      "mcp(memory-cloud_mcp/*)"
    ]
  }
}
```

### Antigravity App (2.0) and IDE

The first time Antigravity calls `MemoryCloud_recall` or `MemoryCloud_write`, click **Always Allow** in the approval dialog (or approve it in Antigravity's settings UI).

> **Important**: Never hand-edit `~/.gemini/config/config.json`. Antigravity writes that file atomically (`0600`) with sibling user settings and permission grants; manual edits miss live reload and risk clobbering concurrent state.

## Security and Data Boundaries

- **No sensitive directory access**: Memory Cloud **never** requests or authorizes the top-level `~/.gemini` directory, isolating `~/.gemini/oauth_creds.json`, `~/.gemini/google_accounts.json`, `~/.gemini/sandbox/`, and `~/.gemini/config/config.json`.
- **Allowlisted session ingestion**: When session sync is enabled in Memory Cloud, Core authorizes only `~/.gemini/antigravity` (and optionally `~/.gemini/antigravity-cli` as a companion source) and reads only `brain/<id>/.system_generated/logs/transcript_full.jsonl` (falling back to `transcript.jsonl`), read-only `conversation_summaries.db`, and `annotations/*.pbtxt`. It never traverses `worktrees/`, `cli.log` symlinks, `conversations/*.db`, `implicit/*.pb`, or model `thinking` blocks.
- **No secrets in plugin files**: Neither `mcp_config.json` nor `hooks.json` stores tokens or secrets; credentials are always read at call time from Memory Cloud's private `0600` credential store.
