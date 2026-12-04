#!/usr/bin/env bash
set -euo pipefail
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
code="$base/../Code"
revision=c5e87217e3f6495b0c5d9ed619c5b3bf523deda1
lab_root=${1:?Specify a new directory for the synthetic lab}
mkdir -m 700 -- "$lab_root"
lab_root=$(cd -- "$lab_root" && pwd -P)
mkdir -m 700 -- "$lab_root/source" "$lab_root/state" "$lab_root/state/knowledge_base" "$lab_root/state/static" "$lab_root/state/mmd" "$lab_root/state/chats" "$lab_root/home"
git -C "$code" ls-tree -rz --name-only "$revision" -- saya_app tests scripts | \
  python3 -c 'import sys; paths = sys.stdin.buffer.read().split(b"\0"); allowed = (b".py", b".json", b".cjs"); sys.stdout.buffer.write(b"\0".join(p for p in paths if p.endswith(allowed) and b"/__pycache__/" not in p) + b"\0")' | \
  xargs -0 git -C "$code" archive "$revision" -- core_services.py 'server5-22B----.py' requirements.txt pytest.ini | \
  tar -x -C "$lab_root/source"
printf '%s\n' "$revision" > "$lab_root/.saya-synthetic-lab"
