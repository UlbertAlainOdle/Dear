#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
tools="$base/../.saya-tools"
review="$tools/notification-review"
unit=saya-notification-review-20261118
node_executable=${SAYA_LAB_NODE:-"$tools/node-v22.23.5-linux-arm64/bin/node"}
export SAYA_LAB_DIR="$review/lab"
export SAYA_LAB_NODE="$node_executable"

if [[ $# != 1 ]]; then
  printf 'Usage: %s start|serve|status|demo\n' "$0" >&2
  exit 2
fi
case "$1" in
  serve)
    "$0" start
    while systemctl --user is-active --quiet "$unit.service"; do sleep 5; done
    ;;
  start)
    mkdir -p -- "$review"
    exec 9>"$review/setup.lock"
    flock 9
    if [[ ! -e "$SAYA_LAB_DIR/.saya-synthetic-lab" ]]; then "$base/scripts/prepare-lab.sh" "$SAYA_LAB_DIR"; fi
    if [[ ! -f "$review/windows.token" ]]; then
      "$SAYA_LAB_NODE" -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))' > "$review/windows.token"
    fi
    if [[ ! -s "$SAYA_LAB_DIR/state/research.sqlite3" ]]; then "$base/scripts/research-lab.sh" run; fi
    if ! systemctl --user is-active --quiet "$unit.service"; then
      systemd-run --user --collect --unit="$unit" --property=Restart=on-failure --property=RestartSec=3s \
        --setenv=SAYA_LAB_DIR="$SAYA_LAB_DIR" --setenv=SAYA_LAB_NODE="$node_executable" \
        --setenv=SAYA_LAB_PORT=8800 --setenv=SAYA_LAB_ADAPTER=pi-faux \
        --setenv=SAYA_LAB_NOTIFY_PROFILE=review --setenv=SAYA_LAB_NOTIFY_TOKEN_FILE="$review/windows.token" \
        "$base/scripts/run-lab.sh"
    fi
    ;;
  status|demo)
    test -f "$SAYA_LAB_DIR/.saya-synthetic-lab"
    exec "$node_executable" --disable-warning=ExperimentalWarning "$base/scripts/notification-review.mjs" "$1"
    ;;
  *)
    printf 'Usage: %s start|serve|status|demo\n' "$0" >&2
    exit 2
    ;;
esac
