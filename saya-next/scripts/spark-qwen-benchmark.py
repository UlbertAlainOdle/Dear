"""Measure PCM latency for the archived 510-character script and a public audition."""
import argparse
import ast
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import statistics
import time
import urllib.request
import wave


ARCHIVE = Path(__file__).resolve().parents[2] / 'Code'
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def post(url, body):
    request = urllib.request.Request(url, data=json.dumps(body, ensure_ascii=False).encode(),
                                     headers={'Content-Type': 'application/json'})
    return opener.open(request, timeout=80)


def synthesize(url, text, mood='neutral', destination=None):
    beginning = time.perf_counter()
    parts = []
    first = None
    simulated_play = None
    playout_until = None
    gaps = 0
    received_seconds = 0
    with post(url, {'text': text, 'mood': mood}) as result:
        assert result.headers['X-Audio-Sample-Rate'] == '24000'
        assert result.headers['X-Audio-Format'] == 's16le'
        while part := result.read1(16_384):
            arrived = time.perf_counter() - beginning
            parts.append(part)
            received_seconds += len(part) / 48000
            if first is None:
                first = arrived
            if simulated_play is None:
                if received_seconds >= .8:
                    simulated_play = arrived
                    playout_until = arrived + received_seconds
            else:
                if arrived > playout_until + .01:
                    gaps += 1
                playout_until = max(arrived, playout_until) + len(part) / 48000
    elapsed = time.perf_counter() - beginning
    finished = b''.join(parts)
    if not finished or len(finished) % 2 or first is None:
        raise RuntimeError('Incomplete streamed PCM')
    if destination:
        with wave.open(str(destination), 'wb') as output:
            output.setparams((1, 2, 24000, 0, 'NONE', 'not compressed'))
            output.writeframes(finished)
    return dict(characters=len(text), audio_seconds=round(received_seconds, 3),
                first_packet_seconds=round(first, 3), generated_seconds=round(elapsed, 3),
                simulated_first_playback_seconds=round(simulated_play, 3) if simulated_play is not None else None,
                simulated_gap_count=gaps, packets=len(parts))


def chat():
    beginning = time.perf_counter()
    request = {'model': 'saya-legacy-local', 'stream': True, 'max_tokens': 80, 'temperature': 0,
               'messages': [{'role': 'user', 'content': '请用一两句话说明为什么图书馆适合阅读。'}]}
    with post('http://127.0.0.1:18081/v1/chat/completions', request) as response:
        response.read(1)
        first = time.perf_counter()
        remainder = response.read()
    assert b'[DONE]' in remainder
    return dict(first_ms=round((first - beginning) * 1000, 2), total_ms=round((time.perf_counter() - beginning) * 1000, 2))


def historical_text():
    code = ast.parse((ARCHIVE / 'scripts/benchmark_streaming_tts.py').read_text(encoding='utf-8'))
    paragraph = next(ast.literal_eval(node.value) for node in code.body if isinstance(node, ast.Assign)
                     and any(isinstance(name, ast.Name) and name.id == 'PARAGRAPH' for name in node.targets))
    return paragraph * 3


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('output', type=Path)
    parser.add_argument('--port', type=int, choices=(18104, 18106), default=18106)
    parser.add_argument('--eager', action='store_true')
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    base = f'http://127.0.0.1:{args.port}'
    url = base + '/stream'
    with opener.open(base + '/health', timeout=4) as result:
        profile = json.load(result)['profile']
    old_audit = json.loads((ARCHIVE / 'docs/experiments/qwen-mood/direction/vector-routes/audit.json').read_text())
    warmup = synthesize(url, '你好，博士。')
    neutral = synthesize(url, old_audit['text'], destination=args.output / 'neutral.wav')
    mixed = synthesize(url, '博士你好，今天我们一起检查 Saya 的语音，之后可以慢慢聊。', destination=args.output / 'mixed.wav')
    long_text = historical_text()
    assert len(long_text) == 510
    long = synthesize(url, long_text, destination=args.output / 'long-510.wav')
    alone = [chat() for _ in range(8)]
    with ThreadPoolExecutor(max_workers=2) as pool:
        synthesis = pool.submit(synthesize, url, long_text)
        overlapping = []
        while not synthesis.done() and len(overlapping) < 60:
            overlapping.append(chat())
        concurrent = synthesis.result()
    assert overlapping, 'Expected an overlapping chat request'
    report = dict(profile=profile, engine='vllm-omni', eager=args.eager, warmup=warmup, neutral=neutral, mixed=mixed, long_510=long,
                  concurrent_long_510=concurrent, chat_alone=alone, chat_during_speech=overlapping,
                  chat_alone_median_ms=statistics.median(row['total_ms'] for row in alone),
                  chat_during_speech_median_ms=statistics.median(row['total_ms'] for row in overlapping))
    (args.output / 'benchmark.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
