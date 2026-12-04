"""Read-only checks over the existing V4 facts and lifecycle."""
from collections import defaultdict
from contextlib import contextmanager
from hashlib import sha256
from itertools import combinations
import json
import unicodedata

from saya_app.services.memory_v4.retrieval import _instant

from memory_clarification import asks_about, claim
from memory_comparison import applies_now, bounds, claims_for, compare, context_claim, recurring_overlap

SCAN_LIMIT = 4096
PAIR_LIMIT = 64
MAX_FINDINGS = 2048


@contextmanager
def revision_only(kb):
    with kb._memory_write_lock:
        previous = kb._maintenance_running
        # The upstream revision path must not also run capacity compaction.
        kb._maintenance_running = True
        try:
            yield
        finally:
            kb._maintenance_running = previous


def scope_id(item):
    return item.scope_id if item.scope_type == 'project' else None


def expired(item, now):
    return item.lifecycle == 'expired' or bool(item.valid_to and _instant(item.valid_to, end_of_day=True) < now)


def current(item, now):
    return item.lifecycle == 'active' and not expired(item, now) and (
        not item.valid_from or _instant(item.valid_from) <= now
    )


def fingerprint(value):
    return sha256(json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def finding(kind, project, key, items, reason):
    return {
        'id': fingerprint([kind, project, key]),
        'kind': kind,
        'project_id': project,
        'reason': reason,
        'members': [{'id': item.id, 'revision': item.revision} for item in sorted(items, key=lambda item: item.id)],
    }


def duplicate_key(item, parsed):
    window = bounds(item)
    if parsed and parsed.anchor:
        return ['unresolved_start', item.id]
    if parsed and not parsed.uncertain_time and not parsed.weak:
        return ['single_value', *parsed[:3], parsed.days, parsed.minutes, window]
    # Retain middle punctuation, case and digits. A superficially similar sentence may carry different meaning.
    return ['exact', ' '.join(unicodedata.normalize('NFC', item.canonical_text).split()).rstrip('。'), window]


def scan(kb, now, eligible):
    store = kb.memory_v4_store
    with store._lock:
        items = store.list_memories(limit=SCAN_LIMIT + 1)
        tombstones = {row['id'] for row in store.list_tombstones()}
    permitted = [item for item in items[:SCAN_LIMIT] if item.id not in tombstones and eligible(item)]
    use_state = kb.memory_use.read_state()
    findings = []
    duplicates = defaultdict(list)
    topics = defaultdict(list)
    active = defaultdict(list)
    complete = len(items) <= SCAN_LIMIT
    for item in permitted:
        project = scope_id(item)
        if expired(item, now):
            reason = 'expired_lifecycle' if item.lifecycle == 'expired' else 'past_valid_to'
            findings.append({**finding('expired', project, item.id, [item], reason), 'valid_to': item.valid_to})
        if item.lifecycle != 'active' or expired(item, now) or not kb.memory_allowed_for_use(item, _state=use_state):
            continue
        if (window := bounds(item))[0] <= window[1]:
            active[project].append(item)
    for project, group in active.items():
        for item, parsed in zip(group, claims_for(group)):
            start, end = bounds(item)
            if parsed and not parsed.uncertain_time and not recurring_overlap(parsed, parsed, max(now, start), end):
                continue
            key = fingerprint(duplicate_key(item, parsed))
            duplicates[project, key].append(item)
            if parsed:
                topics[project, parsed.topic, parsed.field].append((item, parsed))
    for (project, key), group in duplicates.items():
        if len(group) > 1:
            findings.append(finding('duplicate', project, key, group, 'same_claim_and_window'))
    for (project, topic, field), group in topics.items():
        if len(group) > PAIR_LIMIT:
            complete = False
        conflicts = {}
        for (first, left), (second, right) in combinations(group[:PAIR_LIMIT], 2):
            if left.value == right.value and not (left.uncertain_time or right.uncertain_time or left.weak or right.weak):
                continue
            relation = compare(first, second, left, right, now)
            if not relation:
                continue
            kind, reason = relation
            if kind == 'conflict':
                conflicts[first.id] = first
                conflicts[second.id] = second
            if kind == 'review':
                pair = [first, second]
                findings.append(finding(kind, project, sorted(item.id for item in pair), pair, reason))
        if conflicts:
            findings.append(finding('conflict', project, [topic, field], conflicts.values(), 'overlapping_current_or_future_values'))
    return {'scanned': min(len(items), SCAN_LIMIT), 'eligible': len(permitted),
            'complete': complete and len(findings) <= MAX_FINDINGS,
            'findings': sorted(findings, key=lambda row: row['id'])[:MAX_FINDINGS]}


def question(kb, query, project, now, findings, eligible, bind_visible, current_topics, related):
    store = kb.memory_v4_store
    context = context_claim(query) if related else None
    for row in findings:
        if row['project_id'] != project or len(row['members']) not in {1, 2}:
            continue
        members = row['members']
        items = {item.id: item for item in store.get_memories(member['id'] for member in members)}
        if not all(member['id'] in items and items[member['id']].revision == member['revision']
                   and scope_id(items[member['id']]) == project and eligible(items[member['id']])
                   and not store.is_tombstoned(member['id']) for member in members):
            continue
        ordered = [items[member['id']] for member in members]
        claims = claims_for(ordered)
        if not all(claims) or any(parts[:2] != claims[0][:2] for parts in claims):
            continue
        topic, field = claims[0][:2]
        if not (asks_about(query, topic, field) or related == topic
                or any(asks_about(query, parts.original_topic, field) for parts in claims)):
            continue
        if context and context.anchor and context.topic == topic and not any(
                set(context.days).intersection(parts.days) for parts in claims):
            continue
        if (row['kind'] == 'expired' and len(ordered) == 1
                and (topic, field) not in current_topics and expired(ordered[0], now)):
            # Do not attach the old value or its source to the conversational prompt.
            return {'reason': 'expired', 'topic': topic, 'field': field, 'records': [],
                    'expired_member': members[0], 'maintenance_id': row['id']}
        if row['kind'] not in {'conflict', 'review'} or len(ordered) != 2:
            continue
        relation = compare(*ordered, *claims, now)
        if not relation or relation[0] != row['kind']:
            continue
        records = bind_visible(ordered)
        if not records:
            continue
        raw = [claim(item.canonical_text) for item in ordered]
        if (row['kind'] == 'conflict' and all(raw) and raw[0][:2] == raw[1][:2]
                and bounds(ordered[0]) == bounds(ordered[1]) and all(current(item, now) for item in ordered)
                and (applies_now(claims[0], now) or asks_about(query, raw[0][0], field))):
            for record, parts in zip(records, raw):
                record['value'] = parts[2]
            return {'reason': 'disagreement', 'topic': raw[0][0], 'field': field, 'records': records,
                    'maintenance_id': row['id']}
        examples = [item.canonical_text[:90].rstrip('。') for item in ordered]
        if bounds(ordered[0]) != bounds(ordered[1]):
            examples = [f"{example}（{item.valid_from or '起点未记录'} 至 {item.valid_to or '无截止日期'}）"
                        for example, item in zip(examples, ordered)]
        relative = [{'id': item.id, 'phrase': parts.anchor} for item, parts in zip(ordered, claims) if parts.anchor]
        kind = {'unclear_meaning': 'meaning', 'relative_start_unknown': 'relative_start'}.get(row['reason'], 'time')
        return {'reason': 'maintenance_review', 'topic': topic, 'field': field, 'records': records,
                'review_kind': kind, 'relative': relative, 'examples': examples, 'native_members': members,
                'also_clarify_meaning': bool(relative and any(parts.weak for parts in claims)
                                             and claims[0].value != claims[1].value),
                'maintenance_id': row['id']}
    return None
