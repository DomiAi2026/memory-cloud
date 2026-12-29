#!/bin/sh
# Memory Cloud connector installer (macOS / Linux)
# One-line install:
#   curl -fsSL https://<host>/install.sh | sh
#   curl -fsSL https://<host>/install.sh | sh -s -- --no-connect
# Flags: --manifest-url, --fallback-manifest-urls, --cloud-url, --dir, --lang <zh|en>, --no-modify-path, --no-connect, --dry-run

set -eu

PRODUCT="memcloud"
# Replaced by server GET /install.sh; pass --manifest-url / --cloud-url when running directly.
MANIFEST_URL="__MEMCLOUD_MANIFEST_URL__"
FALLBACK_MANIFEST_URLS="__MEMCLOUD_FALLBACK_MANIFEST_URLS__"
CLOUD_URL="__MEMCLOUD_CLOUD_URL__"
DEFAULT_LANG="__MEMCLOUD_DEFAULT_LANG__"
INSTALL_LANG=""
INSTALL_DIR="${MEMCLOUD_INSTALL_DIR:-${HOME}/.memcloud}"
DRY_RUN=0
MODIFY_PATH=1
CONNECT=1
ALLOW_INSECURE="${MEMCLOUD_ALLOW_INSECURE_FETCH:-${MEMHUB_ALLOW_INSECURE_FETCH:-0}}"
PATH_MARKER="# added by memcloud installer"
SPINNER_PID=""
workdir=""
MANIFEST_EXPLICIT=0
FALLBACK_EXPLICIT=0
TRUSTED_ORIGINS=""
EXPLICIT_TRUST_HOST=""
LAST_DL_ERR=""
PREVIOUS_VERSION_DIR=""
INSTALL_LOCK_HELD=""
INSTALL_RECLAIM_LOCK_HELD=""
manifest_version=""
manifest_build=""

CONNECT_TIMEOUT="${MEMCLOUD_CONNECT_TIMEOUT:-15}"
LOW_SPEED_LIMIT="${MEMCLOUD_LOW_SPEED_LIMIT:-65536}"
LOW_SPEED_TIME="${MEMCLOUD_LOW_SPEED_TIME:-20}"
FINAL_STALL_TIME="${MEMCLOUD_FINAL_STALL_TIME:-30}"
MAX_DOWNLOAD_TIME="${MEMCLOUD_MAX_TIME:-1800}"
LOCK_WAIT_SEC="${MEMCLOUD_INSTALL_LOCK_TIMEOUT:-15}"

resolve_lang() {
  if [ -n "${INSTALL_LANG:-}" ]; then
    _raw="$INSTALL_LANG"
  elif [ -n "${MEMCLOUD_LANG:-}" ]; then
    _raw="$MEMCLOUD_LANG"
  else
    case "${DEFAULT_LANG:-auto}" in
      zh|en) _raw="$DEFAULT_LANG" ;;
      *) _raw="${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" ;;
    esac
  fi
  case "$_raw" in
    [Zz][Hh]*) printf 'zh' ;;
    *) printf 'en' ;;
  esac
}

is_zh() {
  [ "$(resolve_lang)" = "zh" ]
}

can_spin() {
  [ -t 2 ] && [ "${TERM:-}" != "dumb" ] && command -v sleep >/dev/null 2>&1
}

stop_spinner() {
  if [ -n "${SPINNER_PID:-}" ]; then
    kill "$SPINNER_PID" 2>/dev/null || :
    wait "$SPINNER_PID" 2>/dev/null || :
    SPINNER_PID=""
    if [ -t 2 ]; then
      printf '\r\033[K' >&2
    fi
  fi
}

release_install_lock() {
  if [ -n "${INSTALL_RECLAIM_LOCK_HELD:-}" ]; then
    rmdir "$INSTALL_RECLAIM_LOCK_HELD" 2>/dev/null || :
    INSTALL_RECLAIM_LOCK_HELD=""
  fi
  if [ -n "${INSTALL_LOCK_HELD:-}" ]; then
    _rl_dir="$INSTALL_LOCK_HELD"
    INSTALL_LOCK_HELD=""
    if [ -d "$_rl_dir" ] && [ ! -L "$_rl_dir" ]; then
      if [ -f "$_rl_dir/owner.json" ] && [ ! -L "$_rl_dir/owner.json" ]; then
        _rl_pid="$(json_top_level_field "$_rl_dir/owner.json" pid 2>/dev/null || :)"
        if [ "$_rl_pid" = "$$" ]; then
          rm -f "$_rl_dir/owner.json" 2>/dev/null || :
          rmdir "$_rl_dir" 2>/dev/null || :
        fi
      elif [ ! -e "$_rl_dir/owner.json" ] && [ ! -L "$_rl_dir/owner.json" ]; then
        # Interrupted between `mkdir` and `owner.json` creation; `rmdir` only removes empty dir.
        rmdir "$_rl_dir" 2>/dev/null || :
      fi
    fi
  fi
}

cleanup_installer() {
  stop_spinner
  release_install_lock
  if [ -n "${workdir:-}" ]; then
    rm -rf "$workdir"
  fi
}

start_spinner() {
  stop_spinner
  can_spin || return 0
  _spin_zh="$1"
  _spin_en="$2"
  if is_zh; then
    _spin_msg="$_spin_zh"
  else
    _spin_msg="$_spin_en"
  fi
  case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
    *[Uu][Tt][Ff]*8*) _spin_utf8=1 ;;
    *) _spin_utf8=0 ;;
  esac
  (
    _step_ds=2
    if ! sleep 0.2 2>/dev/null; then
      sleep 1 2>/dev/null || exit 0
      _step_ds=10
    fi
    _idx=0
    _ticks=1
    while :; do
      if [ "$_spin_utf8" -eq 1 ]; then
        case $((_idx % 10)) in
          0) _frame='⠋' ;; 1) _frame='⠙' ;; 2) _frame='⠹' ;; 3) _frame='⠸' ;; 4) _frame='⠼' ;;
          5) _frame='⠴' ;; 6) _frame='⠦' ;; 7) _frame='⠧' ;; 8) _frame='⠇' ;; *) _frame='⠏' ;;
        esac
      else
        case $((_idx % 4)) in
          0) _frame='|' ;; 1) _frame='/' ;; 2) _frame='-' ;; *) _frame='\' ;;
        esac
      fi
      _secs=$((_ticks * _step_ds / 10))
      if [ "$_secs" -ge 2 ]; then
        printf '\r\033[K  %s %s (%ds)' "$_frame" "$_spin_msg" "$_secs" >&2
      else
        printf '\r\033[K  %s %s' "$_frame" "$_spin_msg" >&2
      fi
      _idx=$((_idx + 1))
      _ticks=$((_ticks + 1))
      if sleep 0.2 2>/dev/null; then
        _step_ds=2
      else
        sleep 1 2>/dev/null || exit 0
        _step_ds=10
      fi
    done
  ) &
  SPINNER_PID=$!
}

die() {
  stop_spinner
  printf '%s: %s\n' "$PRODUCT" "$1" >&2
  exit "${2:-1}"
}

say() {
  printf '%s\n' "$1"
}

say_i18n() {
  _zh="$1"; _en="$2"; shift 2
  if is_zh; then
    # shellcheck disable=SC2059
    printf "${_zh}\n" "$@"
  else
    # shellcheck disable=SC2059
    printf "${_en}\n" "$@"
  fi
}

die_i18n() {
  stop_spinner
  _code="$1"; _zh="$2"; _en="$3"; shift 3
  if is_zh; then
    # shellcheck disable=SC2059
    printf '%s: '"${_zh}\n" "$PRODUCT" "$@" >&2
  else
    # shellcheck disable=SC2059
    printf '%s: '"${_en}\n" "$PRODUCT" "$@" >&2
  fi
  exit "$_code"
}

usage() {
  if is_zh; then
    cat <<'EOF'
用法：curl -fsSL https://<站点>/install.sh | sh -s -- [参数]

  --manifest-url <url>            指定 release manifest
  --fallback-manifest-urls <csv>  指定备用 manifest 列表（逗号分隔）
  --cloud-url <url>               指定云端地址
  --dir <path>                    安装目录（默认 ~/.memcloud，或 MEMCLOUD_INSTALL_DIR）
  --lang <zh|en>                  输出语言（默认跟随终端环境或 MEMCLOUD_LANG）
  --no-modify-path                不改 shell 配置文件
  --no-connect                    装完不运行 memcloud connect
  --dry-run                       只打印计划，不下载不写入
EOF
  else
    cat <<'EOF'
Usage: curl -fsSL https://<host>/install.sh | sh -s -- [options]

  --manifest-url <url>            Override release manifest URL
  --fallback-manifest-urls <csv>  Comma-separated fallback manifest URLs
  --cloud-url <url>               Override Memory Cloud server URL
  --dir <path>                    Install directory (default ~/.memcloud, or MEMCLOUD_INSTALL_DIR)
  --lang <zh|en>                  Output language (default: MEMCLOUD_LANG or terminal locale)
  --no-modify-path                Do not modify shell profile files
  --no-connect                    Skip running memcloud connect after install
  --dry-run                       Print plan only without downloading or writing
EOF
  fi
  exit 0
}

while [ $# -gt 0 ]; do
  case "$1" in
    --manifest-url)           [ $# -ge 2 ] || die_i18n 2 "--manifest-url 需要一个 URL" "--manifest-url requires a URL"; MANIFEST_URL="$2"; MANIFEST_EXPLICIT=1; shift 2 ;;
    --fallback-manifest-urls) [ $# -ge 2 ] || die_i18n 2 "--fallback-manifest-urls 需要 URL 列表" "--fallback-manifest-urls requires a URL list"; FALLBACK_MANIFEST_URLS="$2"; FALLBACK_EXPLICIT=1; shift 2 ;;
    --cloud-url)              [ $# -ge 2 ] || die_i18n 2 "--cloud-url 需要一个 URL" "--cloud-url requires a URL"; CLOUD_URL="$2"; shift 2 ;;
    --dir)                    [ $# -ge 2 ] || die_i18n 2 "--dir 需要一个路径" "--dir requires a path"; INSTALL_DIR="$2"; shift 2 ;;
    --lang)                   [ $# -ge 2 ] || die_i18n 2 "--lang 需要 zh 或 en" "--lang requires zh or en"; INSTALL_LANG="$2"; shift 2 ;;
    --no-modify-path)         MODIFY_PATH=0; shift ;;
    --no-connect)             CONNECT=0; shift ;;
    --dry-run)                DRY_RUN=1; shift ;;
    -h|--help)                usage ;;
    *)                        die_i18n 2 "未知参数：%s" "Unknown option: %s" "$1" ;;
  esac
done

check_baked_urls() {
  case "$MANIFEST_URL" in
    __MEMCLOUD_*) die_i18n 2 \
      "安装脚本缺少 manifest 地址：请从 Memory Cloud 控制台复制安装命令，或传 --manifest-url <url>" \
      "Missing manifest URL: copy the install command from Memory Cloud, or pass --manifest-url <url>" ;;
  esac
  if [ "$CONNECT" -eq 1 ]; then
    case "$CLOUD_URL" in
      __MEMCLOUD_*) die_i18n 2 \
        "安装脚本缺少云端地址：请从 Memory Cloud 控制台复制安装命令，或传 --cloud-url <url>" \
        "Missing cloud URL: copy the install command from Memory Cloud, or pass --cloud-url <url>" ;;
    esac
    case "$CLOUD_URL" in
      https://*|http://127.0.0.1|http://127.0.0.1[:/]*|http://localhost|http://localhost[:/]*) ;;
      *) die_i18n 4 "云端地址必须是 https：%s" "Cloud URL must use https: %s" "$CLOUD_URL" ;;
    esac
  fi
}

os_name() {
  case "$(uname -s)" in
    Darwin) printf 'darwin' ;;
    Linux)  printf 'linux' ;;
    *)      die_i18n 3 "不支持的系统：%s（只支持 macOS 与 Linux）" "Unsupported OS: %s (only macOS and Linux are supported)" "$(uname -s)" ;;
  esac
}

cpu_arch() {
  case "$(uname -m)" in
    arm64|aarch64) printf 'arm64' ;;
    x86_64|amd64)  printf 'x64' ;;
    *)             die_i18n 3 "不支持的架构：%s" "Unsupported architecture: %s" "$(uname -m)" ;;
  esac
}

check_url_scheme() {
  case "$1" in
    https://*) ;;
    http://127.0.0.1|http://127.0.0.1[:/]*|http://localhost|http://localhost[:/]*) ;;
    http://*|file://*)
      [ "$ALLOW_INSECURE" = "1" ] || die_i18n 4 "只允许 https 地址：%s" "Only https URLs are allowed: %s" "$1"
      ;;
    *) die_i18n 4 "只允许 https 地址：%s" "Only https URLs are allowed: %s" "$1" ;;
  esac
}

url_origin() {
  case "$1" in
    file://*) printf 'file://' ;;
    http://*|https://*)
      printf '%s' "$1" | sed -n 's|^\([A-Za-z][A-Za-z0-9+.-]*://[^/?#]*\).*|\1|p' | tr '[:upper:]' '[:lower:]'
      ;;
  esac
}

url_host_only() {
  _orig="$(url_origin "$1")"
  case "$_orig" in
    file://) printf 'local-file' ;;
    *)
      _hp="${_orig#*://}"
      printf '%s' "${_hp%%:*}"
      ;;
  esac
}

url_host_label() {
  _orig="$(url_origin "$1")"
  case "$_orig" in
    file://) printf 'local-file' ;;
    *) printf '%s' "${_orig#*://}" ;;
  esac
}

is_forbidden_storage_host() {
  _h="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed 's/\.$//')"
  case "$_h" in
    storage.googleapis.com|*.r2.cloudflarestorage.com|*.r2.dev|*.amazonaws.com|*.aliyuncs.com|*.myqcloud.com|*.myhuaweicloud.com|*.blob.core.windows.net|*.storage.googleapis.com)
      return 0 ;;
    *)
      return 1 ;;
  esac
}

is_allowed_target_url() {
  _target="$1"
  case "$_target" in
    https://*) ;;
    http://127.0.0.1|http://127.0.0.1[:/]*|http://localhost|http://localhost[:/]*) ;;
    http://*|file://*)
      [ "$ALLOW_INSECURE" = "1" ] || return 1
      ;;
    *) return 1 ;;
  esac
  case "$_target" in
    file://*) return 0 ;;
  esac
  _orig="$(url_origin "$_target")"
  [ -n "$_orig" ] || return 1
  if [ -n "$TRUSTED_ORIGINS" ]; then
    case " $TRUSTED_ORIGINS " in
      *" $_orig "*) ;;
      *) return 1 ;;
    esac
  fi
  _h="$(url_host_only "$_target")"
  if is_forbidden_storage_host "$_h" && [ "$_h" != "$EXPLICIT_TRUST_HOST" ]; then
    return 1
  fi
  return 0
}

resolve_redirect_url() {
  _base="$1"
  _loc="$2"
  case "$_loc" in
    http://*|https://*|file://*) printf '%s' "$_loc" ;;
    //*)
      _scheme="${_base%%://*}"
      printf '%s:%s' "$_scheme" "$_loc"
      ;;
    /*)
      printf '%s%s' "$(url_origin "$_base")" "$_loc"
      ;;
    *)
      printf '%s/%s' "$(dirname "$_base")" "$_loc"
      ;;
  esac
}

build_candidate_sources() {
  CANDIDATE_URLS="$MANIFEST_URL"
  _raw_fb=""
  if [ "$FALLBACK_EXPLICIT" -eq 1 ]; then
    _raw_fb="$FALLBACK_MANIFEST_URLS"
  elif [ -n "${MEMCLOUD_FALLBACK_MANIFEST_URLS:-}" ]; then
    _raw_fb="$MEMCLOUD_FALLBACK_MANIFEST_URLS"
  elif [ "$MANIFEST_EXPLICIT" -eq 0 ]; then
    case "$FALLBACK_MANIFEST_URLS" in
      __MEMCLOUD_*|'') _raw_fb="" ;;
      *) _raw_fb="$FALLBACK_MANIFEST_URLS" ;;
    esac
  fi

  if [ -n "$_raw_fb" ]; then
    _old_ifs="$IFS"
    IFS=','
    for _fb in $_raw_fb; do
      _fb_clean="$(printf '%s' "$_fb" | tr -d ' \t\r\n')"
      [ -n "$_fb_clean" ] || continue
      check_url_scheme "$_fb_clean"
      case "|${CANDIDATE_URLS}|" in
        *"|${_fb_clean}|"*) ;;
        *) CANDIDATE_URLS="${CANDIDATE_URLS}|${_fb_clean}" ;;
      esac
    done
    IFS="$_old_ifs"
  fi

  TRUSTED_ORIGINS=""
  _old_ifs="$IFS"
  IFS='|'
  for _u in $CANDIDATE_URLS; do
    _o="$(url_origin "$_u")"
    [ -n "$_o" ] || continue
    case " $TRUSTED_ORIGINS " in
      *" $_o "*) ;;
      *) TRUSTED_ORIGINS="${TRUSTED_ORIGINS:+$TRUSTED_ORIGINS }$_o" ;;
    esac
  done
  IFS="$_old_ifs"

  if [ "$MANIFEST_EXPLICIT" -eq 1 ]; then
    EXPLICIT_TRUST_HOST="$(url_host_only "$MANIFEST_URL")"
  else
    EXPLICIT_TRUST_HOST=""
  fi
}

fetch() {
  fetch_url="$1" fetch_timeout="${2:-60}" fetch_progress=0
  if [ "${3:-quiet}" = "progress" ] && [ -t 2 ]; then fetch_progress=1; fi
  check_url_scheme "$fetch_url"
  if command -v curl >/dev/null 2>&1; then
    set -- -fsSL --connect-timeout 15 --max-time "$fetch_timeout"
    if [ "$fetch_progress" -eq 1 ]; then set -- "$@" --no-silent --no-progress-bar; fi
    case "$fetch_url" in
      https://*) [ "$ALLOW_INSECURE" = "1" ] || set -- "$@" --proto '=https' --tlsv1.2 ;;
    esac
    curl "$@" "$fetch_url"
  elif command -v wget >/dev/null 2>&1; then
    set -- -q -O - --timeout="$fetch_timeout"
    if [ "$fetch_progress" -eq 1 ]; then set -- -O - --timeout="$fetch_timeout" --progress=bar:force; fi
    case "$fetch_url" in https://*) set -- "$@" --https-only ;; esac
    wget "$@" "$fetch_url"
  else
    die_i18n 5 "需要 curl 或 wget" "curl or wget is required"
  fi
}

download_once_curl() {
  _dl_url="$1"
  _dl_out="$2"
  _dl_timeout="$3"
  _dl_is_final="$4"
  _dl_progress="$5"
  _dl_resume="$6"
  _dl_hdr="$workdir/.dl.headers.$$"
  _dl_err="$workdir/.dl.err.$$"
  _cur_url="$_dl_url"
  _hop=0

  while [ "$_hop" -le 3 ]; do
    if ! is_allowed_target_url "$_cur_url"; then
      LAST_DL_ERR="untrusted or cross-origin URL: $_cur_url"
      return 4
    fi
    _resume_from=0
    if [ "$_dl_resume" -eq 1 ] && [ -f "$_dl_out" ]; then
      _resume_from="$(wc -c < "$_dl_out" | tr -d ' ')"
      [ -n "$_resume_from" ] || _resume_from=0
    fi

    rm -f "$_dl_hdr" "$_dl_err"
    set -- --max-redirs 0 --connect-timeout "$CONNECT_TIMEOUT" --max-time "$_dl_timeout"
    if [ "$_dl_resume" -eq 0 ]; then
      :
    elif [ "$_dl_is_final" -eq 1 ]; then
      set -- "$@" --speed-limit 1 --speed-time "$FINAL_STALL_TIME"
    else
      set -- "$@" --speed-limit "$LOW_SPEED_LIMIT" --speed-time "$LOW_SPEED_TIME"
    fi
    case "$_cur_url" in
      https://*) [ "$ALLOW_INSECURE" = "1" ] || set -- "$@" --proto '=https' --tlsv1.2 ;;
    esac
    if [ "$_dl_progress" -eq 1 ] && [ -t 2 ]; then
      set -- "$@" --no-silent --no-progress-bar
    else
      set -- "$@" -sS
    fi
    if [ "$_resume_from" -gt 0 ]; then
      set -- "$@" -C "$_resume_from"
    fi
    set -- "$@" -D "$_dl_hdr" -o "$_dl_out" -w '%{http_code}'

    _http_code=""
    _curl_rc=0
    if [ "$_dl_progress" -eq 1 ] && [ -t 2 ]; then
      _http_code="$(curl "$@" "$_cur_url")" || _curl_rc=$?
    else
      _http_code="$(curl "$@" "$_cur_url" 2>"$_dl_err")" || _curl_rc=$?
    fi
    _http_code="$(printf '%s' "$_http_code" | tr -cd '0-9')"
    [ -n "$_http_code" ] || _http_code="000"

    case "$_http_code" in
      301|302|303|307|308)
        if [ "$_resume_from" -eq 0 ]; then
          rm -f "$_dl_out"
        fi
        _loc="$(awk 'tolower($0) ~ /^location:[[:space:]]*/ {sub(/^[^:]*:[[:space:]]*/, ""); sub(/\r$/, ""); print; exit}' "$_dl_hdr" 2>/dev/null || :)"
        rm -f "$_dl_hdr" "$_dl_err"
        if [ "$_hop" -ge 3 ] || [ -z "$_loc" ]; then
          LAST_DL_ERR="HTTP $_http_code redirect error"
          return 1
        fi
        _next_url="$(resolve_redirect_url "$_cur_url" "$_loc")"
        if ! is_allowed_target_url "$_next_url"; then
          LAST_DL_ERR="untrusted redirect to $_next_url"
          return 4
        fi
        _cur_url="$_next_url"
        _hop=$((_hop + 1))
        continue
        ;;
    esac

    if [ "$_http_code" = "416" ] || [ "$_curl_rc" -eq 33 ] || [ "$_curl_rc" -eq 36 ]; then
      rm -f "$_dl_hdr" "$_dl_err"
      if [ "$_resume_from" -gt 0 ]; then
        rm -f "$_dl_out"
        LAST_DL_ERR="HTTP $_http_code range reset"
        return 22
      fi
      LAST_DL_ERR="HTTP $_http_code"
      return 1
    fi

    if [ "$_curl_rc" -ne 0 ]; then
      _err_msg=""
      if [ -s "$_dl_err" ]; then
        _err_msg="$(tr '\r\n' ' ' < "$_dl_err" | sed 's/[[:space:]]\+/ /g; s/^ //; s/ $//' | cut -c1-160)"
      fi
      rm -f "$_dl_hdr" "$_dl_err"
      if [ "$_curl_rc" -eq 28 ]; then
        LAST_DL_ERR="timeout or speed below threshold (exit 28)"
      elif [ -n "$_err_msg" ]; then
        LAST_DL_ERR="$_err_msg"
      else
        LAST_DL_ERR="curl exit $_curl_rc"
      fi
      return 1
    fi

    rm -f "$_dl_hdr" "$_dl_err"
    if [ "$_http_code" = "200" ] && [ "$_resume_from" -gt 0 ]; then
      rm -f "$_dl_out"
      LAST_DL_ERR="server ignored range (HTTP 200)"
      return 22
    fi
    case "$_http_code" in
      200|206)
        return 0 ;;
      *)
        if [ "$_resume_from" -eq 0 ]; then
          rm -f "$_dl_out"
        fi
        LAST_DL_ERR="HTTP $_http_code"
        return 1 ;;
    esac
  done
  LAST_DL_ERR="too many redirects"
  return 1
}

download_once_wget() {
  _dl_url="$1"
  _dl_out="$2"
  _dl_timeout="$3"
  _dl_is_final="$4"
  _dl_progress="$5"
  _dl_resume="$6"
  _dl_err="$workdir/.wget.err.$$"
  if ! is_allowed_target_url "$_dl_url"; then
    LAST_DL_ERR="untrusted URL: $_dl_url"
    return 4
  fi

  _stall_sec="$LOW_SPEED_TIME"
  if [ "$_dl_is_final" -eq 1 ]; then
    _stall_sec="$FINAL_STALL_TIME"
  fi
  _resume_from=0
  if [ "$_dl_resume" -eq 1 ] && [ -f "$_dl_out" ]; then
    _resume_from="$(wc -c < "$_dl_out" | tr -d ' ')"
    [ -n "$_resume_from" ] || _resume_from=0
  fi

  set -- --max-redirect=0 --tries=1 --timeout="$_stall_sec" -O "$_dl_out"
  case "$_dl_url" in https://*) set -- "$@" --https-only ;; esac
  if [ "$_dl_progress" -eq 1 ] && [ -t 2 ]; then
    set -- "$@" --progress=bar:force
  else
    set -- "$@" -q
  fi
  if [ "$_resume_from" -gt 0 ]; then
    set -- "$@" -c
  fi

  rm -f "$_dl_err"
  _wget_rc=0
  if [ "$_dl_progress" -eq 1 ] && [ -t 2 ]; then
    wget "$@" "$_dl_url" || _wget_rc=$?
  else
    wget "$@" "$_dl_url" 2>"$_dl_err" || _wget_rc=$?
  fi
  if [ "$_wget_rc" -eq 0 ]; then
    rm -f "$_dl_err"
    return 0
  fi
  _err_msg=""
  if [ -s "$_dl_err" ]; then
    _err_msg="$(tr '\r\n' ' ' < "$_dl_err" | sed 's/[[:space:]]\+/ /g; s/^ //; s/ $//' | cut -c1-160)"
  fi
  rm -f "$_dl_err"
  if [ "$_resume_from" -gt 0 ] && [ "$_wget_rc" -eq 8 ]; then
    rm -f "$_dl_out"
    LAST_DL_ERR="wget range/server error (exit 8)"
    return 22
  fi
  if [ -n "$_err_msg" ]; then
    LAST_DL_ERR="$_err_msg"
  else
    LAST_DL_ERR="wget exit $_wget_rc"
  fi
  return 1
}

download_resilient() {
  _dr_url="$1"
  _dr_out="$2"
  _dr_timeout="$3"
  _dr_is_final="$4"
  _dr_progress="$5"
  _dr_resume="$6"

  if ! is_allowed_target_url "$_dr_url"; then
    LAST_DL_ERR="untrusted URL: $_dr_url"
    return 4
  fi

  case "$_dr_url" in
    file://*)
      if command -v curl >/dev/null 2>&1; then
        _f_rc=0
        curl -fsSL "$_dr_url" -o "$_dr_out" 2>/dev/null || _f_rc=$?
        [ "$_f_rc" -eq 0 ] && return 0
        LAST_DL_ERR="local file fetch failed (exit $_f_rc)"
        return 1
      fi
      ;;
  esac

  _max_attempts=2
  if [ "$_dr_resume" -eq 1 ]; then
    _max_attempts=3
  fi

  _attempt=1
  while [ "$_attempt" -le "$_max_attempts" ]; do
    if [ "$_attempt" -gt 1 ]; then
      _part_sz=0
      if [ "$_dr_resume" -eq 1 ] && [ -f "$_dr_out" ]; then
        _part_sz="$(wc -c < "$_dr_out" | tr -d ' ')"
        [ -n "$_part_sz" ] || _part_sz=0
      fi
      if [ "$_part_sz" -gt 0 ]; then
        say_i18n "  连接中断，正在断点续传重试（第 %s/%s 次）..." "  Connection interrupted; resuming download (attempt %s/%s)..." "$_attempt" "$_max_attempts"
      else
        say_i18n "  正在重试下载（第 %s/%s 次）..." "  Retrying download (attempt %s/%s)..." "$_attempt" "$_max_attempts"
      fi
    fi

    _dl_rc=0
    if command -v curl >/dev/null 2>&1; then
      download_once_curl "$_dr_url" "$_dr_out" "$_dr_timeout" "$_dr_is_final" "$_dr_progress" "$_dr_resume" || _dl_rc=$?
    elif command -v wget >/dev/null 2>&1; then
      download_once_wget "$_dr_url" "$_dr_out" "$_dr_timeout" "$_dr_is_final" "$_dr_progress" "$_dr_resume" || _dl_rc=$?
    else
      die_i18n 5 "需要 curl 或 wget" "curl or wget is required"
    fi

    if [ "$_dl_rc" -eq 0 ]; then
      return 0
    fi
    if [ "$_dl_rc" -eq 4 ]; then
      rm -f "$_dr_out"
      return 4
    fi
    if [ "$_dl_rc" -eq 22 ]; then
      rm -f "$_dr_out"
      say_i18n "  服务端不支持分段续传，已清空临时文件从头重拉..." "  Server ignored range request; restarting clean download from byte 0..."
      _attempt=$((_attempt + 1))
      continue
    fi

    case "$LAST_DL_ERR" in
      *"HTTP 404"*|*"HTTP 403"*|*"HTTP 401"*)
        rm -f "$_dr_out"
        return 1
        ;;
      *"speed below threshold"*|*"exit 28"*)
        if [ "$_dr_is_final" -eq 0 ]; then
          rm -f "$_dr_out"
          return 1
        fi
        ;;
    esac
    if [ "$_dr_resume" -eq 0 ]; then
      rm -f "$_dr_out"
    fi
    _attempt=$((_attempt + 1))
  done
  return 1
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d' ' -f1
  else
    die_i18n 5 "需要 sha256sum 或 shasum" "sha256sum or shasum is required"
  fi
}

manifest_field() {
  awk -v want_platform="$3" -v want_arch="$4" -v want_field="$2" '
    BEGIN { in_obj = 0; platform = ""; arch = ""; kind = ""; value = "" }
    /^[[:space:]]*\{/ { in_obj = 1; platform = ""; arch = ""; kind = ""; value = ""; next }
    /^[[:space:]]*\}/ {
      if (in_obj && kind == "runtime" && platform == want_platform && arch == want_arch) {
        print value
        exit
      }
      in_obj = 0
      next
    }
    in_obj && /"kind"[[:space:]]*:/     { gsub(/.*:[[:space:]]*"|".*/, ""); kind = $0 }
    in_obj && /"platform"[[:space:]]*:/ { gsub(/.*:[[:space:]]*"|".*/, ""); platform = $0 }
    in_obj && /"arch"[[:space:]]*:/     { gsub(/.*:[[:space:]]*"|".*/, ""); arch = $0 }
    in_obj && $0 ~ "\"" want_field "\"[[:space:]]*:" {
      line = $0
      sub(/^[^:]*:[[:space:]]*/, "", line)
      sub(/[[:space:]]*,[[:space:]]*$/, "", line)
      sub(/[[:space:]]*$/, "", line)
      gsub(/^"|"$/, "", line)
      value = line
    }
  ' "$1"
}

json_top_level_field() {
  _jtf_file="$1"
  _jtf_key="$2"
  [ -f "$_jtf_file" ] || return 0
  awk -v want_key="$_jtf_key" '
    BEGIN {
      depth = 0; in_str = 0; esc = 0; expect_val = 0; cur_key = ""; tok = ""; reading_str = 0
      raw_val = ""; reading_num = 0
    }
    {
      line = $0 "\n"
      n = length(line)
      for (i = 1; i <= n; i++) {
        c = substr(line, i, 1)
        if (in_str) {
          if (esc) {
            if (reading_str) tok = tok c
            esc = 0
          } else if (c == "\\") {
            esc = 1
          } else if (c == "\"") {
            in_str = 0
            if (depth == 1 && expect_val == 0) {
              cur_key = tok
            } else if (depth == 1 && expect_val == 2) {
              if (cur_key == want_key) {
                print tok
                exit 0
              }
              expect_val = 0
              cur_key = ""
            }
            tok = ""
            reading_str = 0
          } else {
            if (reading_str) tok = tok c
          }
          continue
        }
        if (reading_num) {
          if (c ~ /[0-9A-Za-z._+-]/) {
            raw_val = raw_val c
            continue
          } else {
            reading_num = 0
            if (depth == 1 && expect_val == 2 && cur_key == want_key) {
              if (raw_val != "null") {
                print raw_val
              }
              exit 0
            }
            expect_val = 0
            cur_key = ""
          }
        }
        if (c == "\"") {
          in_str = 1
          esc = 0
          tok = ""
          if (depth == 1 && (expect_val == 0 || expect_val == 2)) {
            reading_str = 1
          } else {
            reading_str = 0
          }
        } else if (c == "{" || c == "[") {
          if (depth == 1 && expect_val == 2) {
            expect_val = 0
            cur_key = ""
          }
          depth++
        } else if (c == "}" || c == "]") {
          depth--
          if (depth == 1) {
            expect_val = 0
            cur_key = ""
          }
        } else if (depth == 1 && c == ":" && cur_key != "") {
          expect_val = 2
        } else if (depth == 1 && c == ",") {
          expect_val = 0
          cur_key = ""
        } else if (depth == 1 && expect_val == 2 && c ~ /[0-9A-Za-z-]/) {
          reading_num = 1
          raw_val = c
        }
      }
    }
  ' "$_jtf_file"
}

sanitize_version_segment() {
  _sv_raw="$1"
  _sv_clean="$(printf '%s' "$_sv_raw" | tr -cd '0-9A-Za-z._-')"
  case "$_sv_clean" in
    [0-9A-Za-z]*) ;;
    *) _sv_clean="0.0.0" ;;
  esac
  case "$_sv_clean" in
    "."|".."|"") _sv_clean="0.0.0" ;;
  esac
  printf '%s' "$_sv_clean" | cut -c1-64
}

sanitize_platform_segment() {
  case "${1:-}" in
    darwin|linux) printf '%s' "$1" ;;
    *) os_name ;;
  esac
}

sanitize_arch_segment() {
  case "${1:-}" in
    arm64|x64) printf '%s' "$1" ;;
    *) cpu_arch ;;
  esac
}

sanitize_build_digits() {
  _sb_raw="${1:-}"
  case "$_sb_raw" in
    ''|*[!0-9]*) return 0 ;;
  esac
  if [ "${#_sb_raw}" -gt 10 ]; then
    return 0
  fi
  printf '%s' "$_sb_raw"
}

make_safe_version_dir_name() {
  _mvd_ver="$(sanitize_version_segment "${1:-0.0.0}")"
  _mvd_build="$(sanitize_build_digits "${2:-}")"
  _mvd_plat="$(sanitize_platform_segment "${3:-}")"
  _mvd_arch="$(sanitize_arch_segment "${4:-}")"
  if [ -n "$_mvd_build" ]; then
    _mvd_suffix="-b${_mvd_build}-${_mvd_plat}-${_mvd_arch}"
  else
    _mvd_suffix="-${_mvd_plat}-${_mvd_arch}"
  fi
  # Keep final directory name <= 128 chars (leaving room for -legacy-<pid> if needed).
  _mvd_max_ver=$((96 - ${#_mvd_suffix}))
  [ "$_mvd_max_ver" -ge 1 ] || _mvd_max_ver=16
  _mvd_ver="$(printf '%s' "$_mvd_ver" | cut -c1-"$_mvd_max_ver")"
  case "$_mvd_ver" in
    [0-9A-Za-z]*) ;;
    *) _mvd_ver="0.0.0" ;;
  esac
  printf '%s%s' "$_mvd_ver" "$_mvd_suffix"
}

resolve_data_dir() {
  if [ -n "${ONE_MEMORY_DATA_DIR:-}" ]; then
    printf '%s' "$ONE_MEMORY_DATA_DIR"
  elif [ -n "${MEMCLOUD_DATA_DIR:-}" ]; then
    printf '%s' "$MEMCLOUD_DATA_DIR"
  elif [ -d "$HOME/.memcloud-data" ]; then
    printf '%s' "$HOME/.memcloud-data"
  elif [ -d "$HOME/.one-memory" ]; then
    printf '%s' "$HOME/.one-memory"
  else
    printf '%s' "$HOME/.memcloud-data"
  fi
}

acquire_install_lock() {
  _lock_data_dir="$(resolve_data_dir)"
  [ -n "$_lock_data_dir" ] || return 0
  mkdir -p "$_lock_data_dir" 2>/dev/null || die_i18n 12 "无法创建数据目录：%s" "Failed to create data directory: %s" "$_lock_data_dir"
  chmod 700 "$_lock_data_dir" 2>/dev/null || :
  _lock_dir="$_lock_data_dir/auto-update.lock"
  _reclaim_dir="${_lock_dir}.reclaim.lock"
  _waited=0
  _max_wait="${LOCK_WAIT_SEC:-15}"
  case "$_max_wait" in ''|*[!0-9]*) _max_wait=15 ;; esac

  while :; do
    if mkdir -m 700 "$_lock_dir" 2>/dev/null; then
      # Record lock ownership immediately so EXIT/INT/TERM trap always cleans up.
      INSTALL_LOCK_HELD="$_lock_dir"
      _now_iso="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf '1970-01-01T00:00:00Z')"
      _owner_tmp="$_lock_dir/.owner.$$"
      if printf '{"pid":%s,"created_at":"%s"}\n' "$$" "$_now_iso" > "$_owner_tmp" 2>/dev/null; then
        chmod 600 "$_owner_tmp" 2>/dev/null || :
        mv -f "$_owner_tmp" "$_lock_dir/owner.json" 2>/dev/null || rm -f "$_owner_tmp" 2>/dev/null || :
      else
        rm -f "$_owner_tmp" 2>/dev/null || :
      fi
      return 0
    fi

    # Clear orphaned reclaim guard (>30s via node, or >1m portable find fallback when node is absent).
    if [ -d "$_reclaim_dir" ] && [ ! -L "$_reclaim_dir" ]; then
      _reclaim_age_ok="0"
      if command -v node >/dev/null 2>&1; then
        _reclaim_age_ok="$(node -e '
          const fs = require("node:fs");
          try { const s = fs.lstatSync(process.argv[1]); if (!s.isSymbolicLink() && s.isDirectory() && Date.now() - s.mtimeMs > 30000) process.exit(0); } catch {}
          process.exit(1);
        ' "$_reclaim_dir" 2>/dev/null && printf '1' || printf '0')"
      elif [ -n "$(find "$_reclaim_dir" -maxdepth 0 -mmin +1 2>/dev/null || :)" ]; then
        _reclaim_age_ok="1"
      fi
      if [ "$_reclaim_age_ok" = "1" ]; then
        rmdir "$_reclaim_dir" 2>/dev/null || :
      fi
    fi

    # Serialize stale-lock reclamation behind `${_lock_dir}.reclaim.lock` (matching upgrade-lock.ts).
    if [ -d "$_lock_dir" ] && [ ! -L "$_lock_dir" ]; then
      if mkdir -m 700 "$_reclaim_dir" 2>/dev/null; then
        INSTALL_RECLAIM_LOCK_HELD="$_reclaim_dir"
        _reclaimed=0
        if [ -d "$_lock_dir" ] && [ ! -L "$_lock_dir" ]; then
          if [ -f "$_lock_dir/owner.json" ] && [ ! -L "$_lock_dir/owner.json" ]; then
            _owner_pid="$(json_top_level_field "$_lock_dir/owner.json" pid 2>/dev/null || :)"
            case "$_owner_pid" in
              ''|*[!0-9]*)
                _corrupt_old="$(find "$_lock_dir/owner.json" -mmin +1 2>/dev/null || :)"
                if [ -n "$_corrupt_old" ]; then
                  _stale_dir="${_lock_dir}.stale.$$"
                  if mv "$_lock_dir" "$_stale_dir" 2>/dev/null; then
                    rm -rf "$_stale_dir" 2>/dev/null || :
                    _reclaimed=1
                  fi
                fi
                ;;
              *)
                if [ "$_owner_pid" -gt 1 ] && ! kill -0 "$_owner_pid" 2>/dev/null; then
                  _stale_dir="${_lock_dir}.stale.$$"
                  if mv "$_lock_dir" "$_stale_dir" 2>/dev/null; then
                    rm -rf "$_stale_dir" 2>/dev/null || :
                    _reclaimed=1
                  fi
                fi
                ;;
            esac
          elif [ ! -e "$_lock_dir/owner.json" ] && [ ! -L "$_lock_dir/owner.json" ]; then
            _empty_old="$(find "$_lock_dir" -maxdepth 0 -mmin +1 2>/dev/null || :)"
            if [ -n "$_empty_old" ]; then
              _stale_dir="${_lock_dir}.stale.$$"
              if mv "$_lock_dir" "$_stale_dir" 2>/dev/null; then
                rm -rf "$_stale_dir" 2>/dev/null || :
                _reclaimed=1
              fi
            fi
          fi
        fi
        rmdir "$_reclaim_dir" 2>/dev/null || :
        INSTALL_RECLAIM_LOCK_HELD=""
        if [ "$_reclaimed" -eq 1 ]; then
          continue
        fi
      fi
    fi

    if [ "$_waited" -ge "$_max_wait" ]; then
      die_i18n 12 \
        "另一项连接器更新或安装任务正在进行中（锁目录：%s），请稍后重试" \
        "Another connector update or install is already in progress (lock: %s); please retry later" \
        "$_lock_dir"
    fi
    sleep 1 2>/dev/null || die_i18n 12 \
      "另一项连接器更新或安装任务正在进行中（锁目录：%s），请稍后重试" \
      "Another connector update or install is already in progress (lock: %s); please retry later" \
      "$_lock_dir"
    _waited=$((_waited + 1))
  done
}

validate_manifest_file() {
  _vm_file="$1"
  _vm_plat="$2"
  _vm_arch="$3"
  schema="$(json_top_level_field "$_vm_file" schema_version)"
  [ "$schema" = "1" ] || return 7
  manifest_version="$(json_top_level_field "$_vm_file" version)"
  manifest_build="$(json_top_level_field "$_vm_file" build_number)"
  artifact_url="$(manifest_field "$_vm_file" url "$_vm_plat" "$_vm_arch")"
  artifact_sha="$(manifest_field "$_vm_file" sha256 "$_vm_plat" "$_vm_arch")"
  artifact_name="$(manifest_field "$_vm_file" filename "$_vm_plat" "$_vm_arch")"
  artifact_bytes="$(manifest_field "$_vm_file" bytes "$_vm_plat" "$_vm_arch")"
  [ -n "$artifact_url" ] && [ -n "$artifact_sha" ] || return 8
  return 0
}

verify_artifact() {
  artifact="$1"
  expected_sha="$2"
  expected_bytes="$3"

  if [ -n "$expected_bytes" ]; then
    actual_bytes="$(wc -c < "$artifact" | tr -d ' ')"
    if [ "$actual_bytes" != "$expected_bytes" ]; then
      if is_zh; then
        printf '制品大小不符（期望 %s，实际 %s）\n' "$expected_bytes" "$actual_bytes" >&2
      else
        printf 'Artifact size mismatch (expected %s, got %s)\n' "$expected_bytes" "$actual_bytes" >&2
      fi
      return 9
    fi
  fi

  actual_sha="$(sha256_of "$artifact")"
  if [ "$actual_sha" != "$expected_sha" ]; then
    if is_zh; then
      printf 'SHA-256 不符（期望 %s，实际 %s）\n' "$expected_sha" "$actual_sha" >&2
    else
      printf 'SHA-256 mismatch (expected %s, got %s)\n' "$expected_sha" "$actual_sha" >&2
    fi
    return 10
  fi
  return 0
}

install_artifact() {
  artifact="$1"
  target="$2"
  _ia_outer_ver="${3:-}"
  _ia_outer_build="${4:-}"
  _ia_plat="${5:-}"
  _ia_arch="${6:-}"
  PREVIOUS_VERSION_DIR=""

  mkdir -p "$target"
  target=$(CDPATH= cd -- "$target" && pwd -L)
  chmod 700 "$target" 2>/dev/null || :
  mkdir -p "$target/versions"
  chmod 700 "$target/versions" 2>/dev/null || :

  staging="$target/.staging.$$"
  rm -rf "$staging"
  mkdir -p "$staging"
  start_spinner "正在解压安装文件..." "Extracting files..."
  _tar_rc=0
  tar -xzf "$artifact" -C "$staging" --strip-components=1 || _tar_rc=$?
  stop_spinner
  if [ "$_tar_rc" -ne 0 ]; then
    rm -rf "$staging"
    die_i18n 10 "解包失败" "Failed to extract archive"
  fi

  _installed_cli=""
  if [ -x "$staging/bin/memcloud" ]; then
    _installed_cli="memcloud"
  elif [ -x "$staging/bin/one-memory" ]; then
    _installed_cli="one-memory"
  else
    rm -rf "$staging"
    die_i18n 10 \
      "制品里没有 bin/memcloud，不是有效的 runtime" \
      "Archive does not contain bin/memcloud; not a valid runtime"
  fi

  # Prefer payload manifest.json over outer release-manifest metadata.
  _ia_ver=""
  _ia_build=""
  _ia_m_plat=""
  _ia_m_arch=""
  if [ -f "$staging/manifest.json" ] && [ ! -L "$staging/manifest.json" ]; then
    _ia_ver="$(json_top_level_field "$staging/manifest.json" version)"
    _ia_build="$(json_top_level_field "$staging/manifest.json" build_number)"
    _ia_m_plat="$(json_top_level_field "$staging/manifest.json" platform)"
    _ia_m_arch="$(json_top_level_field "$staging/manifest.json" arch)"
  fi
  [ -n "$_ia_ver" ] || _ia_ver="$_ia_outer_ver"
  [ -n "$_ia_build" ] || _ia_build="$_ia_outer_build"
  _ia_plat="$(sanitize_platform_segment "${_ia_plat:-$_ia_m_plat}")"
  _ia_arch="$(sanitize_arch_segment "${_ia_arch:-$_ia_m_arch}")"
  _ia_version_id="$(make_safe_version_dir_name "${_ia_ver:-0.0.0}" "$_ia_build" "$_ia_plat" "$_ia_arch")"
  _ia_version_dir="$target/versions/$_ia_version_id"

  # Inspect existing `current` before moving anything.
  _migrated_legacy_dir=""
  if [ -L "$target/current" ]; then
    _prev_raw="$(readlink "$target/current" 2>/dev/null || :)"
    _prev_cand=""
    case "$_prev_raw" in
      versions/*) _prev_cand="${_prev_raw#versions/}" ;;
      "$target"/versions/*) _prev_cand="${_prev_raw#"$target"/versions/}" ;;
    esac
    case "$_prev_cand" in
      ""|"."|".."|*/*) _prev_cand="" ;;
    esac
    if [ -n "$_prev_cand" ] && [ -d "$target/versions/$_prev_cand" ] && [ ! -L "$target/versions/$_prev_cand" ]; then
      PREVIOUS_VERSION_DIR="$_prev_cand"
    fi
  elif [ -d "$target/current" ]; then
    # Legacy flat `$target/current` directory: migrate into `$target/versions/<legacyId>`
    # BEFORE swapping the relative symlink so `mv` cannot nest inside the directory.
    _leg_ver=""
    _leg_build=""
    _leg_plat="$_ia_plat"
    _leg_arch="$_ia_arch"
    if [ -f "$target/current/manifest.json" ] && [ ! -L "$target/current/manifest.json" ]; then
      _leg_ver="$(json_top_level_field "$target/current/manifest.json" version)"
      _leg_build="$(json_top_level_field "$target/current/manifest.json" build_number)"
      _leg_m_plat="$(json_top_level_field "$target/current/manifest.json" platform)"
      _leg_m_arch="$(json_top_level_field "$target/current/manifest.json" arch)"
      [ -z "$_leg_m_plat" ] || _leg_plat="$(sanitize_platform_segment "$_leg_m_plat")"
      [ -z "$_leg_m_arch" ] || _leg_arch="$(sanitize_arch_segment "$_leg_m_arch")"
    fi
    if [ -n "$_leg_ver" ]; then
      _leg_id="$(make_safe_version_dir_name "$_leg_ver" "$_leg_build" "$_leg_plat" "$_leg_arch")"
    else
      _leg_id="legacy-${_leg_plat}-${_leg_arch}-$$"
    fi
    if [ "$_leg_id" = "$_ia_version_id" ] || [ -e "$target/versions/$_leg_id" ] || [ -L "$target/versions/$_leg_id" ]; then
      _leg_base="$(printf '%s' "$_leg_id" | cut -c1-96)"
      _leg_try="${_leg_base}-legacy-$$"
      _leg_n=1
      while [ "$_leg_try" = "$_ia_version_id" ] || [ -e "$target/versions/$_leg_try" ] || [ -L "$target/versions/$_leg_try" ]; do
        _leg_try="${_leg_base}-legacy-$$-${_leg_n}"
        _leg_n=$((_leg_n + 1))
      done
      _leg_id="$_leg_try"
    fi
    if ! mv "$target/current" "$target/versions/$_leg_id"; then
      rm -rf "$staging"
      die_i18n 10 "迁移旧版本目录失败" "Failed to migrate previous runtime directory"
    fi
    _migrated_legacy_dir="$_leg_id"
    PREVIOUS_VERSION_DIR="$_leg_id"
  fi

  # Move staged version into `$target/versions/<versionId>` (preserving any distinct previous version).
  _same_backup=""
  if [ -e "$_ia_version_dir" ] || [ -L "$_ia_version_dir" ]; then
    _same_backup="$target/versions/.replaced.${_ia_version_id}.$$"
    rm -rf "$_same_backup"
    if ! mv "$_ia_version_dir" "$_same_backup"; then
      rm -rf "$staging"
      if [ -n "$_migrated_legacy_dir" ] && [ ! -e "$target/current" ] && [ -d "$target/versions/$_migrated_legacy_dir" ]; then
        mv "$target/versions/$_migrated_legacy_dir" "$target/current" || :
      fi
      die_i18n 10 "替换同版本目录失败" "Failed to stage existing version directory"
    fi
    if [ "$PREVIOUS_VERSION_DIR" = "$_ia_version_id" ]; then
      PREVIOUS_VERSION_DIR=""
    fi
  fi

  if ! mv "$staging" "$_ia_version_dir"; then
    rm -rf "$staging"
    if [ -n "$_same_backup" ] && [ -e "$_same_backup" ] && [ ! -e "$_ia_version_dir" ]; then
      mv "$_same_backup" "$_ia_version_dir" || :
    fi
    if [ -n "$_migrated_legacy_dir" ] && [ ! -e "$target/current" ] && [ -d "$target/versions/$_migrated_legacy_dir" ]; then
      mv "$target/versions/$_migrated_legacy_dir" "$target/current" || :
    fi
    die_i18n 10 "安装新版本目录失败" "Failed to install new runtime version directory"
  fi

  # Atomically point `$target/current` via a relative symlink `versions/<versionId>`.
  # Note: plain `mv -f tmp current` follows an existing directory symlink on BSD/GNU
  # and nests `tmp` inside the old target! Use `mv -Tf` (Linux), `node renameSync`
  # (macOS real bundle), or `ln -sfn` (POSIX fallback).
  _tmp_link="$target/.current.tmp.$$"
  rm -f "$_tmp_link"
  if ! ln -s "versions/$_ia_version_id" "$_tmp_link"; then
    rm -f "$_tmp_link"
    if [ -n "$_migrated_legacy_dir" ] && [ ! -e "$target/current" ] && [ -d "$target/versions/$_migrated_legacy_dir" ]; then
      mv "$target/versions/$_migrated_legacy_dir" "$target/current" || :
    fi
    die_i18n 10 "创建版本链接失败" "Failed to create current symlink"
  fi
  _swap_ok=0
  if mv -Tf "$_tmp_link" "$target/current" 2>/dev/null; then
    _swap_ok=1
  elif [ -x "$_ia_version_dir/bin/node" ] && "$_ia_version_dir/bin/node" -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$_tmp_link" "$target/current" 2>/dev/null; then
    _swap_ok=1
  else
    rm -f "$_tmp_link"
    if ln -sfn "versions/$_ia_version_id" "$target/current"; then
      _swap_ok=1
    fi
  fi
  if [ "$_swap_ok" -ne 1 ]; then
    rm -f "$_tmp_link"
    if [ -n "$_migrated_legacy_dir" ] && [ ! -e "$target/current" ] && [ -d "$target/versions/$_migrated_legacy_dir" ]; then
      mv "$target/versions/$_migrated_legacy_dir" "$target/current" || :
    fi
    die_i18n 10 "激活新版本目录失败" "Failed to activate new runtime directory"
  fi

  # Remove only a same-version overwrite backup; never delete a distinct previous version.
  if [ -n "$_same_backup" ] && [ -e "$_same_backup" ]; then
    rm -rf "$_same_backup" 2>/dev/null || :
  fi

  mkdir -p "$target/bin"
  rm -f "$target/bin/one-memory"
  ln -sf "$target/current/bin/$_installed_cli" "$target/bin/$PRODUCT"
}

resolve_artifact_url() {
  local artifact_url="$1"
  local manifest_url="$2"
  case "$artifact_url" in
    http://*|https://*|file://*) printf '%s' "$artifact_url"; return ;;
  esac
  local manifest_dir
  manifest_dir="$(dirname "$manifest_url")"
  printf '%s/%s' "$manifest_dir" "$artifact_url"
}

safe_path_directory() {
  local directory="$1" details owner mode
  case "$directory" in /*) ;; *) return 1 ;; esac
  case "$directory" in
    *'/../'*|*'/./'*|*/..|*/.|*\"*|*\\*|*'
'*|*"$(printf '\r')"*|*"$(printf '\t')"*) return 1 ;;
  esac
  [ -d "$directory" ] && [ ! -L "$directory" ] &&
    [ -w "$directory" ] && [ -x "$directory" ] || return 1
  case "$(uname -s)" in
    Darwin) details=$(stat -f '%u %Lp' "$directory") ;;
    *) details=$(stat -c '%u %a' "$directory") ;;
  esac
  owner=${details%% *}; mode=${details#* }
  [ "$owner" = "$(id -u)" ] || return 1
  case "$mode" in ''|*[!0-7]*) return 1 ;; esac
  [ "$((0$mode & 022))" -eq 0 ]
}

install_path_command() {
  local target="$INSTALL_DIR/current/bin/memcloud" legacy_target="$INSTALL_DIR/current/bin/one-memory" found directory rest link preferred=''
  [ -x "$target" ] || target="$legacy_target"
  local receipt="$INSTALL_DIR/path-links.json" temporary created_receipt=0
  local recorded_link='' recorded_target='' receipt_owned_root=0
  case "$INSTALL_DIR" in /*) ;; *) return 1 ;; esac
  case "$INSTALL_DIR" in *\"*|*\\*|*'
'*|*"$(printf '\r')"*|*"$(printf '\t')"*) return 1 ;; esac
  [ -x "$target" ] || return 1
  if [ -f "$receipt" ] && [ ! -L "$receipt" ]; then
    recorded_link=$(sed -n 's/.*"path":"\([^"]*\)","target":"\([^"]*\)".*/\1/p' "$receipt" | head -1)
    recorded_target=$(sed -n 's/.*"path":"\([^"]*\)","target":"\([^"]*\)".*/\2/p' "$receipt" | head -1)
    if grep -Fq "\"install_root\":\"$INSTALL_DIR\"" "$receipt" 2>/dev/null; then
      receipt_owned_root=1
    fi
    if [ "$receipt_owned_root" -eq 1 ] && [ -n "$recorded_link" ] && [ -L "$recorded_link" ] &&
       [ "$(readlink "$recorded_link")" = "$legacy_target" ] && [ "$target" != "$legacy_target" ]; then
      if safe_path_directory "$(dirname "$recorded_link")"; then
        ln -sf "$target" "$recorded_link" || :
      fi
    fi
  fi
  found=$(command -v "$PRODUCT" 2>/dev/null || :)
  if [ -n "$found" ]; then
    if [ ! -L "$found" ] || { [ "$(readlink "$found")" != "$target" ] && [ "$(readlink "$found")" != "$legacy_target" ]; }; then
      say_i18n "  已有其他 memcloud 命令，未覆盖：%s" "  Existing memcloud command found; not overwriting: %s" "$found"
      return 1
    fi
  fi
  rest=${PATH-}
  case ":$rest:" in *":$HOME/.local/bin:"*)
    if safe_path_directory "$HOME/.local/bin"; then preferred="$HOME/.local/bin"; fi ;;
  esac
  if [ -n "$found" ] && [ -L "$found" ] && { [ "$(readlink "$found")" = "$target" ] || [ "$(readlink "$found")" = "$legacy_target" ]; }; then
    preferred=$(dirname "$found")
  fi
  if [ -n "$preferred" ]; then rest="$preferred:$rest"; fi
  while :; do
    case "$rest" in *:*) directory=${rest%%:*}; rest=${rest#*:} ;;
      *) directory=$rest; rest='' ;; esac
    if safe_path_directory "$directory"; then
      link="$directory/$PRODUCT"
      local upgrading_legacy=0
      if [ -e "$link" ] || [ -L "$link" ]; then
        if [ -L "$link" ] && [ "$(readlink "$link")" = "$legacy_target" ] && [ "$target" != "$legacy_target" ]; then
          upgrading_legacy=1
        elif [ ! -L "$link" ] || [ "$(readlink "$link")" != "$target" ]; then
          say_i18n "  已有同名文件，未覆盖：%s" "  Existing file found; not overwriting: %s" "$link"
          return 1
        else
          [ -f "$receipt" ] && [ ! -L "$receipt" ] || return 1
        fi
      fi
      [ ! -L "$receipt" ] || return 1
      temporary=$(mktemp "$INSTALL_DIR/.path-links.XXXXXX")
      chmod 600 "$temporary"
      printf '{"schema_version":1,"install_root":"%s","links":[{"path":"%s","target":"%s"}]}\n' \
        "$INSTALL_DIR" "$link" "$target" > "$temporary"
      if [ -e "$receipt" ]; then
        if [ "$upgrading_legacy" -eq 1 ]; then
          mv -f "$temporary" "$receipt"
        elif [ "$receipt_owned_root" -eq 1 ] && [ -L "$link" ] && [ "$(readlink "$link")" = "$target" ] &&
             { [ "$recorded_target" = "$legacy_target" ] || [ "$recorded_target" = "$target" ]; }; then
          mv -f "$temporary" "$receipt"
        elif ! cmp -s "$temporary" "$receipt"; then
          rm -f "$temporary"
          return 1
        else
          rm -f "$temporary"
        fi
      else
        mv "$temporary" "$receipt"
        created_receipt=1
      fi
      if [ "$upgrading_legacy" -eq 1 ] || [ ! -L "$link" ]; then
        if ! ln -sf "$target" "$link"; then
          [ "$created_receipt" -eq 0 ] || rm -f "$receipt"
          return 1
        fi
      fi
      found=$(command -v "$PRODUCT" 2>/dev/null || :)
      if [ "$found" != "$link" ]; then
        say_i18n "  短命令验证失败；请使用安装目录内的命令。" "  Command verification failed; use the binary in the install directory."
        return 1
      fi
      if [ "$(uname -s)" = "Darwin" ]; then
        start_spinner \
          "正在验证命令（首次运行 macOS 安全校验可能需要 10-60 秒）..." \
          "Verifying command (first-run macOS security check may take 10-60s)..."
      else
        start_spinner "正在验证命令..." "Verifying command..."
      fi
      _ver_rc=0
      "$PRODUCT" --version >/dev/null 2>&1 || _ver_rc=$?
      stop_spinner
      if [ "$_ver_rc" -ne 0 ]; then
        say_i18n "  短命令验证失败；请使用安装目录内的命令。" "  Command verification failed; use the binary in the install directory."
        return 1
      fi
      say_i18n "  已配置 %s，当前终端立即可用。" "  Linked %s — ready to use in this terminal." "$link"
      return 0
    fi
    [ -n "$rest" ] || break
  done
  return 1
}

add_to_path() {
  local bin_dir="$1"
  local profile is_zsh_shell=0
  case "${SHELL-}" in */zsh) is_zsh_shell=1 ;; esac
  if [ -n "${ZSH_VERSION-}" ] || [ -n "${ZDOTDIR-}" ] || { [ "$is_zsh_shell" -eq 1 ] && [ -f "$HOME/.zshrc" ]; }; then
    profile="${ZDOTDIR:-$HOME}/.zshrc"
  elif [ "$(uname -s)" = "Darwin" ] && [ -f "$HOME/.bash_profile" ]; then
    profile="$HOME/.bash_profile"
  elif [ -f "$HOME/.bashrc" ]; then
    profile="$HOME/.bashrc"
  elif [ "$is_zsh_shell" -eq 1 ]; then
    profile="${ZDOTDIR:-$HOME}/.zshrc"
  else
    profile="$HOME/.profile"
  fi
  case "$bin_dir" in
    *\$*|*\`*|*\\*|*\'*|*\"*|*'
'*|*"$(printf '\r')"*)
      say_i18n "  WARNING: 安装目录包含特殊字符，无法自动写入 shell profile。" \
        "  WARNING: Install directory contains special characters; cannot update shell profile automatically."
      say_i18n "           请手动配置 PATH，或使用安装目录内的绝对命令路径。" \
        "           Please add it to PATH manually or run the binary using its full path."
      return
      ;;
  esac
  local path_line path_tmp
  path_line=$(printf 'export PATH="%s:$PATH" %s' "$bin_dir" "$PATH_MARKER")
  if [ "$(grep -Fxc -- "$path_line" "$profile" 2>/dev/null || :)" = "1" ] &&
     [ "$(grep -Fc -- "$PATH_MARKER" "$profile" 2>/dev/null || :)" = "1" ]; then
    say_i18n "  PATH 已正确配置于 %s" "  PATH already configured in %s" "$profile"
  else
    path_tmp=$(mktemp "${TMPDIR:-/tmp}/memcloud-path.XXXXXX")
    if [ -f "$profile" ]; then
      awk '!/^export PATH=".*:\$PATH" # added by memcloud installer$/' "$profile" > "$path_tmp"
    fi
    printf '\n%s\n' "$path_line" >> "$path_tmp"
    cat "$path_tmp" > "$profile"
    rm -f "$path_tmp"
    say_i18n "  已更新 %s" "  Updated %s" "$profile"
  fi
  say_i18n '  当前终端不会自动刷新。请运行：. "%s"' '  Current terminal will not reload automatically. Run: . "%s"' "$profile"
  say_i18n '  或直接运行："%s/%s" connect' '  Or run directly: "%s/%s" connect' "$bin_dir" "$PRODUCT"
}

main() {
  check_baked_urls
  build_candidate_sources

  platform="$(os_name)"
  arch="$(cpu_arch)"

  say_i18n "Memory Cloud 连接器安装器" "Memory Cloud Connector Installer"
  say_i18n "  系统    %s" "  OS        %s" "$platform"
  say_i18n "  架构    %s" "  Arch      %s" "$arch"
  say_i18n "  目录    %s" "  Dir       %s" "$INSTALL_DIR"
  say_i18n "  清单    %s" "  Manifest  %s" "$MANIFEST_URL"
  if [ "$CONNECT" -eq 1 ]; then
    say_i18n "  云端    %s" "  Cloud     %s" "$CLOUD_URL"
  fi
  say ""

  if [ "$DRY_RUN" -eq 1 ]; then
    say_i18n "（--dry-run：不下载、不写入）" "(--dry-run: no downloads or writes)"
    exit 0
  fi

  workdir="$(mktemp -d "${TMPDIR:-/tmp}/memcloud-install.XXXXXX")"
  trap 'cleanup_installer' EXIT INT TERM

  _total_sources=0
  _old_ifs="$IFS"
  IFS='|'
  for _u in $CANDIDATE_URLS; do
    _total_sources=$((_total_sources + 1))
  done
  IFS="$_old_ifs"

  _active_idx=0
  _active_manifest_url=""
  _idx=0
  _source_errors=""
  _schema_err_rc=0

  _old_ifs="$IFS"
  IFS='|'
  for _cand in $CANDIDATE_URLS; do
    IFS="$_old_ifs"
    _idx=$((_idx + 1))
    _is_final=0
    [ "$_idx" -eq "$_total_sources" ] && _is_final=1
    _host="$(url_host_label "$_cand")"

    say_i18n "→ 取 release manifest（来源：%s）" "→ Fetching release manifest (source: %s)" "$_host"
    start_spinner "正在获取版本清单..." "Fetching release manifest..."
    _fetch_rc=0
    rm -f "$workdir/release-manifest.json"
    download_resilient "$_cand" "$workdir/release-manifest.json" 30 "$_is_final" 0 0 || _fetch_rc=$?
    stop_spinner

    if [ "$_fetch_rc" -ne 0 ]; then
      _source_errors="${_source_errors}${_host}: manifest ${LAST_DL_ERR}\n"
      if [ "$_is_final" -eq 0 ]; then
        say_i18n "  主下载源不可达，正在切换到备用下载源..." "  Download source unreachable; switching to fallback source..."
      fi
      IFS='|'
      continue
    fi

    _val_rc=0
    validate_manifest_file "$workdir/release-manifest.json" "$platform" "$arch" || _val_rc=$?
    if [ "$_val_rc" -eq 0 ]; then
      _active_idx="$_idx"
      _active_manifest_url="$_cand"
      break
    fi
    _schema_err_rc="$_val_rc"
    _source_errors="${_source_errors}${_host}: invalid manifest (code $_val_rc)\n"
    if [ "$_is_final" -eq 0 ]; then
      say_i18n "  当前源清单无效，正在切换到备用下载源..." "  Manifest invalid from source; switching to fallback source..."
    fi
    IFS='|'
  done
  IFS="$_old_ifs"

  if [ "$_active_idx" -eq 0 ]; then
    if [ -n "$_source_errors" ]; then
      printf '%b' "$_source_errors" >&2
    fi
    if [ "$_schema_err_rc" -eq 7 ]; then
      die_i18n 7 "manifest schema_version 不是 1" "manifest schema_version is not 1"
    elif [ "$_schema_err_rc" -eq 8 ]; then
      die_i18n 8 "manifest 里没有 %s/%s 的 runtime 制品" "No runtime artifact found in manifest for %s/%s" "$platform" "$arch"
    fi
    die_i18n 6 "manifest 下载失败" "Failed to download manifest"
  fi

  _artifact_ok=0
  _prev_artifact_path=""
  _idx=0
  _old_ifs="$IFS"
  IFS='|'
  for _cand in $CANDIDATE_URLS; do
    IFS="$_old_ifs"
    _idx=$((_idx + 1))
    if [ "$_idx" -lt "$_active_idx" ]; then
      IFS='|'
      continue
    fi
    _is_final=0
    [ "$_idx" -eq "$_total_sources" ] && _is_final=1
    _host="$(url_host_label "$_cand")"

    if [ "$_idx" -ne "$_active_idx" ] && [ -n "$_prev_artifact_path" ]; then
      rm -f "$_prev_artifact_path"
    fi

    _use_name="${artifact_name:-memcloud-runtime-${platform}-${arch}.tar.gz}"
    _use_sha="$artifact_sha"
    _use_bytes="$artifact_bytes"
    _use_ver="$manifest_version"
    _use_build="$manifest_build"
    if [ "$_idx" -eq "$_active_idx" ]; then
      _dl_art_url="$(resolve_artifact_url "$artifact_url" "$_cand")"
    else
      case "$artifact_url" in
        http://*|https://*|file://*) _locked_rel="$_use_name" ;;
        *) _locked_rel="$artifact_url" ;;
      esac
      _dl_art_url="$(resolve_artifact_url "$_locked_rel" "$_cand")"
    fi

    _dest="$workdir/$_use_name"
    _prev_artifact_path="$_dest"
    say_i18n "→ 下载 %s（来源：%s）" "→ Downloading %s (source: %s)" "$_use_name" "$_host"

    _art_rc=0
    download_resilient "$_dl_art_url" "$_dest" "$MAX_DOWNLOAD_TIME" "$_is_final" 1 1 || _art_rc=$?

    if [ "$_art_rc" -ne 0 ] && [ "$_idx" -ne "$_active_idx" ]; then
      case "$LAST_DL_ERR" in
        *"HTTP 404"*)
          rm -f "$_dest" "$workdir/release-manifest.json"
          _fb_rc=0
          download_resilient "$_cand" "$workdir/release-manifest.json" 30 "$_is_final" 0 0 || _fb_rc=$?
          if [ "$_fb_rc" -eq 0 ] && validate_manifest_file "$workdir/release-manifest.json" "$platform" "$arch"; then
            _use_name="${artifact_name:-memcloud-runtime-${platform}-${arch}.tar.gz}"
            _use_sha="$artifact_sha"
            _use_bytes="$artifact_bytes"
            _use_ver="$manifest_version"
            _use_build="$manifest_build"
            _dest="$workdir/$_use_name"
            _prev_artifact_path="$_dest"
            _dl_art_url="$(resolve_artifact_url "$artifact_url" "$_cand")"
            say_i18n "→ 从备用清单下载 %s（来源：%s）" "→ Downloading %s from fallback manifest (source: %s)" "$_use_name" "$_host"
            _art_rc=0
            download_resilient "$_dl_art_url" "$_dest" "$MAX_DOWNLOAD_TIME" "$_is_final" 1 1 || _art_rc=$?
          fi
          ;;
      esac
    fi

    if [ "$_art_rc" -ne 0 ]; then
      rm -f "$_dest"
      _source_errors="${_source_errors}${_host}: ${LAST_DL_ERR}\n"
      if [ "$_is_final" -eq 0 ]; then
        say_i18n "  主下载源不可达或速度过慢，正在切换到备用下载源..." "  Download source unreachable or too slow; switching to fallback source..."
      fi
      IFS='|'
      continue
    fi

    say_i18n "→ 校验大小与 SHA-256" "→ Verifying size and SHA-256"
    start_spinner "正在校验文件大小与 SHA-256..." "Verifying size and SHA-256..."
    _verify_rc=0
    verify_artifact "$_dest" "$_use_sha" "$_use_bytes" || _verify_rc=$?
    stop_spinner
    if [ "$_verify_rc" -eq 0 ]; then
      artifact_name="$_use_name"
      manifest_version="$_use_ver"
      manifest_build="$_use_build"
      _artifact_ok=1
      break
    fi

    rm -f "$_dest"
    _source_errors="${_source_errors}${_host}: checksum or size verification failed\n"
    if [ "$_is_final" -eq 0 ]; then
      say_i18n "  制品校验失败，正在切换到备用下载源..." "  Artifact verification failed; switching to fallback source..."
    fi
    IFS='|'
  done
  IFS="$_old_ifs"

  if [ "$_artifact_ok" -ne 1 ]; then
    if [ -n "$_source_errors" ]; then
      printf '%b' "$_source_errors" >&2
    fi
    die_i18n 6 "制品下载失败（全部下载源均不可用）" "Failed to download artifact from all sources"
  fi

  say_i18n "→ 解包到 %s" "→ Extracting to %s" "$INSTALL_DIR"
  acquire_install_lock
  install_artifact "$workdir/$artifact_name" "$INSTALL_DIR" "$manifest_version" "$manifest_build" "$platform" "$arch"
  INSTALL_DIR=$(CDPATH= cd -- "$INSTALL_DIR" && pwd -L)

  COMMAND_READY=0
  if [ "$MODIFY_PATH" -eq 1 ]; then
    say_i18n "→ 配置并验证命令" "→ Configuring and verifying command"
    if install_path_command; then
      COMMAND_READY=1
    else
      say_i18n "  当前 PATH 没有可安全安装命令的位置；不会请求管理员权限。" \
        "  No safe writable directory found in PATH; skipping sudo."
      add_to_path "$INSTALL_DIR/bin"
    fi
  fi
  if [ -x "$INSTALL_DIR/bin/$PRODUCT" ]; then
    if [ -n "${PREVIOUS_VERSION_DIR:-}" ]; then
      "$INSTALL_DIR/bin/$PRODUCT" auto-update record-install --install-root "$INSTALL_DIR" --previous-dir "$PREVIOUS_VERSION_DIR" >/dev/null 2>&1 || :
    else
      "$INSTALL_DIR/bin/$PRODUCT" auto-update record-install --install-root "$INSTALL_DIR" >/dev/null 2>&1 || :
    fi
  fi
  if [ -x "$INSTALL_DIR/bin/$PRODUCT" ]; then
    say_i18n "→ 注册系统守护服务（后台常驻与开机自启）" "→ Registering background service"
    service_err=$(mktemp "${TMPDIR:-/tmp}/memcloud-service-install.XXXXXX")
    if [ "$(uname -s)" = "Darwin" ]; then
      start_spinner \
        "正在启动后台守护服务并等待就绪（首次启动可能需要数十秒）..." \
        "Starting background service and waiting for ready..."
    else
      start_spinner \
        "正在启动后台守护服务并等待就绪..." \
        "Starting background service and waiting for ready..."
    fi
    _svc_rc=0
    "$INSTALL_DIR/bin/$PRODUCT" service-install --install-root "$INSTALL_DIR" --yes >/dev/null 2>"$service_err" || _svc_rc=$?
    stop_spinner
    if [ "$_svc_rc" -ne 0 ]; then
      service_reason=$(tr '\r\n' '  ' < "$service_err" | sed 's/[[:space:]]\+/ /g; s/^ //; s/ $//' | cut -c1-240)
      if [ -n "$service_reason" ]; then
        say_i18n "  （系统守护注册未完成：%s。可手动运行：%s start）" \
          "  (Background service registration failed: %s. Run manually: %s start)" "$service_reason" "$PRODUCT"
      else
        say_i18n "  （无可用系统会话，跳过自动守护。可手动运行：%s start）" \
          "  (No user service session available; skipped auto-start. Run manually: %s start)" "$PRODUCT"
      fi
    fi
    rm -f "$service_err"
  fi
  release_install_lock

  say ""
  if [ "$CONNECT" -eq 0 ]; then
    say_i18n "安装完成。接下来：" "Installation complete. Next step:"
    if [ "$COMMAND_READY" -eq 1 ]; then
      say "  memcloud connect --cloud-url \"$CLOUD_URL\""
    else
      say "  \"$INSTALL_DIR/bin/$PRODUCT\" connect --cloud-url \"$CLOUD_URL\""
    fi
    say ""
    exit 0
  fi

  say_i18n "→ 运行 memcloud connect" "→ Running memcloud connect"
  if [ -r /dev/tty ] && [ -w /dev/tty ]; then
    if MEMCLOUD_LANG="$(resolve_lang)" "$INSTALL_DIR/bin/$PRODUCT" connect --cloud-url "$CLOUD_URL" < /dev/tty; then
      say ""
      say_i18n "接入完成。" "Connected successfully."
      exit 0
    else
      code=$?
      say ""
      say_i18n "connect 失败（退出码 %s）。安装本身已完成，连接步骤可重试：" \
        "connect failed (exit code %s). Installation completed; retry connecting with:" "$code"
      say "  \"$INSTALL_DIR/bin/$PRODUCT\" connect --cloud-url \"$CLOUD_URL\""
      exit 11
    fi
  else
    say_i18n "（无交互终端，跳过自动 connect。可直接运行：）" "(No interactive terminal; skipped connect. Run manually:)"
    say "    \"$INSTALL_DIR/bin/$PRODUCT\" connect --cloud-url \"$CLOUD_URL\""
    say ""
    exit 0
  fi
}

if [ "${MEMCLOUD_INSTALL_LIB_ONLY:-${MEMHUB_INSTALL_LIB_ONLY:-0}}" = "1" ]; then
  :
else
  main "$@"
fi
