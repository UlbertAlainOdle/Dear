#!/usr/bin/env python3
"""Print one local, read-only sample for the Saya stability ledger."""

from datetime import datetime, timezone
from http.client import HTTPException
import json
from pathlib import Path
import shutil
import subprocess
from time import monotonic
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener


ROOT = Path(__file__).resolve().parents[2]
HEALTH = {
    'qwen_35b': 'http://127.0.0.1:18082/health',
    'legacy_chat_page': 'http://127.0.0.1:8000/static/Chat4o5-Modern.html',
    'tailscale_chat_page': 'https://saya.tailfcc257.ts.net/static/Chat4o5-Modern.html',
    'tailscale_chat_window_script': 'https://saya.tailfcc257.ts.net/static/js/legacy-window.js',
    'tailscale_chat_boot_script': 'https://saya.tailfcc257.ts.net/static/libs/three-r106/marked-18.0.11.js',
    'tailscale_voice_ui_script': 'https://saya.tailfcc257.ts.net/voice-legacy.js',
    'transcription': 'http://127.0.0.1:18103/health',
    'qwen_voice': 'http://127.0.0.1:18104/health',
}
UNITS = ('saya-spark-boot', 'saya-legacy-web-review', 'saya-bilibili-spark', 'saya-spark-voice', 'saya-spark-qwen-gateway-original',
         'saya-spark-qwen-engine-original')


class LocalHealthRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def command(*args):
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=5, check=True)
        return result.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None


def probe(opener, url):
    started = monotonic()
    error = None
    try:
        with opener.open(url, timeout=3) as response:
            code = response.status
    except HTTPError as exc:
        code = exc.code
        exc.close()
    except (OSError, HTTPException) as exc:
        code = None
        error = type(exc).__name__
    return {'status': code, 'response_headers_ms': round((monotonic() - started) * 1000, 2),
            **({'error': error} if error else {})}


def gpu_sample():
    result = command('nvidia-smi', '--query-gpu=temperature.gpu,utilization.gpu', '--format=csv,noheader,nounits')
    if not result:
        return None
    devices = [[field.strip() for field in line.split(',')] for line in result.splitlines()]
    process_memory = command('nvidia-smi', '--query-compute-apps=used_memory', '--format=csv,noheader,nounits')
    readings = [int(line) for line in (process_memory or '').splitlines() if line.strip().isdigit()]
    gpu = [{'temperature_c': int(fields[0]) if fields[0].isdigit() else None,
            'utilization_pct': int(fields[1]) if fields[1].isdigit() else None}
           for fields in devices if len(fields) == 2]
    return {'devices': gpu, 'reported_compute_process_memory_mib': sum(readings) if readings else None}


def boot_recovery_sample():
    output = command('systemctl', '--user', 'show',
                     '--property=ActiveState,SubState,Result,ExecMainStartTimestampMonotonic,ExecMainExitTimestampMonotonic',
                     'saya-spark-boot.service')
    if not output:
        return None
    service = dict(line.split('=', 1) for line in output.splitlines())
    # The systemctl display formats timer timestamps for humans. Read its raw microsecond value over D-Bus.
    trigger = command('busctl', '--user', 'get-property', 'org.freedesktop.systemd1',
                      '/org/freedesktop/systemd1/unit/saya_2dspark_2dboot_2etimer',
                      'org.freedesktop.systemd1.Timer', 'LastTriggerUSecMonotonic')
    def seconds(value):
        return round(int(value) / 1_000_000, 3) if value.isdecimal() and int(value) > 0 else None
    started = seconds(service.get('ExecMainStartTimestampMonotonic', ''))
    finished = seconds(service.get('ExecMainExitTimestampMonotonic', ''))
    ready = (service.get('ActiveState'), service.get('SubState'), service.get('Result')) == ('active', 'exited', 'success')
    return {
        'timer_trigger_seconds_since_boot': seconds((trigger or '').removeprefix('t ')),
        'service_started_seconds_since_boot': started,
        'service_ready_seconds_since_boot': finished if ready and started is not None and finished is not None and finished >= started else None,
        'service_state': service.get('ActiveState'),
        'service_result': service.get('Result'),
    }


def main():
    opener = build_opener(ProxyHandler({}), LocalHealthRedirects())
    disk = shutil.disk_usage(ROOT)
    meminfo = dict(line.split(':', 1) for line in Path('/proc/meminfo').read_text().splitlines())
    boot = next(line.split()[1] for line in Path('/proc/stat').read_text().splitlines() if line.startswith('btime '))
    services = {}
    for unit in UNITS:
        output = command('systemctl', '--user', 'show', '--property=ActiveState,NRestarts,ActiveEnterTimestampMonotonic',
                         f'{unit}.service')
        services[unit] = dict(line.split('=', 1) for line in output.splitlines()) if output else None
    container = command('docker', 'inspect', '--format',
                        '{{.State.Status}} {{.State.StartedAt}} {{.RestartCount}}', 'saya-spark-qwen-chat')
    status, started, restarts = container.split() if container else (None, None, None)
    state = ROOT / '.saya-tools' / 'legacy-web-review' / 'lab' / 'state'
    state_size = command('du', '-sk', '--', str(state))
    print(json.dumps({
        'observed_at_utc': datetime.now(timezone.utc).isoformat(timespec='seconds'),
        'boot_at_utc': datetime.fromtimestamp(int(boot), timezone.utc).isoformat(timespec='seconds'),
        'boot_id': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
        'boot_recovery': boot_recovery_sample(),
        'health': {name: probe(opener, url) for name, url in HEALTH.items()},
        'qwen_container': {'status': status, 'started_at_utc': started, 'restarts': int(restarts) if restarts else None},
        'services': services,
        'available_memory_kib': int(meminfo['MemAvailable'].split()[0]),
        'filesystem_free_bytes': disk.free,
        'legacy_state_allocated_kib': int(state_size.split()[0]) if state_size else None,
        'gpu': gpu_sample(),
    }, ensure_ascii=False))


if __name__ == '__main__':
    main()
