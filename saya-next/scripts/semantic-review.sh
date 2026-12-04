#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
tools="$base/../.saya-tools"
results="$base/../plans/results"
unit=saya-memory-semantic-review-20261119
node_executable="$tools/node-v22.23.5-linux-arm64/bin/node"
export SAYA_LAB_DIR="$tools/memory-semantic-review"
export SAYA_LAB_SEMANTIC_DIR="$tools/bge-small-zh-v1.5-onnx"

case "${1:-}" in
  serve)
    bash "$0" start
    while systemctl --user is-active --quiet "$unit.service"; do sleep 5; done
    ;;
  start)
    exec 9>"$tools/memory-semantic-review.lock"
    flock 9
    if systemctl --user is-active --quiet "$unit.service"; then exit 0; fi
    if [[ ! -s "$SAYA_LAB_SEMANTIC_DIR/model_quantized.onnx_data" ]]; then
      printf 'Prepare the local embeddings using %s/scripts/prepare-semantic.sh\n' "$base" >&2
      exit 1
    fi
    if [[ ! -e "$SAYA_LAB_DIR/.saya-synthetic-lab" ]]; then "$base/scripts/prepare-lab.sh" "$SAYA_LAB_DIR"; fi
    for batch in before first after fresh-lexical fresh prior-holdout; do
      "$node_executable" --disable-warning=ExperimentalWarning "$base/scripts/record-memory-comparison.mjs" \
        "semantic-$batch" "$results/2026-11-19-memory-semantic-$batch.jsonl"
    done
    systemd-run --user --collect --unit="$unit" --property=Restart=on-failure --property=RestartSec=3s \
      --setenv=SAYA_LAB_DIR="$SAYA_LAB_DIR" --setenv=SAYA_LAB_SEMANTIC_DIR="$SAYA_LAB_SEMANTIC_DIR" \
      --setenv=SAYA_LAB_PORT=8806 --setenv=SAYA_LAB_ADAPTER=pi-faux --setenv=SAYA_LAB_MEMORY_MAINTENANCE=1 \
      --setenv=SAYA_LAB_PUBLIC_LINKS=1 --setenv=SAYA_LAB_X_PROXY_URL=http://127.0.0.1:7890 \
      --setenv=SAYA_LAB_MEMORY_MAINTENANCE_FIXTURES=semantic "$base/scripts/run-lab.sh"
    ;;
  *)
    printf 'Usage: %s start|serve\n' "$0" >&2
    exit 2
    ;;
esac
