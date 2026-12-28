#!/bin/sh
set -eu

# Stop the backgrounded soviet-radio server launched by startup.sh (issue #21).
# Reads the PID recorded in SOVIET_RADIO_PID (default /tmp/soviet-radio.$PORT.pid),
# verifies the running process actually belongs to soviet-radio's Vite server
# (issue #23), terminates it if so, and removes the PID file. If the PID has
# been recycled by an unrelated process, refuses to signal it, removes the
# stale PID file, and exits 1.
PORT="${SOVIET_RADIO_PORT:-8080}"
PID_FILE="${SOVIET_RADIO_PID:-/tmp/soviet-radio.$PORT.pid}"

is_running() {
  kill -0 "$1" 2>/dev/null || return 1
  # In containers without a reaping PID 1, a terminated orphan remains in
  # zombie (Z) state where kill -0 still succeeds.
  if [ -r "/proc/$1/status" ]; then
    _state=$(awk '/^State:/ {print $2; exit}' "/proc/$1/status" 2>/dev/null || true)
    case "$_state" in
      Z*) return 1 ;;
    esac
  fi
  return 0
}

# Read the full command line for a PID (Linux /proc with POSIX ps fallback).
get_cmdline() {
  if [ -r "/proc/$1/cmdline" ]; then
    { tr '\000' ' ' <"/proc/$1/cmdline"; } 2>/dev/null || true
  elif command -v ps >/dev/null 2>&1; then
    ps -p "$1" -o args= 2>/dev/null || true
  fi
}

# Verify that the live PID looks like soviet-radio's backgrounded Vite server
# (e.g. `npx vite ...`, `npm exec vite ...`, or `node .../vite ...`) before
# signaling (issue #23). Fail closed if the command line cannot be inspected.
is_soviet_radio_process() {
  _cmd=$(get_cmdline "$1")
  [ -n "$_cmd" ] || return 1
  case " $_cmd " in
    *" vite "*|*"/vite "*|*"/vite.js "*|*"/vite/"*) return 0 ;;
    *) return 1 ;;
  esac
}

# Returns 0 iff the supplied HTML body carries the app's title marker
# ("Soviet Radio" from index.html, present in both dev and production builds).
has_app_marker() {
  case "$1" in
    *"Soviet Radio"*) return 0 ;;
    *) return 1 ;;
  esac
}

# Probe http://127.0.0.1:$PORT/ and succeed only when it responds 2xx with
# the app's marker (issue #30).
is_soviet_radio_up() {
  command -v curl >/dev/null 2>&1 || return 1
  _body=$(curl -sf --max-time 1 "http://127.0.0.1:$PORT/") || return 1
  has_app_marker "$_body"
}

# Signal the whole process group first (issue #30) so both the npx wrapper and
# its node/vite child receive the signal; fall back to single-PID signaling
# when the PID is not a process group leader (e.g. launched without setsid).
signal_pid_or_group() {
  _sig="$1"
  _target="$2"
  if [ -n "$_sig" ]; then
    kill "-$_sig" -"$_target" 2>/dev/null \
      || kill "-$_sig" "$_target" 2>/dev/null \
      || true
  else
    kill -- -"$_target" 2>/dev/null \
      || kill "$_target" 2>/dev/null \
      || true
  fi
}

if [ ! -f "$PID_FILE" ]; then
  echo "stop.sh: no PID file at $PID_FILE (nothing to stop)"
  exit 0
fi

pid=$(tr -d '[:space:]' <"$PID_FILE" 2>/dev/null || true)
case "$pid" in
  ""|*[!0-9]*)
    rm -f "$PID_FILE"
    echo "stop.sh: invalid PID in $PID_FILE; removed stale PID file" >&2
    exit 0
    ;;
esac

if [ "$pid" -le 0 ]; then
  rm -f "$PID_FILE"
  echo "stop.sh: invalid PID in $PID_FILE; removed stale PID file" >&2
  exit 0
fi

if ! is_running "$pid"; then
  rm -f "$PID_FILE"
  echo "stop.sh: process $pid is not running; removed stale $PID_FILE"
  exit 0
fi

if ! is_soviet_radio_process "$pid"; then
  # Guard against the process exiting between is_running and cmdline lookup.
  if ! is_running "$pid"; then
    rm -f "$PID_FILE"
    echo "stop.sh: process $pid is not running; removed stale $PID_FILE"
    exit 0
  fi
  rm -f "$PID_FILE"
  echo "stop.sh: PID $pid does not belong to soviet-radio (refusing to signal); removed stale $PID_FILE" >&2
  exit 1
fi

signal_pid_or_group "" "$pid"

# Wait briefly for a graceful shutdown before escalating to SIGKILL.
i=0
while [ "$i" -lt 20 ] && is_running "$pid"; do
  i=$((i + 1))
  sleep 0.1
done

if is_running "$pid"; then
  signal_pid_or_group 9 "$pid"
  sleep 0.1
fi

# Re-probe the port before removing the PID file (issue #30): if the app marker
# is still being served, fail loudly instead of silently claiming stopped.
if is_soviet_radio_up; then
  echo "stop.sh: port $PORT is still serving soviet-radio after signaling pid $pid — inspect the process tree" >&2
  exit 1
fi

rm -f "$PID_FILE"
echo "stop.sh: stopped soviet-radio (pid $pid, port $PORT)"
exit 0
