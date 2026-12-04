#!/usr/bin/env python3
"""Collect a finite local stability ledger and run two isolated Restic drills."""

import argparse
from datetime import datetime, timezone
import fcntl
import json
import math
import os
from pathlib import Path
import shlex
import subprocess
from statistics import median
import sys
import time


SCRIPTS = Path(__file__).resolve().parent
NODE = SCRIPTS.parents[1] / '.saya-tools/node-v22.23.5-linux-arm64/bin/node'
PERIOD = 1800
WEEK = 7 * 86400


def cron_line(root):
    paths = (str(Path(__file__).resolve()), str(root), str(root / 'scheduler.log'))
    if any('%' in path or '\n' in path or '\r' in path for path in paths):
        raise ValueError('Unsupported campaign path for cron')
    script, directory, log = map(shlex.quote, paths)
    user_bus = f'/run/user/{os.getuid()}'
    return (f'0,30 * * * * XDG_RUNTIME_DIR={user_bus} DBUS_SESSION_BUS_ADDRESS=unix:path={user_bus}/bus '
            f'/usr/bin/python3 {script} tick {directory} >> {log} 2>&1 # saya-stability-campaign')


def configure_cron(root, enable):
    result = subprocess.run(['/usr/bin/crontab', '-l'], capture_output=True, text=True,
                            env={**os.environ, 'LC_ALL': 'C'})
    if result.returncode != 0 and 'no crontab for ' not in result.stderr:
        raise RuntimeError('Cannot read current crontab')
    line = cron_line(root)
    previous = result.stdout.splitlines()
    updated = [item for item in previous if item != line]
    if enable:
        updated.append(line)
    if updated != previous:
        subprocess.run(['/usr/bin/crontab', '-'], input='\n'.join(updated) + '\n', text=True, check=True)


def utc(timestamp):
    return datetime.fromtimestamp(timestamp, timezone.utc).isoformat(timespec='seconds')


def write_json(path, value):
    temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    os.replace(temporary, path)


def load_json(path):
    return json.loads(path.read_text(encoding='utf-8'))


def sample(root, slot=None):
    try:
        result = subprocess.run([sys.executable, SCRIPTS / 'spark-stability-sample.py'],
                                capture_output=True, text=True, check=True, timeout=50)
        entry = json.loads(result.stdout)
    except (subprocess.SubprocessError, ValueError) as error:
        entry = {'observed_at_utc': utc(time.time()), 'sample_error': type(error).__name__}
    entry['slot_utc'] = utc(slot) if slot is not None else None
    data = (json.dumps(entry, ensure_ascii=False) + '\n').encode('utf-8')
    with (root / 'samples.jsonl').open('a+b') as handle:
        if handle.tell():
            handle.seek(-1, os.SEEK_END)
            if handle.read(1) != b'\n':
                handle.write(b'\n')
        handle.write(data)


def restore(root, number, due):
    started = time.time()
    output = root / f'restore-{number}.log'
    with output.open('w', encoding='utf-8') as handle:
        result = subprocess.run(['/usr/bin/timeout', '--kill-after=10s', '3m', NODE,
                                 '--disable-warning=ExperimentalWarning', SCRIPTS / 'restore-smoke.mjs'],
                                stdout=handle, stderr=subprocess.STDOUT)
    lines = output.read_text(encoding='utf-8').splitlines()
    try:
        receipt = json.loads(lines[-1]) if result.returncode == 0 and lines else None
    except ValueError:
        receipt = None
    write_json(root / f'restore-{number}.json', {
        'due_utc': utc(due), 'started_utc': utc(started), 'finished_utc': utc(time.time()),
        'exit_code': result.returncode, 'metrics': receipt if isinstance(receipt, dict) else {},
    })


def entries(root):
    path = root / 'samples.jsonl'
    if not path.exists():
        return []
    records = []
    for line in path.read_bytes().splitlines():
        try:
            row = json.loads(line)
        except (UnicodeError, ValueError):
            # Missing slots remain visible even if a power loss interrupted a write.
            continue
        if isinstance(row, dict) and 'slot_utc' in row:
            records.append(row)
    return records


def service_summary(valid):
    units = sorted({unit for row in valid for unit in row.get('services', {})})
    summary = {}
    for unit in units:
        starts = set()
        counters = []
        not_active = []
        unavailable = []
        observed = 0
        for row in valid:
            services = row.get('services', {})
            if unit not in services:
                continue
            observed += 1
            service = services[unit]
            if not service:
                unavailable.append(row['observed_at_utc'])
                continue
            if service.get('ActiveState') != 'active':
                not_active.append(row['observed_at_utc'])
            counter = service.get('NRestarts', '')
            if counter.isdigit():
                counters.append(int(counter))
            entered = service.get('ActiveEnterTimestampMonotonic', '')
            if entered.isdigit() and int(entered) > 0:
                starts.add((row['boot_at_utc'], int(entered)))
        summary[unit] = {
            'observed_samples': observed,
            'observed_activations': len(starts),
            'max_restart_counter': max(counters, default=None),
            'non_active_samples_utc': not_active,
            'unavailable_samples_utc': unavailable,
        }
    return summary


def restore_summary(root, config, now):
    results = []
    schedule = []
    for number, due in enumerate((config['end'] - WEEK, config['end']), start=1):
        path = root / f'restore-{number}.json'
        row = {'number': number, 'due_utc': utc(due), 'status': 'due' if now >= due else 'pending'}
        if path.is_file():
            result = load_json(path)
            results.append(result)
            row['status'] = ('passed' if result['exit_code'] == 0
                             and result.get('metrics', {}).get('business_restore') == 'passed' else 'failed')
            started = datetime.fromisoformat(result['started_utc']).timestamp()
            row['started_delay_seconds'] = int(started - due)
        schedule.append(row)
    return results, schedule


def health_summary(valid):
    probes = {}
    for row in valid:
        for name, reading in row['health'].items():
            probes.setdefault(name, []).append((row['observed_at_utc'], reading))
    summary = {}
    for name, readings in probes.items():
        timings = sorted(reading['response_headers_ms'] for _, reading in readings if reading['status'] == 200)
        summary[name] = {
            'first_observed_at_utc': readings[0][0],
            'observed_samples': len(readings),
            'successful_samples': len(timings),
            'median_response_headers_ms': round(median(timings), 2) if timings else None,
            'p95_response_headers_ms': timings[math.ceil(len(timings) * .95) - 1] if timings else None,
            'max_response_headers_ms': max(reading['response_headers_ms'] for _, reading in readings),
            'failures': [{'observed_at_utc': at, 'status': reading['status'],
                          **({'error': reading['error']} if 'error' in reading else {})}
                         for at, reading in readings if reading['status'] != 200],
        }
    return summary


def boot_recovery_summary(valid):
    boots = {}
    for sample in valid:
        reading = sample.get('boot_recovery')
        boot_id = sample.get('boot_id')
        if not reading or not boot_id:
            continue
        record = boots.setdefault(boot_id, {'boot_id': boot_id, 'boot_at_utc': sample['boot_at_utc'],
                                            'first_healthy_recovery_observation': None})
        observation = {'observed_at_utc': sample['observed_at_utc'], **reading}
        record['latest_observation'] = observation
        if (record['first_healthy_recovery_observation'] is None
                and reading['service_ready_seconds_since_boot'] is not None
                and sample['health'] and all(probe['status'] == 200 for probe in sample['health'].values())):
            record['first_healthy_recovery_observation'] = observation
    return list(boots.values())


def report(root, config, now):
    samples = entries(root)
    valid = [row for row in samples if 'health' in row]
    expected = [utc(slot) for slot in range(config['first_slot'], min(now, config['end']) + 1, PERIOD)]
    coverage = {row['slot_utc'] for row in valid}
    restores, restore_schedule = restore_summary(root, config, now)
    health = health_summary(valid)
    summary = {
        'start_utc': utc(config['start']), 'end_utc': utc(config['end']), 'as_of_utc': utc(now),
        'valid_samples': len(valid), 'expected_scheduled_samples': len(expected),
        'missing_slots_utc': [slot for slot in expected if slot not in coverage],
        'sample_errors': [row for row in samples if 'sample_error' in row],
        'unhealthy_samples': [row['observed_at_utc'] for row in valid
                              if any(probe['status'] != 200 for probe in row['health'].values())],
        'boots_seen': sorted({row['boot_at_utc'] for row in valid}),
        'boot_recovery_by_boot': boot_recovery_summary(valid),
        'max_health_response_headers_ms': {
            name: stats['max_response_headers_ms'] for name, stats in health.items()
        },
        'health_probes': health,
        'minimum_available_memory_kib': min((row['available_memory_kib'] for row in valid), default=None),
        'minimum_filesystem_free_bytes': min((row['filesystem_free_bytes'] for row in valid), default=None),
        'legacy_state_growth_kib': None,
        'services': service_summary(valid),
        'restores': restores,
        'restore_schedule': restore_schedule,
    }
    sizes = [row['legacy_state_allocated_kib'] for row in valid if row['legacy_state_allocated_kib'] is not None]
    if sizes:
        summary['legacy_state_growth_kib'] = sizes[-1] - sizes[0]
    restarts = [row['qwen_container']['restarts'] for row in valid if row['qwen_container']['restarts'] is not None]
    summary['qwen_max_restart_counter'] = max(restarts, default=None)
    container_starts = {row['qwen_container']['started_at_utc'] for row in valid}
    summary['qwen_container_observed_starts_utc'] = sorted(start for start in container_starts if start)
    summary['qwen_container_non_running_samples_utc'] = [row['observed_at_utc'] for row in valid
                                                        if row['qwen_container']['status'] != 'running']
    gpu_samples = [row['gpu'] for row in valid if row.get('gpu')]
    if gpu_samples:
        devices = [device for gpu in gpu_samples for device in gpu['devices']]
        summary['gpu_observed_peaks'] = {
            'samples': len(gpu_samples),
            'temperature_c': max((d['temperature_c'] for d in devices if d['temperature_c'] is not None), default=None),
            'utilization_pct': max((d['utilization_pct'] for d in devices if d['utilization_pct'] is not None), default=None),
            'reported_compute_process_memory_mib': max((gpu['reported_compute_process_memory_mib'] for gpu in gpu_samples
                                                       if gpu['reported_compute_process_memory_mib'] is not None), default=None),
        }
    return summary


def tick(root, config, now):
    if (root / 'complete.json').exists():
        configure_cron(root, enable=False)
        return
    slot = now // PERIOD * PERIOD
    if config['first_slot'] <= slot <= config['end'] and not any(row['slot_utc'] == utc(slot) for row in entries(root)):
        sample(root, slot)
    for number, due in enumerate((config['end'] - WEEK, config['end']), start=1):
        if now >= due and not (root / f'restore-{number}.json').exists():
            restore(root, number, due)
    summary = report(root, config, int(time.time()))
    write_json(root / 'latest.json', summary)
    if now >= config['end']:
        write_json(root / 'complete.json', summary)
        configure_cron(root, enable=False)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=('init', 'install', 'tick', 'report'))
    parser.add_argument('directory', type=Path)
    options = parser.parse_args()
    os.umask(0o077)
    root = options.directory.resolve()
    if options.command == 'init':
        root.mkdir(mode=0o700)
    now = int(time.time())
    with (root / 'campaign.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        config_path = root / 'campaign.json'
        if options.command == 'init':
            first_slot = (now // PERIOD + 1) * PERIOD
            config = {'start': now, 'first_slot': first_slot, 'end': first_slot + 2 * WEEK}
            sample(root)
            write_json(config_path, config)
            write_json(root / 'latest.json', report(root, config, now))
        else:
            config = load_json(config_path)
            if options.command == 'install':
                if now >= config['end'] or (root / 'complete.json').exists():
                    raise SystemExit('Cannot schedule a closed campaign')
                (root / 'scheduler.log').touch(mode=0o600, exist_ok=True)
                configure_cron(root, enable=True)
            elif options.command == 'tick':
                tick(root, config, now)
            else:
                print(json.dumps(report(root, config, now), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
