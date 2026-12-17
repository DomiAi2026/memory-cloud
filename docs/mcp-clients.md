# Pure-Cloud MCP Client Configuration Examples

After building `memhub/packages/host-bridge/dist/mcp.cjs` (see [README](../README.md)) or running the Docker image, you can wire the pure-cloud MCP server into any stdio-compatible MCP host.

## 1. Local Node.js Build (Reusing `memcloud login` Credentials)

```json
{
  "mcpServers": {
    "memory-cloud": {
      "command": "node",
      "args": ["/ABS/PATH/TO/memory-cloud/memhub/packages/host-bridge/dist/mcp.cjs"],
      "env": {
        "MEMCLOUD_CLOUD_URL": "https://www.memcloud.app",
        "ONE_MEMORY_HOST_ID": "cursor"
      }
    }
  }
}
```

> Replace `/ABS/PATH/TO/memory-cloud` with your clone path. Do not put `MEMCLOUD_DEVICE_TOKEN` into shared/plaintext IDE config files when `memcloud login` is available on the machine.

## 2. Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.memory-cloud]
command = "node"
args = ["/ABS/PATH/TO/memory-cloud/memhub/packages/host-bridge/dist/mcp.cjs"]

[mcp_servers.memory-cloud.env]
MEMCLOUD_CLOUD_URL = "https://www.memcloud.app"
ONE_MEMORY_HOST_ID = "codex"
```

## 3. Docker Container (Ephemeral / Sandboxed Hosts)

```json
{
  "mcpServers": {
    "memory-cloud": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-e",
        "MEMCLOUD_DEVICE_TOKEN",
        "memory-cloud-mcp"
      ],
      "env": {
        "MEMCLOUD_DEVICE_TOKEN": "YOUR_DEVICE_TOKEN"
      }
    }
  }
}
```

## 4. Google Antigravity Standalone Plugin

Install the standalone Antigravity plugin directly from GitHub:

```sh
agy plugin install https://github.com/DomiAi2026/memory-cloud/tree/main/plugins/antigravity
```

See [plugins/antigravity/README.md](../plugins/antigravity/README.md) for prerequisites and permissions setup.
