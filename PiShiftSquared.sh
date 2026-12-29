#!/usr/bin/env bash
# Opens PiShift² on Linux: starts the bridge if nothing serves it yet, runs the app against it, and once
# the app closes has the bridge it started stop everything its agents run, and itself.
set -u

repo=$(dirname "$(readlink -f "$0")")
port=4114
state=$HOME/.omp/PiShiftSquared/state.json
log=${XDG_STATE_HOME:-$HOME/.local/state}/PiShiftSquared/bridge.log
# A desktop session's PATH often lacks the folders Bun and omp install themselves into.
export PATH="$PATH:$HOME/.bun/bin:$HOME/.local/bin"

stop_with() {
  echo "PiShift²: $1" >&2
  command -v notify-send >/dev/null && notify-send 'PiShift²' "$1"
  exit 1
}

listening() {
  (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null
}

command -v bun >/dev/null || stop_with 'Bun was not found, so the bridge to omp could not start.'
command -v omp >/dev/null || stop_with 'omp was not found on PATH.'

bridge=
shutdown() {
  [ -n "$bridge" ] && kill -0 "$bridge" 2>/dev/null || return 0
  # The bridge stops everything its agents started, then exits.
  PORT=$port bun -e '
    await fetch(`http://127.0.0.1:${process.env.PORT}/api/shutdown`, {
      method: "POST",
      headers: { Authorization: "Basic " + btoa("opencode:" + process.env.OPENCODE_SERVER_PASSWORD) },
      signal: AbortSignal.timeout(10000),
    });
  ' >/dev/null 2>&1
  for _ in {1..60}; do
    kill -0 "$bridge" 2>/dev/null || return 0
    sleep 0.05
  done
  # If it didn't: its whole process group.
  kill -- "-$bridge" 2>/dev/null
}
trap shutdown EXIT
trap 'exit 130' INT TERM HUP

if ! listening; then
  mkdir -p "$(dirname "$log")"
  cd "$repo" || exit 1
  # A session of its own: Ctrl+C reaches the app and this script, and the bridge is then asked to stop.
  setsid bun run webchat/server.ts --no-open --no-project >"$log" 2>&1 &
  bridge=$!
  for _ in {1..400}; do
    listening && break
    kill -0 "$bridge" 2>/dev/null || break
    sleep 0.05
  done
  listening || stop_with "The bridge to omp did not start. See $log"
fi

OPENCODE_SERVER_PASSWORD=$(STATE=$state bun -e 'console.log((await Bun.file(process.env.STATE).json()).token)') ||
  stop_with "The bridge's token could not be read from $state"
export OPENCODE_SERVER_PASSWORD
"$repo/PiShiftSquared" --live --server "http://127.0.0.1:$port" "$@"
