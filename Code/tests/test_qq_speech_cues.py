"""QQ delivery cues are silent; parentheses containing actual prose stay audible."""
import asyncio,json
import pytest
from saya_app.services.qq_voice import spoken_body,QQVoice
from saya_app.services.qq_voice import voice_requested,voice_opted_out
from saya_app.services.qq_spark_media import SparkQQVoice
from saya_app.services.speech_text import clean_speech
from saya_app.services.qq_delivery import QQAnswer
from test_qq_expressions import lab,row
from test_qq_voice import FakeTTS,submit,lab as voice_lab


@pytest.mark.parametrize('cue',['很轻','轻声','轻声说','用温柔的语气说','语气很轻','轻轻地',
    '压低声音','停顿','轻声，慢慢地','轻声、温柔地','轻柔而坚定的低语','低声又坚定地说',
    '平静却不失温柔的语气','语气：轻柔而坚定','轻柔低语，稍作停顿'])
@pytest.mark.parametrize('brackets',[('（','）'),('(',')'),('【','】'),('[',']')])
def test_known_complete_delivery_cues_are_not_spoken(cue,brackets):
    text=brackets[0]+cue+brackets[1]+'今晚辛苦了，先好好休息。'
    assert spoken_body(text)=='今晚辛苦了，先好好休息。'
    assert clean_speech(text)==text  # Original shared semantics are unchanged.


@pytest.mark.parametrize('content',['很轻的箱子','别忘了喝水','如果困了就睡','我明天再来',
    '2026年','音量低于30分贝','x+1','a+b=2','张三','轻声是什么意思','轻声，也记得喝水'])
def test_actual_parenthesized_prose_names_and_math_are_preserved(content):
    text='补充（'+content+'）。';assert spoken_body(text)==text


def test_unwrapped_words_nested_prose_and_emoticons_keep_existing_rules():
    assert spoken_body('这只箱子很轻。')=='这只箱子很轻。'
    assert spoken_body('说明（这是（很轻的箱子））。')=='说明（这是（很轻的箱子））。'
    assert spoken_body('（很轻）你好。(^_^) [微笑] 😊')=='你好。'
    assert spoken_body(spoken_body('（轻声）晚安。'))=='晚安。'
    assert spoken_body('说明（舞台注释原文是（轻声））。')=='说明（舞台注释原文是（轻声））。'
    assert spoken_body('她说“请抄下（轻声）这两个字”。')=='她说“请抄下（轻声）这两个字”。'


def test_standalone_repeat_uses_last_confirmed_words_without_regenerating(tmp_path):
    async def run():
        body = '今晚先休息一下，明天我陪你继续。'
        b,c = await lab(tmp_path,answer=body,choice={'kind':'none'})
        b.settings=b.settings.model_copy(update={'shared_memory':False})
        b.dialogue_experience.configure('20000',0,{'enabled':True,'concise_replies':False,'short_voice':True})
        tts=FakeTTS()
        b.voice=SparkQQVoice(b,tmp_path,tts)
        calls=[]

        async def respond(message,*args):
            calls.append(message.text)
            return body if len(calls)==1 else '我收到了你的新问题。'

        b.responder=respond
        try:
            submit(b,'今天很累，发句语音听听。',mid=101);await b.queue.join()
            submit(b,'再说一次吧',mid=102);await b.queue.join()
            assert calls==['今天很累，发句语音听听。']
            assert [call[0] for call in tts.calls]==[body,body]
            assert [part[1] for part in c.sent]==[body,body]
            assert json.loads(row(b)['plan'])['speech_source']=='confirmed_previous_voice'
            submit(b,'再说一次吧，你怎么看刚才的安排？',mid=103);await b.queue.join()
            assert calls[-1]=='再说一次吧，你怎么看刚才的安排？'
            assert c.sent[-1][1]=='我收到了你的新问题。'
        finally:await b.stop()

    asyncio.run(run())


@pytest.mark.parametrize('answer,spoken', [
    ('（轻柔而坚定的低语）\n“今天我们先做第一件事。”','“今天我们先做第一件事。”'),
    ('文字说明留在这里。\n\n语音：（低声而坚定地说）今天我们先做第一件事。\n\n补充：这段只给文字。',
     '今天我们先做第一件事。'),
    ('【轻柔而坚定的低语】\n（稍作停顿）',None),
    ('语音：第一句。\n\n朗读：第二句。',None),
    ('（轻柔而坚定的低语）'+'今天好好休息。'*17,'今天好好休息。'*17),
])
def test_spark_explicit_voice_uses_speech_text_and_preserves_visible_reply(tmp_path,answer,spoken):
    async def run():
        b,tts,c,_=await voice_lab(tmp_path,answer=answer)
        await b.voice.stop()
        b.voice=SparkQQVoice(b,tmp_path,tts)
        try:
            submit(b,'请用语音说一句');await b.queue.join()
            assert ''.join(part[1] for part in c.sent)==answer
            assert [call[0] for call in tts.calls]==([spoken] if spoken else [])
            assert len(c.voices)==int(spoken is not None)
        finally:await b.stop()

    asyncio.run(run())


def test_spark_short_voice_handles_explicit_requests_and_adjacent_rephrasing(tmp_path):
    async def run():
        line = '“我很喜欢和你待在一起，今天也想再陪你一会儿。”'
        body = '主人……\n' + '铺垫和书面说明保留在文字里。'*14 + '\n（声音柔和下来）\n' + line
        b,c=await lab(tmp_path,answer=body,mode='auto',choice={'kind':'none'})
        b.dialogue_experience.configure('20000',0,{'enabled':True,'concise_replies':False,'short_voice':True})
        if b.voice:
            await b.voice.stop()
        tts=FakeTTS();b.voice=SparkQQVoice(b,tmp_path,tts)
        try:
            for i,question in enumerate(('说说看？','好一点，但是我想听听语音呢','换个表达再说说看？',
                                        '说说看，今天只打字。'),1):
                submit(b,question,i);await b.queue.join()
                assert len(c.voices)==(0,1,2,2)[i-1]
            assert [call[0] for call in tts.calls]==[line,line]
            assert not c.reactions
        finally:await b.stop()

    asyncio.run(run())


def test_spark_auto_voice_honors_semantic_selection_without_visual_reactions(tmp_path):
    async def run():
        body='今天辛苦了，我陪你歇一会儿。'
        b,c=await lab(tmp_path,answer=body,mode='auto',choice={'kind':'voice','speech_anchor':body})
        b.dialogue_experience.configure('20000',0,{'enabled':True,'concise_replies':False,'short_voice':True})
        if b.voice:
            await b.voice.stop()
        tts=FakeTTS();b.voice=SparkQQVoice(b,tmp_path,tts)
        try:
            submit(b,'今天有点累。');await b.queue.join()
            assert len(c.voices)==1 and tts.calls[0][0]==body and not c.reactions
            from saya_app.services.qq_capabilities import snapshot
            capabilities = snapshot(b, c.sent[0][0])
            assert not capabilities['expressions']['favorite_stickers']
            assert not capabilities['expressions']['kaomoji'] and not capabilities['native_poke_response']
        finally:await b.stop()

    asyncio.run(run())


def test_real_queue_selects_original_labelled_span_but_synthesizes_only_spoken_words(tmp_path):
    async def run():
        prose='先说明今晚的放松安排。'+'这里保留较长的文字建议。'*15
        spoken='今晚辛苦了，先好好休息。';section='（很轻）'+spoken
        body=prose+'\n\n语音：'+section
        b,c=await lab(tmp_path,answer=body,choice={'kind':'none','voice':True,'speech_anchor':section})
        b.dialogue_experience.configure('20000',0,{'enabled':True,'concise_replies':False,'short_voice':True})
        tts=FakeTTS();b.voice=QQVoice(b,tmp_path,tts)
        try:
            submit(b,'最后用语音安慰我一句，这次不要保存记忆');await b.queue.join()
            assert len(c.voices)==1 and tts.calls[0][0]==spoken
            assert ''.join(x[1] for x in c.sent)==body
            plan=json.loads(row(b)['plan']);span=plan['speech_span']
            assert plan['speech_source']=='labelled_segment' and body[span['start']:span['end']]==section
        finally:await b.stop()
    asyncio.run(run())


def test_qq_reads_mixed_reply_with_its_mood_and_keeps_visible_emoticon(tmp_path):
    class ReplyTTS(FakeTTS):
        def synthesize_reply(self, text, settings, *, session_id=None, mood_state=None):
            self.reply_mood=mood_state
            return self.synthesize_ephemeral(text,settings,session_id=session_id)

    async def run():
        body='Doctor，今天辛苦了。\n\n( ˘ ³˘)♥\n\nReady when you are。'
        mood={'speech_mood':'happy','dominant':'neutral'}
        b,_,c,_=await voice_lab(tmp_path,answer=QQAnswer(body,(),mood_state=mood))
        try:
            reply=ReplyTTS();b.voice=SparkQQVoice(b,tmp_path,reply)
            submit(b,'请用语音说一句');await b.queue.join()
            assert ''.join(part[1] for part in c.sent)==body
            assert [call[0] for call in reply.calls]==['Doctor，今天辛苦了。\n\nReady when you are。']
            assert reply.reply_mood==mood and len(c.voices)==1
        finally:await b.stop()

    asyncio.run(run())


@pytest.mark.parametrize('question',[
    '发句语音听听','把这句话语音读一遍','把这句话念一遍',
    '可以说给我听吗？','我想听你读这一句','用你的声音说一句',
])
def test_natural_spoken_delivery_requests(question):
    assert voice_requested(question)


@pytest.mark.parametrize('question',['打字就好，别读给我听','这句发文字就行','解释一下朗读功能'])
def test_voice_delivery_respects_text_preference_and_explanatory_questions(question):
    assert not voice_requested(question)
    if '就' in question:
        assert voice_opted_out(question)


@pytest.mark.parametrize('question',['发句语音听听','把这句话语音读一遍'])
def test_voice_fits_official_qq_batch_even_with_four_paragraphs(tmp_path,question):
    from saya_app.services.qq_delivery import natural_parts
    async def run():
        speech='你可以放心休息，我会在这里陪你。'
        body=('好，我把声音放低一些。\n\n今晚的风慢慢安静下来。\n\n'
              f'**语音：**“{speech}”\n\n补充：等你想说话的时候再来找我。')
        assert len(natural_parts(body,240))==4
        b,c=await lab(tmp_path,answer=body,mode='auto',choice={'kind':'none'},bubble_strategy='natural')
        b.dialogue_experience.configure('20000',0,{'enabled':True,'concise_replies':False,'short_voice':True})
        c.reply_limit=lambda _message,limit:min(limit,3)
        tts=FakeTTS();b.voice=SparkQQVoice(b,tmp_path,tts)
        try:
            submit(b,question);await b.queue.join()
            assert len(c.sent)<=3 and '语音：' not in ''.join(item[1] for item in c.sent)
            assert '等你想说话的时候再来找我。' in ''.join(item[1] for item in c.sent)
            assert [call[0] for call in tts.calls]==[speech] and len(c.voices)==1
            assert row(b)['state']=='sent'
        finally:await b.stop()
    asyncio.run(run())
