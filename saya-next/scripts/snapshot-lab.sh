#!/usr/bin/env bash
set -euo pipefail
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
lab=$(cd -- "${1:?Specify the prepared synthetic lab}" && pwd -P)
output=${2:?Specify a new output directory outside the lab}
shift 2
if (( $# > 1 )) || [[ $# == 1 && $1 != --include-qq-ledger ]]; then
  printf '%s\n' 'Usage: snapshot-lab.sh LAB OUTPUT [--include-qq-ledger]' >&2
  exit 2
fi
test -f "$lab/.saya-synthetic-lab"
test -d "$lab/state"
test "$(realpath -- "$lab/state")" = "$lab/state"
test ! -L "$lab/state/.prototype.lock"
test ! -L "$lab/state/.research.lock"
umask 077
exec flock --nonblock "$lab/state/.prototype.lock" \
  flock --nonblock "$lab/state/.research.lock" python3 "$base/scripts/snapshot_lab.py" "$lab" "$output" "$@"
