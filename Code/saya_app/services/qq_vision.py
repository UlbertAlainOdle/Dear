"""Bounded visual inputs and a conservative count result for QQ images."""

from collections import Counter
from dataclasses import dataclass
from io import BytesIO
from statistics import median

from PIL import Image, ImageChops, ImageDraw, ImageStat

STATIC_NOTE = '只提供当前的一帧画面。不能从一帧判断前后动作。'
MAX_ANIMATION_FRAMES = 128
MAX_ANIMATION_PIXELS = 12_000_000


@dataclass(frozen=True)
class VisualInput:
    png: bytes
    note: str = STATIC_NOTE
    animated: bool = False
    complete: bool = True
    first: bytes | None = None
    middle: bytes | None = None
    last: bytes | None = None
    sample_times: tuple[int, ...] = ()


def png_bytes(image):
    out = BytesIO()
    image.save(out,format='PNG')
    return out.getvalue()


def _panels(frames,labels):
    if len(frames)>3:
        cell_width=max(frame.width for frame in frames)+4
        cell_height=max(frame.height for frame in frames)+22
        canvas=Image.new('RGB',(3*cell_width,2*cell_height),'#f7f7f7')
        draw=ImageDraw.Draw(canvas)
        for i,(frame,label) in enumerate(zip(frames,labels)):
            x,y=i%3*cell_width,i//3*cell_height
            draw.text((x+4,y+3),label,fill='black')
            canvas.paste(frame,(x,y+22))
        return png_bytes(canvas)
    width = sum(frame.width for frame in frames)+4*(len(frames)-1)
    canvas = Image.new('RGB',(width,max(frame.height for frame in frames)+22),'#f7f7f7')
    draw = ImageDraw.Draw(canvas)
    x = 0
    for frame,label in zip(frames,labels):
        draw.text((x+4,3),label,fill='black')
        canvas.paste(frame,(x,22))
        x += frame.width+4
    return png_bytes(canvas)


def _change_samples(thumbnails, anchors):
    """Keep at most two visual changes beyond the evenly spaced anchors."""
    def distance(a,b):
        return ImageStat.Stat(ImageChops.difference(thumbnails[a],thumbnails[b])).mean[0]

    if len(thumbnails)<7:
        return sorted(anchors)
    steps=[distance(i-1,i) for i in range(1,len(thumbnails))]
    threshold=max(1.35,median(steps)*1.4)
    candidates={i for i in range(1,len(thumbnails)-1)
                if i not in anchors and max(steps[i-1],steps[i])>=threshold}
    chosen=set(anchors)
    for _ in range(2):
        novelty={i:min(distance(i,j) for j in chosen) for i in candidates}
        if not novelty:
            break
        sample=max(novelty,key=lambda i:(novelty[i],-i))
        if novelty[sample]<threshold*0.85:
            break
        chosen.add(sample)
        candidates.remove(sample)
    return sorted(chosen)


def visual_input(raw,first_png,limit):
    if raw[:6] not in (b'GIF87a',b'GIF89a'):
        return VisualInput(first_png)
    first=middle=last=None
    frame_count=0
    complete=False
    thumbnails=[]
    timestamps=[]
    timeline=0
    try:
        with Image.open(BytesIO(raw)) as animation:
            budget=min(MAX_ANIMATION_FRAMES,MAX_ANIMATION_PIXELS//(animation.width*animation.height))
            for index in range(budget):
                try:
                    animation.seek(index)
                except EOFError:
                    complete=True
                    break
                frame_count+=1
                timestamps.append(timeline)
                timeline+=max(10,int(animation.info.get('duration') or 100))
                thumbnails.append(animation.convert('L').resize((40,32),Image.Resampling.BOX))
            if frame_count>=2:
                anchors={0,frame_count//2,frame_count-1}
                indexes=_change_samples(thumbnails,anchors)
                frames=[]
                for index in indexes:
                    animation.seek(index)
                    frame=animation.convert('RGB')
                    frame.thumbnail((340,340),Image.Resampling.LANCZOS)
                    frames.append(frame)
                first=first_png
                if complete:
                    middle=png_bytes(frames[indexes.index(frame_count//2)]) if frame_count>2 else None
                    last=png_bytes(frames[-1])
    except (OSError,ValueError):
        return VisualInput(first_png,'动图后续帧无法可靠解码，只能看到首帧。',True,False,first_png)
    if frame_count==1 and complete:
        return VisualInput(first_png)
    if frame_count<2:
        return VisualInput(first_png,'动图超过本次取样限额，只能看到首帧。',True,False,first_png)

    labels=[]
    for panel,index in enumerate(indexes):
        role=('first' if not index else 'last' if complete and index==frame_count-1 else
              'middle' if complete and index==frame_count//2 else 'sample')
        labels.append(f'{chr(65+panel)} {timestamps[index]/1000:.2f}s {role}')
    montage=_panels(frames,labels)
    if len(montage)>limit and len(indexes)>len(anchors):
        fallback=[i for i,index in enumerate(indexes) if index in anchors]
        montage=_panels([frames[i] for i in fallback],
            [chr(65+j)+labels[i][1:] for j,i in enumerate(fallback)])
        indexes=[indexes[i] for i in fallback]
    if len(montage)>limit:
        return VisualInput(first_png,'动图拼图超过本次限额，整段读图只提供首帧。',True,False,
                           first,middle,last)
    note=('这是同一张 GIF 的时间序列，按字母和时间顺序读，先看第一行再看第二行。'
          '标签 first 是首帧、middle 是中间取样、last 是已确认的末帧。每栏是不同时间，不能把各栏目标相加。'
          '只描述所采样的变化，不把抽样当作看完了整个过程。')
    if not complete:
        note+='取样达到上限，只覆盖前段。sample 是前段取样，实际中间和末帧都无法确认。'
    elif frame_count==2:
        note+='原图只有首末两帧，没有单独的中间帧。'
    return VisualInput(montage,note,True,complete,first,middle,last,tuple(timestamps[index] for index in indexes))


def count_regions(png, *, wide=True):
    """Split only when a near-uniform background corridor separates the panels."""
    with Image.open(BytesIO(png)) as source:
        if max(source.size)>1024 or min(source.size)<64:
            return None
        image=source.convert('RGB')
        start,end=(27,74) if wide else (44,57)
        for horizontal in (True,False):
            extent=image.height if horizontal else image.width
            radius=max(3,extent//40)
            for cut in sorted(range(extent*start//100,extent*end//100),key=lambda i:abs(i-extent//2)):
                strip=image.crop((0,cut-radius,image.width,cut+radius) if horizontal else
                                 (cut-radius,0,cut+radius,image.height))
                stats=ImageStat.Stat(strip)
                corners=[image.getpixel(p) for p in ((0,0),(image.width-1,0),(0,image.height-1),
                                                        (image.width-1,image.height-1))]
                if any(high-low>24 for low,high in strip.getextrema()) or any(
                        max(abs(a-b) for a,b in zip(c,stats.mean))>12 for c in corners):
                    continue
                boxes=((0,0,image.width,cut),(0,cut,image.width,image.height)) if horizontal else (
                    (0,0,cut,image.height),(cut,0,image.width,image.height))
                panels=[image.crop(box) for box in boxes]
                for index,panel in enumerate(panels):
                    factor=min(2,360/max(panel.size))
                    panels[index]=panel.resize(tuple(max(1,round(v*factor)) for v in panel.size),Image.Resampling.NEAREST)
                # Both images are now next to each other, irrespective of the original cut.
                return _panels(panels,('A upper','B lower') if horizontal else ('A left','B right'))
    return None


def diagram_components(png, min_elements=6):
    """Show disconnected, flat-color diagram elements separately for visual matching."""
    with Image.open(BytesIO(png)) as source:
        if min(source.size)<64 or max(source.size)>1024:
            return None
        image=source.convert('RGB')
    image.thumbnail((448,448))
    w,h=image.size
    pixels=list(image.getdata())
    background=pixels[0]
    mask=bytearray(max(abs(a-b) for a,b in zip(p,background))>24 for p in pixels)
    if (any(mask[:w]) or any(mask[-w:]) or any(mask[y*w] or mask[y*w+w-1] for y in range(h))
            or sum(mask)>w*h*.32):
        return None
    boxes=[]
    for i in range(w*h):
        if not mask[i]:
            continue
        todo=[i]
        mask[i]=0
        group=[]
        while todo:
            index=todo.pop()
            group.append(index)
            for neighbor in (index-w,index+w,index-1,index+1):
                if mask[neighbor]:
                    mask[neighbor]=0
                    todo.append(neighbor)
        if len(group)<9 or len(boxes)>=24:
            return None
        counts=Counter(tuple(channel//32 for channel in pixels[n]) for n in group)
        if counts.most_common(1)[0][1]<len(group)*.58:
            return None
        xx=[n%w for n in group]
        yy=[n//w for n in group]
        box=(min(xx),min(yy),max(xx)+1,max(yy)+1)
        if any(box[0]<right and box[2]>left and box[1]<bottom and box[3]>top
               for left,top,right,bottom in boxes):
            return None
        boxes.append(box)
    if len(boxes)<min_elements:
        return None
    size=74
    sheet=Image.new('RGB',(size*6,size*((len(boxes)+5)//6)),background)
    draw=ImageDraw.Draw(sheet)
    for i,box in enumerate(boxes):
        crop=image.crop(box)
        factor=44/max(crop.size)
        crop=crop.resize(tuple(max(1,round(length*factor)) for length in crop.size),Image.Resampling.NEAREST)
        x,y=(i%6)*size,(i//6)*size
        draw.rectangle((x,y,x+size-1,y+size-1),outline='#a6a6a6')
        draw.rectangle((x+2,y+2,x+23,y+16),fill='white')
        draw.text((x+4,y+3),str(i+1),fill='black')
        sheet.paste(crop,(x+(size-crop.width)//2,y+21))
    return png_bytes(sheet),boxes


def diagram_direction(subject, reference, axis):
    sx,sy=(subject[0]+subject[2])/2,(subject[1]+subject[3])/2
    rx,ry=(reference[0]+reference[2])/2,(reference[1]+reference[3])/2
    dx,dy=sx-rx,sy-ry
    x_near=abs(dx)<=max(2,(reference[2]-reference[0])*.16)
    y_near=abs(dy)<=max(2,(reference[3]-reference[1])*.16)
    horizontal='' if x_near or axis=='vertical' else ('左' if dx<0 else '右')
    vertical='' if y_near or axis=='horizontal' else ('上' if dy<0 else '下')
    if axis=='horizontal':
        return horizontal+'边' if horizontal else ''
    if axis=='vertical':
        return ('正' if x_near else '')+vertical+'方' if vertical else ''
    if horizontal and vertical:
        return horizontal+vertical+'方'
    return '正'+(horizontal or vertical)+'方' if horizontal or vertical else ''


_COUNT_ITEM={
    'type':'object','properties':{'label':{'type':'string'},'count':{'type':['integer','null']},
        'partial':{'type':'boolean'}},'required':['label','count','partial'],'additionalProperties':False,
}
COUNT_SCHEMA={'type':'object','properties':{'items':{'type':'array','items':_COUNT_ITEM},'dense':{'type':'boolean'}},
              'required':['items','dense'],'additionalProperties':False}
REGION_SCHEMA={'type':'object','properties':{key:{'type':['integer','null']} for key in ('a','b')},
               'required':['a','b'],'additionalProperties':False}
COMPONENT_SCHEMA={'type':'object','properties':{'ids':{'type':'array','items':{'type':'integer'}},
                                               'uncertain':{'type':'boolean'}},
    'required':['ids','uncertain'],'additionalProperties':False}
DIAGRAM_RELATION_SCHEMA={'type':'object','properties':{
    'subject':{'type':['integer','null']},'reference':{'type':['integer','null']},
    'axis':{'enum':['horizontal','vertical','both']},
},'required':['subject','reference','axis'],'additionalProperties':False}
SERIES_SCHEMA={'type':'object','properties':{'label':{'type':'string'},
    'counts':{'type':'array','items':{'type':['integer','null']}}},
    'required':['label','counts'],'additionalProperties':False}
READ_QUESTION_SCHEMA={'type':'object','properties':{
    'description':{'type':'string'},'reply':{'type':'string'},'keep':{'type':'boolean'},'reason':{'type':'string'},
},'required':['description','reply','keep','reason'],'additionalProperties':False}
