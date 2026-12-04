"""Validate and retain independent copies of Saya's selected voice assets."""
import argparse
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
import wave


CODE = Path(__file__).resolve().parents[2] / 'Code'
AUDIT = CODE / 'docs/experiments/qwen-mood/direction'
ARCHIVED_REFERENCE = '3d5fb38934ad3e673d7c8abdbf0498b994b664245dce4adcc388dda754a2b919'
sys.path.insert(0, str(CODE))

from saya_app.services.local_tts import VoiceSettings


def exact_bytes(path, size):
    if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= size:
        raise ValueError(f'Missing or invalid voice file: {path.name}')
    return path.read_bytes()


def validate(settings_bytes, metadata_bytes, reference_path):
    settings = VoiceSettings.model_validate_json(settings_bytes)
    if settings.mode != 'clone' or not settings.voice_id:
        raise ValueError('The saved settings must select a cloned reference voice.')
    reference = json.loads(metadata_bytes)
    if not isinstance(reference, dict) or reference.get('id') != settings.voice_id or not isinstance(reference.get('text'), str):
        raise ValueError('Voice metadata does not match the selected voice.')
    if not reference['text'].strip() and not settings.x_vector_only:
        raise ValueError('This clone expects a reference transcript.')
    if reference_path.is_symlink() or not reference_path.is_file() or not 0 < reference_path.stat().st_size <= 10_485_760:
        raise ValueError('Missing or invalid reference WAV.')
    with wave.open(str(reference_path)) as audio:
        if audio.getnchannels() != 1 or not 3 <= audio.getnframes() / audio.getframerate() <= 30:
            raise ValueError('Expected a mono reference WAV of 3 to 30 seconds.')
    with reference_path.open('rb') as audio:
        digest = file_digest(audio, 'sha256').hexdigest()
    return settings, reference, digest


def read_profile(root):
    root = root.resolve(strict=True)
    manifest = json.loads(exact_bytes(root / 'profile.json', 16_384))
    kind = manifest['kind']
    data = root / 'knowledge_base/tts'
    settings_bytes = exact_bytes(data / 'settings.json', 32_768)
    settings = VoiceSettings.model_validate_json(settings_bytes)
    ref_path = data / 'voices' / f'{settings.voice_id}.wav'
    metadata = exact_bytes(ref_path.with_suffix('.json'), 32_768)
    settings, reference, digest = validate(settings_bytes, metadata, ref_path)
    if kind == 'original':
        adopted = json.loads((AUDIT / 'adoption.json').read_text())
        if adopted['voice_id'] != settings.voice_id or adopted['reference_sha256'] != digest:
            raise ValueError('The original Saya reference checksum does not match the adopted voice.')
    elif kind == 'archive':
        if digest != ARCHIVED_REFERENCE:
            raise ValueError('The archived Saya speech does not match the approved recording.')
    elif kind != 'benchmark':
        raise ValueError('Unknown voice profile.')
    if (manifest['settings_sha256'], manifest['metadata_sha256'], manifest['reference_sha256']) != (
            sha256(settings_bytes).hexdigest(), sha256(metadata).hexdigest(), digest):
        raise ValueError('The imported voice profile has changed.')
    return kind, data, settings, reference


def retain(workspace, source, *, archive=False):
    if source:
        source = source.resolve(strict=True)
        settings_bytes = exact_bytes(source / 'settings.json', 32_768)
        saved = VoiceSettings.model_validate_json(settings_bytes)
        if not re.fullmatch(r'[a-f0-9]{32}', saved.voice_id):
            raise ValueError('No selected reference voice in Windows settings.')
        reference_path = source / f'{saved.voice_id}.wav'
        metadata_bytes = exact_bytes(reference_path.with_suffix('.json'), 32_768)
        kind = 'original'
    else:
        old_audit = json.loads((AUDIT / 'vector-routes/audit.json').read_text())
        settings_bytes = json.dumps(old_audit['settings'], ensure_ascii=False).encode()
        metadata_bytes = json.dumps({'id': old_audit['settings']['voice_id'], 'text': old_audit['text']}, ensure_ascii=False).encode()
        reference_path = AUDIT / 'vector-routes/neutral-synthesize.wav'
        kind = 'archive' if archive else 'benchmark'
    settings, _, digest = validate(settings_bytes, metadata_bytes, reference_path)
    manifest = dict(kind=kind, settings_sha256=sha256(settings_bytes).hexdigest(),
                    metadata_sha256=sha256(metadata_bytes).hexdigest(), reference_sha256=digest)
    identifier = sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest()[:16]
    profiles = workspace / 'profiles'
    profiles.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = profiles / f'{kind}-{identifier}'
    if not target.exists():
        with TemporaryDirectory(dir=profiles) as folder:
            staging = Path(folder) / 'staged'
            data = staging / 'knowledge_base/tts'
            voices = data / 'voices'
            voices.mkdir(mode=0o700, parents=True)
            (data / 'settings.json').write_bytes(settings_bytes)
            path = voices / f'{settings.voice_id}.wav'
            path.write_bytes(reference_path.read_bytes())
            path.with_suffix('.json').write_bytes(metadata_bytes)
            (staging / 'profile.json').write_text(json.dumps(manifest, indent=2) + '\n')
            read_profile(staging)
            try:
                staging.rename(target)
            except OSError:
                if not target.is_dir():
                    raise
    read_profile(target)
    return target


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('workspace', type=Path)
    action = parser.add_mutually_exclusive_group()
    action.add_argument('--from-inbox', type=Path)
    action.add_argument('--check', type=Path)
    action.add_argument('--archive', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    if args.check:
        print(read_profile(args.check)[0])
    else:
        print(retain(args.workspace.resolve(), args.from_inbox, archive=args.archive))
