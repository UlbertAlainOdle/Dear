"""Read-only export of the owner's non-sensitive QQ dialogue settings."""

import json
import re
from .proactive import ProactivePolicy, QQ_PROACTIVE_PARAMETERS
from .qq_dialogue_experience import VOICE_LENGTHS
from .qq_responses import ConsoleNotice
from .shared_chat_config import revision_of
from .qq_tasks import effect_current, TaskCancelled


FILENAME = 'saya-settings.json'
MAX_BYTES = 8192
EXPORT_FIELDS = (
    'history_turns', 'thinking_effort', 'max_output_tokens', 'bubble_strategy',
    'bubble_chars', 'reply_max_messages', 'reply_reference',
)
BOOL_FIELDS = ('reply_reference',)
INT_FIELDS = ('history_turns', 'max_output_tokens', 'bubble_chars', 'reply_max_messages')
_POLITE = r'(?:(?:请|麻烦|拜托)(?:你)?\s*)?'
_REQUEST_PREFIX = rf'{_POLITE}(?:(?:能不能|可不可以|可以|能否|能)\s*{_POLITE})?'
_SETTINGS_OWNER = r'(?:(?:Saya|你)\s*的?\s*)?'
_SETTINGS = rf'{_SETTINGS_OWNER}(?:(?:现在|当前|现有|最新)的?\s*{_SETTINGS_OWNER})?(?:设定|设置)'
_SETTINGS_FILE = rf'(?:{_SETTINGS}\s*文件|saya-settings\.json)'
_SEND_TO_ME = r'(?:(?:发|传)(?:给)?我|给我(?:发|传)?)'
REQUEST = re.compile(
    rf'{_REQUEST_PREFIX}(?:'
    rf'(?:把\s*)?(?:{_SETTINGS_FILE}|{_SETTINGS})\s*[，,]?\s*{_REQUEST_PREFIX}'
    rf'(?:{_SEND_TO_ME}(?:一份|一下|看看)?|(?:发|传)一份给我)'
    rf'|{_SEND_TO_ME}\s*(?:一份\s*)?{_SETTINGS_FILE}'
    rf'|(?:发|传)一份\s*{_SETTINGS_FILE}\s*给我'
    rf')\s*(?:[，,]\s*)?(?:谢谢|可以吗|行吗)?[好吗吧呢呀么。？！?!\s]*',
    re.I,
)


def is_export_request(text):
    return bool(REQUEST.fullmatch(text.strip()))


def export_settings(bridge,owner=None):
    controls = bridge.controls()
    values = {field: controls['settings'][field] for field in EXPORT_FIELDS}
    experience = bridge.dialogue_experience.state()
    imports = getattr(bridge,'settings_import',None)
    generation = imports.generation() if imports else 0
    document = {
        'schema_version': 1,
        'revision': revision_of([controls['revision'],generation]) if generation else controls['revision'],
        'settings': values,
        'dialogue_experience': {
            'revision': experience['revision'],
            'enabled': experience['values']['enabled'],
            'concise_replies': experience['values']['concise_replies'],
            'short_voice': experience['values']['short_voice'],
            'voice_length': experience['values']['voice_length'],
            'sticker_between_messages': experience['values'].get('sticker_between_messages',False),
            'sticker_scale_percent': experience['values'].get('sticker_scale_percent',100),
        },
    }
    proactive = getattr(bridge,'proactive',None)
    if proactive and owner in bridge.settings.owner_ids:
        state = proactive.store.policy(proactive.scope())
        values = state['values']
        parameters = {key:values[key] for key in QQ_PROACTIVE_PARAMETERS}
        if state['revision']==0:parameters['timezone']='Asia/Shanghai'
        document['schema_version'] = 3
        document['proactive'] = {'qq':dict(parameters,revision=state['revision'],
                                          enabled=values['enabled'] and values['owner_id']==owner)}
    return document


def parse_settings_payload(raw):
    if not 0 < len(raw) <= MAX_BYTES:
        return None
    def unique_fields(pairs):
        fields = dict(pairs)
        if len(fields) != len(pairs):
            raise ValueError('duplicate_settings_field')
        return fields
    try:
        data = json.loads(raw.decode('utf-8-sig'),object_pairs_hook=unique_fields)
        version = data.get('schema_version') if isinstance(data,dict) else None
        fields = {'schema_version', 'revision', 'settings', 'dialogue_experience'}
        if (type(version) is not int or version not in (1,2,3)
                or set(data) != (fields if version==1 else fields|{'proactive'})
                or not re.fullmatch(r'[a-f0-9]{64}',data['revision'])):
            return None
        if version>=2:
            proactive = data['proactive']
            if not isinstance(proactive,dict) or set(proactive)!={'qq'}:
                return None
            qq = proactive['qq']
            keys={'revision','enabled'} | (set(QQ_PROACTIVE_PARAMETERS) if version==3 else set())
            if (not isinstance(qq,dict) or set(qq)!=keys
                    or type(qq['revision']) is not int or qq['revision']<0 or type(qq['enabled']) is not bool):
                return None
            if version==3:
                defaults=ProactivePolicy()
                if any(type(qq[key]) is not type(getattr(defaults,key)) for key in QQ_PROACTIVE_PARAMETERS):
                    return None
                ProactivePolicy.model_validate({key:value for key,value in qq.items() if key!='revision'})
        settings = data['settings']
        experience = data['dialogue_experience']
        valid = (isinstance(settings,dict) and set(settings)==set(EXPORT_FIELDS)
                and all(type(settings[key]) is bool for key in BOOL_FIELDS)
                and all(type(settings[key]) is int for key in INT_FIELDS)
                and 1 <= settings['history_turns'] <= 50
                and 512 <= settings['max_output_tokens'] <= 32768
                and 100 <= settings['bubble_chars'] <= 1500
                and 1 <= settings['reply_max_messages'] <= 6
                and settings['thinking_effort'] in ('auto','none','low','high','max')
                and settings['bubble_strategy'] in ('length','natural')
                and isinstance(experience,dict)
                and set(experience)-{'voice_length','sticker_between_messages','sticker_scale_percent'}=={'revision','enabled','concise_replies','short_voice'}
                and experience.get('voice_length','sentence') in tuple(VOICE_LENGTHS)
                and type(experience.get('sticker_between_messages',False)) is bool
                and type(experience.get('sticker_scale_percent',100)) is int
                and 25 <= experience.get('sticker_scale_percent',100) <= 100
                and type(experience['revision']) is int and experience['revision'] >= 0
                and all(type(experience[key]) is bool for key in ('enabled','concise_replies','short_voice')))
        return data if valid else None
    except (UnicodeError, ValueError, TypeError, RecursionError):
        return None


def valid_export_payload(raw):
    return parse_settings_payload(raw) is not None


async def send_export(bridge, message, scope):
    if message.group_id or message.user_id not in bridge.settings.owner_ids:
        return ConsoleNotice('这份设定只能在已验证的主人私聊里取。')
    client = bridge.client
    send = getattr(client,'send_settings_export',None)
    current_context = getattr(client,'use_current_reply_context',None)
    if not callable(send) or not callable(current_context) or not current_context(message):
        return ConsoleNotice('我这里暂时发不了设定附件，可以在 Saya 的设置页查看。')
    try:
        document = export_settings(bridge,message.user_id)
    except ValueError:
        return ConsoleNotice('我这会儿读取不到当前设定，你可以稍后再问我。')
    raw = json.dumps(document,ensure_ascii=False,indent=2).encode('utf-8')+b'\n'
    with effect_current('send',scope=scope) as effect:
        try:
            await send(message,raw)
        except ExportRejected:
            effect.failed()
            return ConsoleNotice('QQ 这次没能提交设定附件。你可以在 Tailscale 的 QQ 登录页点「下载 Saya 设定」。')
        except TaskCancelled:
            raise
        except (OSError, RuntimeError, TimeoutError):
            return ConsoleNotice('设定文件的发送结果还没确认。你也可以在 Tailscale 的 QQ 登录页点「下载 Saya 设定」。')
        effect.committed()
    from .qq_attachment_replies import AttachmentReply
    filename = 'saya-settings.json'
    values = document['dialogue_experience']
    summary = '文件包含当前聊天设定。在对话体验中可找到短句语音分项，状态为'+('开启。' if values['short_voice'] else '关闭。')
    if 'proactive' in document:
        active = document['proactive']['qq']['enabled']
        summary += 'QQ 主动互动'+('已开。' if active else '已关。')
    return AttachmentReply(f'我把现在的设定放在「{filename}」里发给你了。', document_summary=summary)


class ExportRejected(RuntimeError):
    """The upload was rejected before a QQ reply was submitted."""
