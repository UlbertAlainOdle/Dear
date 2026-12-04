"""Conservative paraphrase matching for three known preference topics."""
import re
from typing import NamedTuple

from saya_app.services.memory_v4.models import _contains_secret


PROFILES = {
    '周末提醒': (
        r'(?:周末|周六周日|双休日).{0,24}(?:提醒|通知)|(?:提醒|通知).{0,24}(?:周末|周六周日|双休日)',
        r'工作日|平日|周[一二三四五]',
        {
            '桌面通知': r'桌面(?:通知|弹窗)?|电脑(?:上)?(?:弹窗|弹(?:出|提醒))|系统弹窗',
            '托盘查看': r'托盘查看|只在(?:系统)?托盘(?:里|中|内)?(?:查看|看)',
            '站内消息': r'站内(?:消息|信|通知)',
            '邮件': r'邮件|邮箱',
        },
    ),
    '研究摘要格式': (
        r'研究(?:摘要|总结|小结)',
        r'幻灯片|演示稿',
        {
            '长段落': r'长段落|整段文字|成段的文字|一大段',
            '项目符号': r'项目符号|(?:几|三|四|五)条要点|分点',
            '编号清单': r'编号清单|编号列表|数字编号',
            '分条呈现': r'分条呈现|分条展示',
            '表格': r'表格',
        },
    ),
    '阅读界面主题': (
        r'阅读界面|看(?:长文|文章|文档)|读(?:文章|东西|文档|长文)',
        r'幻灯片|网页设计',
        {
            '浅色模式': r'浅色(?:模式|背景|界面)|白底',
            '深色模式': r'(?:深色|暗色|夜间)(?:模式|界面|背景)|黑底',
        },
    ),
}

MEANING_CUES = {
    '周末提醒': r'托盘',
    '研究摘要格式': r'(?:像|照|按).{0,3}会议纪要|一条一条(?:铺开|列出|展开|写)',
}
MEANING_CHOICES = {
    '周末提醒': {
        '托盘查看': r'托盘查看|只(?:想|要)?(?:在|放在|放到)?(?:系统)?托盘(?:里|中|内)?(?:查看|看)?'
                    r'(?:[，,]?(?:不|不要|别)弹(?:出)?(?:桌面)?横幅)?',
        '桌面通知': r'(?:用)?桌面(?:通知|弹窗|横幅)|(?:也|要)?弹(?:出)?(?:桌面)?横幅',
    },
    '研究摘要格式': {
        '编号清单': r'(?:用|要)?(?:编号(?:清单|列表)|数字编号)|用数字逐条编号',
        '项目符号': r'(?:用|要)?项目符号',
        '分条呈现': r'分条呈现|(?:只要)?分条(?:就好|即可)?(?:[，,]?(?:不用规定|不限定|不限)(?:编号|符号))?',
    },
}
DURABLE_PREFIX = re.compile(r'^(?:我)?(?:以后|今后|往后|长期)(?:都|就|默认)?')
# Separate explicit descriptions inside a topical sentence from shorthand used in a follow-up.
SPECIFIED_MEANING = {
    '周末提醒': {
        '托盘查看': r'只(?:想|要)?(?:在|放在|放到)?(?:系统)?托盘(?:里|中|内)?(?:查看|看)?',
        '桌面通知': r'(?:要|也|想)弹(?:出)?(?:桌面)?横幅',
    },
    '研究摘要格式': {
        '编号清单': r'用(?:编号清单|编号列表|数字编号)',
        '项目符号': r'用项目符号',
        '分条呈现': r'只要分条',
    },
}
IMMEDIATE_REQUEST = re.compile(r'马上|立刻|现在(?:就|先)?(?:把|将|发|送|推)|这条提醒')
MEANING_INTENT = re.compile(r'吧|想|希望|更|以后|今后|往后|默认')
LAYOUT_REQUEST = re.compile(r'^(?:请(?:把)?|把)?研究(?:摘要|总结|小结)(?:格式)?(?:就|请)?(?:像|照|按|一条一条)')


class PreferenceHint(NamedTuple):
    topic: str
    value: str | None
    temporary: bool


def preference_choice(topic, text):
    choices = MEANING_CHOICES.get(topic, {})
    reply = text.strip().rstrip('。！!').removesuffix('吧').strip()
    prefix = DURABLE_PREFIX.match(reply)
    if prefix:
        reply = reply[prefix.end():].strip()
    for value, pattern in choices.items():
        if re.fullmatch(pattern, reply):
            return value, bool(prefix)
    return None

TEMPORARY = re.compile(
    r'暂时|临时|一时|这(?:个周末|周末|个礼拜|周|两天|几天|段时间|一?次|回|份|篇|版|会儿)|'
    r'本周|本月|下周|今天|今早|今晚|明天|白天|晚上|出门那几天|'
    r'试试|试一下|先试|等我|回头再|换回'
)
QUALIFIERS = re.compile(
    r'[？?「」『』“”‘’"\x60]|'
    r'昨天|上次|刚才|之前|曾经|'
    r'如果|假如|要是|假设|可能|也许|大概|好像|听说|我在想|要不要|能不能|有没有|'
    r'想(?:知道|了解|问|研究|比较|测试)|(?:开|说)玩笑|'
    r'朋友|同事|家人|有人|[他她您]|'
    r'转载|引用|举例|例如|都可以|都行|两种都|二选一|或者|密码|证件|住址|'
    r'(?:帮我|请把).{0,8}(?:这篇|这份|这个)'
)
WANT = re.compile(r'更愿意|更喜欢|更习惯|更想|更倾向于?|偏向|宁愿|想|以后(?:都)?(?:用|走|收|开)')
FIT = re.compile(r'(?:更|最)(?:顺手|好读|容易读|方便|清楚|舒服|省事|合适)|(?:顺手|好读|方便|清楚|舒服|省事)多了')
FIRST_PERSON = re.compile(r'我|给我')
NEGATION = re.compile(r'不|没|别|无须|无意|并非')


def favored_value(clause, aliases):
    mentions = [(match.start(), match.end(), value) for value, pattern in aliases.items()
                for match in re.finditer(pattern, clause)]
    values = {value for _, _, value in mentions}
    if len(values) > 1:
        # A comparison can name the selected option and its foil in the same clause.
        if len(mentions) == 2:
            left, right = sorted(mentions)
            between = clause[left[1]:right[0]]
            after = clause[right[1]:]
            if '比' in between and FIT.search(after) and not NEGATION.search(clause):
                return left[2]
        return None
    if not values:
        return None
    for start, finish, value in mentions:
        before, after = clause[:start], clause[finish:]
        wants = WANT.search(before[-24:])
        if wants and not NEGATION.search(before[-24:]):
            return value
        if FIT.search(after[:14]) and not NEGATION.search(clause):
            return value
    return None


def preference_hint(text):
    text = text.strip().rstrip('。！!')
    if not 6 <= len(text) <= 180 or QUALIFIERS.search(text) or _contains_secret(text) or IMMEDIATE_REQUEST.search(text):
        return None
    if re.search(r'[。！!；;\n]', text):
        return None
    temporary = bool(TEMPORARY.search(text))
    if not temporary and re.search(r'照旧|照常|不改', text):
        return None
    topics = [topic for topic, (context, unrelated, _) in PROFILES.items()
              if re.search(context, text) and not re.search(unrelated, text)]
    if len(topics) != 1:
        return None
    topic = topics[0]
    cue = MEANING_CUES.get(topic)
    wants_meaning = MEANING_INTENT.search(text) or (topic == '研究摘要格式' and LAYOUT_REQUEST.search(text))
    if cue and re.search(cue, text) and wants_meaning:
        # A mention of the surface or comparison alone cannot identify the user's chosen format.
        clauses = re.split(r'[，,]', text)
        options = {
            value for value, pattern in SPECIFIED_MEANING[topic].items()
            for clause in clauses if (match := re.search(pattern, clause))
            and not NEGATION.search(clause[:match.start()])
        }
        if len(options) == 1:
            return PreferenceHint(topic, options.pop(), temporary)
        if not temporary:
            return PreferenceHint(topic, None, False)
        return None
    if not FIRST_PERSON.search(text):
        return None
    _, _, aliases = PROFILES[topic]
    values = {value for clause in re.split(r'[，,]', text)
              if (value := favored_value(clause.strip(), aliases))}
    if len(values) != 1:
        return None
    return PreferenceHint(topic, values.pop(), temporary)


def known_value(topic, text):
    return next((value for value, pattern in PROFILES[topic][2].items() if re.fullmatch(pattern, text)), None)
