"""Identify disagreements between short, single-value claims."""
import re

from saya_app.services.memory_v4.models import _contains_secret
from preference_cues import known_value

ATOM = r'[\u3400-\u9fffA-Za-z0-9][\u3400-\u9fffA-Za-z0-9 ·-]{0,27}?'
FIELDS = {
    'name': (r'叫(?:做)?|的(?:名称|名字)是', r'(?:叫(?:什么|哪个名字)|的(?:名称|名字)是什么)(?:吗|来着)?', '叫'),
    'default': (r'默认(?:用|走|选|发)|的默认(?:方式|选项|渠道)是',
                r'(?:的默认(?:方式|选项|渠道)是什么|默认(?:用什么|选哪个|走哪个|发到哪(?:里)?)|'
                r'一般(?:从哪[里儿]收|发到哪[里儿]))(?:吗|来着)?', '默认用'),
}
CLAIM = re.compile(rf'({ATOM})({"|".join(f"(?:{verbs[0]})" for verbs in FIELDS.values())})({ATOM})[。！!]?$')
QUALIFIED = re.compile(
    r'假设|如果|可能|也许|大概|听说|据说|有人|他们|她们|[他她您]|朋友|同事|家人|孩子|妈妈|爸爸|'
    r'暂时|临时|这次|今天|今晚|明天|本周|上周|上次|以前|曾经|举例|例如|不是|不再|'
    r'不要|不用|不叫|别|未定|无所谓|或者|还是|都可以|包括|以及|密码|口令|密钥|住址|身份证'
)
UNCERTAIN_CLAIM = re.compile(r'吗|呢|如何|要不要|能不能|什么|不知道|不确定|记不清|的话')


def claim(text):
    if QUALIFIED.search(text) or UNCERTAIN_CLAIM.search(text) or _contains_secret(text):
        return None
    match = CLAIM.fullmatch(text.strip())
    if not match:
        return None
    topic, verb, value = (part.strip() for part in match.groups())
    topic = re.sub(r'^我的', '', topic).strip()
    if not topic or not value:
        return None
    for kind, (output, _, _) in FIELDS.items():
        if re.fullmatch(output, verb):
            if kind == 'name' and verb == '叫' and re.match(r'了|过|来个|一辆|一份|一声', value):
                return None
            if kind == 'default' and re.search(r'和|与|或|加上|并且', value):
                return None
            return topic, kind, value
    return None


def statement(topic, kind, value):
    return f'{topic}{FIELDS[kind][2]}{value}。'


def asks_about(text, topic, kind):
    return not QUALIFIED.search(text) and bool(re.fullmatch(
        rf'(?:还记得|你记得|帮我看看)?(?:我的)?{re.escape(topic)}(?:{FIELDS[kind][1]})[？?]?', text.strip()
    ))


def assess_memory(text, entries, preference=None, compare_group=None):
    asserted = claim(text)
    groups = {}
    for entry in entries:
        parsed = claim(entry['text'])
        if not parsed:
            continue
        topic, kind, value = parsed
        groups.setdefault((topic, kind), []).append({'value': value, 'reference': entry['reference']})
    withheld = set()
    issue = None
    for (topic, kind), records in groups.items():
        distinct = {row['value']: row for row in records}
        disagreement = len(distinct) > 1
        if disagreement and compare_group:
            comparison = compare_group(records)
            if comparison == 'review':
                withheld.update(row['reference']['memory_id'] for row in records)
                continue
            disagreement = comparison == 'conflict'
        if disagreement:
            withheld.update(row['reference']['memory_id'] for row in records)
        if issue is not None:
            continue
        related_claim = asserted and asserted[:2] == (topic, kind)
        if disagreement and (related_claim or asks_about(text, topic, kind)):
            issue = {'topic': topic, 'field': kind, 'records': list(distinct.values())[:2],
                     'reason': 'disagreement' if len(records) == 2 else 'many_records'}
        elif related_claim and asserted[2] not in distinct:
            issue = {'topic': topic, 'field': kind, 'records': records[:2],
                     'reason': 'change' if len(records) == 1 else 'many_records', 'suggested': asserted[2]}
        elif not related_claim and preference and (topic, kind) == (preference.topic, 'default') and len(records) == 1:
            previous = known_value(topic, records[0]['value'])
            if previous and previous != preference.value:
                reason = 'temporary_preference' if preference.temporary else 'indirect_change'
                if preference.value is None:
                    reason = 'needs_meaning'
                issue = {'topic': topic, 'field': kind, 'records': records,
                         'reason': reason, 'suggested': preference.value}
                withheld.add(records[0]['reference']['memory_id'])
    return issue, withheld
