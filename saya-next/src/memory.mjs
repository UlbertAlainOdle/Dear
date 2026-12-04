import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { HttpError } from './store.mjs';

const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));

export function startMemoryBridge() {
  const child = spawn('bash', [`${scripts}python-lab.sh`, '-u', `${scripts}memory_bridge.py`], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const pending = new Map();
  let counter = 0;
  let closed = false;
  function disconnect() {
    if (closed) return;
    closed = true;
    for (const { reject } of pending.values()) reject(new HttpError(503, 'memory_unavailable'));
  }
  child.on('error', disconnect);
  child.on('exit', disconnect);
  child.stdin.on('error', disconnect);
  createInterface({ input: child.stdout }).on('line', raw => {
    try {
      const { id, error, result } = JSON.parse(raw);
      const waiter = pending.get(id);
      if (waiter) {
        if (error) waiter.reject(new HttpError(error.status, error.code));
        else waiter.resolve(result);
      }
    } catch {
      disconnect();
      child.kill();
    }
  });
  return {
    call(method, args = {}) {
      if (closed) return Promise.reject(new HttpError(503, 'memory_unavailable'));
      if (pending.size >= 32) return Promise.reject(new HttpError(503, 'memory_busy'));
      const id = ++counter;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          disconnect();
          child.kill();
        }, 15000);
        const finish = settle => value => {
          clearTimeout(timer);
          pending.delete(id);
          settle(value);
        };
        pending.set(id, { resolve: finish(resolve), reject: finish(reject) });
        child.stdin.write(`${JSON.stringify({ id, method, args })}\n`);
      });
    },
    close() {
      disconnect();
      child.stdin.end();
    },
  };
}
