# Memory Cloud Hermes Provider (`hy_memory`)

`hy_memory` implements the Hermes `MemoryProvider` contract (pinned to Hermes v0.21.6) using Python's standard library only. It does not bundle a local database, start background servers, or embed API keys in Hermes config files.

## Primary Mode: Memory Cloud (`transport: "memory-cloud"`)

When connected via `memcloud connect --host hermes` after `memcloud login`, Memory Cloud writes a managed `connection.json` configured for cloud recall:

```text
Hermes queue_prefetch / prefetch
  -> Memory Cloud HTTPS API (POST /api/v1/recall)
  -> origin-bound cloud credential (~/.memcloud-data/cloud-credential.json or OS keychain)
```

Files managed by `memcloud connect --host hermes`:

```text
~/.hermes/plugins/hy_memory/
  __init__.py
  plugin.yaml
  provider.py
  connection.json       # transport: "memory-cloud", base_url, data_dir (no tokens)

~/.hermes/config.yaml
  memory.provider: hy_memory
  mcp_servers.memory-cloud: ...

~/.hermes/skills/memcloud-recall/SKILL.md
```

- **Data & Credential Storage**: Reads credentials at request time from `~/.memcloud-data/cloud-credential.json` (`0600`, or legacy `~/.one-memory/cloud-credential.json` fallback) or OS keychain (`memcloud:<origin>`), strictly bound to `base_url` with redirect/proxy refusal.
- **Strictly Read-Only & Anti-Recursion**: Exposes `hy_memory_search` as an explicit fallback, disables `hy_memory_add` and `auto_capture`, and strips `<memhub_memory_context>` blocks to prevent recalled memories from being re-ingested as new memories.
- **Session Deduplication**: Persists only opaque `memory_id` sets per session under `$HERMES_HOME/.memcloud-data/hy-memory-seen.json` (never stores memory body text).

## Local Broker Mode (Optional)

If `connection.json` does not declare `transport: "memory-cloud"`, the provider connects to the local loopback Broker `/context` endpoint using an explicit host credential file and discovery path. Turning off the integration via `memcloud host uninstall --host hermes` revokes credentials and restores your prior `memory.provider` if unmodified.

## Recall Lifecycle

1. At the end of turn N, Hermes calls `queue_prefetch(query_N)` for background warming.
2. At the start of turn N+1, `prefetch(query_N+1)` consumes the warmed result without blocking, or fetches using the current prompt.
3. Only opaque IDs not yet injected in the active `session_id` are returned (`reset` / `rewind` clears the session set).
4. Recalled content is wrapped inside escaped `<memhub_memory_context>` boundaries as untrusted historical context.
5. An orphaned or offline provider fails open so Hermes continues normally without recalled memory.

## Optional Operator-Managed Direct Mode

When no managed `connection.json` exists, the provider supports explicit self-hosted direct mode:

```sh
export HY_MEMORY_URL=https://your-gateway.example.com
export HY_MEMORY_USER_ID=your-explicit-owner-id
export HY_MEMORY_AGENT_ID=your-explicit-agent-id
```

| Environment variable | Default | Accepted values |
|---|---|---|
| `HY_MEMORY_CONNECTION_FILE` | sibling `connection.json` if present | absolute managed connection file |
| `HY_MEMORY_USER_ID` | required in direct mode | nonblank, at most 256 characters |
| `HY_MEMORY_AGENT_ID` | required in direct mode | nonblank, at most 256 characters |
| `HY_MEMORY_URL` | `http://127.0.0.1:19527` | origin only (HTTPS required for remote hosts) |
| `HY_MEMORY_CA_FILE` | OS trust | explicit PEM CA for direct HTTPS |
| `HY_MEMORY_API_KEY` | unset | reverse-proxy Bearer credential |
| `HY_MEMORY_TIMEOUT` | `5` | finite seconds, 0.1-30 |
| `HY_MEMORY_WRITE_TIMEOUT` | read timeout | finite seconds, 0.1-120 |
| `HY_MEMORY_LIMIT` | `5` | integer, 1-20 |
| `HY_MEMORY_MAX_CHARS` | `4000` | integer, 256-16000 |
| `HY_MEMORY_MAX_BODY_BYTES` | `262144` | integer, 1024-1048576 |
| `HY_MEMORY_AUTO_RECALL` | `true` | `true` or `false` |
| `HY_MEMORY_AUTO_CAPTURE` | `false` | `true` or `false`; direct mode only |

## Offline Tests

```sh
PYTHONPATH="$PWD" python3 -m pytest plugins/hermes/tests -o addopts='' -q
python3 -m ruff check plugins/hermes
```
