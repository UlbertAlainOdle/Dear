"""Mount the Spark voice pilot on the isolated original web service."""
import anyio
import httpx
from fastapi import HTTPException, Request, Response
from fastapi.responses import FileResponse, StreamingResponse

VOICE_WORKER = 'http://127.0.0.1:18103'


def mount_voice(app, web, benchmark=False):
    @app.get('/voice.js')
    @app.get('/voice-capture.js')
    @app.get('/voice-legacy.js')
    async def script(request: Request):
        return FileResponse(web / request.url.path[1:], media_type='text/javascript', headers={'Cache-Control': 'no-store'})

    @app.get('/api/voice/status')
    @app.get('/api/voice/profile')
    @app.post('/api/voice/asr')
    @app.post('/api/voice/stream')
    async def relay(request: Request):
        app.state.web_window.require(request.headers.get('X-Saya-Web-Window', ''))
        action = request.url.path.rsplit('/', 1)[1]
        status = action in {'status', 'profile'}
        stream = action == 'stream'
        kind = 'audio/wav' if action == 'asr' else 'application/json'
        limit = 2_000_000 if action == 'asr' else 6000
        data = bytearray()
        if not status:
            if request.headers.get('content-type', '').split(';', 1)[0].strip() != kind:
                raise HTTPException(415, 'invalid_voice_format')
            async for chunk in request.stream():
                if len(data) + len(chunk) > limit:
                    raise HTTPException(413, 'voice_input_too_large')
                data.extend(chunk)
        origin = f'http://127.0.0.1:{18106 if benchmark else 18104}' if action in {'profile', 'stream'} else VOICE_WORKER
        url = origin + ('/health' if status else '/' + action)
        if stream:
            return await relay_pcm(url, bytes(data))
        try:
            async with httpx.AsyncClient(trust_env=False) as client:
                result = await client.request(
                    request.method, url,
                    content=bytes(data) if not status else None,
                    headers={'Content-Type': kind} if not status else None,
                    timeout=1.5 if status else 30,
                )
        except httpx.HTTPError as error:
            raise HTTPException(503, 'voice_unavailable') from error
        return Response(result.content, status_code=result.status_code,
                        media_type='application/json',
                        headers={'Cache-Control': 'no-store'})


async def relay_pcm(url, data):
    client = httpx.AsyncClient(trust_env=False, timeout=httpx.Timeout(45, connect=2))
    try:
        request = client.build_request('POST', url, content=data, headers={'Content-Type': 'application/json'})
        result = await client.send(request, stream=True)
        if not result.is_success:
            await result.aclose()
            raise HTTPException(result.status_code, 'voice_unavailable')
    except BaseException as error:
        with anyio.CancelScope(shield=True):
            await client.aclose()
        if isinstance(error, httpx.HTTPError):
            raise HTTPException(503, 'voice_unavailable') from error
        raise

    async def chunks():
        try:
            async for chunk in result.aiter_bytes():
                yield chunk
        finally:
            with anyio.CancelScope(shield=True):
                await result.aclose()
                await client.aclose()

    headers = {name: result.headers[name] for name in ('X-Audio-Sample-Rate', 'X-Audio-Channels',
               'X-Audio-Format', 'X-Audio-Playback-Rate') if name in result.headers}
    return StreamingResponse(chunks(), media_type='audio/pcm', headers={
        **headers, 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
    })
