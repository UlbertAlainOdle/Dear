"""Map old SLU training rows to source lines without copying the utterances."""

import argparse
import ast
from collections import Counter, defaultdict
import csv
from hashlib import file_digest
import json
from pathlib import Path
import random
import re
from runpy import run_path


def json_lines(path):
    with path.open(encoding='utf-8') as handle:
        for line, raw in enumerate(handle, start=1):
            if raw.strip():
                yield line, json.loads(raw)


def owner_alias(script):
    tree = ast.parse(script.read_text(encoding='utf-8'))
    return next(ast.literal_eval(node.value) for node in tree.body if isinstance(node, ast.Assign)
                and any(isinstance(name, ast.Name) and name.id == 'OWNER' for name in node.targets))


def audit(root, output):
    corpus = root / 'knowledge_base/slu_corpus'
    label = run_path(str(root / 'scripts/build_slu_dataset.py'))['label_to_assistant']
    alias = owner_alias(root / 'scripts/synthesize_slu_corpus.py')
    address = re.compile(r'https?://|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:^|\s)[A-Za-z]:[\\/]|\b(?:\d{1,3}\.){3}\d{1,3}\b', re.I)
    sources = defaultdict(list)
    source_counts = Counter()
    names = ('utterances.jsonl', 'synthetic.jsonl', 'slu_sft_dataset.jsonl')
    for name in names[:2]:
        for line, item in json_lines(corpus / name):
            text = str(item.get('text') or '').strip()
            role = item.get('source')
            origin = role if role in {'test', 'minecraft', 'desktop', 'synthetic'} else 'unknown'
            source_counts[origin] += 1
            assistant = label(item)
            if text:
                ref = {'file': name, 'line': line, 'source': origin}
                sources[text].append((ref, json.loads(assistant) if assistant else None))

    output.mkdir(parents=True, exist_ok=True)
    results = []
    for line, item in json_lines(corpus / names[-1]):
        messages = item['messages']
        if [part['role'] for part in messages] != ['system', 'user', 'assistant']:
            raise ValueError(f'Unexpected message roles at derived line {line}')
        text = messages[1]['content'].strip()
        assistant = messages[2]['content']
        payload = json.loads(assistant)
        candidates = sources.get(text, [])
        matches = [ref for ref, answer in candidates if answer == payload]
        refs = [ref for ref, _ in candidates]
        resolution = 'exact' if len(matches) == 1 else 'multiple_exact' if matches else 'text_only' if refs else 'unmapped'
        flags = []
        if resolution != 'exact':
            flags.append('mapping_review')
        if any(ref['source'] in {'minecraft', 'desktop', 'unknown'} for ref in refs):
            flags.append('live_or_unknown_source')
        if alias.casefold() in (text + assistant).casefold() or address.search(text + ' ' + assistant):
            flags.append('possible_identifier')
        results.append({
            'derived_line': line,
            'category': 'routing_correction',
            'mapping': resolution,
            'source_matches': matches,
            'text_matches': refs,
            'review_flags': flags,
        })

    with (output / 'slu-source-map.jsonl').open('w', encoding='utf-8') as handle:
        for row in results:
            handle.write(json.dumps(row, ensure_ascii=False, separators=(',', ':')) + '\n')
    rng = random.Random(42)
    flagged = [row for row in results if row['review_flags']]
    ordinary = [row for row in results if not row['review_flags']]
    sample_size = min(100, len(results))
    flagged_count = min(len(flagged), sample_size, max(25, sample_size - len(ordinary)))
    sampled = rng.sample(flagged, flagged_count) + rng.sample(ordinary, sample_size - flagged_count)
    rng.shuffle(sampled)
    with (output / 'slu-review-100.csv').open('w', encoding='utf-8-sig', newline='') as handle:
        writer = csv.writer(handle)
        writer.writerow(('训练集行号', '候选来源行号', '核对状态', '需复核原因', '标注（保留／剔除／需改写）'))
        for row in sampled:
            refs = ' | '.join(f"{ref['file']}:{ref['line']}" for ref in row['text_matches'])
            writer.writerow((row['derived_line'], refs, row['mapping'], ' | '.join(row['review_flags']), ''))

    checksums = {}
    for name in names:
        with (corpus / name).open('rb') as handle:
            checksums[name] = file_digest(handle, 'sha256').hexdigest()
    report = {
        'source_rows': dict(source_counts),
        'derived_rows': len(results),
        'mapping': dict(Counter(row['mapping'] for row in results)),
        'exact_source_rows': dict(Counter(row['source_matches'][0]['source'] for row in results if row['mapping'] == 'exact')),
        'flagged_rows': len(flagged),
        'flags': dict(Counter(flag for row in results for flag in row['review_flags'])),
        'sample_size': len(sampled),
        'sample_flagged': flagged_count,
        'input_sha256': checksums,
    }
    (output / 'slu-source-summary.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    audit(args.source.resolve(strict=True), args.output)
