#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
mode=run-public
if [[ ${1:-} == --daily ]]; then mode=run-public-daily; shift; fi
slot=${1:?Specify the scheduled ISO timestamp}
[[ $# == 1 ]]
tools="$base/../.saya-tools"
model="$tools/ollama-lab/models/blobs/sha256-3d0b790534fe4b79525fc3692950408dca41171676ed7e21db57af5c65ef6ab6"
llama="$tools/llama.cpp-b8240/build/bin/llama-server"
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
log=$(mktemp -t saya-public-model.XXXXXXXX)
unset SAYA_LAB_MODEL_URL SAYA_LAB_MODEL_ID
"$llama" --model "$model" --alias saya-public --host 127.0.0.1 --port "$port" \
  --n-gpu-layers 99 --ctx-size 8192 --parallel 1 --threads 4 --jinja > "$log" 2>&1 &
model_pid=$!
cleanup() {
  kill -TERM "$model_pid" 2>/dev/null || true
  wait "$model_pid" 2>/dev/null || true
  unlink "$log"
}
trap cleanup EXIT
trap 'exit 143' TERM INT
for attempt in {1..35}; do
  if curl -fsS --max-time 2 "http://127.0.0.1:$port/health" >/dev/null 2>&1; then
    export SAYA_LAB_MODEL_URL="http://127.0.0.1:$port/v1"
    export SAYA_LAB_MODEL_ID=saya-public
    break
  fi
  if ! kill -0 "$model_pid" 2>/dev/null; then break; fi
  sleep .5
done
if [[ -z ${SAYA_LAB_MODEL_URL:-} ]]; then
  printf '%s\n' 'Local model unavailable; this run will collect public sources only.' >&2
fi
"$base/scripts/research-lab.sh" "$mode" "$slot"
