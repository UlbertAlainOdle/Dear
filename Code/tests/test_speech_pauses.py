import asyncio
import struct

from saya_app.services.speech_pauses import COMMA_MS, ELLIPSIS_MS, FRAME_BYTES, punctuated_pcm, punctuation_phrases


def test_meaningful_ellipsis_and_comma_keep_text_and_distinct_timing():
    assert list(punctuation_phrases("Doctor，请稍微等一下，我们马上就出发……别忘了带伞。")) == [
        ("Doctor，请稍微等一下，", COMMA_MS),
        ("我们马上就出发……", ELLIPSIS_MS),
        ("别忘了带伞。", 0),
    ]
    assert list(punctuation_phrases("The total is 1,234. We can go home... Please leave the light on.")) == [
        ("The total is 1,234. We can go home...", ELLIPSIS_MS),
        ("Please leave the light on.", 0),
    ]


def test_stream_reuses_model_quiet_edges_and_preserves_pcm():
    async def run():
        loud = struct.pack("<h", 1200) * (FRAME_BYTES // 2)
        quiet = bytes(FRAME_BYTES)
        middle = loud + quiet * 7 + loud
        clips = {"first": loud + quiet * 6, "second": quiet * 5 + middle + quiet * 40, "third": quiet * 2 + loud}
        started = []

        async def render(text):
            started.append(text)
            clip = clips[text]
            yield clip[:7]
            yield clip[7:]

        phrases = [("first", COMMA_MS), ("second", ELLIPSIS_MS), ("third", 0)]
        source = punctuated_pcm(phrases, render)
        first = await anext(source)
        assert started == ["first"]
        output = first + b"".join([chunk async for chunk in source])
        assert output == loud + quiet * (COMMA_MS // 10) + middle + quiet * (ELLIPSIS_MS // 10) + loud

    asyncio.run(run())
