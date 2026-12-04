"""Measure one-stream 500-token decoding and visible response latency on Spark."""
import argparse
import json
import statistics
import time
import urllib.request


parser = argparse.ArgumentParser()
parser.add_argument('--model', default='qwen3.6-35b-a3b-nvfp4')
parser.add_argument('--port', type=int, default=18082)
parser.add_argument('--runs', type=int, default=5)
parser.add_argument('--thinking', action='store_true')
args = parser.parse_args()
client = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def measure(prompt, tokens):
    payload = {
        'model': args.model,
        'messages': [{'role': 'user', 'content': prompt}],
        'max_tokens': tokens,
        'ignore_eos': True,
        'stream': True,
        'stream_options': {'include_usage': True},
        'chat_template_kwargs': {'enable_thinking': args.thinking},
    }
    request = urllib.request.Request(f'http://127.0.0.1:{args.port}/v1/chat/completions',
                                     data=json.dumps(payload).encode(),
                                     headers={'Content-Type': 'application/json'})
    first = first_visible = last = usage = finish = None
    model = ''
    started = time.monotonic()
    with client.open(request, timeout=60) as response:
        for line in response:
            if not line.startswith(b'data: '):
                continue
            data = line[6:].strip()
            if data == b'[DONE]':
                break
            event = json.loads(data)
            if event.get('error'):
                raise RuntimeError(event['error'])
            model = event.get('model', model)
            usage = event.get('usage') or usage
            for choice in event['choices']:
                delta = choice['delta']
                if delta.get('content') or delta.get('reasoning_content') or delta.get('reasoning'):
                    last = time.monotonic()
                    first = first or last
                    if delta.get('content'):
                        first_visible = first_visible or last
                finish = choice.get('finish_reason') or finish
        else:
            raise RuntimeError('Missing SSE completion marker')
    if model != args.model or not usage or usage['completion_tokens'] != tokens or finish != 'length':
        raise RuntimeError(f'Unexpected result for {model}: {usage}, {finish}')
    return {'prompt_tokens': usage['prompt_tokens'], 'completion_tokens': tokens,
            'first_token_ms': round(1000 * (first - started), 2),
            'first_visible_ms': round(1000 * (first_visible - started), 2) if first_visible else None,
            'decode_tokens_per_second': round((tokens - 1) / (last - first), 2)}


measure('请写一段连续的中文小故事。', 64)
prompts = [
    '请用连续的中文写一篇关于在小城图书馆工作的一天的长篇故事，描写早晨和下午的细节。',
    'Write a long, detailed story about a librarian cataloguing manuscripts in a coastal town.',
    '请写一篇关于城市公共交通的详细中文说明，包括公交、轨道交通、步行接驳和日常出行。',
]
rows = [measure(prompts[i % len(prompts)], 500) for i in range(args.runs)]
speeds = [row['decode_tokens_per_second'] for row in rows]
print(json.dumps({'model': args.model, 'thinking': args.thinking, 'concurrency': 1, 'runs': rows,
                  'median_decode_tokens_per_second': statistics.median(speeds),
                  'max_decode_tokens_per_second': max(speeds)}, ensure_ascii=False, indent=2))
