"""Compare explicit preference wording without inferring a calendar or policy priority."""
from datetime import datetime, timedelta
from typing import NamedTuple
import re
from zoneinfo import ZoneInfo

from saya_app.services.memory_v4.models import _contains_secret
from saya_app.services.memory_v4.retrieval import _instant
from memory_clarification import QUALIFIED, UNCERTAIN_CLAIM, claim
from memory_semantic import theme_sources
from preference_cues import known_value

SHANGHAI = ZoneInfo('Asia/Shanghai')
EVERY_DAY = tuple(range(7))
DAY_SETS = {'工作日': tuple(range(5)), '周一至周五': tuple(range(5)), '周末': (5, 6), '双休日': (5, 6)}
REMINDER = re.compile(
    r'(?:(工作日|周一至周五|周末|双休日|每天|节假日|休息日|白天|晚上)'
    r'(?:(\d{2}:\d{2})[–-](\d{2}:\d{2}))?的?)?(?:提醒|通知)(?:方式|渠道)?$'
)
TOPICS = {
    '研究摘要格式': {'研究摘要格式', '研究摘要', '研究总结', '研究小结'},
    '阅读界面主题': {'阅读界面主题', '阅读主题'},
}
VERBAL = re.compile(r'(.{1,45}?)(?:的默认(?:方式|渠道|选项)是|(?:默认|通常|一般)(?:用|走|选|发))(.{1,28})$')
EVENT = r'(?:搬(?:完)?家|乔迁|开学|复工|假期结束|出差回来)'
RELATIVE_TIME = r'(?:之后|以后|以前|之前|后|前)(?:(?:[一两三四五六七八九十几]+|[0-9]{1,2})(?:天|周|个月))?'
RELATIVE_PREFIX = re.compile(rf'^({EVENT}{RELATIVE_TIME})(?:的|[，,])?')
EVENT_CLAUSE = re.compile(rf'^(([\u3400-\u9fffA-Za-z0-9]{{2,32}}?){RELATIVE_TIME})(?:的|[，,])\s*(?=\S)')
READING = r'(?:看|读|阅读)(?:长文(?:章)?|长篇文章|文档|电子书)'
SURFACE = r'(?:暗底|较暗的底色|暗色(?:底色|背景)|深色(?:底色|背景|底)|黑底)'
READING_SURFACE = re.compile(
    rf'^(?:我)?(?:平时)?{READING}(?:时|的时候)?(?:我)?(?:更)?(?:喜欢|偏向|习惯|想)'
    rf'(?:把(?:眼前的)?(?:界面|底色))?(?:换成|设成|用|选)?({SURFACE})$'
)
READING_QUESTION = re.compile(
    rf'^(?:你还记得|你记得|还记得)?(?:我)?(?:以前|之前|平时)?{READING}(?:时|的时候)?(?:我)?'
    r'(?:通常|平时)?(?:偏好|喜欢|用)(?:哪种|什么)(?:底色|背景|界面主题)(?:吗|来着)?[？?]?$'
)
FLEXIBLE_PREFERENCE = re.compile(
    r'^([^，,。！？?!「」“”\n]{2,48}?)(?:喜欢|偏爱|爱用|习惯|偏向|倾向|偏好|愿意|最爱|更常用)'
    r'([^，,。！？?!「」“”\n]{2,50})[。！!]?$'
)
FLEXIBLE_QUESTION = re.compile(r'(?:什么|哪(?:种|类|个)|吗|[？?])')
OTHER_READING_ATTRIBUTE = re.compile(r'亮度|背光|字体|字号|高亮|标注|水印|边框|分栏|截图|截屏|书签|写作风格|壁纸|护封')
PALETTE_SURFACE = re.compile(r'背景|底(?:色|纹|面|板)?|页面|整页|全页|配色')
FOREGROUND_AND_BACKGROUND = re.compile(r'(?:[白黑灰].{0,6}字[白黑灰]|[白黑灰]字.{0,6}(?:底|衬))')


class ComparisonClaim(NamedTuple):
    topic: str
    field: str
    value: str
    original_topic: str
    days: tuple
    minutes: tuple
    known: bool
    uncertain_time: bool
    weak: bool = False
    anchor: str | None = None


def minute(text):
    hour, minute_of_hour = map(int, text.split(':'))
    if not 0 <= hour < 24 or not 0 <= minute_of_hour < 60:
        raise ValueError('invalid clock time')
    return hour * 60 + minute_of_hour


def relative_subject(text):
    known = RELATIVE_PREFIX.match(text)
    if known:
        return known[1], text[known.end():].strip()
    clause = EVENT_CLAUSE.match(text)
    if clause and not (QUALIFIED.search(clause[2]) or UNCERTAIN_CLAIM.search(clause[2])
                       or _contains_secret(clause[2])):
        return clause[1], text[clause.end():]
    return None, text


def parse(text):
    text = text.strip()
    anchor, subject = relative_subject(text)
    parsed = parse_subject(subject, anchor)
    if anchor and not RELATIVE_PREFIX.match(text) and (not parsed or parsed.topic not in {'提醒方式', *TOPICS}):
        return parse_subject(text, None)
    return parsed


def parse_subject(subject, anchor):
    surface = READING_SURFACE.fullmatch(subject.rstrip('。！!'))
    if surface:
        return ComparisonClaim('阅读界面主题', 'default', surface[1], '阅读界面主题',
                               EVERY_DAY, (0, 1440), False, bool(anchor), True, anchor)
    parts = claim(subject)
    if parts:
        original, field, value = parts
    else:
        if QUALIFIED.search(subject) or UNCERTAIN_CLAIM.search(subject) or _contains_secret(subject):
            return None
        match = VERBAL.fullmatch(subject.rstrip('。！!'))
        if not match:
            return None
        original, value = (piece.strip() for piece in match.groups())
        field = 'default'
        if not re.fullmatch(r'[\u3400-\u9fffA-Za-z0-9 ·-]+', value) or re.search(r'和|与|或|加上|并且', value):
            return None
    original_with_anchor = f'{anchor}的{original}' if anchor else original
    remedy = REMINDER.fullmatch(original) if field == 'default' else None
    days, minutes, uncertain = EVERY_DAY, (0, 1440), False
    if remedy:
        qualifier, start, end = remedy.groups()
        days = DAY_SETS.get(qualifier, EVERY_DAY)
        uncertain = qualifier in {'节假日', '休息日', '白天', '晚上'}
        if start:
            try:
                minutes = (minute(start), minute(end))
                uncertain = uncertain or minutes[0] >= minutes[1]
            except ValueError:
                uncertain = True
        profile, topic = '周末提醒', '提醒方式'
    else:
        profile = next((name for name, aliases in TOPICS.items() if original in aliases and field == 'default'), None)
        topic = profile or original
    if not profile and not parts:
        return None
    canonical = known_value(profile, value) if profile else value
    weak = topic == '阅读界面主题' and bool(re.fullmatch(SURFACE, value))
    return ComparisonClaim(topic, field, canonical or value, original_with_anchor, days, minutes, bool(canonical),
                           uncertain or bool(anchor), weak, anchor)


def related_topic(text):
    parsed = context_claim(text)
    if parsed and (parsed.weak or parsed.anchor):
        return parsed.topic
    if READING_QUESTION.fullmatch(text.strip()):
        return '阅读界面主题'
    return None


def context_claim(text):
    parsed = parse(text)
    if parsed:
        return parsed
    match = re.fullmatch(r'(.{1,50}?)(?:的默认(?:方式|渠道|选项)是什么|默认用什么|用什么|怎么收)[？?]?', text.strip())
    if match and (relative := parse(f'{match[1]}默认用站内消息')) and relative.anchor:
        return relative
    return None


def reading_sources(rows):
    return tuple(dict.fromkeys(text for text, parsed in rows
                              if parsed and parsed.topic == '阅读界面主题' and parsed.known and not parsed.weak))[:64]


def semantic_related(text, sources, *, question=False):
    _, subject = relative_subject(text.strip())
    if (not sources or len(subject) > 100 or QUALIFIED.search(subject) or _contains_secret(subject)
            or OTHER_READING_ATTRIBUTE.search(subject)):
        return []
    if question:
        if not FLEXIBLE_QUESTION.search(subject):
            return []
        return theme_sources(subject, sources)
    sentence = FLEXIBLE_PREFERENCE.fullmatch(subject)
    if not sentence:
        return []
    activity, value = sentence.groups()
    has_palette = (PALETTE_SURFACE.search(value) and re.search(r'色|黑|白|灰|暗|明', value)) or (
        FOREGROUND_AND_BACKGROUND.search(value))
    return theme_sources(subject, sources, palette=(activity, value) if has_palette else None)


def semantic_claim(text, sources):
    if not semantic_related(text, sources):
        return None
    anchor, subject = relative_subject(text.strip())
    return ComparisonClaim('阅读界面主题', 'default', subject.rstrip('。！!'), '阅读界面主题',
                           EVERY_DAY, (0, 1440), False, bool(anchor), True, anchor)


def claims_for(items):
    texts = [item.canonical_text for item in items]
    parsed = [parse(text) for text in texts]
    sources = reading_sources(zip(texts, parsed))
    return [parts or semantic_claim(text, sources) for text, parts in zip(texts, parsed)]


def bounds(item):
    return (_instant(item.valid_from) if item.valid_from else -float('inf'),
            _instant(item.valid_to, end_of_day=True) if item.valid_to else float('inf'))


def recurring_overlap(left, right, start, end):
    days = set(left.days) & set(right.days)
    start_minute = max(left.minutes[0], right.minutes[0])
    end_minute = min(left.minutes[1], right.minutes[1])
    if not days or start_minute >= end_minute:
        return False
    if end - start >= 8 * 86400:
        return True
    day = datetime.fromtimestamp(start, SHANGHAI).replace(hour=0, minute=0, second=0, microsecond=0)
    while day.timestamp() <= end:
        if day.weekday() in days:
            first = (day + timedelta(minutes=start_minute)).timestamp()
            last = (day + timedelta(minutes=end_minute)).timestamp()
            if first <= end and last > start:
                return True
        day += timedelta(days=1)
    return False


def applies_now(parsed, now):
    if not parsed or parsed.uncertain_time:
        return True
    local = datetime.fromtimestamp(now, SHANGHAI)
    offset = local.hour * 60 + local.minute
    return local.weekday() in parsed.days and parsed.minutes[0] <= offset < parsed.minutes[1]


def compare(first, second, left, right, now):
    if not left or not right or left[:2] != right[:2]:
        return None
    first_bounds, second_bounds = bounds(first), bounds(second)
    start = max(now, first_bounds[0], second_bounds[0])
    end = min(first_bounds[1], second_bounds[1])
    if start > end:
        return None
    if left.anchor or right.anchor:
        # An unresolved event can narrow the known recurrence but cannot extend it.
        if not set(left.days).intersection(right.days) or (
                left.minutes[0] < left.minutes[1] and right.minutes[0] < right.minutes[1]
                and not recurring_overlap(left, right, start, end)):
            return None
        return 'review', 'relative_start_unknown'
    if left.uncertain_time or right.uncertain_time:
        if first.canonical_text == second.canonical_text and first_bounds == second_bounds:
            return 'duplicate', 'same_text_and_window'
        return 'review', 'unclear_recurrence'
    if not recurring_overlap(left, right, start, end):
        return None
    same_recurrence = left.days == right.days and left.minutes == right.minutes
    if left.weak or right.weak:
        if first.canonical_text == second.canonical_text and same_recurrence and first_bounds == second_bounds:
            return 'duplicate', 'same_text_and_window'
        return 'review', 'unclear_meaning'
    if left.value == right.value:
        return ('duplicate', 'equivalent_claim_same_window') if same_recurrence and first_bounds == second_bounds else None
    if not left.known or not right.known:
        return 'review', 'unclear_meaning'
    if (left.days != right.days or
            (left.minutes != right.minutes and (0, 1440) in {left.minutes, right.minutes}) or
            (first.valid_to is None) != (second.valid_to is None)):
        return 'review', 'overlap_priority_unconfirmed'
    return 'conflict', 'overlapping_current_or_future_values'
