#!/usr/bin/env bash
# Opt-in smoke test: build @emdash/workspace-server (including workers) first.
set -euo pipefail
[[ $(uname -s) == Linux ]] || { echo 'Skipped: Linux only'; exit 0; }
entry=$(cd "$(dirname "$0")/.." && pwd)/dist/index.mjs
home=$(mktemp -d)
export HOME="$home"
socket="$home/test socket"
server() { node "$entry" "$1" --socket "$socket"; }
wait_for_pid() {
  for ((i=0; i<100; i++)); do
    if read -r daemon 2>/dev/null < "$socket.pid" && [[ $daemon =~ ^[1-9][0-9]*$ ]]; then return; fi
    sleep .05
  done
  return 1
}
start() { server start && wait_for_pid; }
cleanup() {
  server stop >/dev/null 2>&1 || true
  if [[ -n ${http:-} ]]; then kill "$http" 2>/dev/null || true; wait "$http" || true; fi
  if [[ -n ${foreground:-} ]]; then kill "$foreground" 2>/dev/null || true; wait "$foreground" || true; fi
  if [[ -n ${sleeper:-} ]]; then kill "$sleeper" 2>/dev/null || true; wait "$sleeper" || true; fi
  rm -rf "$home"
}
trap cleanup EXIT

start
kill -KILL "$daemon"
sleep 300 &
sleeper=$!
for state in 'stale socket' 'missing socket'; do
  if [[ $state == 'stale socket' ]]; then test -S "$socket"; else rm "$socket"; fi
  printf '%s\n' "$sleeper" > "$socket.pid"
  result=$(server stop)
  [[ $result == "workspace-server daemon not running at $socket" ]]
  kill -0 "$sleeper"
  test ! -e "$socket.pid"
  echo "PASS: $state: $result; sleep survived; pid file removed"
done

for state in 'listening' 'unlinked'; do
  start
  if [[ $state == 'unlinked' ]]; then
    rm "$socket"
  else
    printf '%s\n' "$sleeper" > "$socket.pid"
    result=$(server stop)
    printf '%s\n' "$daemon" > "$socket.pid" # Restore the real daemon's pid for shutdown.
    [[ $result == "workspace-server daemon not running at $socket" ]]
    kill -0 "$sleeper"
    server status
    echo "PASS: live listener with stale pid: daemon healthy; sleep survived"
  fi
  result=$(server stop)
  [[ $result == "workspace-server daemon stopped at $socket" ]]
  test ! -e "$socket.pid"
  test ! -e "$socket"
  status=$(ps -p "$daemon" -o stat= || true)
  [[ -z $status || $status == Z* ]]
  echo "PASS: $state: $result"
done

ln -s "$(dirname "$entry")" "$home/dist link"
(cd "$home" && exec node --enable-source-maps 'dist link/index.mjs' serve --socket "$socket") >"$home/serve.log" 2>&1 &
foreground=$!
wait_for_pid
[[ $daemon == "$foreground" ]]
result=$(server stop)
[[ $result == "workspace-server daemon stopped at $socket" ]]
exit_code=0
wait "$foreground" || exit_code=$?
unset foreground
[[ $exit_code == 143 ]]
test ! -e "$socket.pid"
echo "PASS: --enable-source-maps with symlinked entry: $result; foreground daemon exited 143"

# A different server whose last argument is literally "serve" must not block recovery.
mkdir "$home/serve"
(cd "$home" && exec python3 -u -m http.server 0 --bind 127.0.0.1 --directory serve) >"$home/http.log" 2>&1 &
http=$!
for ((i=0; i<100; i++)); do
  [[ -s "$home/http.log" ]] && break
  sleep .05
done
[[ $(<"$home/http.log") == "Serving HTTP on "* ]]
printf '%s\n' "$http" > "$socket.pid"
result=$(server stop)
[[ $result == "workspace-server daemon not running at $socket" ]]
test ! -e "$socket.pid"
kill -0 "$http"
printf '%s\n' "$http" > "$socket.pid" # Also exercise start's cleanup directly.
start
[[ $daemon != "$http" ]]
server status
server stop
kill -0 "$http"
echo "PASS: stale http.server pid: $result; pid removed, start recovered, HTTP server survived"
