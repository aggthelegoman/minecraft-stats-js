#!/usr/bin/env bash
# Dev helper for this sandbox: start / stop / restart the web server.
# (Deployment will use a normal process manager; this is just for local dev.)
set -u
cd "$(dirname "$0")/.."

# Make sure node is on PATH (this sandbox has it via nvm).
if ! command -v node >/dev/null 2>&1; then
  for d in "$HOME"/.nvm/versions/node/*/bin; do
    [ -x "$d/node" ] && export PATH="$d:$PATH"
  done
fi

PIDFILE="${TMPDIR:-/tmp}/opencode/mcstats.pid"
LOG="${TMPDIR:-/tmp}/opencode/mcstats-server.log"
mkdir -p "$(dirname "$PIDFILE")"

# Locate running "node src/server.js" processes by scanning /proc
# (avoids depending on fuser/lsof, which may be missing).
server_pids() {
  for p in /proc/[0-9]*; do
    pid="${p#/proc/}"
    [ "$pid" = "$$" ] && continue
    cmd="$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null)" || continue
    case "$cmd" in
      *"node src/server.js"*) echo "$pid" ;;
    esac
  done
}

stop() {
  if [ -f "$PIDFILE" ]; then
    pid="$(cat "$PIDFILE" 2>/dev/null || true)"
    [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
    rm -f "$PIDFILE"
  fi
  for pid in $(server_pids); do
    kill "$pid" 2>/dev/null || true
  done
  # give it a moment to release the port
  for _ in 1 2 3 4 5; do
    [ -z "$(server_pids)" ] && break
    sleep 0.4
  done
}

start() {
  nohup node src/server.js > "$LOG" 2>&1 &
  echo $! > "$PIDFILE"
  # wait until it answers or dies
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if ! kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then break; fi
    sleep 0.4
  done
}

case "${1:-restart}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  *) echo "usage: $0 [start|stop|restart]"; exit 1 ;;
esac

echo "--- server status ---"
pids="$(server_pids)"
if [ -n "$pids" ]; then echo "running (pid: $pids)"; else echo "not running"; fi
echo "--- log tail ---"
tail -n 8 "$LOG" 2>/dev/null || true
