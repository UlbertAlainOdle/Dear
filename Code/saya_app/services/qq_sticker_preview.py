"""Produce a disposable smaller preview while retaining the stored original."""

import asyncio
from io import BytesIO

from PIL import Image, ImageSequence


def resize_preview(raw, extension, percent):
    if percent == 100:
        return raw
    try:
        with Image.open(BytesIO(raw)) as image:
            width,height=image.size
            frames=getattr(image,'n_frames',1)
            if width*height*frames>32_000_000 or frames>240:
                return raw
            target=(max(1,round(width*percent/100)),max(1,round(height*percent/100)))
            output=BytesIO()
            if frames>1:
                if image.format!='GIF':
                    return raw
                loop=image.info.get('loop')
                images,durations=[],[]
                for frame in ImageSequence.Iterator(image):
                    durations.append(frame.info.get('duration',0))
                    images.append(frame.convert('RGBA').resize(target,Image.Resampling.LANCZOS))
                options={'loop':loop} if loop is not None else {}
                images[0].save(output,format='GIF',save_all=True,append_images=images[1:],
                               duration=durations,disposal=2,optimize=False,**options)
                with Image.open(output) as preview:
                    if preview.n_frames!=frames:
                        return raw
            else:
                if extension=='jpg':
                    image=image.convert('RGB')
                elif extension in ('png','webp','gif'):
                    image=image.convert('RGBA')
                image.resize(target,Image.Resampling.LANCZOS).save(
                    output,format={'jpg':'JPEG','png':'PNG','webp':'WEBP','gif':'GIF'}[extension])
            data=output.getvalue()
            return data if len(data)<=8*1024*1024 else raw
    except (KeyError,OSError,ValueError,Image.DecompressionBombError):
        return raw


async def sticker_preview(bridge,item):
    experience=getattr(bridge,'dialogue_experience',None)
    percent=experience.state()['values'].get('sticker_scale_percent',100) if experience else 100
    if percent==100:
        return item['raw']
    return await asyncio.to_thread(resize_preview,item['raw'],item['extension'],percent)
