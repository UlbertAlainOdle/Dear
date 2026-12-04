#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
root=$(realpath "$base/../.saya-tools/spark-qwen-chat")
name=saya-spark-qwen-chat
model=qwen3.6-35b-a3b-nvfp4
revision=739af1e7aac320af1682ed1e0cce369af4c5265d
digest=sha256:19627342e1da2607f4db50745dca30e57d7dd0ebff06062f03fd69b43a252931
url=http://127.0.0.1:18082

ready() {
  curl --noproxy '*' -fsS --max-time 3 "$url/v1/models" 2>/dev/null |
    python3 -c 'import json, sys; sys.exit(not any(row["id"] == sys.argv[1] for row in json.load(sys.stdin)["data"]))' "$model" 2>/dev/null
}

case "${1:-}" in
  start)
    exec 9>"$root/start.lock"
    flock 9
    image=$(<"$root/image")
    case "$image" in
      "ghcr.io/miaai-lab/mia-vllm-gb10-linear-b12x@$digest"|"ghcr.nju.edu.cn/miaai-lab/mia-vllm-gb10-linear-b12x@$digest") ;;
      *) printf 'Unexpected vLLM image digest.\n' >&2; exit 1 ;;
    esac
    test -s "$root/model/config.json"
    test -s "$root/model/model.safetensors.index.json"
    test "$(<"$root/weights-verified")" = "$revision"
    mkdir -p "$root/vllm-cache"
    if docker container inspect "$name" >/dev/null 2>&1; then
      test "$(docker inspect -f '{{.Config.Image}}' "$name")" = "$image"
      if [[ $(docker inspect -f '{{.State.Running}}' "$name") != true ]]; then docker start "$name" >/dev/null; fi
    else
      docker run -d --pull never --name "$name" --restart unless-stopped --gpus all --network host --ipc host \
        --ulimit memlock=-1:-1 --cap-add IPC_LOCK \
        --mount "type=bind,src=$root/model,dst=/model,readonly" \
        --mount "type=bind,src=$root/vllm-cache,dst=/root/.cache" \
        -e VLLM_TARGET_DEVICE=cuda -e CUTE_DSL_ARCH=sm_121a -e VLLM_NO_USAGE_STATS=1 \
        -e HF_HUB_OFFLINE=1 -e TRANSFORMERS_OFFLINE=1 \
        --entrypoint /usr/local/bin/vllm "$image" serve /model \
        --served-model-name "$model" --host 127.0.0.1 --port 18082 --tensor-parallel-size 1 \
        --safetensors-load-strategy prefetch \
        --moe-backend auto --linear-backend flashinfer_b12x --attention-backend flashinfer \
        --gpu-memory-utilization 0.60 --kv-cache-memory-bytes 4294967296 --kv-cache-dtype fp8 \
        --max-model-len 32768 --max-num-seqs 4 --max-num-batched-tokens 8192 \
        --enable-chunked-prefill --async-scheduling --limit-mm-per-prompt '{"image":1,"video":0}' \
        --speculative-config '{"method":"mtp","num_speculative_tokens":2,"moe_backend":"triton"}' \
        --reasoning-parser qwen3 --default-chat-template-kwargs '{"enable_thinking":false}' \
        --tool-call-parser qwen3_coder --enable-auto-tool-choice \
        --override-generation-config '{"temperature":0.6,"top_p":0.95,"top_k":20,"min_p":0.0,"presence_penalty":0.0,"repetition_penalty":1.0}' >/dev/null
    fi
    for attempt in {1..300}; do
      if ready; then printf '%s ready at %s\n' "$model" "$url"; exit 0; fi
      if [[ $(docker inspect -f '{{.State.Running}}' "$name") != true ]]; then break; fi
      sleep 2
    done
    docker logs --tail 45 "$name" >&2
    exit 1
    ;;
  status)
    ready && curl --noproxy '*' -fsS --max-time 3 "$url/v1/models"
    ;;
  *)
    printf 'Usage: %s start|status\n' "$0" >&2
    exit 2
    ;;
esac
