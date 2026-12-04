#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
tools=$(realpath -- "$base/../.saya-tools")
lab="$tools/bilibili-spark"
unit=saya-bilibili-spark
source "$base/scripts/spark-chat-route.sh"
export SAYA_LAB_DIR="$lab"

case "${1:-}" in
  serve)
    bash "$0" start
    while systemctl --user is-active --quiet "$unit.service"; do sleep 5; done
    ;;
  start|boot)
    exec 9>"$tools/bilibili-spark.lock"
    flock 9
    if [[ "$1" == start ]]; then
      bash "$base/scripts/spark-qwen-voice.sh" restore || printf 'Spark Qwen voice could not be scheduled.\n' >&2
      if [[ -f "$tools/spark-voice-models/sherpa-onnx-paraformer-zh-small-2024-03-09/model.int8.onnx" ]]; then
        bash "$base/scripts/spark-voice.sh" start || printf 'Spark transcription unavailable; text remains available.\n' >&2
      fi
    fi
    if systemctl --user is-active --quiet "$unit.service"; then exit 0; fi
    if [[ ! -d "$lab" ]]; then "$base/scripts/prepare-lab.sh" "$lab"; fi
    if [[ "$1" == start ]] && ! curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$chat_port/health" >/dev/null; then
      bash "$base/scripts/legacy-review.sh" start
    fi
    read -r host owner < <(tailscale status --json | python3 -c '
import json, sys
status = json.load(sys.stdin)
node = status["Self"]
print(node["DNSName"].rstrip("."), status["User"][str(node["UserID"])]["LoginName"])
')
    systemd-run --user --collect --unit="$unit" --property=Restart=on-failure --property=RestartSec=3s \
      --setenv=SAYA_LAB_DIR="$lab" --setenv=SAYA_LAB_PORT=8807 \
      --setenv=SAYA_LAB_ADAPTER=pi-local --setenv="SAYA_LAB_MODEL_URL=http://127.0.0.1:$chat_port/v1" \
      --setenv="SAYA_LAB_MODEL_ID=$chat_model" --setenv=SAYA_LAB_PUBLIC_LINKS=1 \
      --setenv=SAYA_LAB_X_PROXY_URL=http://127.0.0.1:7890 --setenv=SAYA_LAB_BILIBILI=1 --setenv=SAYA_LAB_VOICE=1 \
      --setenv=SAYA_LAB_PRIVATE_WEB_HOST="$host" --setenv=SAYA_LAB_PRIVATE_WEB_OWNER="$owner" \
      --setenv=SAYA_LAB_PRIVATE_WEB_PORT=8808 "$base/scripts/run-lab.sh"
    for attempt in {1..30}; do
      if curl -fsS --max-time 1 http://127.0.0.1:8807/api/health >/dev/null 2>&1; then exit 0; fi
      sleep .4
    done
    journalctl --user -u "$unit" -n 12 --no-pager >&2
    exit 1
    ;;
  status)
    systemctl --user is-active "$unit.service"
    curl -fsS --max-time 9 http://127.0.0.1:8807/api/bilibili/status
    printf '\n'
    tailscale serve status
    ;;
  *)
    printf 'Usage: %s start|serve|status\n' "$0" >&2
    exit 2
    ;;
esac
