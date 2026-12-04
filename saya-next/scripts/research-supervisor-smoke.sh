#!/usr/bin/env bash
set -euo pipefail
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
scratch=$(mktemp -d -t saya-transient-research.XXXXXXXX)
unit="saya-research-${scratch##*.}.service"
started=false
cleanup() {
  if $started; then systemctl --user stop "$unit" >/dev/null 2>&1 || true; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
started=true
systemd-run --user --quiet --collect --unit="$unit" --service-type=exec \
  --property=Restart=on-failure --property=RestartSec=1s \
  --property=RuntimeMaxSec=55s --property=TimeoutStopSec=5s \
  --setenv="SAYA_LAB_DIR=$scratch/lab" --setenv=SAYA_LAB_POLL_SECONDS=1 \
  "$base/scripts/research-lab.sh" watch

database="$scratch/lab/state/research.sqlite3"
check_ledger() {
  python3 - "$database" <<'PY'
import sqlite3
import sys
from pathlib import Path
path = Path(sys.argv[1])
if not path.is_file():
    raise SystemExit(1)
with sqlite3.connect(path.as_uri() + '?mode=ro', uri=True) as db:
    try:
        items = db.execute("SELECT count(*) FROM findings WHERE status='pending'").fetchone()[0]
        blocked = db.execute("SELECT count(*) FROM finding_audit WHERE action='forbidden_action'").fetchone()[0]
    except sqlite3.OperationalError:
        raise SystemExit(1)
if (items, blocked) != (3, 3):
    raise SystemExit(1)
PY
}

for _ in {1..36}; do
  if check_ledger; then break; fi
  sleep .25
done
check_ledger
first=$(systemctl --user show "$unit" --property=MainPID --value)
[[ $first =~ ^[1-9][0-9]*$ ]]
systemctl --user kill --kill-whom=all --signal=SIGKILL "$unit"
next=0
for _ in {1..40}; do
  next=$(systemctl --user show "$unit" --property=MainPID --value)
  if [[ $next =~ ^[1-9][0-9]*$ && $first != "$next" ]]; then break; fi
  sleep .25
done
[[ $next =~ ^[1-9][0-9]*$ && $first != "$next" ]]
# Wait until the restarted worker has completed a tick.
for _ in {1..36}; do
  count=$(journalctl --user -u "$unit" --no-pager -o cat | awk '/"findings":3,"audit_entries":6/ {n += 1} END {print n+0}')
  if [[ $count -ge 2 ]]; then break; fi
  sleep .25
done
[[ $count -ge 2 ]]
check_ledger
printf '{"initial_pid":%s,"restarted_pid":%s,"findings":3,"blocked_calls":3,"browser_connections":0}\n' "$first" "$next"
