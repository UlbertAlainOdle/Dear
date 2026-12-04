#!/usr/bin/env bash
set -euo pipefail
umask 077

scripts=$(cd -- "$(dirname -- "$0")" && pwd -P)
tools=$(realpath -- "$scripts/../../.saya-tools")
source "$scripts/spark-chat-route.sh"

wait_for() {
  local label=$1 duration=$2
  shift 2
  local deadline=$((SECONDS + duration))
  until "$@"; do
    if ((SECONDS >= deadline)); then
      printf 'Spark startup is waiting for %s.\n' "$label" >&2
      return 1
    fi
    sleep 2
  done
}

docker_ready() {
  timeout 4 docker info --format '{{.ServerVersion}}' >/dev/null 2>&1
}

tailscale_ready() {
  timeout 4 tailscale status --json 2>/dev/null | python3 -c '
import json, sys
try:
    status = json.load(sys.stdin)
except ValueError:
    sys.exit(1)
sys.exit(not (status.get("BackendState") == "Running" and (status.get("Self") or {}).get("DNSName")))
'
}

http_ready() {
  local status
  status=$(curl --noproxy '*' --silent --max-time 4 --output /dev/null --write-out '%{http_code}' "$1") || return 1
  [[ "$status" == 200 ]]
}

original_web_ready() {
  local origin=https://saya.tailfcc257.ts.net
  http_ready "$origin/static/Chat4o5-Modern.html" &&
    http_ready "$origin/static/js/legacy-window.js" &&
    http_ready "$origin/static/libs/three-r106/marked-18.0.11.js" &&
    http_ready "$origin/voice-legacy.js"
}

speech_ready() {
  if systemctl --user is-active --quiet saya-spark-qwen-activation.service; then return 1; fi
  http_ready 'http://127.0.0.1:18104/health'
}

for marker in "$tools/legacy-web-review/lab/.saya-synthetic-lab" "$tools/bilibili-spark/.saya-synthetic-lab"; do
  if [[ ! -s "$marker" ]]; then
    printf 'Retained Saya deployment metadata is missing at %s.\n' "$marker" >&2
    exit 1
  fi
done
if [[ ! -s "$tools/spark-qwen-voice/activated-voice" && ! -s "$tools/spark-qwen-voice/activated-original" ]]; then
  printf 'Retained Saya voice selection is missing.\n' >&2
  exit 1
fi

if [[ "$pin_chat" == 1 ]]; then wait_for Docker 120 docker_ready; fi
bash "$scripts/legacy-review.sh" boot
wait_for Tailscale 120 tailscale_ready
bash "$scripts/bilibili-spark.sh" boot
wait_for 'original page and startup scripts over Tailscale HTTPS' 120 original_web_ready
wait_for 'Spark chat model' 600 http_ready "http://127.0.0.1:$chat_port/health"
bash "$scripts/spark-qwen-voice.sh" restore || printf 'Spark Qwen voice could not be scheduled.\n' >&2
if [[ -f "$tools/spark-voice-models/sherpa-onnx-paraformer-zh-small-2024-03-09/model.int8.onnx" ]]; then
  bash "$scripts/spark-voice.sh" start || printf 'Spark voice worker unavailable; text remains available.\n' >&2
fi
wait_for 'Spark transcription' 90 http_ready 'http://127.0.0.1:18103/health'
wait_for 'Spark speech synthesis' 720 speech_ready
printf 'Saya original page, Tailscale HTTPS, transcription and speech synthesis are ready.\n'
