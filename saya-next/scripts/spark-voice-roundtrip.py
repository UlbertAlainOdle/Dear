"""Run voice → text chat → voice with synthetic recordings through the live chat service."""
import io
import json
import math
import statistics
import sys
import time
import urllib.request
from uuid import uuid4
import wave

import numpy as np

base = (sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8807').rstrip('/')
count = int(sys.argv[2]) if len(sys.argv) > 2 else 20
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def open_path(path, data=None, kind='application/json'):
    if isinstance(data, dict):
        data = json.dumps(data, ensure_ascii=False).encode()
    headers = {'Content-Type': kind} if data is not None else {}
    return opener.open(urllib.request.Request(base + path, data=data, headers=headers), timeout=45)


def rpc(path, data=None):
    with open_path(path, data) as response:
        return json.load(response)


def qwen_speech(text):
    started = time.perf_counter()
    with open_path('/api/voice/stream', {'text': text}) as response:
        assert response.headers['X-Audio-Format'] == 's16le'
        assert int(response.headers['X-Audio-Sample-Rate']) == 24000
        first = response.read1(8192)
        assert first
        first_pcm_ms = round((time.perf_counter() - started) * 1000)
        pcm = first + response.read()
        assert len(pcm) % 2 == 0 and any(pcm)
        return pcm, first_pcm_ms


def prepare_recording(text):
    speech, _ = qwen_speech(text)
    samples = np.frombuffer(speech, dtype='<i2')
    times = np.arange(len(samples) * 16000 // 24000) * 24000 / 16000
    pcm = np.interp(times, np.arange(len(samples)), samples).astype('<i2')
    out = io.BytesIO()
    with wave.open(out, 'wb') as wav:
        wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        wav.writeframes(pcm.tobytes())
    return out.getvalue()


examples = ['请只回复你好。', '请用一句话介绍图书馆。', '请说说苹果的颜色。', '请只回复测试成功。']
recordings = [prepare_recording(text) for text in examples]
session = rpc('/api/sessions', {'temporary': True})
results = []
for i in range(count):
    started = time.perf_counter()
    with open_path('/api/voice/asr', recordings[i % len(recordings)], 'audio/wav') as response:
        transcript = json.load(response)['text']
    after_asr = time.perf_counter()
    assert transcript.strip()
    turn = rpc('/api/turns', {'session_id': session['id'], 'commit_id': str(uuid4()), 'content': transcript})
    tid = turn['turn_id']
    with open_path('/api/turns/' + tid + '/events') as response:
        events = [json.loads(line[6:]) for line in response if line.startswith(b'data: ')]
    assert events[-1]['type'] == 'turn.completed'
    reply = rpc('/api/turns/' + tid)['assistant']
    assert reply.strip()
    after_chat = time.perf_counter()
    spoken, first_pcm_ms = qwen_speech(reply[:550])
    audio_seconds = len(spoken) / 48000
    assert audio_seconds > 0.1
    end = time.perf_counter()
    results.append(dict(round=i + 1, transcript=transcript, audio_seconds=round(audio_seconds, 2),
                        asr_ms=round((after_asr - started) * 1000), chat_ms=round((after_chat - after_asr) * 1000),
                        tts_ms=round((end - after_chat) * 1000), total_ms=round((end - started) * 1000),
                        tts_first_pcm_ms=first_pcm_ms,
                        upload_to_first_pcm_ms=round((after_chat - started) * 1000) + first_pcm_ms))
timing = {}
for key in (name for name in results[0] if name.endswith('_ms')):
    values = sorted(row[key] for row in results)
    timing[key] = {'median': statistics.median(values), 'p95': values[math.ceil(len(values) * .95) - 1]}
print(json.dumps(dict(passed=len(results), tts='qwen', timing=timing, rounds=results),
                 ensure_ascii=False, indent=2))
