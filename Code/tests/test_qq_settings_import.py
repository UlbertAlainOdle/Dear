import asyncio
import json
from unittest.mock import patch

import pytest

from saya_app.services.proactive_runtime import ProactiveRuntime
from saya_app.services.qq_bridge import QQBridge, QQStore
from saya_app.services.qq_settings_export import export_settings, is_export_request, parse_settings_payload
from test_qq_delivery import Client, config


def raw(document):
    return json.dumps(document).encode()


@pytest.mark.parametrize('text',[
    '设定文件请发我一份吧',
    '设定文件，请发我一份吧。',
    '把现在的设定文件发我一份吧',
    '现在的设定文件发我一份吧',
    '把 Saya 的设定文件麻烦给我发一下',
    '你的设定文件，麻烦发我一份',
    '发给我一份你现在的设定文件',
    '请你能不能发给我一份当前的设置文件？',
    '当前设定文件能不能发给我一份',
    '发一份最新的设定文件给我，谢谢',
    'saya-settings.json 可以发一份给我吗？',
])
def test_natural_settings_file_request_word_orders(text):
    assert is_export_request(text)


@pytest.mark.parametrize('text',[
    '你的名字是什么？',
    '不要发我设定文件',
    '我说过「设定文件请发我一份吧」',
    '「设定文件请发我一份吧」',
    '假如我说设定文件请发我一份吧，会怎样？',
    '设定文件是什么？',
    '设定文件发给别人吧',
    '把我昨天发给你的设定文件发我一份',
    'saya-settings.json 怎么编辑？',
    '请发我一份设置文件，但先不要发送。',
])
def test_settings_mere_mention_quote_or_negation_does_not_send(text):
    assert not is_export_request(text)


def attach_proactive(bridge,path):
    bridge.proactive = ProactiveRuntime(path,None,None,None,bridge,None,None)
    return bridge.proactive


def test_proactive_revision_is_shared_with_web_and_chat_and_legacy_preserves_it(tmp_path):
    async def run():
        from saya_app.services.qq_bridge import normalize_event
        from test_qq_delivery import event

        bridge=QQBridge(config(),QQStore(tmp_path/'bridge.sqlite3'),client=Client())
        await bridge.start()
        try:
            owner='20000'
            runtime=attach_proactive(bridge,tmp_path)
            legacy=export_settings(bridge)
            original=export_settings(bridge,owner)
            assert original['schema_version']==3
            assert original['proactive']['qq']['enabled'] is False
            legacy_v2=export_settings(bridge,owner)
            legacy_v2['schema_version']=2
            legacy_v2['proactive']['qq']={'revision':0,'enabled':True}
            assert (await bridge.settings_import.apply(owner,raw(legacy_v2))).status=='applied'
            assert (await bridge.settings_import.apply(owner,raw(original))).status=='stale'
            legacy['revision']=export_settings(bridge)['revision']

            legacy['settings']['bubble_chars']=410
            assert (await bridge.settings_import.apply(owner,raw(legacy))).status=='applied'
            assert export_settings(bridge,owner)['proactive']['qq']==original['proactive']['qq']|{'revision':1,'enabled':True}

            changed=export_settings(bridge,owner)
            changed['settings']['bubble_chars']=420
            changed['proactive']['qq'].update(enabled=False,min_idle_minutes=15,min_gap_minutes=75,daily_limit=2,
                                            quiet_start=22,quiet_end=7,timezone='UTC',source_context=False)
            with runtime.store.connect() as db:
                db.execute("""INSERT INTO initiative_jobs
                    (id,principal,channel,session,topic,day,created,expires,state,body,guard,token)
                    VALUES(?, 'owner:20000', ?, '', '', '', 0, 0, 'ready', '', '{}', '')""",('web-work','web'))
            receipt=await bridge.settings_import.apply(owner,raw(changed))
            assert receipt.changes['qq_proactive_enabled'] is False and 'QQ 主动互动已关闭' in receipt.dialogue()
            assert runtime.store.get('web-work')['state']=='ready'
            assert runtime.qq_switch(owner)['enabled'] is False
            assert runtime.qq_switch(owner)['min_gap_minutes']==75
            message=normalize_event(event('主动互动状态'),bridge.settings)[0]
            assert '目前关闭' in runtime.set_from_chat(message,'主动互动状态')
            restore=await bridge.settings_import.apply(owner,restore=True)
            assert restore.status=='restored' and '继续保持关闭' in restore.dialogue()
            assert bridge.settings.bubble_chars==410 and not runtime.qq_switch(owner)['enabled']
            live=export_settings(bridge,owner)['proactive']['qq']
            assert live==original['proactive']['qq']|{'revision':3}

            changed=export_settings(bridge,owner)
            malformed=export_settings(bridge,owner)
            for field,value in (('daily_limit',True),('quiet_start',24),('timezone','not/a/zone'),('min_idle_minutes','15')):
                malformed['proactive']['qq']=changed['proactive']['qq']|{field:value}
                assert (await bridge.settings_import.apply(owner,raw(malformed))).status=='invalid'
            changed['proactive']['qq']['enabled']=True
            assert (await bridge.settings_import.apply(owner,raw(changed))).status=='applied'
            assert '已开启' in runtime.set_from_chat(message,'主动互动状态')
            restore=await bridge.settings_import.apply(owner,restore=True)
            assert restore.changes=={'qq_proactive_enabled':False}
            changed=export_settings(bridge,owner)
            changed['proactive']['qq']['enabled']=True
            assert (await bridge.settings_import.apply(owner,raw(changed))).status=='applied'
            runtime.set_from_chat(message,'关闭主动互动')
            assert (await bridge.settings_import.apply(owner,restore=True)).status=='changed_since_import'
            assert not runtime.qq_switch(owner)['enabled']
        finally:
            await bridge.stop()
    asyncio.run(run())


@pytest.mark.parametrize('write_json',[True,False])
def test_policy_and_file_recover_together_on_interrupted_import(tmp_path,write_json):
    async def run():
        store=QQStore(tmp_path/'bridge.sqlite3')
        first=QQBridge(config(),store,client=Client())
        await first.start()
        runtime=attach_proactive(first,tmp_path)
        document=export_settings(first,'20000')
        document['proactive']['qq']['enabled']=True
        document['dialogue_experience']['concise_replies']=False
        if write_json:document['settings']['bubble_chars']=450
        try:
            with patch.object(first.settings_import,'_finish',side_effect=KeyboardInterrupt):
                with pytest.raises(KeyboardInterrupt):
                    await first.settings_import.apply('20000',raw(document))
            assert runtime.qq_switch('20000')['enabled'] is False
            assert runtime.qq_policy() is None
        finally:
            await first.stop()

        second=QQBridge(config(),store,client=Client())
        await second.start()
        try:
            restored=attach_proactive(second,tmp_path)
            assert restored.qq_switch('20000')['enabled'] is write_json
            assert export_settings(second,'20000')['dialogue_experience']['concise_replies'] is not write_json
            outcome=await second.settings_import.apply('20000',restore=True)
            assert outcome.status==('restored' if write_json else 'no_backup')
            assert not restored.qq_switch('20000')['enabled']
        finally:
            await second.stop()
    asyncio.run(run())


def test_import_conflict_external_edit_and_restore_invalidate_old_files(tmp_path):
    async def run():
        store = QQStore(tmp_path/'bridge.sqlite3')
        settings = config()
        bridge = QQBridge(settings,store,client=Client())
        await bridge.start()
        try:
            original = export_settings(bridge)
            changed = export_settings(bridge)
            changed['settings']['bubble_chars'] = 480
            changed['dialogue_experience']['concise_replies'] = False
            assert (await bridge.settings_import.apply('30000',raw(changed))).status=='forbidden'
            receipt = await bridge.settings_import.apply('20000',raw(changed))
            assert receipt.status=='applied'
            assert '单条长度现在是480' in receipt.dialogue() and '篇幅引导已关闭' in receipt.dialogue()
            assert (await bridge.settings_import.apply('20000',raw(changed))).status=='stale'
            live = export_settings(bridge)
            assert live['settings']['bubble_chars']==480
            assert live['dialogue_experience']['concise_replies'] is False
            assert (await bridge.settings_import.apply('20000',raw(live))).status=='unchanged'
            rollback = await bridge.settings_import.apply('20000',restore=True)
            assert rollback.status=='restored'
            restored=export_settings(bridge)
            assert restored['settings']==original['settings']
            assert restored['dialogue_experience']['concise_replies'] is True
            assert (await bridge.settings_import.apply('20000',raw(original))).status=='stale'
            assert (await bridge.settings_import.apply('20000',restore=True)).status=='no_backup'
            restored['settings']['bubble_chars']=500
            assert (await bridge.settings_import.apply('20000',raw(restored))).status=='applied'
            current=bridge.controls()
            await bridge.update_controls(current['settings']|{'bubble_chars':510},current['revision'])
            assert (await bridge.settings_import.apply('20000',restore=True)).status=='changed_since_import'
            assert bridge.settings.bubble_chars==510
        finally:
            await bridge.stop()

    asyncio.run(run())


@pytest.mark.parametrize('committed', [False, True])
def test_settings_ingest_recovers_across_json_replace_boundary(tmp_path,committed):
    async def run():
        store=QQStore(tmp_path/'bridge.sqlite3')
        settings=config()
        first=QQBridge(settings,store,client=Client())
        await first.start()
        before=export_settings(first)
        edited=export_settings(first)
        edited['settings']['bubble_chars']=470
        edited['dialogue_experience']['concise_replies']=False
        write=first.controls_store.save
        if committed:
            with patch.object(first.settings_import,'_finish',side_effect=KeyboardInterrupt):
                with pytest.raises(KeyboardInterrupt):
                    await first.settings_import.apply('20000',raw(edited))
        else:
            with patch.object(first.controls_store,'save',side_effect=KeyboardInterrupt):
                with pytest.raises(KeyboardInterrupt):
                    await first.settings_import.apply('20000',raw(edited))
        assert first.controls_store.save==write
        await first.stop()
        second=QQBridge(settings,store,client=Client())
        await second.start()
        try:
            after=export_settings(second)
            if committed:
                assert after['settings']['bubble_chars']==470
                assert after['dialogue_experience']['concise_replies'] is False
                assert (await second.settings_import.apply('20000',restore=True)).status=='restored'
            else:
                assert after==before
                assert (await second.settings_import.apply('20000',restore=True)).status=='no_backup'
        finally:
            await second.stop()
    asyncio.run(run())


def test_parse_settings_rejects_duplicate_fields_and_non_schema_types(tmp_path):
    async def run():
        bridge=QQBridge(config(),QQStore(tmp_path/'bridge.sqlite3'),client=Client())
        await bridge.start()
        try:
            document=export_settings(bridge)
            assert parse_settings_payload(raw(document))==document
            repeated=raw(document).replace(b'"schema_version": 1',b'"schema_version": 2, "schema_version": 1')
            assert parse_settings_payload(repeated) is None
            document['settings']['history_turns']=True
            assert parse_settings_payload(raw(document)) is None
        finally:
            await bridge.stop()
    asyncio.run(run())


def test_import_keeps_new_global_defaults_out_of_restore(tmp_path):
    async def run():
        bridge=QQBridge(config(),QQStore(tmp_path/'bridge.sqlite3'),client=Client())
        await bridge.start()
        try:
            current=bridge.controls()
            await bridge.update_shared_controls({'history_turns':14},False,current['shared']['revision'])
            current=bridge.controls()
            await bridge.update_controls(current['settings'],current['revision'],inherit_fields=['history_turns'])
            assert bridge.settings.history_turns==14
            edited=export_settings(bridge)
            edited['settings']['history_turns']=18
            assert (await bridge.settings_import.apply('20000',raw(edited))).status=='applied'
            assert 'history_turns' not in bridge.controls()['inherit_fields']
            assert (await bridge.settings_import.apply('20000',restore=True)).status=='restored'
            assert bridge.settings.history_turns==14 and 'history_turns' in bridge.controls()['inherit_fields']
            edited=export_settings(bridge)
            edited['settings']['history_turns']=18
            assert (await bridge.settings_import.apply('20000',raw(edited))).status=='applied'
            current=bridge.controls()
            await bridge.update_shared_controls({'history_turns':20},False,current['shared']['revision'])
            assert (await bridge.settings_import.apply('20000',restore=True)).status=='changed_since_import'
            assert bridge.settings.history_turns==18
        finally:
            await bridge.stop()
    asyncio.run(run())


def test_voice_length_legacy_import_and_undo(tmp_path):
    async def run():
        bridge=QQBridge(config(),QQStore(tmp_path/'voice-policy.sqlite3'),client=Client())
        await bridge.start()
        try:
            document=export_settings(bridge)
            document['dialogue_experience']['voice_length']='adaptive'
            assert (await bridge.settings_import.apply('20000',raw(document))).status=='applied'
            legacy=export_settings(bridge)
            assert legacy['dialogue_experience'].pop('voice_length')=='adaptive'
            legacy['dialogue_experience']['concise_replies']=False
            assert (await bridge.settings_import.apply('20000',raw(legacy))).status=='applied'
            assert export_settings(bridge)['dialogue_experience']['voice_length']=='adaptive'
            current=export_settings(bridge)
            current['dialogue_experience']['voice_length']='paragraph'
            assert (await bridge.settings_import.apply('20000',raw(current))).status=='applied'
            assert (await bridge.settings_import.apply('20000',raw(current))).status=='stale'
            assert (await bridge.settings_import.apply('20000',restore=True)).status=='restored'
            assert export_settings(bridge)['dialogue_experience']['voice_length']=='adaptive'
        finally:
            await bridge.stop()
    asyncio.run(run())


def test_sticker_between_messages_default_import_legacy_and_undo(tmp_path):
    async def run():
        bridge=QQBridge(config(),QQStore(tmp_path/'sticker-policy.sqlite3'),client=Client())
        await bridge.start()
        try:
            document=export_settings(bridge)
            assert document['dialogue_experience']['sticker_between_messages'] is False
            document['dialogue_experience']['sticker_between_messages']='true'
            assert (await bridge.settings_import.apply('20000',raw(document))).status=='invalid'
            document['dialogue_experience']['sticker_between_messages']=True
            assert (await bridge.settings_import.apply('20000',raw(document))).status=='applied'
            assert (await bridge.settings_import.apply('20000',restore=True)).status=='restored'
            document=export_settings(bridge)
            assert document['dialogue_experience']['sticker_between_messages'] is False
            document['dialogue_experience']['sticker_between_messages']=True
            assert (await bridge.settings_import.apply('20000',raw(document))).status=='applied'
            legacy=export_settings(bridge)
            del legacy['dialogue_experience']['sticker_between_messages']
            legacy['dialogue_experience']['concise_replies']=False
            assert (await bridge.settings_import.apply('20000',raw(legacy))).status=='applied'
            assert export_settings(bridge)['dialogue_experience']['sticker_between_messages'] is True
        finally:
            await bridge.stop()
    asyncio.run(run())
