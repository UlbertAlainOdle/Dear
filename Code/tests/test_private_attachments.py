from io import BytesIO

import pytest
from PIL import Image

from saya_app.services.private_attachments import AttachmentSource, PrivateAttachments, explicit_save, identify_image, wants_saved_image
from saya_app.services.qq_bridge import QQStore
from saya_app.services.memory_versions import record_version


def test_sticker_usage_is_owner_scoped_and_keeps_original_description(tmp_path):
    buf=BytesIO()
    Image.new('RGB',(60,60),'red').save(buf,format='PNG')
    raw=buf.getvalue()
    store=QQStore(tmp_path/'usage.sqlite3')
    library=PrivateAttachments(store)
    identifier=library.save_image('owner',AttachmentSource('qq','picture',0,100),raw,'晚霞小图，留个纪念')
    assert library.sticker_at('owner','picture')==identifier
    assert library.sticker_at('other','picture') is None
    assert library.add_sticker_usage('owner',identifier,['问候','鼓励','惊讶'],source='suggested')==['问候','鼓励']
    assert library.add_sticker_usage('owner',identifier,['庆祝','问候','接梗','道别','撒娇'],source='owner')
    tags=library.list('owner',category='sticker')[0]['usage_tags']
    assert set(tags['owner'])=={'庆祝','问候','接梗','道别','撒娇'} and not tags.get('suggested')
    assert not library.add_sticker_usage('owner',identifier,['追加'],source='owner')
    assert library.get('owner',identifier)['raw']==raw
    assert library.get('owner',identifier)['description']=='晚霞小图，留个纪念'
    with pytest.raises(LookupError):
        library.add_sticker_usage('other',identifier,['庆祝'],source='owner')
    assert library.revoke('owner',identifier)
    assert library.sticker_at('owner','picture') is None
    with store.connect() as db:
        assert db.execute('SELECT count(*) FROM private_sticker_usage').fetchone()[0]==0


def test_owner_designates_existing_large_picture_without_replacing_its_record(tmp_path):
    output=BytesIO()
    Image.new('RGB',(580,580),'red').save(output,format='JPEG')
    raw=output.getvalue()
    library=PrivateAttachments(QQStore(tmp_path/'attachments.sqlite3'))
    source=AttachmentSource('qq','original',0,100)
    item=library.save_image('owner',source,raw,'原先写过的说明')
    assert library.get('owner',item)['category']=='memory'
    resend=AttachmentSource('qq','resend',0,110)
    assert library._save('owner',resend,raw,'',identify_image(raw),usage='卖萌',reuse_digest=True)==item
    saved,=library.list('owner',category='sticker')
    assert saved['description']=='原先写过的说明' and saved['message_id']=='original'
    assert saved['usage_tags']=={'owner':['卖萌']}
    assert library.get('owner',item)['raw']==raw


def test_sticker_preview_can_scale_frames_and_keep_animation_timing():
    from PIL import ImageSequence
    from saya_app.services.qq_sticker_preview import resize_preview

    output=BytesIO()
    red=Image.new('RGBA',(120,80),'red')
    blue=Image.new('RGBA',(120,80),'blue')
    red.save(output,format='GIF',save_all=True,append_images=[blue],duration=[90,170],loop=0)
    raw=output.getvalue()
    assert resize_preview(raw,'gif',100)==raw
    for percent,size in ((75,(90,60)),(25,(30,20))):
        with Image.open(BytesIO(resize_preview(raw,'gif',percent))) as preview:
            assert preview.size==size and preview.info['loop']==0 and preview.n_frames==2
            assert [frame.info['duration'] for frame in ImageSequence.Iterator(preview)]==[90,170]


def test_private_attachments_keep_animated_gif_bytes_and_links_by_owner(tmp_path):
    output = BytesIO()
    first = Image.new('RGB',(3,3),'blue')
    second = Image.new('RGB',(3,3),'green')
    first.save(output,format='GIF',save_all=True,append_images=[second],duration=150,loop=0)
    raw = output.getvalue()
    store = QQStore(tmp_path/'attachments.sqlite3')
    library = PrivateAttachments(store)
    source = AttachmentSource('qq','received-gif',0,100)
    qq = library.save_image('doctor',source,raw,'蓝绿变换')
    web = library.save_image('doctor',AttachmentSource('web','browser-upload',0,200),raw)
    stranger = library.save_image('second-owner',source,raw)
    assert qq != web != stranger
    assert library.save_image('doctor',source,raw)==qq
    with store.connect() as db:
        assert db.execute('select count(*) from private_attachment_blobs').fetchone()[0]==2
    assert library.get('second-owner',qq) is None
    result = library.get('doctor',qq)
    assert result['raw']==raw and result['type']=='image/gif'
    assert result['channel']=='qq' and result['message_id']=='received-gif'
    assert result['description']=='蓝绿变换'
    assert not library.revoke('second-owner',qq)
    assert library.revoke('doctor',qq)
    assert library.get('doctor',qq) is None and library.get('doctor',web)['raw']==raw
    with pytest.raises(ValueError,match='attachment_source_changed'):
        library.save_image('doctor',source,raw)
    assert library.revoke('doctor',web)
    assert library.latest('doctor') is None
    assert library._save('doctor',AttachmentSource('qq','reposted',0,300),raw,'same GIF',
                         identify_image(raw),automatic=True) is None
    with store.connect() as db:
        assert db.execute('select count(*) from private_attachment_blobs').fetchone()[0]==1
    assert library.get('second-owner',stranger)['raw']==raw


def test_only_current_explicit_save_intent():
    assert explicit_save('这张帮我留着')==''
    assert explicit_save('这张图留着吧｜生日时收到的')=='生日时收到的'
    assert explicit_save('这张图真好看') is None
    assert wants_saved_image('把你刚才留下的那张图发我')
    assert wants_saved_image('把我上次发的那张动图找出来')
    from saya_app.services.private_attachments import attachment_query
    assert attachment_query('帮我找你留下的「雨天暗号」那张图')=='雨天暗号'
    assert attachment_query('帮我找你留下的「雨天暗号」动图')=='雨天暗号'
    assert not wants_saved_image('这张图好看')


def test_linked_memory_search_follows_version_permissions_and_revocation(tmp_path):
    from types import SimpleNamespace
    from core_services import KnowledgeBase
    from saya_app.services.qq_bridge import QQBridge
    from saya_app.services.qq_memory_management import QQMemoryManagement
    from test_qq_delivery import config

    store=QQStore(tmp_path/'qq'/'bridge.sqlite3')
    store.initialize(7)
    bridge=QQBridge(config(),store)
    kb=KnowledgeBase(str(tmp_path/'knowledge'))
    management=QQMemoryManagement(bridge,kb)
    library=PrivateAttachments(store)
    raw=BytesIO()
    Image.new('RGB',(9,9),'red').save(raw,format='PNG')
    image=library.save_image('20000',AttachmentSource('qq','first',0,100),raw.getvalue(),'红色心形')
    memory=kb.add_memory('雨天暗号是给同伴报平安。',title='雨天约定',source='manual')
    version=record_version(memory)
    with pytest.raises(ValueError,match='attachment_memory_unavailable'):
        library.link(management,'20000',image,memory['id'],'0'*64)
    with pytest.raises(LookupError,match='attachment_unavailable'):
        library.link(management,'20000','0'*32,memory['id'],version)
    library.link(management,'20000',image,memory['id'],version)
    assert library.search('20000','雨天暗号')==[]
    assert [r['id'] for r in library.search('20000','雨天暗号',management=management)]==[image]
    assert [r['id'] for r in library.search('20000','红色 心形')]==[image]
    assert not library.unlink('20000',image,memory['id'],'0'*64)
    kb.memory_use.set_block(memory['id'],True)
    assert not library.search('20000','雨天暗号',management=management)
    assert library.get('20000',image)['raw']==raw.getvalue()
    kb.memory_use.set_block(memory['id'],False)
    kb.update_memory(memory['id'],{'content':'替换成新的事实'})
    assert not library.search('20000','雨天约定',management=management)
    assert library.unlink('20000',image,memory['id'],version)
    updated=kb._find_memory(memory['id'])
    library.link(management,'20000',image,memory['id'],record_version(updated))
    assert library.revoke('20000',image)
    assert not library.links('20000',image)
    assert not library.search('20000','替换',management=management)


def test_picture_and_sticker_memory_survive_legacy_reclassification(tmp_path):
    store = QQStore(tmp_path/'legacy.sqlite3')
    library = PrivateAttachments(store)
    records = {}
    for index, (size, expected) in enumerate([
        ((240, 240), 'sticker'), ((170, 200), 'sticker'), ((169, 200), 'sticker'),
        ((512, 512), 'sticker'), ((513, 513), 'memory'), ((1920, 1080), 'memory'),
        ((44, 44), 'sticker'), ((240, 320), 'sticker'), ((23, 100), 'memory'),
    ]):
        out = BytesIO()
        Image.new('RGB', size).save(out, format='PNG')
        raw = out.getvalue()
        key = library.save_image('owner', AttachmentSource('qq', str(index), 0, index+1), raw, str(size))
        records[key] = (raw, expected)
    with store.connect() as db:
        linked = next(iter(records))
        db.execute("INSERT INTO private_attachment_memory_links VALUES(?,?,?,?)",
                   ('owner',linked,'linked-memory','version'))
        db.execute("UPDATE private_attachments SET category='memory',category_revision=0")
        records[linked] = (records[linked][0],'memory')
    library = PrivateAttachments(store)
    assert {x['id'] for x in library.list('owner',category='sticker')} == {
        key for key, (_, category) in records.items() if category=='sticker'}
    for key, (original, category) in records.items():
        item = library.get('owner',key)
        assert item['raw']==original and item['category']==category


def test_bare_image_reply_filters_boilerplate_and_literal_captions():
    from saya_app.services.qq_image_memory import observed_image_reply

    description='画面里的小狗抱着一颗星星。'
    assert observed_image_reply('你发来的图我看到了。小狗把星星抱得可紧了，像怕它跑掉。',description) == (
        '小狗把星星抱得可紧了，像怕它跑掉。')
    assert not observed_image_reply('嘿嘿，那我就乖乖躺好给你看啦。',description)
    assert not observed_image_reply('Doctor 居然真的照做了呀？',description)
    assert not observed_image_reply(description.rstrip('。'),description)
    assert not observed_image_reply('画面中有一只抱着星星的小狗。',description)


def test_image_conversation_expands_a_caption_without_sending_it(monkeypatch):
    import asyncio
    import json
    from types import SimpleNamespace
    from saya_app.services import qq_image_memory

    cue = '今天答辩终于通过了。'
    caption = '白底红色爱心。'
    monkeypatch.setattr(qq_image_memory,'recent_text_cue',lambda *_: cue)
    async def decide(prompt,**options):
        data = json.loads(prompt.split('资料：',1)[1])
        assert data=={'current_verified_frame':caption,'reaction_based_on_frame':'','prior_doctor_text':cue}
        return {'reaction':'收到啦，恭喜你答辩通过！','follow_up':'这颗小红心挺适合庆祝的。'}

    bridge = SimpleNamespace(expressions=SimpleNamespace(decide=decide))
    assert asyncio.run(qq_image_memory.converse_about_image(bridge,None,'test',caption,caption)) == (
        '恭喜你答辩通过！这颗小红心挺适合庆祝的。')


@pytest.mark.parametrize('intervening', ['', 'image', 'failed', 'quoted'])
def test_only_fresh_confirmed_plain_user_turn_can_contextualize_image(tmp_path,intervening):
    from saya_app.services.qq_bridge import QQBridge, QQMessage
    from saya_app.services.qq_context_salience import QQContextSalience
    from saya_app.services.qq_delivery import create
    from saya_app.services.qq_image_memory import recent_text_cue
    from test_qq_delivery import config

    settings = config(cooldown_seconds=0)
    store = QQStore(tmp_path/'image-context.sqlite3')
    store.initialize(7)
    bridge = QQBridge(settings,store)
    bridge.context_salience = QQContextSalience(bridge)
    scope = '10000:private:20000'
    history_scope = scope+':isolated'
    def inbound(mid,text,state,**metadata):
        message = QQMessage(scope+':message:'+mid,scope,'10000','20000','',mid,text,False,**metadata)
        _, row = store.admit(message,settings)
        store.set_state(row,state)
        return message

    previous = inbound('1','今天终于通过面试了。','sent')
    create(store,previous,history_scope,'这一刻值得庆祝。',100)
    store.save_conversation(history_scope,['Doctor: 我发过别的图。','Saya: 旧图的小猪。',
        'Doctor: '+previous.text,'Saya: 这一刻值得庆祝。'],'session-test')
    if intervening=='image':
        message = inbound('2','那张小猪图真好玩。','sent',media_types=('image',))
        create(store,message,history_scope,'那只小猪。',100)
    elif intervening=='failed':
        inbound('2','[QQ附件]','delivery_unknown',media_types=('image',),media_only=True)
    elif intervening=='quoted':
        message = inbound('2','那是什么？','sent',reply_to='1')
        create(store,message,history_scope,'那只小猪。',100)
    current = inbound('3','[QQ附件]','generating',media_types=('image',),media_only=True)
    assert recent_text_cue(bridge,current,history_scope)==('今天终于通过面试了。' if not intervening else '')
