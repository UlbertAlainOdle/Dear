#!/usr/bin/env bash
set -euo pipefail
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
lab=$(cd -- "${SAYA_LAB_DIR:?Set SAYA_LAB_DIR to a prepared synthetic lab}" && pwd -P)
test -f "$lab/.saya-synthetic-lab"
for dir in source source/saya_app home state state/knowledge_base state/chats state/mmd; do
  test -d "$lab/$dir"
  test "$(realpath -- "$lab/$dir")" = "$lab/$dir"
done
python=${SAYA_LAB_PYTHON:-"$base/../.saya-tools/python/bin/python"}
cd -- "$lab/source"
exec env -i PATH=/usr/bin:/bin HOME="$lab/home" LANG=C.UTF-8 TZ=Asia/Shanghai \
  PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$lab/source" \
  SAYA_LAB_DIR="$lab" PROJECT_ROOT="$lab/state" DEAR_ROOT="$lab/state" \
  SAYA_LAB_SEMANTIC_DIR="${SAYA_LAB_SEMANTIC_DIR:-}" TOKENIZERS_PARALLELISM=false \
  SAYA_CHAT_MEMORY_DIR="$lab/state/chats" SAYA_MMD_DIRECTORY="$lab/state/mmd" \
  SAYA_STARTUP_MODEL=api SAYA_QQ_ENABLED=false SAYA_GAME_MEMORY=0 SAYA_SLU_CORPUS=0 \
  API_URL=http://127.0.0.1:1/v1 SAYA_API_URL=http://127.0.0.1:1/v1 \
  "$python" "$@"
