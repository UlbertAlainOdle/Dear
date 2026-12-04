import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../scripts/run-lab.sh', import.meta.url));

export async function testLab(adapter = 'pi-faux', fauxRate = 24, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'saya-next-it-'));
  let child;
  return {
    root,
    async start() {
      child = spawn('bash', [entry], {
        env: { ...process.env, ...overrides, SAYA_LAB_NODE: process.execPath, SAYA_LAB_DIR: join(root, 'lab'),
          SAYA_LAB_PORT: overrides.SAYA_LAB_PORT ?? '0', SAYA_LAB_ADAPTER: adapter, SAYA_LAB_FAUX_RATE: String(fauxRate) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return new Promise((resolve, reject) => {
        let diagnostics = '';
        const lines = createInterface({ input: child.stdout });
        const timeout = setTimeout(() => reject(new Error(`Lab did not start: ${diagnostics}`)), 15000);
        child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-3000); });
        child.once('error', error => { clearTimeout(timeout); reject(error); });
        child.once('exit', code => { clearTimeout(timeout); reject(new Error(`Lab exited ${code}: ${diagnostics}`)); });
        lines.on('line', line => {
          if (!line.startsWith('SAYA_READY ')) return;
          clearTimeout(timeout);
          resolve(line.slice('SAYA_READY '.length));
        });
      });
    },
    async stop(signal = 'SIGTERM') {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill(signal);
        await exited;
      }
    },
    async close() {
      await this.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export async function request(base, path, data) {
  const response = await fetch(base + path, {
    ...data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) },
    signal: AbortSignal.timeout(8000),
  });
  return { status: response.status, body: await response.json() };
}

export async function* events(base, id, after = -1, timeout = 8000) {
  const response = await fetch(`${base}/api/turns/${id}/events?after_sequence=${after}`, { signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`Event stream HTTP ${response.status}`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const message = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = message.split('\n').find(line => line.startsWith('data: '));
        if (data) yield JSON.parse(data.slice(6));
      }
    }
  } finally {
    await reader.cancel();
  }
}

export async function collect(base, id, after = -1) {
  const result = [];
  for await (const event of events(base, id, after)) result.push(event);
  return result;
}
