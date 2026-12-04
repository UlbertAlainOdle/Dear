"""Measure transcription and Qwen speech with synthetic, non-user audio."""
import ast
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import resource
import runpy
import statistics
import sys
import time
import urllib.request

import numpy as np

worker = runpy.run_path(str(Path(__file__).with_name('spark-voice-worker.py')))
root = Path(sys.argv[1]).resolve()
repo = Path(__file__).resolve().parents[2]
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
voice = 'http://127.0.0.1:18104'
# Read only the literal fixture from the archived Windows benchmark.
tree = ast.parse((repo / 'Code/scripts/benchmark_streaming_tts.py').read_text(encoding='utf-8'))
text_510 = next(ast.literal_eval(node.value) for node in tree.body if isinstance(node, ast.Assign)
                and any(isinstance(name, ast.Name) and name.id == 'PARAGRAPH' for name in node.targets)) * 3
assert len(text_510) == 510


def http_post(url, data, content_type='application/json'):
    req = urllib.request.Request(url, data=data, headers={'Content-Type': content_type})
    start = time.perf_counter()
    with opener.open(req, timeout=45) as response:
        first = response.read(1)
        first_ms = round((time.perf_counter() - start) * 1000, 2)
        payload = first + response.read()
    return payload, first_ms, round((time.perf_counter() - start) * 1000, 2)


def resample_pcm(raw):
    samples = np.frombuffer(raw, dtype='<i2').astype(np.float32) / 32768
    axis = np.arange(len(samples) * 16000 // 24000) * 24000 / 16000
    return np.interp(axis, np.arange(len(samples)), samples).astype(np.float32)


def tts(text):
    return http_post(voice + '/stream', json.dumps({'text': text}, ensure_ascii=False).encode())


def llm():
    raw = {'model': 'saya-legacy-local', 'messages': [{'role': 'user', 'content': '请用一两句话说明为什么图书馆适合阅读。'}],
           'stream': True, 'max_tokens': 80, 'temperature': 0}
    _, first, total = http_post('http://127.0.0.1:18081/v1/chat/completions', json.dumps(raw).encode())
    return {'first_ms': first, 'total_ms': total}


def distance(text, correct):
    text = [c.lower() for c in text if c.isalnum()]
    correct = [c.lower() for c in correct if c.isalnum()]
    previous = list(range(len(text) + 1))
    for index, expected in enumerate(correct, start=1):
        row = [index]
        for j, actual in enumerate(text, start=1):
            row.append(min(previous[j] + 1, row[-1] + 1, previous[j - 1] + (actual != expected)))
        previous = row
    return previous[-1], len(correct)


fixtures = [
    '请先检查明天的天气预报。',
    '这只测试茶杯现在叫云杉杯。',
    '读完以后，把书放回原来的位置。',
    '我们今天先把字幕和网页对照。',
    '如果现在不方便，可以晚上再联系。',
    '请把原版网页打开，再试一次录音。',
]
samples = [(ref, resample_pcm(tts(ref)[0])) for ref in fixtures]
rng = np.random.default_rng(20261119)
clips = [(ref, clean, np.clip(clean + rng.normal(0, np.sqrt(np.mean(clean ** 2)) * 10 ** (-12 / 20), len(clean)), -1, 1).astype(np.float32))
         for ref, clean in samples]
asr = {}
for name, package in [('paraformer', worker['PARA']), ('sensevoice', worker['SENSE'])]:
    if not (root / package / 'model.int8.onnx').exists():
        continue
    model = worker['load_asr'](root, name)
    results = []
    for ref, clean, noisy in clips:
        for label, audio in [('quiet', clean), ('noise_12db', noisy)]:
            start = time.perf_counter()
            observed = worker['recognize'](model, audio)
            ms = round((time.perf_counter() - start) * 1000, 2)
            errors, chars = distance(observed, ref)
            results.append(dict(condition=label, reference=ref, text=observed, errors=errors, chars=chars, ms=ms))
    asr[name] = results
    del model

synth, first, complete = tts(text_510)
audio_seconds = len(synth) / 48000
alone = [llm() for _ in range(4)]
with ThreadPoolExecutor(max_workers=2) as pool:
    speech = pool.submit(tts, text_510)
    concurrent = [llm() for _ in range(4)]
    _, shared_first, shared_complete = speech.result()
print(json.dumps({
    'speech': {'engine': 'qwen3-tts-1.7b-base', 'characters': len(text_510), 'audio_seconds': round(audio_seconds, 3),
               'first_http_byte_ms': first, 'elapsed_ms': complete, 'concurrent_elapsed_ms': shared_complete,
               'concurrent_first_http_byte_ms': shared_first},
    'asr': asr,
    'llm': {'alone': alone, 'during_tts': concurrent,
            'alone_median_ms': statistics.median(x['total_ms'] for x in alone),
            'concurrent_median_ms': statistics.median(x['total_ms'] for x in concurrent)},
    'benchmark_peak_rss_mib': round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1),
}, ensure_ascii=False, indent=2))
