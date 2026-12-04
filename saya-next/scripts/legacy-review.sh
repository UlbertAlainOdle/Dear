#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
tools=$(realpath -- "$base/../.saya-tools")
root="$tools/legacy-web-review"
lab="$root/lab"
web=saya-legacy-web-review
inference=saya-legacy-model-review
model="$tools/ollama-lab/models/blobs/sha256-3d0b790534fe4b79525fc3692950408dca41171676ed7e21db57af5c65ef6ab6"
llama="$tools/llama.cpp-b8240/build/bin/llama-server"
python="$tools/python/bin/python"
source "$base/scripts/spark-chat-route.sh"

case "${1:-}" in
  serve)
    bash "$0" start
    while systemctl --user is-active --quiet "$web.service"; do sleep 5; done
    ;;
  start|boot)
    mkdir -p -- "$root"
    exec 9>"$root/setup.lock"
    flock 9
    if [[ ! -d "$lab" ]]; then "$base/scripts/prepare-lab.sh" "$lab"; fi
    revision=$(<"$lab/.saya-synthetic-lab")
    if [[ ! -f "$lab/.legacy-static-ready" ]]; then
      assets=(
        static/Chat4o5-Modern.html static/browser_settings_inventory.json static/js static/css static/libs static/icons static/config
        static/env static/skins static/skybox static/qq.html static/qq-context.html static/qq-favorites.html
        static/qq-memory-console.html static/qq-proactive.html static/qq-experience.html static/mmd_try_showcase.html
      )
      git -C "$base/../Code" archive "$revision" -- "${assets[@]}" |
        tar -x -C "$lab/state"
      touch "$lab/.legacy-static-ready"
    fi
    "$python" "$base/scripts/legacy-review-assets.py" "$lab" "$chat_model"
    if [[ ! -e "$lab/source/static" ]]; then ln -s ../state/static "$lab/source/static"; fi
    [[ "$(realpath -- "$lab/source/static")" == "$lab/state/static" ]]
    if [[ "$1" == start && -f "$tools/spark-voice-models/sherpa-onnx-paraformer-zh-small-2024-03-09/model.int8.onnx" ]]; then
      bash "$base/scripts/spark-voice.sh" start || printf 'Spark voice worker unavailable; text remains available.\n' >&2
    fi
    if [[ "$pin_chat" == 1 ]]; then
      if [[ "$1" == start ]]; then
        bash "$base/scripts/spark-qwen-chat.sh" start
      elif ! curl --noproxy '*' -fsS --max-time 1 "http://127.0.0.1:$chat_port/health" >/dev/null 2>&1 &&
           ! systemctl --user is-active --quiet saya-spark-qwen-chat-warmup.service; then
        systemd-run --user --collect --unit=saya-spark-qwen-chat-warmup \
          --property=Type=exec --property=Restart=on-failure --property=RestartSec=30s \
          /bin/bash "$base/scripts/spark-qwen-chat.sh" start
      fi
    elif ! systemctl --user is-active --quiet "$inference.service"; then
      test -x "$llama"
      test -f "$model"
      options=(
        --model "$model" --alias saya-legacy-local --host 127.0.0.1 --port 18081
        --n-gpu-layers 99 --ctx-size 8192 --parallel 1 --threads 4 --jinja --reasoning-budget 0
      )
      systemd-run --user --collect --unit="$inference" --property=Restart=on-failure --property=RestartSec=3 "$llama" "${options[@]}"
    fi
    if [[ "$1" == start ]]; then
      for attempt in {1..45}; do
        if curl -fsS --max-time 1 "http://127.0.0.1:$chat_port/health" >/dev/null 2>&1; then break; fi
        sleep 0.4
      done
      curl -fsS --max-time 2 "http://127.0.0.1:$chat_port/health" >/dev/null
    fi
    if ! systemctl --user is-active --quiet "$web.service"; then
      options=(
        /usr/bin/env -i PATH=/usr/bin:/bin HOME="$lab/home" LANG=C.UTF-8 TZ=Asia/Shanghai
        PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$lab/source" SAYA_LAB_DIR="$lab"
        PROJECT_ROOT="$lab/state" DEAR_ROOT="$lab/state" SAYA_CHAT_MEMORY_DIR="$lab/state/chats"
        SAYA_MMD_DIRECTORY="$lab/state/mmd" SAYA_STARTUP_MODEL=api SAYA_QQ_ENABLED=false SAYA_GAME_MEMORY=0 SAYA_SLU_CORPUS=0
        "API_URL=http://127.0.0.1:$chat_port/v1" "SAYA_API_URL=http://127.0.0.1:$chat_port/v1"
        "API_MODEL=$chat_model" "SAYA_API_MODEL=$chat_model" API_KEY=saya-isolated-local "SAYA_PIN_LOCAL_CHAT=$pin_chat"
        API_MAX_OUTPUT_TOKENS=512 "$python" "$base/scripts/legacy-web-app.py"
      )
      systemd-run --user --collect --unit="$web" --property=Restart=on-failure --property=RestartSec=3 "${options[@]}"
    fi
    for attempt in {1..45}; do
      if curl --noproxy '*' -fsS --max-time 1 -o /dev/null \
        http://127.0.0.1:8000/static/Chat4o5-Modern.html 2>/dev/null; then break; fi
      sleep 0.4
    done
    curl --noproxy '*' -fsS --max-time 2 -o /dev/null http://127.0.0.1:8000/static/Chat4o5-Modern.html
    if [[ "$1" == start ]]; then
      bash "$base/scripts/spark-qwen-voice.sh" restore || printf 'Spark Qwen voice could not be scheduled.\n' >&2
    fi
    ;;
  *)
    printf 'Usage: %s start|serve\n' "$0" >&2
    exit 2
    ;;
esac
