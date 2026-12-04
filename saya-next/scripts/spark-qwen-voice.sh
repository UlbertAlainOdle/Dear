#!/usr/bin/env bash
set -euo pipefail
umask 077
base=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
tools=$(realpath "$base/../.saya-tools")
root="$tools/spark-qwen-voice"
python="$tools/python/bin/python"
original="$base/../Code"
profile="$base/scripts/spark_qwen_profile.py"
venv="$root/omni-venv"
install -d -m 700 "$root" "$root/inbox"
export PYTHONDONTWRITEBYTECODE=1

activated_profile() {
  if [[ -s "$root/activated-voice" ]]; then
    cat "$root/activated-voice"
  elif [[ -s "$root/activated-original" ]]; then
    cat "$root/activated-original"
  fi
}

queue_activation() {
  local unit=saya-spark-qwen-activation.service
  exec 8>"$root/activation.lock"
  flock 8
  if systemctl --user is-active --quiet "$unit"; then
    printf 'A voice activation is already in progress.\n'
  else
    systemd-run --user --collect --unit="$unit" --property=UMask=0077 \
      /bin/bash "$base/scripts/spark-qwen-voice.sh" activate "$1" || return 1
    printf 'Spark will start and verify the voice. Refresh Saya after the service finishes warming up.\n'
  fi
}

verify_pcm() {
  "$python" - "$1" <<'PY'
import sys
import urllib.request

client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
request = urllib.request.Request(f'http://127.0.0.1:{sys.argv[1]}/stream',
                                 data='{"text":"你好，博士。","mood":"neutral"}'.encode(),
                                 headers={'Content-Type': 'application/json'})
with client.open(request, timeout=50) as response:
    pcm = response.read(1_000_000)
    assert response.headers['X-Audio-Format'] == 's16le'
    assert response.headers['X-Audio-Sample-Rate'] == '24000'
    assert 0 < len(pcm) < 1_000_000 and len(pcm) % 2 == 0 and any(pcm)
PY
}

case "${1:-}" in
  fetch)
    python3 "$base/scripts/fetch-spark-qwen-model.py" "$root/models/Base"
    ;;
  setup)
    export UV_CACHE_DIR="$root/uv-cache"
    uv venv --allow-existing --python python3 "$venv"
    shopt -s nullglob
    wheels=("$root/wheelhouse/"*.whl)
    uv pip install --default-index https://pypi.org/simple --python "$venv/bin/python" \
      -r "$original/scripts/requirements-qwen-omni.txt" "${wheels[@]}"
    "$venv/bin/python" "$original/scripts/patch_qwen_omni.py"
    if [[ ! -f /usr/include/python3.12/Python.h && ! -f "$root/build-headers/usr/include/python3.12/Python.h" ]]; then
      install -d -m 700 "$root/build-headers"
      (cd -- "$root/build-headers" && apt-get download libpython3.12-dev && dpkg-deb -x libpython3.12-dev_*.deb .)
    fi
    "$venv/bin/python" - <<'PY'
import torch
print(torch.__version__, torch.cuda.get_device_name(), torch.ones(8, device='cuda').sum().item())
PY
    install -d -m 700 "$root/bin"
    multimedia=$("$venv/bin/python" -c 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())')
    ln -sfn -- "$multimedia" "$root/bin/ffmpeg"
    ;;
  receive)
    mktemp -d "$root/inbox/voice.XXXXXXXX"
    ;;
  import)
    inbox="${2:?Supply the private Spark inbox path}"
    if [[ "$(dirname -- "$inbox")" != "$root/inbox" || "$(basename -- "$inbox")" != voice.???????? || ! -d "$inbox" || -L "$inbox" ]]; then
      printf 'Unexpected inbox path.\n' >&2
      exit 1
    fi
    retained=$("$python" "$profile" "$root" --from-inbox "$inbox")
    printf '%s\n' "$retained"
    if [[ ! -f "$root/runtime-tested" ]]; then
      printf 'Voice files retained. Run verify-benchmark before activating the retained original profile.\n'
    elif systemctl --user is-active --quiet saya-spark-qwen-engine-benchmark.service; then
      printf 'Voice files retained. Stop the isolated benchmark, then run activate with the retained path above.\n'
    else
      queue_activation "$retained" ||
        printf 'Voice files retained. Could not schedule activation. Run activate with the retained path above.\n'
    fi
    ;;
  prepare-benchmark)
    "$python" "$profile" "$root"
    ;;
  prepare-archive)
    "$python" "$profile" "$root" --archive
    ;;
  verify-benchmark)
    verify_pcm 18106
    date --utc --iso-8601=seconds > "$root/runtime-tested"
    printf 'Spark Qwen runtime returned valid 24 kHz PCM.\n'
    ;;
  restore)
    exec 7>"$root/daily-voice.lock"
    flock --nonblock 7 || exit 0
    selected=$(activated_profile)
    [[ -n "$selected" ]] || exit 0
    if [[ -s "$root/selected-original" && "$(<"$root/selected-original")" == "$selected" ]] &&
       curl --noproxy '*' -fsS --max-time 2 http://127.0.0.1:18104/health >/dev/null; then exit 0; fi
    queue_activation "$selected"
    ;;
  start)
    selected=$(realpath -- "${2:?Supply a retained profile path}")
    test "$(dirname -- "$selected")" = "$root/profiles"
    kind=$("$python" "$profile" "$root" --check "$selected")
    service=benchmark
    if [[ "$kind" != benchmark ]]; then
      service=original
      api_port=18104
      engine_port=18105
      recovery=(--property=Restart=on-failure --property=RestartSec=10s)
    else
      api_port=18106
      engine_port=18107
      recovery=()
    fi
    engine="saya-spark-qwen-engine-$service"
    gateway="saya-spark-qwen-gateway-$service"
    exec 9>"$root/start.lock"
    flock 9
    if systemctl --user is-active --quiet "$engine.service"; then
      test -f "$root/selected-$service"
      test "$(<"$root/selected-$service")" = "$selected"
    else
      alternate=benchmark
      if [[ "$service" == benchmark ]]; then alternate=original; fi
      if systemctl --user is-active --quiet "saya-spark-qwen-engine-$alternate.service"; then
        printf 'Stop the other voice profile before starting this one.\n' >&2
        exit 1
      fi
      test -s "$root/models/Base/model.safetensors"
      test -s "$root/models/Base/speech_tokenizer/model.safetensors"
      test -x "$venv/bin/vllm"
      install -d -m 700 "$selected/.runtime"
      printf '%s\n' "$selected" > "$root/selected-$service"
      headers="$root/build-headers/usr/include"
      mkdir -p "$root/compile-cache"
      flags=()
      if [[ "${SAYA_QWEN_EAGER:-0}" == 1 ]]; then flags+=(--eager); fi
      systemd-run --user --collect --unit="$engine" --property=UMask=0077 --property=TimeoutStopSec=25s "${recovery[@]}" \
        --setenv="CPATH=$headers:$headers/python3.12" \
        --setenv=LIBRARY_PATH=/usr/local/cuda/lib64 \
        --setenv="XDG_CACHE_HOME=$root/compile-cache" --setenv="TRITON_CACHE_DIR=$root/compile-cache/triton" \
        --setenv=PYTHONUNBUFFERED=1 --setenv=PYTHONDONTWRITEBYTECODE=1 \
        "$venv/bin/python" "$base/scripts/spark-qwen-omni-launch.py" --root "$selected" \
        --model "$root/models/Base" --port "$engine_port" "${flags[@]}"
    fi
    if ! systemctl --user is-active --quiet "$gateway.service"; then
      systemd-run --user --collect --unit="$gateway" --property=UMask=0077 --property=TimeoutStopSec=5s "${recovery[@]}" \
        --setenv="PATH=$root/bin:/usr/local/bin:/usr/bin:/bin" --setenv=PYTHONDONTWRITEBYTECODE=1 \
        "$python" "$base/scripts/spark-qwen-gateway.py" --root "$selected" --port "$api_port" --engine-port "$engine_port"
    fi
    for attempt in {1..240}; do
      if curl --noproxy '*' -fsS --max-time 1.5 "http://127.0.0.1:$api_port/health" 2>/dev/null; then
        printf '\n'
        exit 0
      fi
      for unit in "$engine" "$gateway"; do
        if ! systemctl --user is-active --quiet "$unit.service"; then
          journalctl --user -u "$unit.service" -n 24 --no-pager >&2
          exit 1
        fi
      done
      sleep 2
    done
    printf 'Qwen voice is still starting; see the service journal.\n' >&2
    exit 1
    ;;
  activate)
    selected=$(realpath -- "${2:?Supply the daily voice profile path}")
    test "$(dirname -- "$selected")" = "$root/profiles"
    kind=$("$python" "$profile" "$root" --check "$selected")
    [[ "$kind" == original || "$kind" == archive ]]
    test -f "$root/runtime-tested"
    exec 7>"$root/daily-voice.lock"
    flock 7
    if systemctl --user is-active --quiet saya-spark-qwen-engine-benchmark.service; then
      printf 'Finish the isolated benchmark before activating the daily profile.\n' >&2
      exit 1
    fi
    previous=$(activated_profile)
    if [[ -s "$root/selected-original" && "$(<"$root/selected-original")" != "$selected" ]]; then
      bash "$0" stop original
    fi
    existing=0
    if systemctl --user is-active --quiet saya-spark-qwen-engine-original.service; then existing=1; fi
    if ! bash "$0" start "$selected" || ! verify_pcm 18104; then
      if ((existing == 0)); then bash "$0" stop original; fi
      if [[ -n "$previous" && "$previous" != "$selected" ]]; then
        bash "$0" start "$previous" || printf 'Previous voice could not restart.\n' >&2
      fi
      exit 1
    fi
    activated=$(mktemp "$root/activated-voice.XXXXXXXX")
    printf '%s\n' "$selected" > "$activated"
    mv -f -- "$activated" "$root/activated-voice"
    printf 'Saya voice profile %s generated validated audio.\n' "$kind"
    ;;
  stop)
    kind="${2:-}"
    [[ "$kind" == benchmark || "$kind" == original ]]
    for part in gateway engine; do
      unit="saya-spark-qwen-$part-$kind.service"
      if [[ "$(systemctl --user show -p LoadState --value "$unit")" == loaded ]]; then systemctl --user stop "$unit"; fi
    done
    ;;
  *)
    printf 'Usage: %s fetch|setup|receive|import <inbox>|prepare-benchmark|prepare-archive|verify-benchmark|restore|start <profile>|activate <profile>|stop <original|benchmark>\n' "$0" >&2
    exit 2
    ;;
esac
