"""Clause boundaries and minimum audible gaps for the shared Qwen PCM stream."""
from contextlib import aclosing
import re
import struct


COMMA_MS = 170
ELLIPSIS_MS = 370
FRAME_MS = 10
FRAME_BYTES = 480  # 10 ms of 24 kHz mono s16le.
QUIET_RMS = 120
MARK = re.compile(r'(?:…+|\.{3,}|，|,(?=\s|[\u3400-\u9fff]|$))[”’」』）"\']*')
SPOKEN_UNITS = re.compile(r'[A-Za-z0-9]+|[^\W_]')


def punctuation_phrases(text):
    """Split substantive clauses at commas and ellipses, keeping the marks."""
    start = 0
    cuts = 0
    for match in MARK.finditer(text):
        if len(SPOKEN_UNITS.findall(text[start:match.start()])) < 3:
            continue
        if len(SPOKEN_UNITS.findall(text[match.end():])) < 3:
            continue
        gap = COMMA_MS if match[0].startswith(('，', ',')) else ELLIPSIS_MS
        yield text[start:match.end()].strip(), gap
        start = match.end()
        cuts += 1
        if cuts == 4:
            break
    yield text[start:].strip(), 0


def _quiet(frame):
    energy = sum(sample * sample for sample, in struct.iter_unpack('<h', frame))
    return energy <= QUIET_RMS**2 * (len(frame) // 2)


async def _frames(clip):
    remainder = b''
    async for audio in clip:
        data = remainder + audio
        end = len(data) - len(data) % FRAME_BYTES
        yield [data[start:start + FRAME_BYTES] for start in range(0, end, FRAME_BYTES)]
        remainder = data[end:]
    if remainder:
        yield [remainder]


async def punctuated_pcm(phrases, render):
    """Set the quiet interval at each synthetic join, preserving internal speech."""
    trim_lead = False
    for text, outgoing_gap in phrases:
        async with aclosing(render(text)) as clip:
            if not (trim_lead or outgoing_gap):
                async for audio in clip:
                    yield audio
                continue
            quiet_tail = bytearray()
            async for batch in _frames(clip):
                output = bytearray()
                for frame in batch:
                    quiet = (trim_lead or outgoing_gap) and _quiet(frame)
                    if trim_lead and quiet:
                        continue
                    trim_lead = False
                    if outgoing_gap and quiet:
                        quiet_tail.extend(frame)
                    else:
                        output.extend(quiet_tail)
                        quiet_tail.clear()
                        output.extend(frame)
                if output:
                    yield bytes(output)
            if outgoing_gap:
                gap_bytes = outgoing_gap // FRAME_MS * FRAME_BYTES
                yield bytes(quiet_tail[:gap_bytes]).ljust(gap_bytes, b'\0')
        trim_lead = bool(outgoing_gap)
