#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
tools=$(realpath "$base/../.saya-tools")
unit=saya-spark-voice
case "${1:-}" in
  start)
    exec 9>"$tools/spark-voice-worker.lock"
    flock 9
    if ! systemctl --user is-active --quiet "$unit.service"; then
      models="$tools/spark-voice-models"
      test -s "$models/sherpa-onnx-paraformer-zh-small-2024-03-09/model.int8.onnx"
      systemd-run --user --collect --unit="$unit" --property=Restart=on-failure --property=RestartSec=3s \
        "$tools/spark-voice-venv/bin/python" "$base/scripts/spark-voice-worker.py" "$models" --asr paraformer
    fi
    for attempt in {1..30}; do
      if curl --noproxy '*' -fsS --max-time 1 http://127.0.0.1:18103/health >/dev/null 2>&1; then exit 0; fi
      sleep .5
    done
    journalctl --user -u "$unit" -n 12 --no-pager >&2
    exit 1
    ;;
  status)
    curl --noproxy '*' -fsS --max-time 3 http://127.0.0.1:18103/health
    printf '\n'
    ;;
  *)
    printf 'Usage: %s start|status\n' "$0" >&2
    exit 2
    ;;
esac
