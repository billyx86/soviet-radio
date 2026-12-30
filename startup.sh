#!/bin/sh
set -eu
cd "$(dirname "$0")"

# Preflight: curl is required for the pre-start port check and post-start
# readiness probes (issue #27). Fail fast with a clear message instead of
# letting probes fail silently and reporting a misleading readiness timeout.
if ! command -v curl >/dev/null 2>&1; then
  echo "startup.sh: required command 'curl' not found in PATH; install curl to run startup.sh (issue #27)" >&2
  exit 1
fi

# Log path is configurable (issue #9); keeps the historical default.
LOG_FILE="${SOVIET_RADIO_LOG:-/tmp/soviet-radio.log}"

# Server mode (issue #9):
#   auto (default)  production build if dist/ exists or can be built, else dev
#   dev             always the Vite dev server (hot reload)
#   prod            always the production build (vite preview); fail if it
#                   cannot be built
MODE="${SOVIET_RADIO_MODE:-auto}"

PORT="${SOVIET_RADIO_PORT:-8080}"

# Post-start readiness timeout in seconds (issue #24); default 15s (30 probes
# at the default 0.5s poll interval). Must be a positive integer.
STARTUP_TIMEOUT_SECONDS="${SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS:-15}"
case "$STARTUP_TIMEOUT_SECONDS" in
  ""|*[!0-9]*)
    echo "startup.sh: invalid SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS '$STARTUP_TIMEOUT_SECONDS' (expected a positive integer)" >&2
    exit 1
    ;;
esac
# Strip leading zeros so POSIX arithmetic never interprets octal (e.g. 08).
while [ "${STARTUP_TIMEOUT_SECONDS#0}" != "$STARTUP_TIMEOUT_SECONDS" ] && [ "$STARTUP_TIMEOUT_SECONDS" != "0" ]; do
  STARTUP_TIMEOUT_SECONDS="${STARTUP_TIMEOUT_SECONDS#0}"
done
if [ "$STARTUP_TIMEOUT_SECONDS" -le 0 ]; then
  echo "startup.sh: invalid SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS '$STARTUP_TIMEOUT_SECONDS' (expected a positive integer)" >&2
  exit 1
fi

# Post-start readiness poll interval in seconds (issue #33); default 0.5s.
# Must be a positive integer or decimal number (> 0).
POLL_INTERVAL_SECONDS="${SOVIET_RADIO_POLL_INTERVAL_SECONDS:-0.5}"
case "$POLL_INTERVAL_SECONDS" in
  ""|*[!0-9.]*|.*|*.|*.*.*)
    echo "startup.sh: invalid SOVIET_RADIO_POLL_INTERVAL_SECONDS '$POLL_INTERVAL_SECONDS' (expected a positive number of seconds)" >&2
    exit 1
    ;;
esac
if ! LC_ALL=C awk -v v="$POLL_INTERVAL_SECONDS" 'BEGIN { exit !(v + 0 > 0) }'; then
  echo "startup.sh: invalid SOVIET_RADIO_POLL_INTERVAL_SECONDS '$POLL_INTERVAL_SECONDS' (expected a positive number of seconds)" >&2
  exit 1
fi

# Compute ceil(STARTUP_TIMEOUT_SECONDS / POLL_INTERVAL_SECONDS) via awk since
# POSIX sh arithmetic is integer-only (issue #33).
MAX_READINESS_ATTEMPTS=$(LC_ALL=C awk -v timeout="$STARTUP_TIMEOUT_SECONDS" -v interval="$POLL_INTERVAL_SECONDS" 'BEGIN {
  q = timeout / interval
  n = int(q)
  if (q - n > 1e-9) n++
  if (n < 1) n = 1
  printf "%d\n", n
}')

# Validate SOVIET_RADIO_MODE (issue #29); empty falls back to 'auto' above.
case "$MODE" in
  auto|dev|prod) ;;
  *)
    echo "startup.sh: invalid SOVIET_RADIO_MODE '$MODE' (expected auto|dev|prod)" >&2
    exit 1
    ;;
esac

# Validate SOVIET_RADIO_PORT (issue #29): strictly numeric in 1..65535.
case "$PORT" in
  ""|*[!0-9]*)
    echo "startup.sh: invalid SOVIET_RADIO_PORT '$PORT' (expected an integer between 1 and 65535)" >&2
    exit 1
    ;;
esac
# Strip leading zeros so POSIX arithmetic never interprets octal (e.g. 08080).
_port_num="$PORT"
while [ "${_port_num#0}" != "$_port_num" ] && [ "$_port_num" != "0" ]; do
  _port_num="${_port_num#0}"
done
if [ "${#_port_num}" -gt 5 ] || [ "$_port_num" -lt 1 ] || [ "$_port_num" -gt 65535 ]; then
  echo "startup.sh: invalid SOVIET_RADIO_PORT '$PORT' (expected an integer between 1 and 65535)" >&2
  exit 1
fi
PORT="$_port_num"

# PID file for the backgrounded server (issue #21), overridable via
# SOVIET_RADIO_PID so multiple instances or tests never collide.
PID_FILE="${SOVIET_RADIO_PID:-/tmp/soviet-radio.$PORT.pid}"

# Returns 0 iff the supplied HTML body carries the app's title marker
# ("Soviet Radio" from index.html, present in both dev and production builds).
has_app_marker() {
  case "$1" in
    *"Soviet Radio"*) return 0 ;;
    *) return 1 ;;
  esac
}

# Probe http://127.0.0.1:$PORT/ and succeed only when it responds 2xx with
# the app's marker (issues #18, #20).
is_soviet_radio_up() {
  _body=$(curl -sf --max-time "${1:-1}" "http://127.0.0.1:$PORT/") || return 1
  has_app_marker "$_body"
}

# If $PORT is already serving, say so instead of exiting silently (issue #14):
# name the port and, best-effort, the process that owns it, so an operator can
# tell "soviet-radio is already up" from "something else owns the port".
#
# A bare 200 is not proof this app is the one answering (issue #18): any
# service on the port used to trigger "assuming soviet-radio is up". Verify
# the response carries the app's marker — the "Soviet Radio" title from
# index.html, present in both dev and production builds — before claiming
# the radio is up. A foreign service gets an explicit "NOT started" notice
# and a non-zero exit so orchestrators don't treat the no-op as success.
if _pre_body=$(curl -sf --max-time 2 "http://127.0.0.1:$PORT/"); then
  if has_app_marker "$_pre_body"; then
    owner_pid=""
    if command -v lsof >/dev/null 2>&1; then
      owner_pid=$(lsof -i ":$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1 || true)
    elif command -v ss >/dev/null 2>&1; then
      owner_pid=$(ss -tlnp "sport = :$PORT" 2>/dev/null \
        | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true)
    fi
    if [ -n "$owner_pid" ]; then
      notice="startup.sh: port $PORT is already serving soviet-radio (pid $owner_pid) - soviet-radio is already up, nothing started (issue #14)"
    else
      notice="startup.sh: port $PORT is already serving soviet-radio - soviet-radio is already up, nothing started (issue #14)"
    fi
    echo "$notice"
    # Log file may be unwritable; that must not mask the stdout notice.
    echo "$notice" >>"$LOG_FILE" 2>/dev/null || true
    exit 0
  else
    owner_pid=""
    owner_name=""
    if command -v lsof >/dev/null 2>&1; then
      owner_pid=$(lsof -i ":$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1 || true)
      if [ -n "$owner_pid" ]; then
        owner_name=$(lsof -i ":$PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR==2 {print $1}')
      fi
    elif command -v ss >/dev/null 2>&1; then
      owner_pid=$(ss -tlnp "sport = :$PORT" 2>/dev/null \
        | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true)
    fi
    if [ -n "$owner_pid" ] && [ -n "$owner_name" ]; then
      notice="startup.sh: port $PORT is held by an unknown service (pid $owner_pid, $owner_name) - soviet-radio was NOT started (issue #18)"
    elif [ -n "$owner_pid" ]; then
      notice="startup.sh: port $PORT is held by an unknown service (pid $owner_pid) - soviet-radio was NOT started (issue #18)"
    else
      notice="startup.sh: port $PORT is held by an unknown service - soviet-radio was NOT started (issue #18)"
    fi
    echo "$notice" >&2
    echo "$notice" >>"$LOG_FILE" 2>/dev/null || true
    exit 1
  fi
fi

if [ ! -d node_modules ]; then
  npm install
fi

run_prod=0
if [ "$MODE" = "prod" ] || [ "$MODE" = "auto" ]; then
  if [ ! -d dist ] && ! npm run build >>"$LOG_FILE" 2>&1; then
    if [ "$MODE" = "prod" ]; then
      echo "Production build failed; see $LOG_FILE" >&2
      exit 1
    fi
    echo "Auto mode: production build failed; using dev server; see $LOG_FILE" >&2
  else
    run_prod=1
  fi
fi

# Launch the server in its own session/process group via setsid when available
# (issue #30) so PGID == PID and signals reach both the npx wrapper and its
# node/vite child. Falls back to plain backgrounding when setsid is unavailable.
if [ "$run_prod" = "1" ]; then
  # Port passed on the CLI so SOVIET_RADIO_PORT overrides the 8080 baked
  # into package.json / vite.config.ts (default behavior unchanged).
  if command -v setsid >/dev/null 2>&1; then
    setsid npx vite preview --host 0.0.0.0 --port "$PORT" >>"$LOG_FILE" 2>&1 &
  else
    npx vite preview --host 0.0.0.0 --port "$PORT" >>"$LOG_FILE" 2>&1 &
  fi
else
  if command -v setsid >/dev/null 2>&1; then
    setsid npx vite --host 0.0.0.0 --port "$PORT" >>"$LOG_FILE" 2>&1 &
  else
    npx vite --host 0.0.0.0 --port "$PORT" >>"$LOG_FILE" 2>&1 &
  fi
fi
SERVER_PID=$!
printf '%s\n' "$SERVER_PID" >"$PID_FILE"

# Wait for soviet-radio itself to bind and answer with its marker
# (issue #20: a foreign HTTP 200 on the port must not pass readiness).
# Polls every SOVIET_RADIO_POLL_INTERVAL_SECONDS (default 0.5s; issue #33)
# up to SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS (default 15s, i.e. 30 iterations
# at the default interval; issue #24).
i=0
while [ "$i" -lt "$MAX_READINESS_ATTEMPTS" ]; do
  if is_soviet_radio_up 1; then
    exit 0
  fi
  i=$((i + 1))
  sleep "$POLL_INTERVAL_SECONDS"
done

# Clean up the backgrounded process group and stale PID file on readiness
# failure (issues #21, #30) so a failed start does not leave an orphan npx
# wrapper or node/vite child holding the port. Falls back to single-PID kill
# when SERVER_PID is not a process group leader (e.g. without setsid).
if kill -- -"$SERVER_PID" 2>/dev/null; then
  sleep 0.1
  if kill -0 -"$SERVER_PID" 2>/dev/null; then
    kill -9 -"$SERVER_PID" 2>/dev/null || true
  fi
elif kill "$SERVER_PID" 2>/dev/null; then
  sleep 0.1
  if kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -9 "$SERVER_PID" 2>/dev/null || true
  fi
fi
wait "$SERVER_PID" 2>/dev/null || true
rm -f "$PID_FILE"

# Re-probe after cleanup (issue #30) so a surviving child still serving the
# app on $PORT is reported loudly rather than silently orphaned.
if is_soviet_radio_up 1; then
  echo "startup.sh: port $PORT is still being served after cleanup — inspect the process tree" >&2
fi

echo "Server did not become ready within ${STARTUP_TIMEOUT_SECONDS}s; see $LOG_FILE" >&2
exit 1
