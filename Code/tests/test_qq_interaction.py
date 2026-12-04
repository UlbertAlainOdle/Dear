import asyncio
from types import SimpleNamespace

import pytest

from saya_app.services.qq_interaction import InteractionIntent, STAGE, classify, parse_intent
from saya_app.services.qq_voice import voice_blocked_for_turn, voice_requested_for_turn


def decision(**values):
    return {'image': 'none', 'target': '', 'delivery': 'auto',
            'visual': 'auto', 'capability': ''} | values


def test_attachment_commands_cannot_invent_an_object_or_cross_source_boundaries():
    text = '把小狗问候图发给我看看'
    with pytest.raises(ValueError, match='interaction_target'):
        parse_intent(decision(image='find', target='另一张'), text, has_image=False)
    assert parse_intent(decision(image='save'), text, has_image=False).image == 'none'
    assert parse_intent(decision(image='find'), text, has_image=True).image == 'none'
    assert parse_intent(decision(image='find'), text, has_image=False).image == 'clarify'
    assert parse_intent(decision(image='find', target='小狗问候图', delivery='text_only'),
                        text, has_image=False).image == 'none'
    delegated = parse_intent(decision(image='pick'), '你收藏的里挑个给我开开眼', has_image=False)
    assert delegated.image == 'pick' and not delegated.target and delegated.presentation == 'preview'
    assert parse_intent(decision(image='pick'), text, has_image=False,
                        mentioned_labels=('小狗问候图',)).image == 'clarify'
    assert parse_intent(decision(image='latest'), text, has_image=False,
                        mentioned_labels=('小狗问候图',)).image == 'clarify'
    named = decision(image='find', target='小狗问候图', collection='memory')
    assert parse_intent(named, text, has_image=False).collection == 'any'
    assert parse_intent(named, '把记忆里的小狗问候图发给我看看', has_image=False).collection == 'memory'


def test_authoritative_turn_decision_suppresses_extras_without_changing_the_policy():
    capability = parse_intent(decision(capability='voice', delivery='voice', image='latest'),
                              'QQ 私聊的语音功能开着吗？', has_image=False)
    assert capability.capability == 'voice' and capability.text_only and capability.image == 'none'
    message = SimpleNamespace(text='来一条语音', interaction_intent=capability)
    assert voice_blocked_for_turn(message)
    assert not voice_requested_for_turn(message)
    message.interaction_intent = InteractionIntent(delivery='voice')
    message.text = '我想亲耳听你说句话'
    assert voice_requested_for_turn(message)


def test_turn_router_calls_the_semantic_model_and_handles_quoted_or_unavailable_requests():
    async def run():
        calls = []

        async def select(prompt, *, actor, purpose):
            calls.append((actor, purpose))
            assert 'DATA:' in prompt
            return decision(image='save', target='小狗问候图')

        bridge = SimpleNamespace(
            expressions=SimpleNamespace(decide=select),
            responder=SimpleNamespace(single_response=select),
            store=SimpleNamespace(conversation=lambda scope: ([], 'isolated')),
            context_salience=SimpleNamespace(project=lambda *args, **kwargs: ([], [])),
        )
        message = SimpleNamespace(text='保存这张图为小狗问候图', media_types=('image',), media_only=False,
                                  forward_present=False, reply_to='')
        intent = await classify(bridge, message, 'test')
        assert (intent.image, intent.target) == ('save', '小狗问候图')
        assert calls == [(message, STAGE)]

        message.reply_to = '123'
        assert (await classify(bridge, message, 'test')).text_only
        message.reply_to = ''
        message.text = '「保存这张图为小狗问候图」'
        assert (await classify(bridge, message, 'test')).text_only
        assert len(calls) == 1

        async def broken(*args, **kwargs):
            raise TimeoutError()

        message.text = '保存这张图为小狗问候图'
        bridge.expressions.decide = broken
        intent = await classify(bridge, message, 'test')
        assert intent.image == 'none' and intent.text_only

    asyncio.run(run())


def test_attachment_reaction_cannot_contradict_the_actual_delivery():
    from saya_app.services.qq_attachment_replies import safe_reaction

    assert safe_reaction('这张图没法直接下载文件。', image=True) == ''
    assert safe_reaction('原件发你啦，记得查收。', image=True) == ''
    assert safe_reaction('这表情也太敷衍了吧。', image=True) == ''
    assert safe_reaction('一张白底的红色爱心。', image=True) == '一张白底的红色爱心。'
    assert safe_reaction('您可以在对话体验里找到这个分项。') == '你可以在对话体验里找到这个分项。'


def test_named_recall_resolves_a_model_default_against_the_current_request():
    async def run():
        calls = []

        async def select(prompt, **kwargs):
            calls.append(prompt)
            if len(calls) == 1:
                return decision(image='latest', presentation='original')
            assert '把小狗问候图的原件发我' in prompt
            return {'name': '小狗问候图'}

        bridge = SimpleNamespace(
            expressions=SimpleNamespace(decide=select),
            responder=SimpleNamespace(single_response=select),
            private_attachments=SimpleNamespace(list=lambda user: [{'description': '小狗问候图'}]),
            store=SimpleNamespace(conversation=lambda scope: ([], 'isolated')),
            context_salience=SimpleNamespace(project=lambda *args, **kwargs: ([], [])),
        )
        message = SimpleNamespace(text='把小狗问候图的原件发我', media_types=(), media_only=False,
                                  forward_present=False, reply_to='', user_id='20000')
        current = await classify(bridge, message, 'private')
        assert (current.image, current.target, current.presentation) == ('find', '小狗问候图', 'original')
        assert len(calls) == 2

    asyncio.run(run())
