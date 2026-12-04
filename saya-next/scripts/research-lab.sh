#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
export SAYA_LAB_DIR=${SAYA_LAB_DIR:-"$base/.lab"}
if test ! -d "$SAYA_LAB_DIR"; then "$base/scripts/prepare-lab.sh" "$SAYA_LAB_DIR"; fi
export SAYA_LAB_DIR=$(cd -- "$SAYA_LAB_DIR" && pwd -P)
test -f "$SAYA_LAB_DIR/.saya-synthetic-lab"
test -d "$SAYA_LAB_DIR/state"
test "$(realpath -- "$SAYA_LAB_DIR/state")" = "$SAYA_LAB_DIR/state"
test ! -L "$SAYA_LAB_DIR/state/.research.lock"
if [[ ${1:-} == watch && $# == 1 ]]; then
  poll_seconds=${SAYA_LAB_POLL_SECONDS:-60}
  [[ $poll_seconds =~ ^[1-9][0-9]{0,3}$ && $poll_seconds -le 3600 ]]
  test ! -L "$SAYA_LAB_DIR/state/.research-worker.lock"
  exec flock --no-fork --nonblock "$SAYA_LAB_DIR/state/.research-worker.lock" bash -c '
    trap "exit 0" INT TERM
    previous=
    while :; do
      if result=$("$1" run); then
        if [[ $result != "$previous" ]]; then printf "%s\n" "$result"; fi
        previous=$result
      else
        status=$?
        if [[ $status != 75 ]]; then exit "$status"; fi
      fi
      sleep "$2"
    done
  ' saya-research-watch "$base/scripts/research-lab.sh" "$poll_seconds"
fi
node_executable=${SAYA_LAB_NODE:-"$base/../.saya-tools/node-v22.23.5-linux-arm64/bin/node"}
exec flock --no-fork --nonblock --conflict-exit-code 75 "$SAYA_LAB_DIR/state/.research.lock" \
  "$node_executable" --disable-warning=ExperimentalWarning "$base/scripts/research-lab.mjs" "$@"
