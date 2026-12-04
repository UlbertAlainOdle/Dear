"""Fetch and verify the pinned official Qwen3-TTS 1.7B Base model."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import file_digest
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


REVISION = 'fd4b254389122332181a7c3db7f27e918eec64e3'
REPOSITORY = f'Qwen/Qwen3-TTS-12Hz-1.7B-Base/resolve/{REVISION}'
METADATA = ('config.json', 'generation_config.json', 'merges.txt', 'preprocessor_config.json',
            'tokenizer_config.json', 'vocab.json', 'speech_tokenizer/config.json',
            'speech_tokenizer/configuration.json', 'speech_tokenizer/preprocessor_config.json')
WEIGHTS = (
    ('model.safetensors', 3857413744, '38fc7fc51c5e776e840414b6fd443962e9411b9654888fd7913e4da643cb857c'),
    ('speech_tokenizer/model.safetensors', 682293092, '836b7b357f5ea43e889936a3709af68dfe3751881acefe4ecf0dbd30ba571258'),
)
WINDOW = 16 * 1024 * 1024


def fetch(url, destination, span=None):
    options = ['curl', '-fLsS', '--connect-timeout', '10', '--max-time', '110', '-o', str(destination)]
    if span:
        options += ['-r', f'{span[0]}-{span[1]}', '-w', '%{http_code} %header{content-range}']
    return subprocess.run([*options, url], check=True, capture_output=True, text=True).stdout


def digest(path):
    with path.open('rb') as handle:
        return file_digest(handle, 'sha256').hexdigest()


def fetch_part(piece):
    dest, name, start, end, total = piece
    target = dest / f'{start:012d}.part'
    if target.is_file() and target.stat().st_size == end - start + 1:
        return target
    with tempfile.TemporaryDirectory(dir=dest) as workspace:
        temporary = Path(workspace) / 'download'
        for origin in ('https://huggingface.co', 'https://hf-mirror.com', 'https://huggingface.co'):
            try:
                header = fetch(f'{origin}/{REPOSITORY}/{name}', temporary, (start, end))
                if header == f'206 bytes {start}-{end}/{total}' and temporary.stat().st_size == end - start + 1:
                    return temporary.replace(target)
            except subprocess.CalledProcessError:
                continue
    raise RuntimeError(f'Cannot download confirmed range {start}-{end} for {name}.')


def download(root):
    root.mkdir(parents=True, exist_ok=True)
    for name in METADATA:
        target = root / name
        if target.is_file() and target.stat().st_size:
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=target.parent) as directory:
            temporary = Path(directory) / 'metadata'
            fetch(f'https://huggingface.co/{REPOSITORY}/{name}', temporary)
            if name.endswith('.json') and not re.match(rb'\s*\{', temporary.read_bytes()):
                raise RuntimeError(f'Invalid model metadata: {name}')
            temporary.replace(target)

    with ThreadPoolExecutor(max_workers=14) as pool:
        for name, size, sha in WEIGHTS:
            target = root / name
            if target.is_file() and target.stat().st_size == size and digest(target) == sha:
                print(f'Verified {name}', flush=True)
                continue
            parts = target.with_suffix('.ranges')
            parts.mkdir(exist_ok=True)
            if not parts.is_dir() or parts.is_symlink():
                raise RuntimeError(f'Unexpected download directory {parts}')
            spans = [(parts, name, start, min(start + WINDOW, size) - 1, size)
                     for start in range(0, size, WINDOW)]
            files = []
            for index, part in enumerate(pool.map(fetch_part, spans), 1):
                files.append(part)
                if index % 16 == 0:
                    print(f'{name} {index}/{len(spans)} ranges', flush=True)
            with tempfile.TemporaryDirectory(dir=target.parent) as directory:
                staged = Path(directory) / 'weights'
                with staged.open('wb') as output:
                    for part in files:
                        with part.open('rb') as source:
                            shutil.copyfileobj(source, output, 4 * 1024 * 1024)
                if digest(staged) != sha:
                    raise RuntimeError(f'Weight checksum mismatch: {name}')
                staged.replace(target)
            for part in files:
                part.unlink()
            parts.rmdir()
            print(f'Verified {name}', flush=True)


if __name__ == '__main__':
    download(Path(sys.argv[1]).resolve())
