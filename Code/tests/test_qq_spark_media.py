import asyncio
import base64
import json

import httpx
import pytest

from saya_app.services.qq_bridge import normalize_event
from saya_app.services.qq_media import MediaUnavailable
from saya_app.services.qq_spark_media import SparkOneBotClient, SparkQQMedia, SparkSpeech
from test_qq_delivery import config, event


def test_bounded_attachment_reads_bytes_without_opening_container_paths():
    async def run():
        raw = b'x' * (600 * 1024)
        data = {'file': '/container/cache/sample.txt', 'base64': base64.b64encode(raw).decode('ascii')}
        client = SparkOneBotClient(config())
        await client.http.aclose()
        client.http = httpx.AsyncClient(transport=httpx.MockTransport(
            lambda _: httpx.Response(200, json={'status': 'ok', 'retcode': 0, 'data': data})))
        media = object.__new__(SparkQQMedia)
        try:
            result = await client.call_bounded('get_file', {'file_id': 'fixture'})
            assert media._read_bytes(result, len(raw)) == raw
            with pytest.raises(RuntimeError, match='onebot_metadata_too_large'):
                await client.call_bounded('get_msg', {'message_id': 1})
            with pytest.raises(MediaUnavailable):
                media._read_bytes(result, 1024)
            with pytest.raises(MediaUnavailable):
                media._read_bytes({'file': '/etc/hosts'}, 1024)
            with pytest.raises(MediaUnavailable):
                media._read_bytes({'base64': 'bad!'}, 1024)
        finally:
            await client.close()

    asyncio.run(run())


@pytest.mark.parametrize('state,mood',[
    ({'speech_mood':'sad','dominant':'happy'},'sad'),
    ({'dominant':'happy'},'happy'),
    ({'speech_mood':'invalid'},'neutral'),
    (None,'neutral'),
])
def test_spark_speech_sends_web_mood_to_the_same_gateway(monkeypatch,state,mood):
    real_client=httpx.Client
    def request(req):
        assert req.url==httpx.URL('http://127.0.0.1:18104/stream')
        assert json.loads(req.content)=={'text':'慢慢来，Doctor。','mood':mood}
        return httpx.Response(200,content=b'\x01\x00'*100,headers={
            'X-Audio-Format':'s16le','X-Audio-Channels':'1','X-Audio-Sample-Rate':'24000',
        })
    monkeypatch.setattr(httpx,'Client',lambda **kwargs:real_client(transport=httpx.MockTransport(request),**kwargs))
    service=SparkSpeech()
    assert service.synthesize_reply('慢慢来，Doctor。',service.settings(),mood_state=state).startswith(b'RIFF')


def test_spark_voice_transport_passes_bytes_and_preserves_onebot_receipt(tmp_path):
    settings = config()
    message, _ = normalize_event(event('发一条语音'), settings)
    path = tmp_path / 'isolated.wav'
    path.write_bytes(b'synthetic wav fixture')

    async def run():
        def wire(request):
            assert request.url.path == '/send_private_msg'
            payload = json.loads(request.content)
            assert payload['user_id'] == 20000
            segment, = payload['message']
            assert segment['type'] == 'record' and segment['data']['cache'] == '0'
            prefix, encoded = segment['data']['file'].split('://', 1)
            assert prefix == 'base64' and base64.b64decode(encoded) == path.read_bytes()
            return httpx.Response(200, json={'status': 'ok', 'retcode': 0, 'data': {'message_id': 456}})

        client = SparkOneBotClient(settings)
        await client.http.aclose()
        client.http = httpx.AsyncClient(transport=httpx.MockTransport(wire))
        try:
            assert await client.send_voice(message, path) == '456'
        finally:
            await client.close()

    asyncio.run(run())
