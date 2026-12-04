"""Verify a recovered synthetic snapshot and load it into a new lab."""
from contextlib import closing
from hashlib import file_digest
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import sqlite3
import subprocess
import sys
from time import time_ns

required = {'turns.sqlite3', 'knowledge_base/memory3.sqlite3', 'knowledge_base/memory4.sqlite3'}
qq_ledger = 'knowledge_base/qq/bridge.sqlite3'
known = required | {
    qq_ledger,
    'research.sqlite3', 'research-jobs.sqlite3', 'public-research-jobs.sqlite3', 'recovery-review-jobs.sqlite3', 'notifications.sqlite3',
    'persona.sqlite3', 'supervision.sqlite3',
    *(f'knowledge_base/{name}.json' for name in (
        'knowledge', 'memory_settings', 'memory_deletions', 'memory_use_state', 'memory_maintenance',
        'memory_graph', 'memory_candidates', 'memory_v4_projection_pending', 'memory_importance_policy',
        'saya_style_settings', 'user_profile', 'projects', 'sessions',
    )),
}


def verify(snapshot):
    manifest = json.loads((snapshot / 'manifest.json').read_text(encoding='utf-8'))
    files = {}
    for entry in manifest['files']:
        raw_path = entry['path']
        relative = PurePosixPath(raw_path).relative_to('state').as_posix()
        if relative not in known and not re.fullmatch(r'chats/session_[A-Za-z0-9_.-]+\.jsonl', relative):
            raise ValueError(f'Unexpected snapshot path: {raw_path}')
        source = snapshot / 'state' / relative
        if relative in files or source.resolve(strict=True) != source or not source.is_file():
            raise ValueError(f'Invalid snapshot file: {raw_path}')
        with source.open('rb') as handle:
            if file_digest(handle, 'sha256').hexdigest() != entry['sha256']:
                raise ValueError(f'Snapshot hash mismatch: {raw_path}')
        if source.suffix == '.sqlite3':
            uri = source.as_uri() + '?mode=ro&immutable=1'
            with closing(sqlite3.connect(uri, uri=True)) as db:
                if db.execute('PRAGMA integrity_check').fetchone() != ('ok',):
                    raise ValueError(f'Invalid SQLite snapshot: {raw_path}')
        files[relative] = source
    if not required <= files.keys():
        raise ValueError('Snapshot is missing required databases')
    return manifest['revision'], files


def invalidate_restored_approvals(path):
    with closing(sqlite3.connect(path)) as db, db:
        now = time_ns() // 1_000_000
        db.execute('''INSERT INTO approval_events (id, at, actor, event, note)
            SELECT id, ?, 'supervisor', CASE state WHEN 'claimed' THEN 'failed' ELSE 'expired' END, 'snapshot_restored'
            FROM approvals WHERE state IN ('pending', 'approved', 'claimed')''', (now,))
        db.execute('''UPDATE approvals SET state=CASE state WHEN 'claimed' THEN 'failed' ELSE 'expired' END
            WHERE state IN ('pending', 'approved', 'claimed')''')


def main():
    if len(sys.argv) not in (2, 3):
        raise SystemExit('Usage: restore-lab-state.py RECOVERED_SNAPSHOT [NEW_LAB]')
    snapshot = Path(sys.argv[1]).resolve(strict=True)
    revision, files = verify(snapshot)
    if len(sys.argv) == 3:
        lab = Path(sys.argv[2]).resolve()
        if lab.is_relative_to(snapshot) or lab.exists():
            raise ValueError('Restore requires a new lab directory outside the snapshot')
        prepare = Path(__file__).with_name('prepare-lab.sh')
        subprocess.run([prepare, lab], check=True)
        if (lab / '.saya-synthetic-lab').read_text().strip() != revision:
            raise ValueError('The pinned source revision does not match the snapshot')
        for name, source in files.items():
            if name == qq_ledger:
                destination = lab / 'recovery' / 'qq' / 'bridge.sqlite3'
            else:
                destination = lab / 'state' / name
            destination.parent.mkdir(exist_ok=True, parents=True)
            shutil.copyfile(source, destination)
            if name == 'supervision.sqlite3':
                invalidate_restored_approvals(destination)
            if name == qq_ledger:
                destination.chmod(0o400)
                print('Archived the restored QQ ledger at recovery/qq/bridge.sqlite3')
        print(f'Restored synthetic lab to {lab}')
    print(f'Verified {len(files)} files and the SQLite snapshots')


if __name__ == '__main__':
    main()
