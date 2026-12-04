"""Media adapters for the authenticated, loopback NapCat and speech services on Spark."""

import base64
from io import BytesIO
from pathlib import Path
import wave

import httpx

from .local_tts import VoiceSettings
from .qq_bridge import OneBotClient
from .qq_media import MediaUnavailable, QQMedia
from .qq_tasks import checkpoint_current
from .qq_voice import MAX_AUDIO_BYTES, QQVoice, voice_requested_for_turn


class SparkOneBotClient(OneBotClient):
    def _metadata_limit(self, action):
        limits = {'get_image': 10 * 1024 * 1024, 'get_file': 5 * 1024 * 1024}
        if action in limits:
            return 4 * ((limits[action] + 2) // 3) + super()._metadata_limit(action)
        return super()._metadata_limit(action)

    def _voice_file(self, path):
        with Path(path).open('rb') as source:
            audio = source.read(MAX_AUDIO_BYTES + 1)
        if not audio or len(audio) > MAX_AUDIO_BYTES:
            raise ValueError('audio_byte_limit')
        return 'base64://' + base64.b64encode(audio).decode('ascii')

    def _expression_file(self, path):
        with path.open('rb') as source:
            raw = source.read(8 * 1024 * 1024 + 1)
        if not raw or len(raw) > 8 * 1024 * 1024:
            raise ValueError('favorite_too_large')
        return 'base64://' + base64.b64encode(raw).decode('ascii')


class SparkQQMedia(QQMedia):
    def allowed(self, message):
        return not message.group_id and super().allowed(message)

    def _read_bytes(self, data, limit):
        encoded = data.get('base64') if isinstance(data, dict) else None
        if not isinstance(encoded, str) or not encoded:
            raise MediaUnavailable('container_attachment_unavailable')
        if len(encoded) > 4 * ((limit + 2) // 3):
            raise MediaUnavailable('attachment_too_large')
        try:
            raw = base64.b64decode(encoded, validate=True)
        except ValueError:
            raise MediaUnavailable('invalid_container_attachment') from None
        if not raw or len(raw) > limit:
            raise MediaUnavailable('attachment_too_large')
        return raw


class SparkSpeech:
    def settings(self):
        return VoiceSettings()

    def synthesize_reply(self, text, settings, *, session_id=None, mood_state=None):
        from .speech_prosody import PROFILES
        mood = (mood_state.get('speech_mood') or mood_state.get('dominant')) if isinstance(mood_state, dict) else None
        if not isinstance(mood, str) or mood not in PROFILES:
            mood = 'neutral'
        return self.synthesize_ephemeral(text, settings, session_id=session_id, mood=mood)

    def synthesize_ephemeral(self, text, settings, *, session_id=None, mood='neutral'):
        # The existing gateway owns the selected voice and serializes inference.
        from .speech_text import pronunciation_text
        text = pronunciation_text(text)
        with httpx.Client(trust_env=False, timeout=httpx.Timeout(30, connect=3)) as client:
            with client.stream('POST', 'http://127.0.0.1:18104/stream', json={'text': text, 'mood': mood}) as reply:
                reply.raise_for_status()
                if (reply.headers.get('X-Audio-Format'), reply.headers.get('X-Audio-Channels'),
                    reply.headers.get('X-Audio-Sample-Rate')) != ('s16le', '1', '24000'):
                    raise ValueError('spark_audio_format')
                pcm = bytearray()
                for chunk in reply.iter_bytes(16384):
                    checkpoint_current()
                    if len(pcm) + len(chunk) > MAX_AUDIO_BYTES - 44:
                        raise ValueError('audio_byte_limit')
                    pcm.extend(chunk)
        if not pcm or len(pcm) % 2:
            raise ValueError('audio_truncated')
        output = BytesIO()
        with wave.open(output, 'wb') as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(24000)
            wav.writeframes(pcm)
        return output.getvalue()


class SparkQQVoice(QQVoice):
    voice_only_selection = True

    async def after_text(self, message, scope, result_id, **kwargs):
        expressions = self.bridge.expressions
        if voice_requested_for_turn(message) or (expressions and expressions.active()):
            await super().after_text(message, scope, result_id, **kwargs)
