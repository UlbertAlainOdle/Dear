#!/usr/bin/env bash
set -euo pipefail
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
tools="$base/../.saya-tools"
assets="$tools/bge-small-zh-v1.5-onnx"
upstream=https://huggingface.co/onnx-community/bge-small-zh-v1.5-ONNX/resolve/9507db33464b5da99a532ac26b2a251767cbc62b
python=${SAYA_LAB_PYTHON:-"$tools/python/bin/python"}
mkdir -p -- "$assets"

check_asset() {
  printf '%s  %s\n' "$2" "$1" | sha256sum --check --status
}

asset() {
  local remote=$1 sha=$2 path stage
  path="$assets/${remote##*/}"
  if [[ -f "$path" ]] && check_asset "$path" "$sha"; then return; fi
  stage=$(mktemp "$assets/.download.XXXXXX")
  if ! curl -fLsS --retry 2 --max-time 120 "$upstream/$remote" -o "$stage" || ! check_asset "$stage" "$sha"; then
    rm -f -- "$stage"
    printf 'Embedding asset failed verification: %s\n' "$remote" >&2
    return 1
  fi
  mv -- "$stage" "$path"
}

asset tokenizer.json 3d09c84ebd10306706a79a8276b3ab736a40d8ec03251c7639f4e52c3a1a4f8e
asset onnx/model_quantized.onnx 99a6e522710c00220c89f8c52e0cc5aa09d4cbb1c34c0e932eab3a9dfdc65df3
asset onnx/model_quantized.onnx_data 952623481ca8beea884e3d3c9ecaf8a3c7bf1d0c21de29e970cd31af9d37a90b
uv pip install --python "$python" 'onnxruntime==1.23.2' 'tokenizers==0.22.2'

SAYA_LAB_SEMANTIC_DIR="$assets" PYTHONPATH="$base/scripts" PYTHONDONTWRITEBYTECODE=1 "$python" - <<'PY'
from memory_semantic import local_embeddings
assert local_embeddings().vector('阅读界面的背景色').shape == (512,)
print('Local embedding model ready.')
PY
