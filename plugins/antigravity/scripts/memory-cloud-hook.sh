#!/usr/bin/env bash
set -euo pipefail

# Lifecycle hook dispatcher for Google Antigravity (SessionStart, PreInvocation, Stop).
# Dispatches to Memory Cloud's recall-cli.cjs:
#   inject      -> recall-cli.cjs --inject antigravity
#   sync-notify -> recall-cli.cjs --sync-notify antigravity
#
# Strict fail-open contract: if binaries are missing, HOME is unset, Memory Cloud
# is offline, or an unexpected error occurs, always print `{}` and exit 0 so the
# Antigravity agent loop is never blocked or polluted.

HOOK_EMITTED=0
fail_open() {
  if [ "${HOOK_EMITTED:-0}" -eq 0 ]; then
    HOOK_EMITTED=1
    printf '{}\n'
  fi
  exit 0
}
on_exit() {
  if [ "${HOOK_EMITTED:-0}" -eq 0 ]; then
    HOOK_EMITTED=1
    printf '{}\n'
  fi
}
trap 'fail_open' ERR
trap 'on_exit' EXIT

HOME_DIR="${HOME:-}"

MODE="${1:-}"
case "$MODE" in
  inject)
    FLAG="--inject"
    ;;
  sync-notify)
    FLAG="--sync-notify"
    ;;
  *)
    fail_open
    ;;
esac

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
  [ -n "$root" ] && [ -f "$root/host-bridge/recall-cli.cjs" ] || return 0
  local entry_real
  entry_real="$(resolve_path "$root/host-bridge/recall-cli.cjs" 2>/dev/null || printf '%s\n' "$root/host-bridge/recall-cli.cjs")"
  local cap=0
  if grep -Fq -- "--sync-notify" < "$entry_real" 2>/dev/null; then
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

find_recall_cli() {
  local explicit="${ONE_MEMORY_RECALL_CLI:-${MEMCLOUD_RECALL_CLI:-}}"
  if [ -n "$explicit" ] && [ -f "$explicit" ]; then
    printf '%s\n' "$explicit"
    return 0
  fi

  local explicit_root="${ONE_MEMORY_RUNTIME_ROOT:-${MEMCLOUD_RUNTIME_ROOT:-}}"
  if [ -n "$explicit_root" ] && [ -f "$explicit_root/host-bridge/recall-cli.cjs" ]; then
    printf '%s\n' "$explicit_root/host-bridge/recall-cli.cjs"
    return 0
  fi

  local cli_root
  cli_root="$(find_cli_runtime_root || true)"
  if [ -n "$cli_root" ] && [ -f "$cli_root/host-bridge/recall-cli.cjs" ]; then
    printf '%s\n' "$cli_root/host-bridge/recall-cli.cjs"
    return 0
  fi

  local script_dir repo_entry
  script_dir="$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
  repo_entry="$script_dir/../../../memhub/packages/host-bridge/dist/recall-cli.cjs"
  if [ -f "$repo_entry" ]; then
    resolve_path "$repo_entry"
    return 0
  fi

  return 1
}

find_node_bin() {
  local entry_path="$1"
  local explicit_node="${ONE_MEMORY_NODE:-${MEMCLOUD_NODE:-}}"
  if [ -n "$explicit_node" ] && [ -x "$explicit_node" ]; then
    printf '%s\n' "$explicit_node"
    return 0
  fi

  local bridge_dir runtime_root
  bridge_dir="$(dirname -- "$entry_path")"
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

RECALL_CLI="$(find_recall_cli || true)"
[ -n "$RECALL_CLI" ] || fail_open

NODE_BIN="$(find_node_bin "$RECALL_CLI" || true)"
[ -n "$NODE_BIN" ] || fail_open

DATA_DIR="$(resolve_data_dir || true)"
[ -n "$DATA_DIR" ] || fail_open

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

# For automatic recall (`inject`), mirror mcp.ts cloud routing when
# ONE_MEMORY_CLOUD_BASE_URL is unset and cloud-config.json exists.
# For `sync-notify`, always notify the local RecallBroker directly.
if [ "$MODE" = "inject" ] && [ "${ONE_MEMORY_CLOUD_BASE_URL+set}" != "set" ]; then
  CLOUD_URL="$(read_cloud_base_url "$NODE_BIN" "$DATA_DIR/cloud-config.json" || true)"
  if [ -n "$CLOUD_URL" ]; then
    export ONE_MEMORY_CLOUD_BASE_URL="$CLOUD_URL"
  fi
fi

output=""
if output="$("$NODE_BIN" "$RECALL_CLI" "$FLAG" antigravity 2>/dev/null)" && [ -n "$output" ]; then
  case "$output" in
    \{*)
      HOOK_EMITTED=1
      printf '%s\n' "$output"
      exit 0
      ;;
  esac
fi

fail_open
