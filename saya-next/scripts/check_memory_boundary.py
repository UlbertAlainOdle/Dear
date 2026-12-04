"""Compare public synthetic-adapter recall with the underlying V4 operation."""
from dataclasses import replace
import json

from memory_bridge import BoundaryError, OWNER, bind_origin, ingress, invoke, kb, record_version

query = '松针样品'
fixtures = {}
for sensitivity, content in (
    ('normal', '松针样品普通标记为绿色。'),
    ('personal', '松针样品个人实验标记为蓝色。'),
    ('sensitive', '松针样品敏感实验标记为紫色。'),
):
    with bind_origin(ingress('web', subject=OWNER, session_id='synthetic-origin', quote=content)):
        record = kb.add_memory(content, title=query, tags=[query], category='preference')
    fixtures[sensitivity] = record
for sensitivity, record in fixtures.items():
    item = kb.memory_v4_store.get_memory(record['id'])
    assert item is not None
    if item.sensitivity != sensitivity:
        kb.memory_v4_store.upsert_memory(replace(item, sensitivity=sensitivity))

scope = {'project_id': None, 'session_id': 'synthetic-adapter-test', 'temporary': False}
raw = kb.query_memory_v4(query, scope_type='global', bypass_need_planner=True, max_items=8)
underlying = {item['id'] for item in raw['items']}
selected = {item['memory_id'] for item in invoke('recall', {**scope, 'query': query})}
assert fixtures['normal']['id'] in selected
for kind in ('personal', 'sensitive'):
    record = fixtures[kind]
    assert record['id'] not in selected
    try:
        invoke('source', {**scope, 'memory_id': record['id'], 'version': record_version(record)})
    except BoundaryError as error:
        assert error.status == 404
    else:
        raise AssertionError(f'Synthetic {kind} source was readable')
print(json.dumps({'underlying_returned': [label for label, record in fixtures.items() if record['id'] in underlying],
                  'adapter_returned': [label for label, record in fixtures.items() if record['id'] in selected]}))
