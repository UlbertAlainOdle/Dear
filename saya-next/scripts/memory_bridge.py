"""Single-owner stdio adapter for the synthetic Saya lab."""
from contextlib import nullcontext, redirect_stdout
import json
import os
from pathlib import Path
import re
import sys
from datetime import date, timedelta
from itertools import combinations
from time import time
from uuid import uuid4

lab = Path(os.environ['SAYA_LAB_DIR']).resolve()
state = lab / 'state'
if not (lab / '.saya-synthetic-lab').is_file() or Path(os.environ['PROJECT_ROOT']).resolve() != state:
    raise SystemExit('A prepared synthetic lab is required')
if (state / 'knowledge_base').resolve() != state / 'knowledge_base':
    raise SystemExit('The synthetic knowledge directory must not be a symlink')

with redirect_stdout(sys.stderr):
    from core_services import kb_system, memory_manager
    from saya_app.services.memory_origin import bind_origin, ingress
    from saya_app.services.memory_revisions import revision_request, revision_service
    from saya_app.services.memory_versions import MemoryVersionConflict, record_version
    from saya_app.services.memory_v4.write_pipeline import WriteIntentGate
    from memory_clarification import asks_about, assess_memory, claim, statement
    import memory_comparison
    import memory_maintenance
    from memory_semantic import local_embeddings
    from preference_cues import preference_choice, preference_hint

    kb = kb_system
    if Path(kb.base_dir).resolve() != state / 'knowledge_base':
        raise SystemExit('Unexpected knowledge directory')
    kb.settings.update(memory_v4_read_enabled=True, memory_v4_write_enabled=True, embedding_enabled=False)
    kb.embedding_provider = None

OWNER = 'saya-lab-owner'
PROJECTS = {None, 'tea', 'other', 'lamp'}
RENAME = re.compile(r'^(?:你记错了[，,:：]\s*)?([^，,:：。！!？?\n「」“”]{1,40}?)(现在叫|其实叫|改叫)([^，,。！？!?\n]{1,60})[。！!]?$', re.S)
CONTRAST = re.compile(r'^(?:你记错了[，,]\s*)?不是([^，,。！？!?\n]{1,60})[，,]\s*(?:而)?是([^，,。！？!?\n]{1,60})[。！!]?$', re.S)
SAVE_GATE = WriteIntentGate()


def seed():
    for project, title, topic, text in (
        ('tea', '合成样例茶杯', '测试茶杯', '测试茶杯叫蓝叶杯。'),
        ('other', '另一项目合成茶杯', '测试茶杯', '测试茶杯叫银竹杯。'),
        ('lamp', '合成样例台灯', '测试台灯', '测试台灯叫晨光灯。'),
    ):
        if any(item.get('title') == title for item in kb.memories):
            continue
        source_session = memory_manager.create_session(make_current=False)
        message_id = uuid4().hex
        quote = f'请记住，{text}'
        memory_manager.save_message('user', quote, metadata={'message_id': message_id}, session_id=source_session)
        origin = ingress('web', subject=OWNER, session_id=source_session, message_id=message_id, quote=quote)
        with bind_origin(origin):
            kb.add_memory(text, title=title, tags=[topic], metadata={'project_id': project, 'project_scoped': True})


def maintenance_fixtures(comparison=False, context=False, semantic=False):
    today = date.today()
    past = (today - timedelta(days=4)).isoformat()
    tomorrow = (today + timedelta(days=1)).isoformat()
    fixtures = [
        ('weekend-desktop', 'tea', '周末提醒默认用桌面通知。', None, None, False),
        ('weekend-inbox', 'tea', '周末提醒的默认方式是站内消息。', None, None, False),
        ('summary-a', 'tea', '研究摘要格式默认用长段落。', None, None, False),
        ('summary-b', 'tea', '研究摘要格式的默认方式是长段落。', None, None, False),
        ('expired-travel', 'lamp', '入场路线默认用东门。', past, (today - timedelta(days=1)).isoformat(), False),
        ('same-day', 'lamp', '阅读界面主题默认用浅色模式。', None, today.isoformat(), False),
        ('future-theme', 'lamp', '阅读界面主题默认用深色模式。', tomorrow, None, False),
        ('same-scope-name-other', 'other', '周末提醒默认用邮件。', None, None, False),
        ('protected', 'tea', '周末提醒默认用纸条。', None, None, True),
    ]
    if comparison:
        fixtures += [
            ('comp-inbox', 'lamp', '周末提醒默认用站内消息。', None, None, False),
            ('comp-inbox-alias', 'lamp', '周末提醒默认用站内信。', None, None, False),
            ('comp-weekday', 'lamp', '工作日提醒默认用桌面通知。', None, None, False),
            ('comp-summary-plain', 'lamp', '研究摘要格式默认用分条呈现。', None, None, False),
            ('comp-summary-outline', 'lamp', '研究摘要格式默认用提纲式。', None, None, False),
            ('comp-general-reminder', 'other', '提醒方式默认用站内消息。', None, None, False),
        ]
    if context or semantic:
        fixtures += [
            ('context-reading-mode', 'other', '阅读界面主题默认用深色模式。', None, None, False),
            ('context-reading-surface', 'other', '看文档时我习惯用墨色衬底。' if semantic
             else '看长文章我喜欢把眼前的界面换成暗底。', None, None, False),
            ('context-moving-reminder', 'lamp', '新居收拾妥当后的周末提醒默认用邮件。' if semantic
             else '搬家后的周末提醒默认用邮件。', None, None, False),
            ('context-weekend-reminder', 'lamp', '周末提醒默认用站内消息。', None, None, False),
        ]
    for identifier, project, text, valid_from, valid_to, quiet in fixtures:
        memory_id = 'maintenance-fixture:' + identifier
        if kb._find_memory(memory_id) or memory_id in kb.deleted_memory_ids or kb.memory_v4_store.is_tombstoned(memory_id):
            continue
        source_session = memory_manager.create_session(make_current=False)
        message_id = uuid4().hex
        memory_manager.save_message('user', text, metadata={'message_id': message_id}, session_id=source_session)
        with bind_origin(ingress('web', subject=OWNER, session_id=source_session, message_id=message_id, quote=text)):
            metadata = {'id': memory_id, 'project_id': project, 'project_scoped': True,
                        'do_not_mention': quiet, 'memory_kind': 'preference'}
            if valid_from:
                metadata['date'] = valid_from
            if valid_to:
                metadata['expires_at'] = valid_to
            kb.add_memory(text, title='维护合成样本 ' + identifier, category='preference',
                          metadata=metadata, run_capacity_check=False)
    return {'synthetic': True}


class BoundaryError(ValueError):
    def __init__(self, status, code):
        super().__init__(code)
        self.status = status
        self.code = code


def source_ref(record):
    origin = record.get('origin') or {}
    return {
        'memory_id': record['id'],
        'version': record_version(record),
        'source_session_id': origin.get('session_id'),
        'source_message_id': origin.get('message_id'),
    }


def visible(memory_id, project):
    record = kb._find_memory(memory_id)
    item = kb.memory_v4_store.get_memory(memory_id)
    if (not record or not item or not kb.memory_allowed_for_use(item)
            or item.lifecycle != 'active' or memory_maintenance.expired(item, time()) or item.sensitivity != 'normal'
            or item.scope_type != ('project' if project else 'global') or (item.scope_id or None) != project
            or (record.get('origin') or {}).get('verified_subject') != OWNER):
        raise BoundaryError(404, 'memory_not_visible')
    return record


def lookup_source(record):
    ref = source_ref(record)
    source_session = ref['source_session_id']
    if not source_session:
        return None
    messages = memory_manager.load_session_full(source_session, make_current=False)
    return next(({'role': message['role'], 'content': message['content'][:600], 'time': message.get('time')}
                 for message in messages
                 if message.get('message_id') == ref['source_message_id'] and message.get('role') == 'user'), None)


def latest_revision_source(record):
    for event in reversed(record.get('context_events') or []):
        if event.get('reason') in {'correct', 'append', 'edit', 'restore'}:
            origin = event.get('origin') or {}
            if origin.get('channel') == 'web' and origin.get('verified_subject') == OWNER:
                ids = {'session_id': origin.get('session_id'), 'message_id': origin.get('message_id')}
                modified = record.get('last_modified_origin') or {}
                resolution = {'session_id': modified.get('session_id'), 'message_id': modified.get('message_id')}
                return {'evidence': ids, 'resolution': resolution
                        if modified.get('verified_subject') == OWNER and modified.get('channel') == 'web'
                        and resolution['session_id'] == ids['session_id'] and resolution != ids else None}
            break
    return None


def check_clarification(project, refs):
    if len(refs) not in {1, 2} or len({ref['memory_id'] for ref in refs}) != len(refs):
        return None
    records = []
    for ref in refs:
        try:
            record = visible(ref['memory_id'], project)
        except BoundaryError:
            return None
        if record_version(record) != ref['version']:
            return None
        records.append(record)
    return records


def maintenance_filter():
    blocked = kb.memory_use.read_state().get('policies', {})
    legacy = {record['id']: record for record in kb.memories}
    pending_projection = kb._pending_v4_projections()

    def eligible(item):
        record = legacy.get(item.id, {})
        origin = item.metadata.get('origin') or {}
        return (item.subject == 'user' and item.lifecycle in {'active', 'expired'}
                and item.sensitivity == 'normal' and item.metadata.get('role_mode') != 'assistant'
                and item.scope_type in {'global', 'project'} and memory_maintenance.scope_id(item) in PROJECTS
                and (item.scope_type != 'project' or item.scope_id is not None)
                and origin.get('verification') == 'verified' and origin.get('verified_subject') == OWNER
                and item.id not in kb.deleted_memory_ids and item.id not in pending_projection and not blocked.get(item.id)
                and not record.get('do_not_mention') and not item.metadata.get('do_not_mention'))
    return eligible


def clarify_preview(project, session_id, args):
    records = check_clarification(project, args['references'])
    if not records:
        return {'status': 'stale'}
    parsed = [claim(record['content']) for record in records]
    if not all(parsed) or any(parts[:2] != parsed[0][:2] for parts in parsed):
        return {'status': 'stale'}
    topic, field, _ = parsed[0]
    value = args['value']
    if args.get('indirect'):
        source = args['content']
        if args.get('meaning_resolved'):
            choice = preference_choice(topic, source)
            grounded = choice and choice[0] == value
        else:
            grounded = preference_hint(source) == (topic, value, False)
        if field != 'default' or not grounded:
            return {'status': 'unsafe'}
    replacement = statement(topic, field, value)
    if claim(replacement) != (topic, field, value):
        return {'status': 'unsafe'}
    if len(parsed) == 2 and (parsed[0][2] == parsed[1][2] or value not in {parts[2] for parts in parsed}):
        return {'status': 'stale'}
    target = next((record for record, parts in zip(records, parsed) if parts[2] != value), None)
    if not target:
        return {'status': 'noop'}
    origin = ingress('web', subject=OWNER, session_id=session_id, message_id=args['turn_id'], quote=args['content'])
    with bind_origin(origin):
        try:
            preview = revision_service(kb).preview(
                target['id'], 'correct', replacement, expected_version=record_version(target),
                scope=OWNER, session_id=session_id, project_id=project or '', authorize=lambda: None,
            )
        except ValueError:
            return {'status': 'unsafe'}
    return {**preview, 'reference': source_ref(target)}


def recall(project, query, maintenance_findings=None):
    def search(text):
        result = kb.query_memory_v4(text, scope_type='project' if project else 'global', scope_id=project,
                                    max_items=8, token_budget=1200, bypass_need_planner=True)
        if result['status'] != 'ready':
            raise BoundaryError(503, 'memory_unavailable')
        return result['items']

    preference = preference_hint(query)
    items = search(query)
    eligible = []
    entries = {}
    profiles = {}
    now = time()
    original_ids = {item['id'] for item in items}
    if preference:
        items += search(preference.topic)
    related = memory_comparison.related_topic(query) if maintenance_findings is not None else None
    reading_candidates, sources = [], ()
    semantic_worthwhile = (maintenance_findings is not None and local_embeddings() and
                           (related == '阅读界面主题' or memory_comparison.FLEXIBLE_PREFERENCE.fullmatch(query.strip())
                            or memory_comparison.FLEXIBLE_QUESTION.search(query)))
    if semantic_worthwhile:
        for candidate in search('阅读界面主题'):
            try:
                record = visible(candidate['id'], project)
            except BoundaryError:
                continue
            if candidate['subject'] != 'user' or candidate['locked'] or record.get('is_locked') or (
                    record.get('managed_slot') or record.get('source') == 'assistant_role'):
                continue
            text = record['content']
            reading_candidates.append((candidate, text, memory_comparison.parse(text)))
        sources = memory_comparison.reading_sources((text, parts) for _, text, parts in reading_candidates)
    utterance = (memory_comparison.parse(query) or memory_comparison.semantic_claim(query, sources)) if (
        related or sources) else None
    ranked = memory_comparison.semantic_related(query, sources, question=True) if not related and not utterance else []
    if not related and ((utterance and utterance.weak) or ranked):
        related = '阅读界面主题'
    context = memory_comparison.context_claim(query) if related else None
    if related and (not preference or related != preference.topic):
        if ranked:
            positions = {source: index for index, source in enumerate(ranked)}
            grounded = [candidate for candidate, text, _ in sorted(
                reading_candidates, key=lambda row: positions.get(row[1], len(ranked))) if text in positions]
        else:
            grounded = [item for item in search(related)
                        if (parts := memory_comparison.parse(item['canonical_text'])) and parts.topic == related]
        items = grounded + items
        original_ids.update(item['id'] for item in grounded)
    requested_window = context if context and context.anchor and context.topic == '提醒方式' else None
    if maintenance_findings is not None and not requested_window:
        for item in items:
            parsed = memory_comparison.parse(item['canonical_text'])
            if (parsed and parsed.topic == '提醒方式' and not parsed.uncertain_time
                    and (parsed.days != memory_comparison.EVERY_DAY or parsed.minutes != (0, 1440))
                    and asks_about(query, parsed.original_topic, parsed.field)):
                requested_window = parsed
                break
    for item in items:
        if item['id'] in entries:
            continue
        try:
            record = visible(item['id'], project)
        except BoundaryError:
            continue
        if maintenance_findings is not None:
            native = kb.memory_v4_store.get_memory(item['id'])
            parsed = memory_comparison.parse(record['content']) or memory_comparison.semantic_claim(record['content'], sources)
            if requested_window and parsed and parsed.topic == requested_window.topic:
                if not parsed.uncertain_time and not memory_comparison.recurring_overlap(parsed, requested_window, now, float('inf')):
                    continue
            elif not memory_comparison.applies_now(parsed, now) and not asks_about(query, parsed.original_topic, parsed.field):
                continue
            profiles[item['id']] = (native, parsed)
        entry = {'reference': source_ref(record), 'text': record['content']}
        entries[item['id']] = entry
        if (item['subject'] == 'user' and not item['locked'] and not record.get('is_locked')
                and not record.get('managed_slot') and record.get('source') != 'assistant_role'):
            eligible.append(entry)
    def relations(records):
        for first, second in combinations(records, 2):
            a, left = profiles[first['reference']['memory_id']]
            b, right = profiles[second['reference']['memory_id']]
            result = memory_comparison.compare(a, b, left, right, now) if a and b else None
            if result:
                relation = result[0]
                if relation == 'conflict' and memory_comparison.bounds(a) != memory_comparison.bounds(b):
                    relation = 'review'
                yield relation, (a.id, b.id)

    def compare_group(records):
        kinds = {kind for kind, _ in relations(records)}
        return 'review' if 'review' in kinds else 'conflict' if 'conflict' in kinds else None

    clarification, withheld = assess_memory(query, eligible, preference, compare_group if profiles else None)
    if profiles:
        withheld.update(memory_id for memory_id, (_, parts) in profiles.items() if parts and parts.anchor)
        for relation, members in relations(eligible):
            if relation in {'review', 'conflict'}:
                withheld.update(members)
    if profiles or maintenance_findings:
        def bind_visible(items):
            records = []
            for item in items:
                try:
                    record = visible(item.id, project)
                except BoundaryError:
                    return None
                if record.get('managed_slot') or record.get('is_locked') or item.canonical_text != record['content']:
                    return None
                records.append({'reference': source_ref(record)})
            return records

        current_topics = {parts[:2] for entry in entries.values()
                          if (parts := memory_comparison.parse(entry['text'])) and not parts.anchor}
        issue = memory_maintenance.question(kb, query, project, now, maintenance_findings or (),
                                            maintenance_filter(), bind_visible, current_topics, related)
        if issue:
            clarification = issue
            withheld.update(row['reference']['memory_id'] for row in issue['records'])
        elif related:
            if utterance and (utterance.weak or utterance.anchor):
                matches = [item for item, parts in profiles.values() if item and parts and parts.topic == related
                           and not parts.anchor and not parts.weak and memory_maintenance.current(item, now)]
                records = bind_visible(matches) if len(matches) == 1 else None
                if records:
                    item = matches[0]
                    clarification = {
                        'reason': 'maintenance_review', 'topic': related, 'field': utterance.field, 'records': records,
                        'review_kind': 'relative_start' if utterance.anchor else 'meaning',
                        'relative': [{'id': None, 'phrase': utterance.anchor}] if utterance.anchor else [],
                        'also_clarify_meaning': bool(utterance.anchor and utterance.weak),
                        'examples': [item.canonical_text[:90].rstrip('。'), query[:90].rstrip('。')],
                        'native_members': [{'id': item.id, 'revision': item.revision}],
                    }
                    withheld.add(item.id)
    hits = [{**entry['reference'], 'text': entry['text'][:1200]} for memory_id, entry in entries.items()
            if memory_id in original_ids and memory_id not in withheld]
    return {'hits': hits[:3], 'clarification': clarification, 'withheld': sorted(withheld)}


def dialogue_preview(project, session_id, args):
    text = args['content'].strip()
    asked = revision_request(text)
    revised = RENAME.fullmatch(text)
    contrast = CONTRAST.fullmatch(text)
    if asked:
        if not asked['safe']:
            return {'status': 'unsafe'}
        selector, operation, content = asked['selector'], asked['operation'], asked['content']
    elif revised:
        selector, _, name = revised.groups()
        if re.search(r'今天|这次|暂时|临时|开玩笑|假设|如果|可能|别保存|不要保存|有人说|朋友说', text):
            return {'status': 'none'}
        operation, content = 'correct', f'{selector}叫{name}。'
    elif contrast:
        before, after = contrast.groups()
        selector, operation, content = '刚才那条', 'correct', f'{before}→{after}'
    else:
        return {'status': 'none'}

    revisions = revision_service(kb)
    candidates = []
    for record in revisions.targets(selector, content, recent_id=args.get('recent_id'), project_id=project or ''):
        try:
            candidates.append(visible(record['id'], project))
        except BoundaryError:
            continue
    if len(candidates) != 1:
        if not candidates and revised and not text.startswith('你记错了'):
            return {'status': 'none'}
        return {'status': 'needs_target', 'choices': [item['title'] for item in candidates[:4]]}
    record = candidates[0]
    origin = ingress('web', subject=OWNER, session_id=session_id, message_id=args.get('turn_id'), quote=text)
    try:
        with bind_origin(origin):
            preview = revisions.preview(record['id'], operation, content, expected_version=record_version(record),
                                        scope=OWNER, session_id=session_id, project_id=project or '', authorize=lambda: None)
    except ValueError:
        return {'status': 'needs_detail'}
    return {**preview, 'reference': source_ref(record), 'ambiguous_scope': bool(revised and revised[2] == '现在叫')}


def save_dialogue_memory(project, session_id, args, commit=False):
    request = args['content'].strip()
    intent = SAVE_GATE.detect(request)
    if (intent.intent != 'explicit_save' or len(intent.content) > 450
            or re.search(r'[\r\n;；]|这次|今天暂|不要保存|别保存', intent.content)):
        return {'status': 'not_saved'}
    replacement = False
    member = args.get('expired_member')
    if member:
        item = kb.memory_v4_store.get_memory(member['id'])
        if (not item or item.revision != member['revision'] or memory_maintenance.scope_id(item) != project
                or not maintenance_filter()(item) or not memory_maintenance.expired(item, time())
                or kb.memory_v4_store.is_tombstoned(item.id)):
            return {'status': 'stale'}
        old, new = claim(item.canonical_text), claim(intent.content)
        replacement = bool(old and new and old[:2] == new[:2])
        if replacement and old[2] == new[2]:
            return {'status': 'same_expired_value'}
        if commit and not replacement:
            return {'status': 'stale'}
    if not commit:
        return {'status': 'preview', 'text': intent.content, 'replacement': replacement}
    turn_id = args['turn_id']
    origin = ingress('web', subject=OWNER, session_id=session_id, message_id=turn_id, quote=request)
    with bind_origin(origin):
        answer = kb.process_memory_write_v4(
            request, action={'scope_type': 'project', 'scope_id': project} if project else None,
            turn_id=turn_id, message_id=turn_id, actor='user',
        )
    if answer.get('status') == 'partial' or answer.get('operation_state') == 'unknown':
        return {'status': 'unknown'}
    for entry in answer.get('committed', []):
        with kb._memory_write_lock:
            record = visible(entry['memory']['id'], project)
            # Apply legacy defaults before publishing the same version that a restart will read.
            record, changed = kb.normalize_memory(record)
            if changed and not kb.save_memories(sqlite_subset=[record], sync_memory_v4=False):
                return {'status': 'unknown'}
            return {'status': 'saved', 'text': record['content'][:450], 'reference': source_ref(record)}
    return {'status': 'not_saved'}


def invoke(method, args):
    if method == 'health':
        local_embeddings()
        return {'status': kb.get_memory_v4_status(), 'synthetic': True}
    if method == 'maintenance_fixtures':
        return maintenance_fixtures(comparison=args.get('comparison') is True, context=args.get('context') is True,
                                    semantic=args.get('semantic') is True)
    if method == 'maintenance_scan':
        return memory_maintenance.scan(kb, time(), maintenance_filter())
    project = args['project_id']
    session_id = args['session_id']
    if project not in PROJECTS or not session_id:
        raise BoundaryError(400, 'invalid_scope')
    if args['temporary']:
        if method == 'recall':
            return {'hits': [], 'clarification': None}
        raise BoundaryError(404, 'memory_not_visible')
    if method == 'dialogue_preview':
        return dialogue_preview(project, session_id, args)
    if method == 'clarify_preview':
        return clarify_preview(project, session_id, args)
    if method == 'preference_choice':
        result = preference_choice(args['topic'], args['content'])
        return {'value': result[0], 'lasting': result[1]} if result else None
    if method in {'save_preview', 'save_confirm'}:
        return save_dialogue_memory(project, session_id, args, commit=method == 'save_confirm')
    if method == 'validate_references':
        valid = []
        refs = args['source_refs'][:24]
        members = args.get('native_members')
        if members:
            expected = {member['id']: member['revision'] for member in members}
            items = kb.memory_v4_store.get_memories(expected)
            if {item.id: item.revision for item in items} != expected or set(expected) != {ref['memory_id'] for ref in refs}:
                return []
        for ref in refs:
            try:
                record = visible(ref['memory_id'], project)
            except BoundaryError:
                continue
            if ref['version'] == record_version(record):
                valid.append({'memory_id': ref['memory_id'], 'version': ref['version']})
        return valid
    if method == 'recall':
        return recall(project, args['query'], args.get('maintenance_findings'))
    revisions = revision_service(kb)
    if method == 'confirm':
        guards = args.get('clarification_guards')
        if guards:
            pending = revisions.pending(args['confirmation_token'], scope=OWNER, session_id=session_id,
                                        authorize=lambda: None)
            if pending['status'] != 'pending':
                return pending
            if not check_clarification(project, guards):
                return {'status': 'stale'}
        resolution = args.get('resolution') or {}
        origin = ingress('web', subject=OWNER, session_id=session_id,
                         message_id=resolution.get('turn_id'), quote=resolution.get('content', ''))
        write_scope = memory_maintenance.revision_only(kb) if args.get('maintenance_review') else nullcontext()
        with bind_origin(origin), write_scope:
            result = revisions.confirm(args['confirmation_token'], scope=OWNER, session_id=session_id,
                                       authorize=lambda: None)
        if guards and result.get('status') == 'applied':
            result['reference'] = source_ref(visible(result['memory_id'], project))
        return result
    if method not in {'source', 'preview'}:
        raise BoundaryError(404, 'unknown_method')
    record = visible(args['memory_id'], project)
    if args['version'] != record_version(record):
        raise BoundaryError(409, 'memory_version_changed')
    if method == 'source':
        return {**source_ref(record), 'text': record['content'][:1200], 'message': lookup_source(record),
                'revision_source': latest_revision_source(record)}
    origin = ingress('web', subject=OWNER, session_id=session_id, quote=args['content'])
    with bind_origin(origin):
        return revisions.preview(record['id'], 'correct', args['content'], expected_version=args['version'],
                                 scope=OWNER, session_id=session_id, project_id=project or '', authorize=lambda: None)


def main():
    with redirect_stdout(sys.stderr):
        seed()
    for line in sys.stdin:
        request = json.loads(line)
        try:
            with redirect_stdout(sys.stderr):
                result = invoke(request['method'], request['args'])
            output = {'result': result}
        except BoundaryError as error:
            output = {'error': {'status': error.status, 'code': error.code}}
        except MemoryVersionConflict:
            output = {'error': {'status': 409, 'code': 'memory_version_changed'}}
        except (ValueError, KeyError, TypeError):
            output = {'error': {'status': 400, 'code': 'invalid_memory_request'}}
        except Exception:
            print('Synthetic memory operation failed', file=sys.stderr)
            output = {'error': {'status': 503, 'code': 'memory_unavailable'}}
        print(json.dumps({'id': request['id'], **output}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
