import asyncio
from io import BytesIO

import pytest
from PIL import Image,ImageDraw

from saya_app.services import qq_image_memory
from saya_app.services.qq_interaction import parse_intent
from saya_app.services.qq_vision import VisualInput,count_regions,diagram_components,diagram_direction,png_bytes,visual_input


def test_gif_preserves_sample_order_and_never_calls_bounded_sample_the_last_frame(monkeypatch):
    import saya_app.services.qq_vision as vision

    frames=[Image.new('RGB',(96,72),color) for color in ('red','yellow','blue','green')]
    source=BytesIO()
    frames[0].save(source,format='GIF',save_all=True,append_images=frames[1:],duration=100)
    raw=source.getvalue()
    first=png_bytes(frames[0])
    complete=visual_input(raw,first,1024*1024)
    assert complete.animated and complete.complete and '已确认的末帧' in complete.note
    assert complete.first==first and complete.middle==png_bytes(frames[2]) and complete.last==png_bytes(frames[3])
    with Image.open(BytesIO(complete.png)) as image:
        assert image.getpixel((0,30))==(255,0,0)
        assert image.getpixel((100,30))==(0,0,255)
        assert image.getpixel((200,30))==(0,128,0)
    monkeypatch.setattr(vision,'MAX_ANIMATION_FRAMES',2)
    limited=visual_input(raw,first,1024*1024)
    assert limited.animated and not limited.complete and '实际中间和末帧都无法确认' in limited.note
    assert limited.first==first and limited.middle is None and limited.last is None


def test_region_splitting_avoids_a_subject_crossing_the_boundary():
    picture=Image.new('RGB',(120,100),'white')
    draw=ImageDraw.Draw(picture)
    draw.ellipse((15,8,36,29),fill='red')
    draw.ellipse((76,67,105,95),fill='red')
    assert count_regions(png_bytes(picture))
    draw.line((0,50,119,50),fill='black',width=3)
    draw.line((60,0,60,99),fill='black',width=3)
    assert count_regions(png_bytes(picture)) is None


def test_region_splitting_can_find_an_off_center_background_gap():
    image=Image.new('RGB',(128,128),'white')
    draw=ImageDraw.Draw(image)
    draw.rectangle((0,8,127,39),fill='black')
    draw.rectangle((0,64,127,86),fill='black')
    assert count_regions(png_bytes(image))


def test_diagram_components_require_separate_elements_and_background():
    image=Image.new('RGB',(140,140),'white')
    draw=ImageDraw.Draw(image)
    for x in (18,58,98):
        for y in (18,78):
            draw.ellipse((x,y,x+13,y+13),fill='red')
    sheet,boxes=diagram_components(png_bytes(image))
    assert sheet.startswith(b'\x89PNG') and len(boxes)==6
    draw.line((0,70,109,70),fill='black')
    assert diagram_components(png_bytes(image)) is None


@pytest.mark.parametrize('subject,axis,expected',[
    ((55,118,69,132),'both','正下方'),
    ((96,118,110,132),'both','右下方'),
    ((0,118,29,132),'horizontal','左边'),
])
def test_diagram_direction_uses_the_centers_of_the_named_objects(subject,axis,expected):
    assert diagram_direction(subject,(35,48,85,98),axis)==expected


@pytest.mark.parametrize('seen,check,partial,expected',[(0,0,False,'没看到'),(2,3,False,'看不太准'),
                                                      (2,2,True,'看不清'),(2,2,False,'2 个杯子')])
def test_visual_count_distinguishes_none_conflict_and_partial(monkeypatch,seen,check,partial,expected):
    answers=iter([seen,check])
    async def complete(*args,**kwargs):
        assert kwargs['stage']=='qq_image_count'
        return {'items':[{'label':'杯子','count':next(answers),'partial':partial}],'dense':False}

    monkeypatch.setattr(qq_image_memory,'image_model_json',complete)
    result=asyncio.run(qq_image_memory.precise_image_count(None,{},VisualInput(b'fixture'),'有几个杯子？',allow_static=True))
    assert expected in result


def test_static_precision_is_closed_in_the_release_profile(monkeypatch):
    async def describe(*args,**kwargs):
        assert kwargs['stage']=='qq_image_question'
        return {'description':'前景里有三位人物，能辨认出蓝色衣服和帽沿。','reply':''}
    monkeypatch.setattr(qq_image_memory,'image_model_json',describe)
    reply=asyncio.run(qq_image_memory.precise_image_count(
        None,{},VisualInput(b'fixture'),'照片里有几个人？'))
    assert '蓝色衣服' in reply and '精确总数我暂时确认不了' in reply


def test_count_intent_can_coexist_with_declined_retention():
    value={'image':'skip','target':'','delivery':'auto','visual':'auto','capability':'','count':True}
    intent=parse_intent(value,'别留这张，帮我数里面有几个人',has_image=True)
    assert intent.count and intent.image=='skip'


def test_counting_a_requested_gif_frame_uses_only_that_frame(monkeypatch):
    async def complete(responder,credentials,png,task,**kwargs):
        assert png==b'middle'
        assert '只包含动图的中间取样帧' in task
        return {'items':[{'label':'人物','count':1,'partial':False}],'dense':False}

    monkeypatch.setattr(qq_image_memory,'image_model_json',complete)
    gif=VisualInput(b'storyboard',animated=True,first=b'first',middle=b'middle',last=b'last')
    assert '按中间取样帧' in asyncio.run(
        qq_image_memory.precise_image_count(None,{},gif,'中间帧有几个人物？','middle'))
    limited=VisualInput(b'storyboard',animated=True,complete=False,first=b'first')
    assert '没法确认' in asyncio.run(
        qq_image_memory.precise_image_count(None,{},limited,'最后一帧有几个人物？','last'))


def test_count_scope_cannot_turn_hidden_objects_into_an_exact_total():
    value={'image':'none','target':'','delivery':'auto','visual':'auto','capability':'',
           'count':True,'count_hidden':True}
    intent=parse_intent(value,'桌布挡住的杯子也要算，有几个？',has_image=True)
    assert intent.count_hidden
    reply=asyncio.run(qq_image_memory.precise_image_count(
        None,{},VisualInput(b'fixture'),'桌布挡住的杯子也要算，有几个？',includes_hidden=intent.count_hidden))
    assert '没法确认总数' in reply


def test_gif_samples_a_short_change_between_anchor_frames():
    frames=[]
    for i in range(9):
        image=Image.new('RGB',(200,140),'white')
        draw=ImageDraw.Draw(image)
        draw.ellipse((10+15*i,90,24+15*i,104),fill='red')
        if i==2:
            draw.rectangle((82,30,141,68),fill='blue')
        frames.append(image)
    source=BytesIO()
    frames[0].save(source,format='GIF',save_all=True,append_images=frames[1:],duration=100)
    evidence=visual_input(source.getvalue(),png_bytes(frames[0]),1024*1024)
    assert {0,200,400,800} <= set(evidence.sample_times)
    assert len(evidence.sample_times)<=5
    assert evidence.middle==png_bytes(frames[4])
    assert evidence.last==png_bytes(frames[8])


def test_series_marks_only_frames_whose_counts_disagree(monkeypatch):
    results=iter(([1,3,2],[1,4,2]))

    async def complete(*args,**kwargs):
        assert kwargs['stage']=='qq_image_series'
        return {'label':'方块','counts':next(results)}

    monkeypatch.setattr(qq_image_memory,'image_model_json',complete)
    gif=VisualInput(b'storyboard',animated=True,sample_times=(0,300,1100))
    reply=asyncio.run(qq_image_memory.precise_image_count(None,{},gif,'动图里的方块数量有变化吗？','series'))
    assert '0.00 秒 1 个、0.30 秒 没看清、1.10 秒 2 个' in reply
