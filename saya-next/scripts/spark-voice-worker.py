"""Transcribe loopback requests and keep input audio in memory."""
import argparse
import io
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading
import wave

import numpy as np
import sherpa_onnx

SENSE = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17'
PARA = 'sherpa-onnx-paraformer-zh-small-2024-03-09'
MAX_AUDIO = 2_000_000
MAX_AUDIO_SECONDS = 60


def load_asr(root, name='sensevoice'):
    if name == 'paraformer':
        folder = root / PARA
        return sherpa_onnx.OfflineRecognizer.from_paraformer(
            paraformer=str(folder / 'model.int8.onnx'), tokens=str(folder / 'tokens.txt'), num_threads=3)
    folder = root / SENSE
    return sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(folder / 'model.int8.onnx'), tokens=str(folder / 'tokens.txt'),
        language='zh', use_itn=True, num_threads=3)


def decode_wav(raw):
    with wave.open(io.BytesIO(raw), 'rb') as wav:
        if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate(), wav.getcomptype()) != (1, 2, 16000, 'NONE'):
            raise ValueError('expected_mono_pcm16_16000')
        count = wav.getnframes()
        if not 2400 <= count <= MAX_AUDIO_SECONDS * 16000:
            raise ValueError('invalid_audio_length')
        pcm = wav.readframes(count)
    if len(pcm) != count * 2:
        raise ValueError('truncated_audio')
    return np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768


def recognize(model, samples, rate=16000):
    if np.max(np.abs(samples)) < 0.001:
        return ''
    stream = model.create_stream()
    stream.accept_waveform(rate, samples)
    model.decode_stream(stream)
    return stream.result.text.strip()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        return

    def send_body(self, status, content_type, data):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def send_json(self, status, data):
        self.send_body(status, 'application/json; charset=utf-8', json.dumps(data, ensure_ascii=False).encode())

    def do_GET(self):
        if self.path == '/health':
            self.send_json(200, {'status': 'ok', 'asr': self.server.asr_name,
                                 'max_recording_seconds': MAX_AUDIO_SECONDS})
        else:
            self.send_json(404, {'error': 'not_found'})

    def do_POST(self):
        if self.path != '/asr':
            self.send_json(404, {'error': 'not_found'})
            return
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            length = 0
        if not 0 < length <= MAX_AUDIO:
            self.send_json(400, {'error': 'invalid_voice_size'})
            return
        if self.headers.get_content_type() != 'audio/wav':
            self.send_json(415, {'error': 'invalid_voice_format'})
            return
        self.connection.settimeout(8)
        try:
            raw = self.rfile.read(length)
        except OSError:
            return
        if not self.server.slot.acquire(blocking=False):
            self.send_json(429, {'error': 'voice_busy'})
            return
        try:
            try:
                samples = decode_wav(raw)
            except (ValueError, EOFError, wave.Error):
                self.send_json(400, {'error': 'invalid_wav'})
                return
            self.send_json(200, {'text': recognize(self.server.asr, samples)})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except (RuntimeError, ValueError):
            self.send_json(503, {'error': 'voice_inference_failed'})
        finally:
            self.server.slot.release()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('models', type=Path)
    parser.add_argument('--port', type=int, default=18103)
    parser.add_argument('--asr', choices=['sensevoice', 'paraformer'], default='sensevoice')
    args = parser.parse_args()
    with ThreadingHTTPServer(('127.0.0.1', args.port), Handler) as server:
        server.asr = load_asr(args.models, args.asr)
        server.asr_name = args.asr
        server.slot = threading.Lock()
        print('Saya local transcription is ready', flush=True)
        server.serve_forever()


if __name__ == '__main__':
    main()
