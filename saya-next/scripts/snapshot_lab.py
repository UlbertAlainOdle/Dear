"""Build a consistent, allow-listed snapshot from a stopped synthetic lab."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import shutil
import sqlite3
import sys

arguments = sys.argv[1:]
if len(arguments) not in (2, 3) or (len(arguments) == 3 and arguments[2] != '--include-qq-ledger'):
    raise SystemExit('Usage: snapshot_lab.py LAB OUTPUT [--include-qq-ledger]')
include_qq_ledger = len(arguments) == 3

lab = Path(sys.argv[1]).resolve(strict=True)
target = Path(sys.argv[2]).resolve()
marker = lab / '.saya-synthetic-lab'
state = lab / 'state'
if not marker.is_file() or state.resolve(strict=True) != state:
    raise SystemExit('Expected a prepared synthetic lab')
if target.is_relative_to(lab):
    raise SystemExit('Snapshot output must be outside the lab')
qq_ledger = 'knowledge_base/qq/bridge.sqlite3'
if include_qq_ledger:
    source = state / qq_ledger
    if not source.is_file() or source.resolve(strict=True) != source:
        raise SystemExit('QQ ledger must be a regular SQLite file in the prepared lab')
target.mkdir(mode=0o700)
payload = target / 'state'
payload.mkdir()

known_databases = ('turns.sqlite3', 'knowledge_base/memory3.sqlite3', 'knowledge_base/memory4.sqlite3')
known_json = (
    'knowledge.json', 'memory_settings.json', 'memory_deletions.json', 'memory_use_state.json',
    'memory_maintenance.json', 'memory_graph.json', 'memory_candidates.json',
    'memory_v4_projection_pending.json', 'memory_importance_policy.json', 'saya_style_settings.json',
    'user_profile.json', 'projects.json', 'sessions.json',
)
files = []

def copy(relative, database=False, required=False):
    source = state / relative
    if not source.exists():
        if required:
            raise SystemExit(f'Required synthetic database is missing: {relative}')
        return
    if not source.is_file() or source.resolve(strict=True) != source:
        raise SystemExit(f'Snapshot source must be a regular file: {relative}')
    destination = payload / relative
    destination.parent.mkdir(parents=True, exist_ok=True)
    if database:
        with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as old, closing(sqlite3.connect(destination)) as new:
            old.backup(new)
            if new.execute('PRAGMA integrity_check').fetchone() != ('ok',):
                raise SystemExit(f'Invalid database snapshot: {relative}')
    else:
        shutil.copyfile(source, destination)
    with destination.open('rb') as handle:
        digest = hashlib.file_digest(handle, 'sha256').hexdigest()
    files.append({'path': f'state/{relative}', 'sha256': digest})

for db in known_databases:
    copy(db, database=True, required=True)
for db in ('research.sqlite3', 'research-jobs.sqlite3', 'public-research-jobs.sqlite3', 'recovery-review-jobs.sqlite3', 'notifications.sqlite3',
           'persona.sqlite3', 'supervision.sqlite3'):
    copy(db, database=True)
if include_qq_ledger:
    copy(qq_ledger, database=True, required=True)
for suffix in known_json:
    copy(f'knowledge_base/{suffix}')
for chat in sorted((state / 'chats').glob('session_*.jsonl')):
    copy(f'chats/{chat.name}')
(target / 'manifest.json').write_text(json.dumps({'revision': marker.read_text().strip(), 'files': files}, indent=2) + '\n')
print(f'Snapshotted {len(files)} synthetic state files')
