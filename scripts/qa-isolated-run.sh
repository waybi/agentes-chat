#!/usr/bin/env bash
# Manages one isolated agentes.chat instance on 127.0.0.1:4311 only. It never signals, binds or touches port 4310 or
# its pidfile. Bash 3.2 compatible (macOS's /bin/bash): no mapfile, no associative arrays.
#
# Usage:
#   scripts/qa-isolated-run.sh -- <qa-command...>
#       Starts an isolated 4311 server in a mktemp data dir, waits for GET /api/health to answer HTTP 2xx with
#       {"status":"ok"}, runs the QA command with QA_ISOLATED_BASE_URL=http://127.0.0.1:4311, then stops the server
#       (process group TERM, bounded wait, KILL), stops the watchdog and removes the data dir. Exits with the QA
#       command's exit code.
#   scripts/qa-isolated-run.sh --background [--ttl <seconds>]
#       Starts the card's background 4311 server, writing its PID to
#       ${ROUTA_PID_DIR:-/tmp/routa-pids/<card>}/server-4311.pid. The default TTL is 1800 seconds; --ttl or
#       QA_ISOLATED_TTL_SECONDS overrides it. A detached watcher stops it and removes the pidfile at expiry.
#   scripts/qa-isolated-run.sh --stop
#       Stops this card's verified background 4311 server and removes its pidfile and data dir.
#   scripts/qa-isolated-run.sh --dry-run [same options]
#       Prints the plan (port, pidfile, TTL, env) and exits 0 without creating anything or signalling any process.
#
# Test and tuning environment (optional):
#   QA_ISOLATED_TTL_SECONDS (default 1800), QA_ISOLATED_WATCH_INTERVAL (default 5, the parent watch period),
#   QA_ISOLATED_READY_TIMEOUT (default 120), QA_ISOLATED_POLL_INTERVAL (default 1), QA_ISOLATED_STOP_GRACE
#   (default 5), QA_ISOLATED_WEB_DIR (default <repo>/apps/web/dist), QA_ISOLATED_BUN (default bun on PATH), and
#   QA_ISOLATED_CURL (default curl on PATH).
#
# The server child gets a clean environment with PORT=4311, PUBLIC_URL=http://127.0.0.1:4311, TELEMETRY=off,
# WEB_DIR=<repo>/apps/web/dist, REFLECT_IDLE_MINUTES=10000 and PUSH_SENDER=off. It never inherits PORT=3000.
set -u

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd -P)
ROOT=$(cd "$SCRIPT_DIR/.." && pwd -P)
ISOLATED_PORT=4311
PROTECTED_PORT=4310
DEFAULT_TTL=1800
PID_DIR="${ROUTA_PID_DIR:-/tmp/routa-pids/${ROUTA_CARD_ID:-${ROUTA_SESSION_ID:-shared}}}"
PID_FILE="$PID_DIR/server-4311.pid"
PID_META="$PID_FILE.meta"
WEB_DIR="${QA_ISOLATED_WEB_DIR:-$ROOT/apps/web/dist}"

MODE=""
DRY_RUN=0
TTL_CLI=""
TTL="${QA_ISOLATED_TTL_SECONDS:-$DEFAULT_TTL}"
WATCH_INTERVAL="${QA_ISOLATED_WATCH_INTERVAL:-5}"
READY_TIMEOUT="${QA_ISOLATED_READY_TIMEOUT:-120}"
POLL_INTERVAL="${QA_ISOLATED_POLL_INTERVAL:-1}"
STOP_GRACE="${QA_ISOLATED_STOP_GRACE:-5}"
QA_CMD=()

log_err() {
  printf 'qa-isolated-run: %s\n' "$*" >&2
}

usage() {
  sed -n '2,31p' "$0" | sed 's/^# \{0,1\}//'
}

usage_error() {
  log_err "$1"
  usage >&2
  exit 2
}

# ---- process and port identity (read-only checks) ---------------------------------------------------------------

bun_bin() {
  if [ -n "${QA_ISOLATED_BUN:-}" ]; then
    printf '%s\n' "$QA_ISOLATED_BUN"
  else
    command -v bun 2>/dev/null || true
  fi
}

curl_bin() {
  if [ -n "${QA_ISOLATED_CURL:-}" ]; then
    printf '%s\n' "$QA_ISOLATED_CURL"
  else
    command -v curl 2>/dev/null || true
  fi
}

lsof_bin() {
  if command -v lsof >/dev/null 2>&1; then
    command -v lsof
  elif [ -x /usr/sbin/lsof ]; then
    printf '%s\n' /usr/sbin/lsof
  else
    return 1
  fi
}

# Prints the PIDs listening on the TCP port, one per line. An absent lsof or no listener prints nothing.
port_listener_pids() {
  local port=$1 bin
  bin=$(lsof_bin) || return 0
  "$bin" -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null || true
}

pid_is_running() {
  local pid=${1:-} state
  [ -n "$pid" ] || return 1
  case "$pid" in
    *[!0-9]*) return 1 ;;
  esac
  state=$(ps -p "$pid" -o stat= 2>/dev/null | tr -d '[:space:]')
  [ -n "$state" ] || return 1
  case "$state" in
    Z*) return 1 ;;
  esac
  return 0
}

pid_start_time() {
  ps -p "$1" -o lstart= 2>/dev/null | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
}

pid_command() {
  ps -ww -p "$1" -o command= 2>/dev/null | sed 's/^[[:space:]]*//'
}

pid_pgid() {
  ps -p "$1" -o pgid= 2>/dev/null | tr -d '[:space:]'
}

is_protected_port_pid() {
  local pid=$1
  port_listener_pids "$PROTECTED_PORT" | grep -qx "$pid"
}

# 0: the PID is the 4311 server started for data_dir; 2: it is a protected 4310 listener (never signal); 1: cannot prove.
verify_server_identity() {
  local pid=$1 expected_start=$2 data_dir=$3 require_port=${4:-1} actual_start cmd
  pid_is_running "$pid" || return 1
  if is_protected_port_pid "$pid"; then
    log_err "refusing to signal PID $pid: it listens on protected port $PROTECTED_PORT"
    return 2
  fi
  cmd=$(pid_command "$pid")
  case "$cmd" in
    *apps/server/src/native.ts*) ;;
    *) return 1 ;;
  esac
  if [ -n "$data_dir" ]; then
    case "$cmd" in
      *"$data_dir"*) ;;
      *) return 1 ;;
    esac
  fi
  [ -n "$expected_start" ] || return 1
  actual_start=$(pid_start_time "$pid")
  [ -n "$actual_start" ] && [ "$actual_start" = "$expected_start" ] || return 1
  if [ "$require_port" = "1" ]; then
    port_listener_pids "$ISOLATED_PORT" | grep -qx "$pid" || return 1
  fi
  return 0
}

# TERM the verified server's process group, wait up to STOP_GRACE seconds, then KILL it. 0 on success/gone, 1 failed,
# 2 refused because it is a protected 4310 listener.
stop_server_pid() {
  local pid=${1:-} start=${2:-} data_dir=${3:-} require_port=${4:-1} rc pgid steps i
  [ -n "$pid" ] || return 0
  if ! pid_is_running "$pid"; then
    return 0
  fi
  verify_server_identity "$pid" "$start" "$data_dir" "$require_port"
  rc=$?
  if [ "$rc" -eq 2 ]; then
    return 2
  fi
  if [ "$rc" -ne 0 ]; then
    log_err "cannot prove PID $pid is this 4311 server (start time, command or port $ISOLATED_PORT mismatch); refusing to signal it"
    return 1
  fi
  pgid=$(pid_pgid "$pid")
  if [ -n "$pgid" ] && [ "$pgid" = "$pid" ]; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
  else
    kill -TERM "$pid" 2>/dev/null
  fi
  steps=$((STOP_GRACE * 5))
  i=0
  while pid_is_running "$pid" && [ "$i" -lt "$steps" ]; do
    sleep 0.2
    i=$((i + 1))
  done
  if pid_is_running "$pid"; then
    # Re-check identity right before KILL so a reused PID is never hit.
    verify_server_identity "$pid" "$start" "$data_dir" 0
    rc=$?
    if [ "$rc" -ne 0 ]; then
      log_err "PID $pid changed identity before KILL; leaving it alone"
      return 1
    fi
    if [ -n "$pgid" ] && [ "$pgid" = "$pid" ]; then
      kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null
    else
      kill -KILL "$pid" 2>/dev/null
    fi
    i=0
    while pid_is_running "$pid" && [ "$i" -lt 25 ]; do
      sleep 0.2
      i=$((i + 1))
    done
  fi
  if pid_is_running "$pid"; then
    log_err "PID $pid is still running after KILL"
    return 1
  fi
  return 0
}

# ---- owned temp/data directories ---------------------------------------------------------------------------------

write_owner_marker() {
  printf 'owner=qa-isolated-run\nport=%s\n' "$ISOLATED_PORT" >"$1/.qa-isolated-owner"
}

validate_owned_dir() {
  local dir=$1 parent=${2:-} base
  [ -n "$dir" ] || return 1
  [ -d "$dir" ] || return 1
  [ ! -L "$dir" ] || return 1
  base=$(basename "$dir")
  case "$base" in
    agentes-qa-4311.*) ;;
    *) return 1 ;;
  esac
  if [ -n "$parent" ]; then
    case "$dir" in
      "$parent"/agentes-qa-4311.*) ;;
      *) return 1 ;;
    esac
  fi
  [ -f "$dir/.qa-isolated-owner" ] || return 1
  [ ! -L "$dir/.qa-isolated-owner" ] || return 1
  grep -qx 'owner=qa-isolated-run' "$dir/.qa-isolated-owner" 2>/dev/null || return 1
  grep -qx "port=$ISOLATED_PORT" "$dir/.qa-isolated-owner" 2>/dev/null || return 1
  return 0
}

remove_owned_dir() {
  local dir=$1 parent=${2:-}
  # Nothing left to remove: already gone is clean; a broken symlink still goes through validation and fails.
  if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
    return 0
  fi
  if validate_owned_dir "$dir" "$parent"; then
    rm -rf -- "$dir"
    if [ -e "$dir" ]; then
      log_err "failed to remove $dir"
      return 1
    fi
    return 0
  fi
  log_err "refusing to remove unverified directory: $dir"
  return 1
}

# ---- pidfile metadata --------------------------------------------------------------------------------------------

meta_value() {
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" 2>/dev/null | head -n 1
}

write_server_meta() {
  local meta=$1 pid=$2 start=$3 data_dir=$4 ttl=$5 tmp
  tmp="$meta.tmp.$$"
  printf 'pid=%s\nstart=%s\ndata_dir=%s\nport=%s\nstarted=%s\nttl=%s\n' \
    "$pid" "$start" "$data_dir" "$ISOLATED_PORT" "$(date +%s)" "$ttl" >"$tmp" || return 1
  mv -f "$tmp" "$meta"
}

write_pidfile() {
  local pidfile=$1 pid=$2 tmp
  tmp="$pidfile.tmp.$$"
  printf '%s\n' "$pid" >"$tmp" || return 1
  mv -f "$tmp" "$pidfile"
}

# Stops a verified old 4311 instance named by dir/server-4311.pid. A missing pidfile is success; an unverifiable
# pidfile is cleared and reported as a failure without signalling anything. 4310's pidfile is never read or written.
cleanup_pidfile_instance() {
  local dir=$1 pidfile="$1/server-4311.pid" meta="$1/server-4311.pid.meta" pid start data_dir rc
  if [ ! -f "$pidfile" ]; then
    if [ -f "$meta" ]; then rm -f "$meta"; fi
    return 0
  fi
  pid=$(tr -d '[:space:]' <"$pidfile" 2>/dev/null || true)
  case "$pid" in
    ''|*[!0-9]*)
      log_err "invalid 4311 pidfile $pidfile; clearing it without signalling"
      rm -f "$pidfile" "$meta"
      return 1
      ;;
  esac
  start=$(meta_value "$meta" start)
  data_dir=$(meta_value "$meta" data_dir)
  if [ -z "$start" ] || [ -z "$data_dir" ]; then
    log_err "cannot prove old PID $pid is a 4311 server (missing start time or data dir metadata); clearing pidfile without signalling"
    rm -f "$pidfile" "$meta"
    return 1
  fi
  if ! pid_is_running "$pid"; then
    rm -f "$pidfile" "$meta"
    remove_owned_dir "$data_dir" "$dir" || return 1
    return 0
  fi
  verify_server_identity "$pid" "$start" "$data_dir" 1
  rc=$?
  if [ "$rc" -eq 2 ]; then
    log_err "old PID $pid is a protected $PROTECTED_PORT listener; refusing to touch it, clearing the 4311 pidfile"
    rm -f "$pidfile" "$meta"
    return 1
  fi
  if [ "$rc" -ne 0 ]; then
    log_err "cannot prove old PID $pid is the 4311 server named by $pidfile; clearing pidfile without signalling"
    rm -f "$pidfile" "$meta"
    return 1
  fi
  if ! stop_server_pid "$pid" "$start" "$data_dir" 1; then
    log_err "failed to stop old 4311 server PID $pid"
    return 1
  fi
  rm -f "$pidfile" "$meta"
  remove_owned_dir "$data_dir" "$dir" || return 1
  return 0
}

clean_card_instances() {
  local current=$1 legacy
  if [ -d "$current" ] || [ -f "$current/server-4311.pid" ] || [ -f "$current/server-4311.pid.meta" ]; then
    cleanup_pidfile_instance "$current" || return 1
  fi
  if [ -n "${ROUTA_CARD_ID:-}" ]; then
    legacy="/tmp/routa-pids/$ROUTA_CARD_ID"
    if [ "$legacy" != "$current" ] && [ -d "$legacy" ]; then
      cleanup_pidfile_instance "$legacy" || return 1
    fi
  fi
  return 0
}

check_port_4311_free() {
  local pids
  pids=$(port_listener_pids "$ISOLATED_PORT")
  if [ -n "$pids" ]; then
    log_err "port $ISOLATED_PORT is already in use (PID $(printf '%s' "$pids" | tr '\n' ' ')); refusing to start without a verified 4311 pidfile"
    return 1
  fi
  return 0
}

# ---- server process ----------------------------------------------------------------------------------------------

start_server() {
  local data_dir=$1 log_file=$2
  local child_path=${PATH:-/usr/bin:/bin}
  local home_dir=${HOME:-/tmp}
  local tmp_dir=${TMPDIR:-/tmp}
  local lang=${LANG:-C.UTF-8}
  local bun=$BUN_BIN
  set -m
  (
    cd "$data_dir" || exit 1
    exec /usr/bin/env -i \
      PATH="$child_path" \
      HOME="$home_dir" \
      TMPDIR="$tmp_dir" \
      LANG="$lang" \
      PORT="$ISOLATED_PORT" \
      PUBLIC_URL="http://127.0.0.1:$ISOLATED_PORT" \
      TELEMETRY=off \
      WEB_DIR="$WEB_DIR" \
      REFLECT_IDLE_MINUTES=10000 \
      PUSH_SENDER=off \
      "$bun" "$ROOT/apps/server/src/native.ts" --data "$data_dir"
  ) >>"$log_file" 2>&1 &
  server_pid=$!
  set +m
  server_start=""
  local i=0
  while [ -z "$server_start" ] && [ "$i" -lt 20 ]; do
    server_start=$(pid_start_time "$server_pid")
    if [ -z "$server_start" ]; then sleep 0.05; fi
    i=$((i + 1))
  done
}

health_ok() {
  local out code body
  out=$("$CURL_BIN" -sS --max-time 2 -w '\n%{http_code}' "http://127.0.0.1:$ISOLATED_PORT/api/health" 2>/dev/null) || return 1
  code=${out##*$'\n'}
  body=${out%$'\n'*}
  case "$code" in
    2[0-9][0-9]) ;;
    *) return 1 ;;
  esac
  printf '%s' "$body" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"ok"'
}

show_log_tail() {
  local file=$1
  [ -f "$file" ] || return 0
  printf '%s\n' "--- last lines of $file ---" >&2
  tail -n 30 "$file" >&2 2>/dev/null || true
}

wait_ready_or_die() {
  local pid=$1 log_file=$2 deadline now
  deadline=$(($(date +%s) + READY_TIMEOUT))
  while :; do
    if ! pid_is_running "$pid"; then
      log_err "4311 server exited before becoming healthy"
      show_log_tail "$log_file"
      return 1
    fi
    if health_ok; then
      return 0
    fi
    now=$(date +%s)
    if [ "$now" -ge "$deadline" ]; then
      log_err "4311 server did not become healthy within ${READY_TIMEOUT}s"
      show_log_tail "$log_file"
      return 1
    fi
    sleep "$POLL_INTERVAL"
  done
}

start_wrapper_watchdog() {
  local pid=$1 start=$2 data_dir=$3 parent_dir=$4
  local parent_pid=$$
  local parent_start
  parent_start=$(pid_start_time "$parent_pid")
  (
    trap - EXIT INT TERM HUP
    trap 'exit 0' TERM INT
    trap '' HUP
    while :; do
      sleep "$WATCH_INTERVAL" &
      sleep_pid=$!
      wait "$sleep_pid" 2>/dev/null || true
      parent_gone=0
      if ! pid_is_running "$parent_pid"; then
        parent_gone=1
      elif [ "$(pid_start_time "$parent_pid")" != "$parent_start" ]; then
        parent_gone=1
      fi
      if [ "$parent_gone" -eq 1 ]; then
        if stop_server_pid "$pid" "$start" "$data_dir" 0; then
          remove_owned_dir "$data_dir" "$parent_dir" || true
        fi
        exit 0
      fi
    done
  ) </dev/null >>"$data_dir/watchdog.log" 2>&1 &
  watchdog_pid=$!
}

# Invoked from the EXIT trap handler below.
# shellcheck disable=SC2329
stop_watchdog() {
  local i=0
  [ -n "${watchdog_pid:-}" ] || return 0
  kill -TERM "$watchdog_pid" 2>/dev/null || true
  while pid_is_running "$watchdog_pid" && [ "$i" -lt 20 ]; do
    sleep 0.1
    i=$((i + 1))
  done
  if pid_is_running "$watchdog_pid"; then
    kill -KILL "$watchdog_pid" 2>/dev/null || true
  fi
  wait "$watchdog_pid" 2>/dev/null || true
  watchdog_pid=""
}

start_ttl_watchdog() {
  local pid_dir=$1 server=$2 start=$3 data_dir=$4 ttl=$5
  local pidfile="$1/server-4311.pid" meta="$1/server-4311.pid.meta"
  (
    trap '' HUP
    trap 'exit 0' TERM INT
    deadline=$(($(date +%s) + ttl))
    while :; do
      sleep "$WATCH_INTERVAL" &
      sleep_pid=$!
      wait "$sleep_pid" 2>/dev/null || true
      now=$(date +%s)
      current_pid=$(tr -d '[:space:]' <"$pidfile" 2>/dev/null || true)
      current_start=$(meta_value "$meta" start)
      if [ "$current_pid" != "$server" ] || [ "$current_start" != "$start" ]; then
        exit 0
      fi
      if [ "$now" -ge "$deadline" ] || ! pid_is_running "$server"; then
        if stop_server_pid "$server" "$start" "$data_dir" 1; then
          rm -f "$pidfile" "$meta"
          remove_owned_dir "$data_dir" "$pid_dir" || true
        fi
        exit 0
      fi
    done
  ) </dev/null >>"$data_dir/watchdog.log" 2>&1 &
}

# ---- modes -------------------------------------------------------------------------------------------------------

collect_changed_pid_dirs() {
  local out=""
  if [ -d "$PID_DIR" ] || [ -f "$PID_DIR/server-4311.pid" ] || [ -f "$PID_DIR/server-4311.pid.meta" ]; then
    out="$PID_DIR"
  fi
  if [ -n "${ROUTA_CARD_ID:-}" ]; then
    legacy="/tmp/routa-pids/$ROUTA_CARD_ID"
    if [ "$legacy" != "$PID_DIR" ] && [ -d "$legacy" ]; then
      if [ -n "$out" ]; then
        out="$out
$legacy"
      else
        out="$legacy"
      fi
    fi
  fi
  printf '%s\n' "$out"
}

run_dry_run() {
  local bun curl line
  bun=$(bun_bin)
  curl=$(curl_bin)
  [ -n "$bun" ] || bun="bun"
  [ -n "$curl" ] || curl="curl"
  printf 'mode=%s\n' "$MODE"
  printf 'port=%s\n' "$ISOLATED_PORT"
  printf 'pid_dir=%s\n' "$PID_DIR"
  printf 'pidfile=%s\n' "$PID_FILE"
  printf 'ttl_seconds=%s\n' "$TTL"
  printf 'watch_interval=%s\n' "$WATCH_INTERVAL"
  printf 'ready_timeout=%s\n' "$READY_TIMEOUT"
  printf 'web_dir=%s\n' "$WEB_DIR"
  printf 'server_bun=%s\n' "$bun"
  printf 'server_script=%s\n' "$ROOT/apps/server/src/native.ts"
  printf 'server_env=PORT=%s PUBLIC_URL=http://127.0.0.1:%s TELEMETRY=off WEB_DIR=%s REFLECT_IDLE_MINUTES=10000 PUSH_SENDER=off\n' \
    "$ISOLATED_PORT" "$ISOLATED_PORT" "$WEB_DIR"
  printf 'curl=%s\n' "$curl"
  if [ "${#QA_CMD[@]}" -gt 0 ]; then
    printf 'qa_cmd='
    for line in "${QA_CMD[@]}"; do
      printf '%s ' "$line"
    done
    printf '\n'
  fi
  exit 0
}

run_stop() {
  local dir line
  line=$(collect_changed_pid_dirs)
  if [ -z "$line" ]; then
    printf 'qa-isolated-run: no 4311 pidfile under %s\n' "$PID_DIR"
    exit 0
  fi
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    cleanup_pidfile_instance "$dir" || exit 1
  done <<EOF
$line
EOF
  exit 0
}

run_background() {
  local bun curl data_dir log_file dir line
  bun=$(bun_bin)
  [ -n "$bun" ] || usage_error "bun not found on PATH (or set QA_ISOLATED_BUN)"
  curl=$(curl_bin)
  [ -n "$curl" ] || usage_error "curl not found on PATH (or set QA_ISOLATED_CURL)"
  BUN_BIN=$bun
  CURL_BIN=$curl
  line=$(collect_changed_pid_dirs)
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    cleanup_pidfile_instance "$dir" || exit 1
  done <<EOF
$line
EOF
  mkdir -p "$PID_DIR" || exit 1
  check_port_4311_free || exit 1
  data_dir=$(mktemp -d "$PID_DIR/agentes-qa-4311.XXXXXX") || exit 1
  write_owner_marker "$data_dir"
  log_file="$data_dir/server.log"
  server_pid=""
  server_start=""
  start_server "$data_dir" "$log_file"
  server_start=$(pid_start_time "$server_pid")
  if [ -z "$server_start" ]; then
    log_err "4311 server exited immediately"
    show_log_tail "$log_file"
    remove_owned_dir "$data_dir" "$PID_DIR" || true
    exit 1
  fi
  write_server_meta "$PID_META" "$server_pid" "$server_start" "$data_dir" "$TTL" || {
    stop_server_pid "$server_pid" "$server_start" "$data_dir" 0 || true
    remove_owned_dir "$data_dir" "$PID_DIR" || true
    exit 1
  }
  write_pidfile "$PID_FILE" "$server_pid" || {
    rm -f "$PID_META"
    stop_server_pid "$server_pid" "$server_start" "$data_dir" 0 || true
    remove_owned_dir "$data_dir" "$PID_DIR" || true
    exit 1
  }
  if ! wait_ready_or_die "$server_pid" "$log_file"; then
    stop_server_pid "$server_pid" "$server_start" "$data_dir" 0 || true
    rm -f "$PID_FILE" "$PID_META"
    remove_owned_dir "$data_dir" "$PID_DIR" || true
    exit 1
  fi
  start_ttl_watchdog "$PID_DIR" "$server_pid" "$server_start" "$data_dir" "$TTL"
  printf 'qa-isolated-run: 4311 ready pid=%s pidfile=%s data=%s ttl=%ss\n' \
    "$server_pid" "$PID_FILE" "$data_dir" "$TTL"
  exit 0
}

WRAPPER_DATA_DIR=""
WRAPPER_PARENT_DIR=""
WRAPPER_CLEANED=0
qa_pid=""

# Installed as the EXIT/INT/TERM/HUP trap in run_wrapper.
# shellcheck disable=SC2329
cleanup_wrapper() {
  local rc=$? fail=0 qpgid i server_stopped=1
  trap - EXIT INT TERM HUP
  if [ "$WRAPPER_CLEANED" -eq 1 ]; then
    exit "$rc"
  fi
  WRAPPER_CLEANED=1
  if [ -n "${qa_pid:-}" ] && pid_is_running "$qa_pid"; then
    qpgid=$(pid_pgid "$qa_pid")
    if [ -n "$qpgid" ] && [ "$qpgid" = "$qa_pid" ]; then
      kill -TERM -- "-$qa_pid" 2>/dev/null || kill -TERM "$qa_pid" 2>/dev/null
    else
      kill -TERM "$qa_pid" 2>/dev/null
    fi
    i=0
    while pid_is_running "$qa_pid" && [ "$i" -lt 10 ]; do
      sleep 0.1
      i=$((i + 1))
    done
    if pid_is_running "$qa_pid"; then
      if [ -n "$qpgid" ] && [ "$qpgid" = "$qa_pid" ]; then
        kill -KILL -- "-$qa_pid" 2>/dev/null || kill -KILL "$qa_pid" 2>/dev/null
      else
        kill -KILL "$qa_pid" 2>/dev/null
      fi
    fi
    wait "$qa_pid" 2>/dev/null || true
  fi
  stop_watchdog || fail=1
  server_stopped=1
  if [ -n "${server_pid:-}" ]; then
    stop_server_pid "$server_pid" "$server_start" "$WRAPPER_DATA_DIR" 0 || {
      fail=1
      server_stopped=0
    }
    wait "$server_pid" 2>/dev/null || true
  fi
  if [ "$server_stopped" -eq 1 ]; then
    remove_owned_dir "$WRAPPER_DATA_DIR" "$WRAPPER_PARENT_DIR" || fail=1
  fi
  if [ "$rc" -eq 0 ] && [ "$fail" -ne 0 ]; then
    rc=1
  fi
  exit "$rc"
}

run_wrapper() {
  local bun curl data_dir log_file
  bun=$(bun_bin)
  [ -n "$bun" ] || usage_error "bun not found on PATH (or set QA_ISOLATED_BUN)"
  curl=$(curl_bin)
  [ -n "$curl" ] || usage_error "curl not found on PATH (or set QA_ISOLATED_CURL)"
  BUN_BIN=$bun
  CURL_BIN=$curl
  # Start a fresh card instance: clean verified old 4311 instances for this card/PID dir first.
  clean_card_instances "$PID_DIR" || exit 1
  WRAPPER_PARENT_DIR="${TMPDIR:-/tmp}"
  WRAPPER_PARENT_DIR=${WRAPPER_PARENT_DIR%/}
  [ -n "$WRAPPER_PARENT_DIR" ] || WRAPPER_PARENT_DIR="/"
  check_port_4311_free || exit 1
  data_dir=$(mktemp -d "$WRAPPER_PARENT_DIR/agentes-qa-4311.XXXXXX") || exit 1
  WRAPPER_DATA_DIR=$data_dir
  write_owner_marker "$data_dir"
  log_file="$data_dir/server.log"
  server_pid=""
  server_start=""
  watchdog_pid=""

  trap cleanup_wrapper EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP

  start_server "$data_dir" "$log_file"
  server_start=$(pid_start_time "$server_pid")
  if [ -z "$server_start" ]; then
    log_err "4311 server exited immediately"
    show_log_tail "$log_file"
    exit 1
  fi
  start_wrapper_watchdog "$server_pid" "$server_start" "$data_dir" "$WRAPPER_PARENT_DIR"
  if ! wait_ready_or_die "$server_pid" "$log_file"; then
    exit 1
  fi
  QA_ISOLATED_BASE_URL="http://127.0.0.1:$ISOLATED_PORT"
  QA_ISOLATED_PORT="$ISOLATED_PORT"
  QA_ISOLATED_SERVER_PID="$server_pid"
  export QA_ISOLATED_BASE_URL QA_ISOLATED_PORT QA_ISOLATED_SERVER_PID
  # Run the QA command in the background and wait on it, so INT/TERM/HUP traps run immediately instead of waiting
  # for a long foreground command to finish.
  set -m
  "${QA_CMD[@]}" &
  qa_pid=$!
  set +m
  wait "$qa_pid"
  qa_rc=$?
  qa_pid=""
  exit "$qa_rc"
}

# ---- argument parsing --------------------------------------------------------------------------------------------

while [ "$#" -gt 0 ]; do
  case "$1" in
    --)
      shift
      while [ "$#" -gt 0 ]; do
        QA_CMD+=("$1")
        shift
      done
      break
      ;;
    --background|--start)
      [ -z "$MODE" ] || usage_error "only one mode may be given"
      MODE="background"
      shift
      ;;
    --stop)
      [ -z "$MODE" ] || usage_error "only one mode may be given"
      MODE="stop"
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --ttl)
      [ "$#" -ge 2 ] || usage_error "--ttl needs a number of seconds"
      TTL_CLI=$2
      shift 2
      ;;
    --ttl=*)
      TTL_CLI=${1#--ttl=}
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      usage_error "unknown argument: $1"
      ;;
  esac
done

if [ -n "$TTL_CLI" ]; then
  TTL=$TTL_CLI
fi
case "$TTL" in
  ''|*[!0-9]*) usage_error "TTL must be a positive whole number of seconds: $TTL" ;;
esac
[ "$TTL" -gt 0 ] || usage_error "TTL must be a positive whole number of seconds: $TTL"
case "$READY_TIMEOUT" in
  ''|*[!0-9]*) usage_error "QA_ISOLATED_READY_TIMEOUT must be a positive whole number of seconds" ;;
esac
[ "$READY_TIMEOUT" -gt 0 ] || usage_error "QA_ISOLATED_READY_TIMEOUT must be greater than 0"
case "$STOP_GRACE" in
  ''|*[!0-9]*) usage_error "QA_ISOLATED_STOP_GRACE must be a whole number of seconds" ;;
esac

if [ -z "$MODE" ]; then
  if [ "${#QA_CMD[@]}" -gt 0 ]; then
    MODE="wrapper"
  else
    usage_error "choose -- <qa-command...>, --background [--ttl <seconds>], or --stop"
  fi
fi
if [ "$MODE" = "wrapper" ] && [ "${#QA_CMD[@]}" -eq 0 ]; then
  usage_error "wrapper mode needs a QA command after --"
fi
if [ "$MODE" != "wrapper" ] && [ "${#QA_CMD[@]}" -gt 0 ]; then
  usage_error "a QA command after -- is only valid in wrapper mode"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  run_dry_run
fi

case "$MODE" in
  wrapper) run_wrapper ;;
  background) run_background ;;
  stop) run_stop ;;
  *) usage_error "unknown mode: $MODE" ;;
esac
