"""Measure the maintenance scanner over fixed synthetic records."""
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace

from saya_app.services.memory_v4 import MemoryV4Store
from saya_app.services.memory_v4.retrieval import _instant

from memory_maintenance import scan


def main():
    fixture = sys.argv[1] if len(sys.argv) == 2 else 'memory-comparison.json'
    suite = json.loads((Path(__file__).resolve().parents[1] / 'evals' / fixture).read_text())
    scratch = Path(os.environ['SAYA_LAB_DIR']) / 'comparison'
    scratch.mkdir(mode=0o700, exist_ok=True)
    for case in suite['cases']:
        filename = scratch / f"{case['id']}.sqlite3"
        store = MemoryV4Store(str(filename))
        for index, row in enumerate(case['items']):
            identifier = f"{case['id']}:{index+1}"
            store.upsert_memory({
                'id': identifier, 'canonical_text': row['text'], 'kind': 'preference',
                'scope_type': 'project', 'scope_id': row.get('project', 'tea'),
                'valid_from': row.get('from'), 'valid_to': row.get('to'),
            }, [{'id': identifier + ':evidence', 'memory_id': identifier, 'source_type': 'fixture',
                 'source_id': identifier, 'role': 'user', 'quote': row['text']}])
        kb = SimpleNamespace(memory_v4_store=store, memory_allowed_for_use=lambda item, **_: True,
                             memory_use=SimpleNamespace(read_state=lambda: {}))
        match = scan(kb, _instant(suite['now']), lambda _: True)
        actual = sorted({item['kind'] for item in match['findings']} - {'expired'})
        expected = sorted(case['expected'])
        print(json.dumps({
            'case': case['id'], 'expected': expected, 'actual': actual,
            'false_positive': sorted(set(actual) - set(expected)),
            'false_negative': sorted(set(expected) - set(actual)),
        }, ensure_ascii=False))


if __name__ == '__main__':
    main()
