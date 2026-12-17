#!/usr/bin/env bash
set -euo pipefail

# Stdio launcher for the Memory Cloud MCP server inside Google Antigravity.
# Resolves the installed Memory Cloud runtime portably across macOS, Linux,
# managed CLI installs, Desktop app bundles, and local monorepo checkouts.
# Never write diagnostics to stdout (reserved for MCP JSON-RPC frames).

HOME_DIR="${HOME:-}"

resolve_path() {
  local target="$1"
  local depth=0
  while [ -L "$target" ] && [ "$depth" -lt 16 ]; do
    local dir link
    dir="$(cd -P -- "$(dirname -- "$target")" 2>/dev/null && pwd -P)" || return 1
    link="$(readlink -- "$target")" || return 1
    case "$link" in
      /*) target="$link" ;;
      *) target="$dir/$link" ;;
    esac
    depth=$((depth + 1))
  done
  local dir base
  dir="$(cd -P -- "$(dirname -- "$target")" 2>/dev/null && pwd -P)" || return 1
  base="$(basename -- "$target")"
  printf '%s/%s\n' "$dir" "$base"
}

read_runtime_build_number() {
  local root="$1"
  local meta val
  for meta in "$root/runtime-manifest.json" "$root/manifest.json" "$root/package.json"; do
    [ -r "$meta" ] || continue
    val="$(sed -n 's/.*"build_number"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' < "$meta" 2>/dev/null | head -n 1 || true)"
    if [ -n "$val" ]; then
      printf '%s\n' "$val"
      return 0
    fi
  done
  printf '0\n'
}

read_runtime_version() {
  local root="$1"
  local meta val
  for meta in "$root/runtime-manifest.json" "$root/manifest.json" "$root/package.json"; do
    [ -r "$meta" ] || continue
    val="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)[^"]*".*/\1/p' < "$meta" 2>/dev/null | head -n 1 || true)"
    if [ -n "$val" ]; then
      printf '%s\n' "$val"
      return 0
    fi
  done
  printf '0.0.0\n'
}

semver_gt() {
  local a="$1" b="$2"
  local a1 a2 a3 b1 b2 b3
  IFS=. read -r a1 a2 a3 <<EOF
$a
EOF
  IFS=. read -r b1 b2 b3 <<EOF
$b
EOF
  a1="${a1:-0}"; a2="${a2:-0}"; a3="${a3:-0}"
  b1="${b1:-0}"; b2="${b2:-0}"; b3="${b3:-0}"
  [ "$a1" -gt "$b1" ] && return 0
  [ "$a1" -lt "$b1" ] && return 1
  [ "$a2" -gt "$b2" ] && return 0
  [ "$a2" -lt "$b2" ] && return 1
  [ "$a3" -gt "$b3" ] && return 0
  return 1
}

file_mtime() {
  local target="$1"
  local mtime=""
  mtime="$(stat -f '%m' -- "$target" 2>/dev/null || true)"
  if [ -z "$mtime" ]; then
    mtime="$(stat -c '%Y' -- "$target" 2>/dev/null || true)"
  fi
  case "$mtime" in
    ''|*[!0-9]*) printf '0\n' ;;
    *) printf '%s\n' "$mtime" ;;
  esac
}

is_better_runtime() {
  local cand_cap="$1" cand_build="$2" cand_mtime="$3" cand_ver="$4"
  local best_cap="$5" best_build="$6" best_mtime="$7" best_ver="$8"
  if [ "$cand_cap" -gt "$best_cap" ]; then return 0; fi
  if [ "$cand_cap" -lt "$best_cap" ]; then return 1; fi
  if [ "$cand_build" -gt "$best_build" ]; then return 0; fi
  if [ "$cand_build" -lt "$best_build" ]; then return 1; fi
  if [ "$cand_mtime" -gt "$best_mtime" ]; then return 0; fi
  if [ "$cand_mtime" -lt "$best_mtime" ]; then return 1; fi
  if semver_gt "$cand_ver" "$best_ver"; then return 0; fi
  return 1
}

BEST_ROOT=""
BEST_CAP=-1
BEST_BUILD=-1
BEST_MTIME=-1
BEST_VER="0.0.0"

consider_runtime_root() {
  local raw_root="$1"
  [ -n "$raw_root" ] && [ -d "$raw_root" ] || return 0
  local root
  root="$(resolve_path "$raw_root" 2>/dev/null || true)"
  [ -n "$root" ] && [ -f "$root/host-bridge/mcp.cjs" ] || return 0
  local entry_real
  entry_real="$(resolve_path "$root/host-bridge/mcp.cjs" 2>/dev/null || printf '%s\n' "$root/host-bridge/mcp.cjs")"
  local cap=0
  if [ -f "$root/host-bridge/recall-cli.cjs" ] && grep -Fq -- "--sync-notify" < "$root/host-bridge/recall-cli.cjs" 2>/dev/null; then
    cap=1
  fi
  local build mtime ver
  build="$(read_runtime_build_number "$root")"
  mtime="$(file_mtime "$entry_real")"
  ver="$(read_runtime_version "$root")"
  if [ -z "$BEST_ROOT" ] || is_better_runtime "$cap" "$build" "$mtime" "$ver" "$BEST_CAP" "$BEST_BUILD" "$BEST_MTIME" "$BEST_VER"; then
    BEST_ROOT="$root"
    BEST_CAP="$cap"
    BEST_BUILD="$build"
    BEST_MTIME="$mtime"
    BEST_VER="$ver"
  fi
}

consider_cli_bin() {
  local candidate="$1"
  [ -n "$candidate" ] && [ -e "$candidate" ] || return 0
  local bin_path root
  bin_path="$(resolve_path "$candidate" 2>/dev/null || true)"
  [ -n "$bin_path" ] || return 0
  root="$(dirname -- "$(dirname -- "$bin_path")")"
  consider_runtime_root "$root"
}

find_cli_runtime_root() {
  BEST_ROOT=""
  BEST_CAP=-1
  BEST_BUILD=-1
  BEST_MTIME=-1
  BEST_VER="0.0.0"

  consider_cli_bin "$(command -v memcloud 2>/dev/null || true)"
  consider_cli_bin "$(command -v memhub 2>/dev/null || true)"
  consider_cli_bin "$(command -v one-memory 2>/dev/null || true)"

  if [ -n "$HOME_DIR" ]; then
    consider_cli_bin "$HOME_DIR/.local/bin/memcloud"
    consider_cli_bin "$HOME_DIR/.local/bin/memhub"
    consider_cli_bin "$HOME_DIR/.local/bin/one-memory"
    consider_cli_bin "$HOME_DIR/.memcloud/bin/memcloud"
    consider_cli_bin "$HOME_DIR/.memcloud/bin/memhub"
    consider_cli_bin "$HOME_DIR/.memcloud/bin/one-memory"

    local xdg_data="${XDG_DATA_HOME:-$HOME_DIR/.local/share}"
    consider_runtime_root "$HOME_DIR/.memcloud/current"
    consider_runtime_root "$HOME_DIR/Library/Application Support/Memory Cloud/current"
    consider_runtime_root "$HOME_DIR/Library/Application Support/One Memory/current"
    consider_runtime_root "$xdg_data/memcloud/current"
    consider_runtime_root "$xdg_data/memory-cloud/current"
    consider_runtime_root "$xdg_data/one-memory/current"
    consider_runtime_root "$HOME_DIR/Applications/Memory Cloud.app/Contents/Resources"
    consider_runtime_root "$HOME_DIR/Applications/MemHub.app/Contents/Resources"
    consider_runtime_root "$HOME_DIR/Applications/One Memory.app/Contents/Resources"
  fi

  consider_runtime_root "/Applications/Memory Cloud.app/Contents/Resources"
  consider_runtime_root "/Applications/MemHub.app/Contents/Resources"
  consider_runtime_root "/Applications/One Memory.app/Contents/Resources"

  if [ -n "$BEST_ROOT" ]; then
    printf '%s\n' "$BEST_ROOT"
    return 0
  fi
  return 1
}

find_mcp_entry() {
  local explicit="${ONE_MEMORY_MCP_ENTRY:-${MEMCLOUD_MCP_ENTRY:-}}"
  if [ -n "$explicit" ] && [ -f "$explicit" ]; then
    printf '%s\n' "$explicit"
    return 0
  fi

  local explicit_root="${ONE_MEMORY_RUNTIME_ROOT:-${MEMCLOUD_RUNTIME_ROOT:-}}"
  if [ -n "$explicit_root" ] && [ -f "$explicit_root/host-bridge/mcp.cjs" ]; then
    printf '%s\n' "$explicit_root/host-bridge/mcp.cjs"
    return 0
  fi

  local cli_root
  cli_root="$(find_cli_runtime_root || true)"
  if [ -n "$cli_root" ] && [ -f "$cli_root/host-bridge/mcp.cjs" ]; then
    printf '%s\n' "$cli_root/host-bridge/mcp.cjs"
    return 0
  fi

  local script_dir repo_entry
  script_dir="$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
  repo_entry="$script_dir/../../../memhub/packages/host-bridge/dist/mcp.cjs"
  if [ -f "$repo_entry" ]; then
    resolve_path "$repo_entry"
    return 0
  fi

  return 1
}

find_node_bin() {
  local mcp_entry="$1"
  local explicit_node="${ONE_MEMORY_NODE:-${MEMCLOUD_NODE:-}}"
  if [ -n "$explicit_node" ] && [ -x "$explicit_node" ]; then
    printf '%s\n' "$explicit_node"
    return 0
  fi

  # Prefer the runtime's bundled Node next to host-bridge/ so GUI launches work
  # even with a minimal PATH.
  local bridge_dir runtime_root
  bridge_dir="$(dirname -- "$mcp_entry")"
  runtime_root="$(dirname -- "$bridge_dir")"
  if [ -x "$runtime_root/bin/node" ]; then
    printf '%s\n' "$runtime_root/bin/node"
    return 0
  fi

  local candidate
  for candidate in \
    "$(command -v node 2>/dev/null || true)" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "/usr/bin/node"
  do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  # Fallback to bundled Electron binary in Desktop app with ELECTRON_RUN_AS_NODE=1.
  local app_contents
  app_contents="$(dirname -- "$runtime_root")"
  for candidate in \
    "$app_contents/MacOS/Memory Cloud" \
    "$app_contents/MacOS/MemHub" \
    "$app_contents/MacOS/One Memory"
  do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  return 1
}

read_cloud_base_url() {
  local node_bin="$1"
  local config_file="$2"
  [ -r "$config_file" ] || return 1
  "$node_bin" -e '
    const fs = require("node:fs");
    try {
      const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (doc && doc.schema_version === 1 && typeof doc.base_url === "string" && /^https?:\/\//.test(doc.base_url.trim())) {
        process.stdout.write(doc.base_url.trim());
      }
    } catch {}
  ' "$config_file" </dev/null 2>/dev/null || true
}

find_host_credential() {
  local node_bin="$1"
  local data_dir="$2"
  if [ -n "${ONE_MEMORY_HOST_CREDENTIAL_FILE:-}" ]; then
    printf '%s\n' "$ONE_MEMORY_HOST_CREDENTIAL_FILE"
    return 0
  fi
  if [ -r "$data_dir/hosts/antigravity/credential" ]; then
    printf '%s\n' "$data_dir/hosts/antigravity/credential"
    return 0
  fi
  local installs_dir="$data_dir/host-permissions/installations"
  [ -d "$installs_dir" ] || return 1
  "$node_bin" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const dataDir = process.argv[1];
    const installsDir = path.join(dataDir, "host-permissions", "installations");
    const grantsFile = path.join(dataDir, "host-permissions", "grants", "host-grants.json");
    const grantStatus = new Map();
    try {
      const doc = JSON.parse(fs.readFileSync(grantsFile, "utf8"));
      if (doc && Array.isArray(doc.installations)) {
        for (const item of doc.installations) {
          if (item && typeof item.installationId === "string" && typeof item.status === "string") {
            grantStatus.set(item.installationId, item.status);
          }
        }
      }
    } catch {}
    let best = null;
    let entries = [];
    try {
      entries = fs.readdirSync(installsDir, { withFileTypes: true });
    } catch {}
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(installsDir, entry.name);
      const metaPath = path.join(dir, "installation.json");
      const credPath = path.join(dir, "credential");
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (!meta || meta.hostId !== "antigravity" || meta.complete !== true) continue;
        if (meta.revoked === true || meta.status === "revoked" || meta.revokedAt) continue;
        const gStatus = typeof meta.installationId === "string" ? grantStatus.get(meta.installationId) : undefined;
        if (gStatus === "revoked") continue;
        fs.accessSync(credPath, fs.constants.R_OK);
        const metaStat = fs.statSync(metaPath);
        const credStat = fs.statSync(credPath);
        if (!credStat.isFile() || credStat.size === 0) continue;
        const approvedRank = gStatus === "approved" ? 1 : 0;
        const mtimeMs = Math.max(metaStat.mtimeMs, credStat.mtimeMs);
        if (
          !best ||
          approvedRank > best.approvedRank ||
          (approvedRank === best.approvedRank && mtimeMs > best.mtimeMs)
        ) {
          best = { credPath, approvedRank, mtimeMs };
        }
      } catch {}
    }
    if (best) process.stdout.write(best.credPath);
  ' "$data_dir" </dev/null 2>/dev/null || true
}

resolve_data_dir() {
  if [ -n "${ONE_MEMORY_DATA_DIR:-}" ]; then
    printf '%s\n' "$ONE_MEMORY_DATA_DIR"
  elif [ -n "${MEMCLOUD_DATA_DIR:-}" ]; then
    printf '%s\n' "$MEMCLOUD_DATA_DIR"
  elif [ -n "$HOME_DIR" ]; then
    if [ -e "$HOME_DIR/.memcloud-data" ] || [ ! -e "$HOME_DIR/.one-memory" ]; then
      printf '%s/.memcloud-data\n' "$HOME_DIR"
    else
      printf '%s/.one-memory\n' "$HOME_DIR"
    fi
  fi
}

MCP_ENTRY="$(find_mcp_entry || true)"
if [ -z "$MCP_ENTRY" ]; then
  printf 'Memory Cloud MCP runtime not found. Install Memory Cloud (memcloud install --yes && memcloud start) or set ONE_MEMORY_MCP_ENTRY.\n' >&2
  exit 127
fi

NODE_BIN="$(find_node_bin "$MCP_ENTRY" || true)"
if [ -z "$NODE_BIN" ]; then
  printf 'Node.js runtime not found for Memory Cloud MCP. Install Memory Cloud or set ONE_MEMORY_NODE.\n' >&2
  exit 127
fi

DATA_DIR="$(resolve_data_dir || true)"
if [ -z "$DATA_DIR" ]; then
  printf 'Memory Cloud data directory could not be resolved. Set HOME or ONE_MEMORY_DATA_DIR.\n' >&2
  exit 1
fi

export ELECTRON_RUN_AS_NODE=1
export ONE_MEMORY_DATA_DIR="$DATA_DIR"
export MEMCLOUD_DATA_DIR="$DATA_DIR"
export ONE_MEMORY_HOST_ID="${ONE_MEMORY_HOST_ID:-antigravity}"
export MEMCLOUD_HOST_ID="${MEMCLOUD_HOST_ID:-antigravity}"
export ONE_MEMORY_BROKER_DISCOVERY="${ONE_MEMORY_BROKER_DISCOVERY:-$DATA_DIR/integrations/cursor-broker.json}"

CRED_FILE="$(find_host_credential "$NODE_BIN" "$DATA_DIR" || true)"
if [ -n "$CRED_FILE" ]; then
  export ONE_MEMORY_HOST_CREDENTIAL_FILE="$CRED_FILE"
fi

IS_CLOUD_MODE=0
if [ "${ONE_MEMORY_CLOUD_BASE_URL+set}" = "set" ]; then
  if [ -n "${ONE_MEMORY_CLOUD_BASE_URL:-}" ]; then
    IS_CLOUD_MODE=1
  fi
elif [ "${MEMCLOUD_CLOUD_URL+set}" = "set" ]; then
  if [ -n "${MEMCLOUD_CLOUD_URL:-}" ]; then
    IS_CLOUD_MODE=1
  fi
else
  CLOUD_URL="$(read_cloud_base_url "$NODE_BIN" "$DATA_DIR/cloud-config.json" || true)"
  if [ -n "$CLOUD_URL" ]; then
    IS_CLOUD_MODE=1
  fi
fi

if [ "$IS_CLOUD_MODE" -eq 0 ] && [ -z "$CRED_FILE" ]; then
  printf 'Memory Cloud local mode requires an Antigravity host credential. Run `memcloud host authorize antigravity` (local mode) or `memcloud login` (cloud mode), then restart Antigravity.\n' >&2
fi

exec "$NODE_BIN" "$MCP_ENTRY" "$@"
