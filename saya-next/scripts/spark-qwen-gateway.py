"""Serve only approved or isolated benchmark Qwen voice profiles over loopback."""
import argparse
import asyncio
from pathlib import Path
import re
from typing import Literal

import anyio
import httpx
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, ConfigDict, Field
import uvicorn

from spark_qwen_profile import read_profile
from saya_app.routers.tts import SpeechStreamingResponse
from saya_app.services.omni_tts import OmniTTS
from saya_app.services.speech_pauses import punctuated_pcm, punctuation_phrases
from saya_app.services.speech_prosody import PCMProsody, map_mood, model_stream_prosody
from saya_app.services.speech_text import clean_speech, prepare_speech


class SpeechRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    text: str = Field(min_length=1, max_length=550)
    mood: Literal['neutral', 'happy', 'excited', 'hyper', 'sad', 'depressed', 'stressed'] = 'neutral'


def segments(text, limit):
    pending = ''
    for sentence in re.split(r'(?<=[。！？!?\n])|(?<=\.)(?=\s)', text):
        if pending and len(pending + sentence) > limit:
            yield pending.strip()
            pending = ''
        while len(sentence) > limit:
            cut = limit
            if re.match(r'[A-Za-z0-9]', sentence[cut]):
                word = re.search(r'[A-Za-z0-9_\-]+$', sentence[:cut])
                if word:
                    cut = word.start() or re.match(r'[A-Za-z0-9_\-]+', sentence).end()
            yield sentence[:cut].strip()
            sentence = sentence[cut:]
        pending += sentence
    if pending.strip():
        yield pending.strip()


def make_app(root, omni_url):
    kind, data, settings, reference = read_profile(root)
    if not (settings.enabled and settings.provider == 'qwen_local' and settings.engine != 'transformers'):
        raise ValueError('The saved voice settings do not enable the streaming local engine.')
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    adapter = OmniTTS(root, data)
    timeout = httpx.Timeout(40, connect=3)
    slot = asyncio.Lock()

    @app.get('/health')
    async def health():
        try:
            async with httpx.AsyncClient(trust_env=False, timeout=1.2) as client:
                upstream = await client.get(f'{omni_url}/v1/models')
                ready = upstream.is_success and any(item['id'] == 'saya-qwen-tts' for item in upstream.json()['data'])
        except (httpx.HTTPError, ValueError, KeyError):
            ready = False
        if not ready:
            raise HTTPException(503, 'qwen_voice_unavailable')
        return dict(status='ok', engine='qwen3-tts-1.7b-base', profile=kind, active=slot.locked(),
                    volume=settings.volume, stream_buffer_seconds=settings.stream_buffer_seconds,
                    stream_audio=settings.stream_audio)

    @app.post('/stream')
    async def speak(speech: SpeechRequest):
        pieces = [part for part in segments(clean_speech(speech.text), settings.chunk_chars)
                  if re.search(r'[^\W_]', part)]
        if not pieces:
            raise HTTPException(400, 'no_speakable_text')
        if slot.locked():
            raise HTTPException(429, 'voice_busy')
        plan = model_stream_prosody(map_mood(settings, speech.mood))
        stream_plan = plan.for_stream(settings.playback_rate)

        async def pcm():
            async with httpx.AsyncClient(trust_env=False, timeout=timeout) as client:
                async def render(text, active_settings):
                    payload = adapter.payload(text, active_settings, reference, streaming=True,
                                              instructions=plan.instructions)
                    async with client.stream('POST', f'{omni_url}/v1/audio/speech', json=payload) as response:
                        response.raise_for_status()
                        count = 0
                        async for audio in response.aiter_bytes():
                            count += len(audio)
                            yield audio
                        if not count or count % 2:
                            raise RuntimeError('Incomplete PCM from speech engine')

                for piece in pieces:
                    text, active_settings = prepare_speech(piece, settings)
                    source = punctuated_pcm(punctuation_phrases(text), lambda clause: render(clause, active_settings))
                    try:
                        async for audio in source:
                            yield audio
                    finally:
                        with anyio.CancelScope(shield=True):
                            await source.aclose()

        async def chunks():
            async with slot:
                source = pcm()
                processor = await asyncio.to_thread(PCMProsody, stream_plan) if stream_plan.changed else None
                filtered = processor.chunks(source) if processor else source
                try:
                    if settings.stream_audio:
                        async for audio in filtered:
                            yield audio
                    else:
                        # The original preference allows playback only once synthesis completes.
                        buffered = bytearray()
                        async for audio in filtered:
                            buffered.extend(audio)
                            if len(buffered) > 20 * 1024 * 1024:
                                raise RuntimeError('Buffered speech exceeded the audio limit')
                        for offset in range(0, len(buffered), 16_384):
                            yield bytes(buffered[offset:offset + 16_384])
                finally:
                    with anyio.CancelScope(shield=True):
                        await filtered.aclose()
                        if processor:
                            await asyncio.to_thread(processor.close)

        return SpeechStreamingResponse(chunks(), media_type='audio/pcm', headers={
            'X-Audio-Sample-Rate': '24000', 'X-Audio-Channels': '1', 'X-Audio-Format': 's16le',
            'X-Audio-Playback-Rate': '1', 'X-Speech-Mood': plan.mood, 'X-Speech-Prosody': plan.method,
            'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
        })

    return app


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', required=True, type=Path)
    parser.add_argument('--port', type=int, choices=(18104, 18106), required=True)
    parser.add_argument('--engine-port', type=int, choices=(18105, 18107), default=18105)
    args = parser.parse_args()
    allowed_profiles = {(18104, 18105): {'original', 'archive'}, (18106, 18107): {'benchmark'}}
    if read_profile(args.root)[0] not in allowed_profiles.get((args.port, args.engine_port), ()):
        raise SystemExit('Voice profile and service port do not match.')
    uvicorn.run(make_app(args.root, f'http://127.0.0.1:{args.engine_port}'), host='127.0.0.1', port=args.port,
                access_log=False)
