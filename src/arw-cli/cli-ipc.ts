import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';

const MAX_FRAME = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT = 120_000;
export interface CliIpcConnection { version: 2; socketPath: string; token: string; timeoutMs?: number }

export async function readCliIpcConnection(path: string): Promise<CliIpcConnection> {
  const c = JSON.parse(await readFile(path, 'utf8'));
  if (c?.version !== 2 || typeof c.socketPath !== 'string' || c.socketPath.includes('\0') ||
      typeof c.token !== 'string' || !c.token ||
      (process.platform === 'win32' ? !/^\\\\\.\\pipe\\[^\\/]+$/i.test(c.socketPath) : !posix.isAbsolute(c.socketPath))) {
    throw new Error('Unsupported CLI IPC connection file');
  }
  if (c.timeoutMs !== undefined && (!Number.isSafeInteger(c.timeoutMs) || c.timeoutMs < 0 || c.timeoutMs > 2147483647)) {
    throw new Error('Invalid CLI IPC timeoutMs');
  }
  return {version: 2, socketPath: c.socketPath, token: c.token, timeoutMs: c.timeoutMs};
}

export async function cliIpcRequest<T>(config: CliIpcConnection, action: string, payload: unknown): Promise<T> {
  const id = randomUUID();
  const body = Buffer.from(JSON.stringify({id, token: config.token, action, payload}));
  if (body.length > MAX_FRAME) throw new Error('CLI IPC request too large');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);

  return new Promise((resolve, reject) => {
    const socket = connect(config.socketPath);
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT;
    const prefix = Buffer.alloc(4);
    const chunks: Buffer[] = [];
    let prefixBytes = 0, remaining = 0, settled = false;
    const finish = (error: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(new Error(error.message.replaceAll(config.token, '<hidden>')));
      else resolve(value as T);
    };
    // A positive timeout covers the entire request, not just time between chunks.
    const timer = timeoutMs > 0 ? setTimeout(() => finish(new Error('CLI IPC request timed out')), timeoutMs) : undefined;
    socket.once('connect', () => socket.write(Buffer.concat([header, body])));
    socket.on('data', (chunk: Buffer) => {
      try {
        if (prefixBytes < 4) {
          const copied = chunk.copy(prefix, prefixBytes, 0, Math.min(chunk.length, 4 - prefixBytes));
          prefixBytes += copied;
          if (prefixBytes < 4) return;
          remaining = prefix.readUInt32BE();
          if (!remaining || remaining > MAX_FRAME) throw new Error('Invalid CLI IPC response frame size');
          chunk = chunk.subarray(copied);
        }
        if (chunk.length > remaining) throw new Error('Unexpected data after CLI IPC response frame');
        if (chunk.length) chunks.push(chunk);
        remaining -= chunk.length;
        if (remaining) return;
        let response;
        try { response = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { throw new Error('Invalid CLI IPC response JSON'); }
        if (!response || (response.id !== id && !(response.id === '' && response.ok === false))) {
          throw new Error('CLI IPC response ID mismatch');
        }
        if (response.ok !== true) throw new Error(typeof response.error?.message === 'string' ? response.error.message : 'CLI IPC request failed');
        finish(null, response.result);
      } catch (error) { finish(error as Error); }
    });
    socket.once('error', finish);
    socket.once('close', () => finish(new Error('CLI IPC closed without a complete response')));
  });
}
