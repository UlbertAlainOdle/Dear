#!/usr/bin/env bash
set -euo pipefail
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
export SAYA_LAB_DIR=${SAYA_LAB_DIR:-"$base/.lab"}
if test ! -d "$SAYA_LAB_DIR"; then "$base/scripts/prepare-lab.sh" "$SAYA_LAB_DIR"; fi
export SAYA_LAB_DIR=$(cd -- "$SAYA_LAB_DIR" && pwd -P)
test -f "$SAYA_LAB_DIR/.saya-synthetic-lab"
test -d "$SAYA_LAB_DIR/state"
test "$(realpath -- "$SAYA_LAB_DIR/state")" = "$SAYA_LAB_DIR/state"
for name in .prototype.lock turns.sqlite3 turns.sqlite3-wal turns.sqlite3-shm; do
  test ! -L "$SAYA_LAB_DIR/state/$name"
done
node_executable=${SAYA_LAB_NODE:-"$base/../.saya-tools/node-v22.23.5-linux-arm64/bin/node"}
exec flock --no-fork --nonblock "$SAYA_LAB_DIR/state/.prototype.lock" \
  "$node_executable" --disable-warning=ExperimentalWarning "$base/src/server.mjs"
