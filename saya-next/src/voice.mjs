import { HttpError } from './store.mjs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const worker = 'http://127.0.0.1:18103';
const maxAudio = 2_000_000;

export async function relayVoice(req, res, operation, { benchmark = false, fetcher = fetch } = {}) {
  const asr = operation === 'asr';
  const stream = operation === 'stream';
  const profile = operation === 'profile';
  const status = operation === 'status' || profile;
  const contentType = asr ? 'audio/wav' : 'application/json';
  const limit = asr ? maxAudio : 6000;
  let data;
  if (!status) {
    if (req.headers['content-type']?.split(';')[0].trim() !== contentType) throw new HttpError(415, 'invalid_voice_format');
    if (Number(req.headers['content-length']) > limit) throw new HttpError(413, 'voice_input_too_large');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > limit) throw new HttpError(413, 'voice_input_too_large');
      chunks.push(chunk);
    }
    data = Buffer.concat(chunks);
  }
  const abort = new AbortController();
  const onClose = () => abort.abort();
  res.once('close', onClose);
  try {
    const origin = stream || profile ? `http://127.0.0.1:${benchmark ? 18106 : 18104}` : worker;
    const response = await fetcher(origin + (status ? '/health' : '/' + operation), {
      ...(data && { method: 'POST', headers: { 'Content-Type': contentType }, body: data }),
      redirect: 'error',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(status ? 2000 : stream ? 180_000 : 30_000)]),
    });
    if (stream && response.ok && response.body) {
      const headers = { 'Content-Type': 'audio/pcm', 'X-Accel-Buffering': 'no' };
      for (const name of ['X-Audio-Sample-Rate', 'X-Audio-Channels', 'X-Audio-Format', 'X-Audio-Playback-Rate']) {
        if (response.headers.has(name)) headers[name] = response.headers.get(name);
      }
      res.writeHead(200, headers);
      await pipeline(Readable.fromWeb(response.body), res);
      return;
    }
    const payload = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length });
    res.end(payload);
  } catch {
    if (!abort.signal.aborted && !res.headersSent) throw new HttpError(503, 'voice_unavailable');
  } finally {
    res.removeListener('close', onClose);
  }
}
