// Loopback client helpers for the companion listener tests (M4-09): raw `node:http` requests (so `Host`, `Origin` and
// `Content-Length` can be set exactly), a request whose body keeps coming, and a raw TCP socket. M4-11: MCP tool deps that
// record what the tools did, and the official MCP client on either protocol era.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { request } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { DevSignal } from '../../../src/core/dev/signals.ts';
import { type HandoffSource, type McpToolDeps, NO_HANDOFFS } from '../../../src/main/companion/mcp-tools.ts';
import { createPendingQuotes, type PendingQuotes } from '../../../src/main/companion/pending-quotes.ts';
import type { TokenVia } from '../../../src/shared/claude-code.ts';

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

/** MCP tool deps that record the signals and log lines; the clock (rate) is read through `now`. */
export function mcpDeps({
  now = () => 0,
  handoffs = NO_HANDOFFS,
}: { readonly now?: () => number; readonly handoffs?: HandoffSource } = {}): McpToolDeps & {
  readonly signals: DevSignal[];
  /** Which credential authenticated each signal's call (in the same order as `signals`). */
  readonly vias: TokenVia[];
  readonly quotes: PendingQuotes;
  readonly logs: string[];
} {
  const signals: DevSignal[] = [];
  const vias: TokenVia[] = [];
  const logs: string[] = [];
  return {
    log: (line) => logs.push(line),
    logs,
    now,
    wallNow: () => 0,
    signal: (signal, via) => {
      signals.push(signal);
      vias.push(via);
    },
    quotes: createPendingQuotes(),
    handoffs,
    signals,
    vias,
  };
}

export type McpEra = 'modern' | 'legacy';

/** The protocol version the `modern` era pins (and a raw request names in `MCP-Protocol-Version`). */
export const MODERN_ERA = '2026-07-28';

/**
 * The official client connected to `/mcp` on `port`: `modern` pins 2026-07-28 (plain JSON answers), `legacy` lets it
 * negotiate a 2025 era (the SDK's SSE fallback). `types` collects each answer's content type.
 */
export async function connectMcp(
  port: number,
  era: McpEra,
  token = TEST_TOKEN,
): Promise<{ client: Client; types: string[] }> {
  const types: string[] = [];
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${String(port)}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      types.push(response.headers.get('content-type') ?? '');
      return response;
    },
  });
  const client = new Client(
    { name: 'pixmates-test', version: '0' },
    era === 'modern' ? { versionNegotiation: { mode: { pin: MODERN_ERA } } } : {},
  );
  await client.connect(transport);
  return { client, types };
}
