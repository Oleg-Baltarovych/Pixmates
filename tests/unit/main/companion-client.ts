// Loopback client helpers for the companion listener tests (M4-09): raw `node:http` requests (so `Host`, `Origin` and
// `Content-Length` can be set exactly), a request whose body keeps coming, and a raw TCP socket.
import { request } from 'node:http';
import { connect, type Socket } from 'node:net';

export const TEST_TOKEN = 'a'.repeat(43);

/** Either the response (status + body text) or `closed`: the connection ended without one. */
export type Outcome = { readonly status: number; readonly body: string } | { readonly closed: true };

export interface RawOptions {
  readonly port: number;
  readonly method?: string;
  readonly path?: string;
  readonly headers?: Record<string, string>;
}

/** One request; `body` is sent whole (chunked unless `Content-Length` is set in `headers`). */
export function raw(
  { port, method = 'POST', path = '/mcp', headers }: RawOptions,
  body?: string | Buffer,
): Promise<Outcome> {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: text });
      });
      res.on('error', () => {
        resolve({ closed: true });
      });
    });
    req.on('error', () => {
      resolve({ closed: true });
    });
    req.end(body);
  });
}

/** The headers of a request that passes every guard rung of a listener on `port`. */
export const goodHeaders = (port: number, token = TEST_TOKEN): Record<string, string> => ({
  Host: `127.0.0.1:${String(port)}`,
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
});

/**
 * A POST whose body keeps coming (`chunk` bytes every 5 ms) until the socket closes: `outcome` resolves with the
 * response or `closed` (a reset, or the socket gone without a response).
 */
export function endless(
  { port, path = '/mcp', headers }: RawOptions,
  chunk = 16 * 1024,
): { outcome: Promise<Outcome>; closed: Promise<void> } {
  const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers, agent: false });
  const timer = setInterval(() => {
    if (!req.destroyed) req.write('x'.repeat(chunk));
  }, 5);
  const outcome = new Promise<Outcome>((resolve) => {
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, body: '' });
    });
    req.on('error', () => {
      resolve({ closed: true });
    });
  });
  const closed = new Promise<void>((resolve) => {
    req.on('socket', (socket) => {
      socket.on('close', () => {
        clearInterval(timer);
        resolve();
      });
    });
  });
  return { outcome, closed };
}

/** A raw TCP socket to the listener: what it received, and a promise of its close. */
export async function tcp(port: number): Promise<{ socket: Socket; received: () => string; closed: Promise<void> }> {
  const socket = connect({ host: '127.0.0.1', port });
  let text = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => (text += chunk));
  socket.on('error', () => undefined);
  const closed = new Promise<void>((resolve) =>
    socket.once('close', () => {
      resolve();
    }),
  );
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  return { socket, received: () => text, closed };
}

/** Whether `promise` settles within `ms`. */
export async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, ms);
  });
  const result = await Promise.race([promise.then(() => true as const), timeout]);
  clearTimeout(timer);
  return result;
}
