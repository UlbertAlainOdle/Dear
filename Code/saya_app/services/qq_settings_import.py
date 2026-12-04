"""Owner-only settings replacement with a recoverable journal and one undo."""

import asyncio
import json
import logging
import re
import sqlite3
from dataclasses import dataclass

from .proactive import QQ_PROACTIVE_PARAMETERS
from .qq_dialogue_experience import VOICE_LENGTHS
from .qq_controls import QQControls, QQControlsBusy, QQControlsConflict, QQControlsUnsupported
from .qq_responses import ConsoleNotice
from .qq_settings_export import EXPORT_FIELDS, FILENAME, parse_settings_payload
from .qq_tasks import TaskCancelled, checkpoint_current, effect_current
from .shared_chat_config import revision_of


_RESTORE = re.compile(r'(?:请)?(?:帮我)?(?:恢复|退回|换回|回退到|还原|撤销)(?:到)?'
                      r'(?:上一版(?:的)?(?:设定|设置)?|(?:上一次|刚才)(?:的)?(?:设定|设置)(?:更新)?)'
                      r'[吧好吗。？！?!]*')
_TRANSITION = {
    'applied': '好，我把这份设定用上了。',
    'restored': '好，我把设定恢复到上一次导入之前了。',
    'unchanged': '这份设定和我现在用的一样，可以继续聊。',
    'stale': '这份文件对应的是之前的设定。你可以先跟我说「把现在的设定文件发我」，再用新文件改。',
    'no_backup': '我这里还没有可以恢复的上一版设定。',
    'changed_since_import': '导入之后设定又改过了。我先保留现在这一版，你可以向我要一份最新设定。',
    'invalid': '这份文件里的设定我没能读懂。可以用我发给你的原文件修改，再发过来。',
    'unreadable': '我没能取到这份设定文件。你可以再发一次同名的 saya-settings.json。',
    'ambiguous': '这次有多份附件。单独发一份 saya-settings.json，我就知道该用哪一份了。',
    'forbidden': '这份设定只能由已验证的主人在私聊里更新。',
    'busy': '我现在还在处理另一条消息，等这一轮聊完再试一次吧。',
    'unsupported': '这份设定里有当前模型用不了的选项。我先保留现在的设定。',
    'failed': '这次设定没能保存成功。我还在用原来的设定。',
    'uncertain': '这次保存的结果我还没核对清楚。你可以先向我要一份当前设定看看。',
}
_LABELS = {
    'history_turns': '对话历史轮数', 'thinking_effort': '思考档位', 'max_output_tokens': '输出预算',
    'bubble_strategy': '分段方式', 'bubble_chars': '单条长度', 'reply_max_messages': '每轮消息数',
    'reply_reference': '引用回复', 'enabled': '对话体验', 'concise_replies': '篇幅引导', 'short_voice': '短句语音',
    'voice_length': '语音朗读范围',
    'sticker_between_messages': '回复中间插入收藏表情',
    'sticker_scale_percent': '收藏表情预览比例',
    'qq_proactive_enabled': 'QQ 主动互动',
    'min_idle_minutes': '空闲门槛（分钟）', 'min_gap_minutes': '最短间隔（分钟）', 'daily_limit': '每日上限',
    'quiet_start': '免打扰开始小时', 'quiet_end': '免打扰结束小时', 'timezone': 'QQ 主动互动时区',
    'source_context': '最近对话作为主动话题', 'source_projects': '项目作为主动话题',
    'source_dates': '日期作为主动话题', 'source_dream': '梦境作为主动话题',
}
_VALUE_NAMES = {'auto':'自动','none':'关闭','low':'低','medium':'中','high':'高','max':'最高',
                'length':'按长度分段','natural':'自然分段',**VOICE_LENGTHS}
_CAPTION_ONLY = re.compile(r'(?:请|麻烦)?(?:帮我)?(?:更新|应用|换上|用|看看)?'
                           r'(?:一下)?(?:这份|这一版|这个文件|设定|设置|发你了|发给你了|辛苦了)?[吧呀啦。！!\s]*')


def is_restore_request(text):
    return bool(_RESTORE.fullmatch(text.strip()))


def settings_attachment(raw):
    if not isinstance(raw,list):
        return False
    return any(isinstance(segment,dict) and segment.get('type')=='file'
               and isinstance(segment.get('data'),dict) and segment['data'].get('file')==FILENAME
               for segment in raw)


async def settings_chat_reply(bridge,message,scope,restore):
    if message.group_id or message.user_id not in bridge.settings.owner_ids:
        return ConsoleNotice(_TRANSITION['forbidden'])
    service = bridge.settings_import
    raw = None
    if not restore:
        fetch = getattr(bridge.client,'read_settings_import',None)
        if not callable(fetch):
            return ConsoleNotice(_TRANSITION['unreadable'])
        from .qq_official_transport import SettingsAttachmentAmbiguous
        try:
            raw = await fetch(message)
        except SettingsAttachmentAmbiguous:
            return ConsoleNotice(_TRANSITION['ambiguous'])
        except OSError:
            return ConsoleNotice(_TRANSITION['unreadable'])
        checkpoint_current()
    outcome = await service.apply(message.user_id,raw,restore=restore,in_chat=True)
    text = outcome.dialogue()
    if (message.settings_attachment and not message.media_only and bridge.responder
            and not _CAPTION_ONLY.fullmatch(message.text.strip())):
        from dataclasses import replace
        from . import qq_delivery
        caption = replace(message,settings_attachment=False,media_types=(),shared=False)
        caption.settings_receipt = text
        history,session = bridge.store.conversation(scope)
        if history and not message.shared:
            qq_delivery.refresh_visible_turns(bridge.store,scope,session)
            history,_ = bridge.store.conversation(scope)
        if bridge.memory_management and (message.shared or
                bridge.daily_memory and bridge.daily_memory.fences_scope(message,scope)):
            history,epoch = bridge.memory_management.prepare_scope(scope,history)
            caption.memory_use_epoch = epoch
        caption.context_snapshot = bridge.context_salience.snapshot(scope)
        caption.history_times = bridge.turn_times.history(scope,session,history) if bridge.turn_times else []
        try:
            generated = await asyncio.wait_for(bridge.responder(caption,history,session),timeout=12)
            text += _caption_reply(generated)
        except (TaskCancelled, asyncio.CancelledError):
            raise
        except Exception as error:
            logging.getLogger(__name__).info('qq_settings_caption_unavailable type=%s',type(error).__name__)
    return ConsoleNotice(text)


def _caption_reply(answer):
    from .qq_delivery import clean
    from .qq_responses import dialogue_body
    text = clean(dialogue_body(answer)).strip()
    if (not 0<len(text)<=240 or re.search(r'[`{}\[\]<>]|https?://|操作回执|版本冲突|JSON|(?:设定|设置)(?:已|更|文|没|生效)|'
                                         r'(?:已|成功)(?:更新|保存|恢复|导入|应用)',text,re.I)):
        return ''
    return '\n\n'+text


@dataclass(frozen=True)
class SettingsOutcome:
    status: str
    changes: dict | None = None
    note: str = ''

    def dialogue(self):
        if not self.changes:
            return _TRANSITION[self.status]+self.note
        details = []
        for key,value in self.changes.items():
            label = _LABELS[key]
            text = ('已开启' if value else '已关闭') if type(value) is bool else '现在是'+str(_VALUE_NAMES.get(value,value))
            details.append(label+text)
        return _TRANSITION[self.status]+'、'.join(details)+'。'+self.note


class QQSettingsImport:
    def __init__(self,bridge):
        self.bridge = bridge
        self.store = bridge.store
        with self.store.connect() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS qq_settings_import (
                bot TEXT PRIMARY KEY, generation INTEGER NOT NULL, undo TEXT, pending TEXT)''')
        self.recover()

    def _row(self,db):
        return db.execute('SELECT * FROM qq_settings_import WHERE bot=?',(self.bridge.settings.bot_id,)).fetchone()

    def generation(self):
        with self.store.connect() as db:
            row = self._row(db)
        return row['generation'] if row else 0

    def recover(self,proactive=None):
        """Reconcile a process exit between JSON replace and the database commit."""
        b = self.bridge
        with self.store.connect() as db:
            row = self._row(db)
            if not row or not row['pending']:
                return
            pending = json.loads(row['pending'])
            has_policy = bool(pending.get('proactive'))
            if has_policy and proactive is None:
                return  # The coordinator completes this before it starts scheduling.
            if has_policy:
                proactive.store.attach_for_settings(db)
            db.execute('BEGIN IMMEDIATE')
            if pending['writes_controls'] and b.controls_store.load_document() == pending['target']:
                self._write_proactive(db,proactive,pending)
                self._finish(db,pending)
            else:
                db.execute('UPDATE qq_settings_import SET pending=NULL WHERE bot=?',(b.settings.bot_id,))

    def _finish(self,db,pending):
        b = self.bridge
        experience = pending['experience']
        if experience:
            b.dialogue_experience.write(db,experience['revision'],experience['values'])
        db.execute('UPDATE qq_settings_import SET generation=?,undo=?,pending=NULL WHERE bot=?',(
            pending['generation'],json.dumps(pending['undo']) if pending['undo'] else None,b.settings.bot_id))

    def assert_available(self,db):
        row = self._row(db)
        if row and row['pending']:
            raise QQControlsBusy('设定导入尚在提交。')

    def check_pending(self):
        with self.store.connect() as db:
            self.assert_available(db)

    async def apply(self,owner,raw=None,*,restore=False,in_chat=False,expected=None):
        b = self.bridge
        if owner not in b.settings.owner_ids:
            return SettingsOutcome('forbidden')
        supplied = None if restore else parse_settings_payload(raw)
        if not restore and supplied is None:
            return SettingsOutcome('invalid')
        async with b._settings_lock:
            checkpoint_current()
            if b._configuration_busy(command=in_chat):
                return SettingsOutcome('busy')
            try:
                return self._apply(owner,supplied,restore,expected)
            except QQControlsConflict:
                return SettingsOutcome('stale')
            except QQControlsUnsupported:
                return SettingsOutcome('unsupported')
            except OSError:
                return SettingsOutcome('failed')
            except sqlite3.Error:
                return SettingsOutcome('uncertain')

    def _apply(self,owner,supplied,restore,expected):
        b = self.bridge
        shared = b.shared_config.load()
        before_file = b.controls_store.load_document()
        current = b.controls()
        proactive = getattr(b,'proactive',None)
        policy = proactive.store.policy(proactive.scope()) if proactive else None
        next_policy = None
        note = ''
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = self._row(db)
            if row and row['pending']:
                return SettingsOutcome('busy')
            generation = row['generation'] if row else 0
            experience = b.dialogue_experience.state(db)
            revision = revision_of([current['revision'],generation]) if generation else current['revision']
            base = {key:current['settings'][key] for key in EXPORT_FIELDS}
            values = dict(b._qq_values or current['settings'])
            inherit = list(b._inherit_fields)
            if restore:
                undo = json.loads(row['undo']) if row and row['undo'] else None
                if expected is not None and (expected[:2] != [revision,experience['revision']]
                        or len(expected)>2 and expected[2] is not None and
                        (not policy or expected[2]!=policy['revision'])):
                    return SettingsOutcome('stale')
                if not undo or undo['owner'] != owner:
                    return SettingsOutcome('no_backup')
                if undo['controls_revision']!=current['revision'] or undo['experience_revision']!=experience['revision']:
                    return SettingsOutcome('changed_since_import')
                values.update(undo['values'])
                inherit = undo['inherit']
                next_experience = experience['values'] | undo['experience']
                previous = undo.get('proactive')
                if previous:
                    if not policy or previous['revision']!=policy['revision']:
                        return SettingsOutcome('changed_since_import')
                    enabled = previous['enabled'] and policy['values']['enabled']
                    if previous['enabled'] and not enabled:
                        note = 'QQ 主动互动继续保持关闭。需要时可以在当前设定文件里明确开启。'
                    next_policy = proactive.switch_values(policy,owner,policy['revision'],enabled,
                                                          parameters=previous.get('parameters'))
            else:
                if supplied['revision']!=revision or supplied['dialogue_experience']['revision']!=experience['revision']:
                    return SettingsOutcome('stale')
                changed = {key:value for key,value in supplied['settings'].items() if value!=base[key]}
                values.update(changed)
                inherit = [key for key in inherit if key not in changed]
                next_experience = experience['values'] | {
                    key:value for key,value in supplied['dialogue_experience'].items() if key!='revision'}
                if supplied['schema_version']>=2:
                    if policy is None:return SettingsOutcome('unsupported')
                    switch = supplied['proactive']['qq']
                    if switch['revision']!=policy['revision']:return SettingsOutcome('stale')
                    parameters = {key:switch[key] for key in QQ_PROACTIVE_PARAMETERS if key in switch}
                    try:
                        next_policy = proactive.switch_values(policy,owner,switch['revision'],switch['enabled'],
                                                              parameters=parameters)
                    except PermissionError:
                        return SettingsOutcome('forbidden')
            values = QQControls.model_validate(values).model_dump()
            effective = b._effective_values(values,inherit,shared)
            if effective['thinking_effort']!=base['thinking_effort']:
                b._validate_capabilities(effective)
            updated = type(b.settings).model_validate(b.settings.model_dump()|effective)
            changes = {key:effective[key] for key in EXPORT_FIELDS if effective[key]!=base[key]}
            changes.update({key:value for key,value in next_experience.items() if value!=experience['values'][key]})
            restore_inheritance = restore and inherit != b._inherit_fields
            if next_policy:
                if next_policy['enabled']!=policy['values']['enabled']:
                    changes['qq_proactive_enabled'] = next_policy['enabled']
                changes.update({key:next_policy[key] for key in QQ_PROACTIVE_PARAMETERS
                                if next_policy[key]!=policy['values'][key] and
                                (key!='timezone' or policy['revision'] or next_policy[key]!='Asia/Shanghai')})
            if not changes and not restore_inheritance and not note:
                return SettingsOutcome('unchanged')
            next_experience_revision = experience['revision']+int(next_experience!=experience['values'])
            target = {'settings':values,'inherit_fields':sorted(inherit)}
            undo = None if restore else {
                'owner':owner,'values':{key:(b._qq_values or current['settings'])[key] for key in EXPORT_FIELDS},
                'inherit':list(b._inherit_fields),'experience':experience['values'],
                'controls_revision':revision_of({'settings':effective,'inherit_fields':sorted(inherit),'shared_revision':shared['revision']}),
                'experience_revision':next_experience_revision,
            }
            if undo is not None and next_policy:
                undo['proactive'] = {'revision':policy['revision']+1,'enabled':policy['values']['enabled']}
                undo['proactive']['parameters'] = {key:policy['values'][key] for key in QQ_PROACTIVE_PARAMETERS}
                if policy['revision']==0:undo['proactive']['parameters']['timezone']='Asia/Shanghai'
            pending = {
                'target':target,'generation':generation+1,'undo':undo,
                'writes_controls':target!=before_file and
                    (any(key in changes for key in EXPORT_FIELDS) or restore and inherit!=b._inherit_fields),
                'experience':{'revision':next_experience_revision,'values':next_experience}
                    if next_experience_revision!=experience['revision'] else None,
                'proactive':{'revision':policy['revision'],'values':next_policy} if next_policy else None,
            }
        with effect_current('settings') as effect:
            with self.store.connect() as db:
                if next_policy:proactive.store.attach_for_settings(db)
                db.execute('BEGIN IMMEDIATE')
                row = self._row(db)
                if row and (row['pending'] or row['generation']!=generation):
                    effect.failed()
                    return SettingsOutcome('stale')
                if b.dialogue_experience.state(db)['revision']!=experience['revision']:
                    effect.failed()
                    return SettingsOutcome('stale')
                self._reserve(db,pending)
            self._commit(pending,before_file,updated,effect)
        return SettingsOutcome('restored' if restore else 'applied',changes,note)

    def _reserve(self,db,pending):
        db.execute('''INSERT INTO qq_settings_import VALUES(?,0,NULL,?)
            ON CONFLICT(bot) DO UPDATE SET pending=excluded.pending''',
            (self.bridge.settings.bot_id,json.dumps(pending)))

    def _write_proactive(self,db,proactive,pending):
        policy = pending.get('proactive')
        if policy:
            proactive.store.write_policy(db,proactive.scope(),policy['revision'],policy['values'],attached=True)

    def _commit(self,pending,before_file,updated,effect):
        b = self.bridge
        proactive = getattr(b,'proactive',None)
        target = pending['target']
        try:
            with self.store.connect() as db:
                if pending.get('proactive'):proactive.store.attach_for_settings(db)
                db.execute('BEGIN IMMEDIATE')
                self._write_proactive(db,proactive,pending)
                if pending['writes_controls'] and before_file!=target:
                    b.controls_store.save(target['settings'],target['inherit_fields'])
                self._finish(db,pending)
        except QQControlsConflict:
            self.recover(proactive)
            effect.failed()
            raise
        except (OSError,sqlite3.Error):
            self.recover(proactive)
            with self.store.connect() as db:
                row = self._row(db)
            if not row or row['generation']!=pending['generation']:
                effect.failed()
                raise OSError('settings_import_not_committed') from None
        if pending['writes_controls']:
            b.settings = updated
            b._qq_values = target['settings']
            b._inherit_fields = target['inherit_fields']
        if b.responder is not None and hasattr(b.responder,'settings'):
            b.responder.settings = updated
        effect.committed()
