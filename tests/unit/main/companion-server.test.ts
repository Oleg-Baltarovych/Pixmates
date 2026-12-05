// M4-01 spike (ADR 018 §1, §3, §4): the loopback listener + `/mcp` route on a real `127.0.0.1:0` socket — a round trip
// with the official MCP client on both protocol eras, and the guard's Host / Origin / token / method rejections.
import { request } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMcpRoute } from '../../../src/main/companion/mcp-route.ts';
import { type LocalServer, startLocalServer } from '../../../src/main/companion/server.ts';

const TOKEN = 'test-token-not-a-secret';

let server: LocalServer;
let logs: string[];

beforeEach(async () => {
  logs = [];
  server = await startLocalServer({
    port: 0,
    token: TOKEN,
    routes: [{ path: '/mcp', method: 'POST', handle: createMcpRoute() }],
    log: (line) => logs.push(line),
  });
});

afterEach(async () => {
  await server.close();
});

const mcpUrl = (): URL => new URL(`http://127.0.0.1:${String(server.port)}/mcp`);

/** The official client over Streamable HTTP; records each response's content type. */
async function connect(mode: 'modern' | 'legacy'): Promise<{ client: Client; types: string[] }> {
  const types: string[] = [];
  const transport = new StreamableHTTPClientTransport(mcpUrl(), {
    requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      types.push(response.headers.get('content-type') ?? '');
      return response;
    },
  });
  const client = new Client(
    { name: 'pixmates-test', version: '0' },
    mode === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
  );
  await client.connect(transport);
  return { client, types };
}

/** A raw request, so `Host` and `Origin` can be set exactly. */
function raw(
  options: { method?: string; path?: string; headers?: Record<string, string> },
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: server.port,
        method: options.method ?? 'POST',
        path: options.path ?? '/mcp',
        headers: options.headers,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: text });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const INIT = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
});

const good = (): Record<string, string> => ({
  Host: `127.0.0.1:${String(server.port)}`,
  Authorization: `Bearer ${TOKEN}`,
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
});

describe('local server + /mcp (M4-01 spike)', () => {
  it('lists and calls a tool on the 2026-07-28 era with plain JSON responses', async () => {
    const { client, types } = await connect('modern');
    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['ping']);
    expect(await client.callTool({ name: 'ping', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'pong' }],
    });
    expect(types.length).toBeGreaterThan(0);
    expect(types.every((t) => t.startsWith('application/json'))).toBe(true);
    await client.close();
  });

  it('initializes, lists and calls a tool on a 2025 era through the SDK SSE fallback', async () => {
    const { client, types } = await connect('legacy');
    expect(client.getNegotiatedProtocolVersion()).toMatch(/^2025-/);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['ping']);
    expect(await client.callTool({ name: 'ping', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'pong' }],
    });
    // Requests (initialize, list, call) come back as a short SSE stream; the bridge streamed each through.
    expect(types.filter((t) => t.startsWith('text/event-stream')).length).toBeGreaterThanOrEqual(3);
    await client.close();
  });

  it('answers a raw 2025-06-18 initialize as one SSE event, then closes', async () => {
    const res = await raw({ headers: good() }, INIT);
    expect(res.status).toBe(200);
    expect(res.body).toMatch(/^event: message\ndata: \{.*"protocolVersion":"2025-06-18"/s);
  });

  it('serves the good request, so each rejection below is caused by the one header changed', async () => {
    expect((await raw({ headers: good() }, INIT)).status).toBe(200);
  });

  it.each([
    ['localhost', (port: string) => `localhost:${port}`],
    ['another port', () => '127.0.0.1:1'],
    ['no port', () => '127.0.0.1'],
    ['a rebinding name', (port: string) => `evil.example:${port}`],
  ])('rejects Host %s with an empty 403', async (_name, host) => {
    const res = await raw({ headers: { ...good(), Host: host(String(server.port)) } }, INIT);
    expect(res).toEqual({ status: 403, body: '' });
  });

  it.each(['http://127.0.0.1', 'null', 'https://evil.example', ''])(
    'rejects any Origin header (%j) with an empty 403',
    async (origin) => {
      const res = await raw({ headers: { ...good(), Origin: origin } }, INIT);
      expect(res).toEqual({ status: 403, body: '' });
    },
  );

  it.each([
    ['no Authorization', undefined],
    ['a wrong token', `Bearer ${TOKEN}x`],
    ['a token prefix', `Bearer ${TOKEN.slice(0, -1)}`],
    ['another scheme', `Basic ${TOKEN}`],
    ['an empty bearer', 'Bearer '],
  ])('rejects %s with an empty 401', async (_name, authorization) => {
    const headers = good();
    if (authorization === undefined) delete headers.Authorization;
    else headers.Authorization = authorization;
    expect(await raw({ headers }, INIT)).toEqual({ status: 401, body: '' });
  });

  it.each(['GET', 'DELETE', 'PUT'])('answers %s /mcp with an empty 405, even when unauthenticated', async (method) => {
    expect(await raw({ method, headers: { Host: `127.0.0.1:${String(server.port)}` } })).toEqual({
      status: 405,
      body: '',
    });
  });

  it('answers an unknown path with an empty 404', async () => {
    expect(await raw({ path: '/mcp/x', headers: good() }, INIT)).toEqual({ status: 404, body: '' });
  });

  it('logs route + status only: no token, header value or request path text', async () => {
    await raw({ path: '/secret-path', headers: { ...good(), Origin: 'https://evil.example' } }, INIT);
    await raw({ headers: { ...good(), Authorization: 'Bearer leaked-guess' } }, INIT);
    expect(logs).toEqual(['[companion] (other) 404', '[companion] /mcp 401']);
  });

  it('binds 127.0.0.1 only and stops accepting after close', async () => {
    expect(server.port).toBeGreaterThan(0);
    await expect(
      new Promise((resolve, reject) => {
        const req = request({ host: '::1', port: server.port, path: '/mcp', method: 'POST' }, resolve);
        req.on('error', reject);
        req.end();
      }),
    ).rejects.toThrow();
    const port = server.port;
    await server.close();
    await expect(raw({ headers: { ...good(), Host: `127.0.0.1:${String(port)}` } }, INIT)).rejects.toThrow();
    server = await startLocalServer({ port: 0, token: TOKEN, routes: [], log: () => undefined });
  });
});

// M4-01 review: the bridge and listener under failure — a throwing route, a body the route stops reading, a client that
// goes away mid-stream, and a rejected request whose body never ends.
describe('local server failure paths (M4-01 review)', () => {
  let custom: LocalServer | undefined;

  afterEach(async () => {
    await custom?.close();
    custom = undefined;
  });

  async function serve(handle: (request: Request) => Promise<Response>): Promise<number> {
    custom = await startLocalServer({
      port: 0,
      token: TOKEN,
      routes: [{ path: '/x', method: 'POST', handle }],
      log: (line) => logs.push(line),
    });
    return custom.port;
  }

  const headersFor = (port: number, auth = true): Record<string, string> => ({
    Host: `127.0.0.1:${String(port)}`,
    ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}),
    'Content-Type': 'application/json',
  });

  /**
   * A chunked POST whose body keeps coming (one chunk every 10 ms) until the socket closes: `status`
   * resolves with the response status or rejects on a reset; `closed` resolves when the connection is gone.
   */
  function endless(port: number, headers: Record<string, string>): { status: Promise<number>; closed: Promise<void> } {
    const req = request({ host: '127.0.0.1', port, path: '/x', method: 'POST', headers });
    req.write('{"a":"');
    const timer = setInterval(() => {
      if (!req.destroyed) req.write('x'.repeat(1024));
    }, 10);
    const status = new Promise<number>((resolve, reject) => {
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
    });
    const closed = new Promise<void>((resolve) => {
      req.on('socket', (socket) => {
        socket.on('close', () => {
          clearInterval(timer);
          resolve();
        });
      });
    });
    // Writes after the server ended the exchange may fail; only `status` reports that.
    status.catch(() => undefined);
    return { status, closed };
  }

  it('answers a route that throws synchronously with an empty 500 and keeps serving', async () => {
    let calls = 0;
    const port = await serve(() => {
      calls++;
      if (calls === 1) throw new Error('boom');
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const call = (): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = request(
          { host: '127.0.0.1', port, path: '/x', method: 'POST', headers: headersFor(port) },
          (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => (text += chunk));
            res.on('end', () => {
              resolve({ status: res.statusCode ?? 0, body: text });
            });
          },
        );
        req.on('error', reject);
        req.end('{}');
      });
    expect(await call()).toEqual({ status: 500, body: '' });
    expect(await call()).toEqual({ status: 204, body: '' });
    expect(logs).toContain('[companion] /x 500');
  });

  it('answers with a status, not a reset, when the route stops reading the body', async () => {
    const port = await serve(async (req) => {
      const reader = req.body?.getReader();
      await reader?.read();
      await reader?.cancel();
      // A beat after the cancel, so a socket torn down by it would be gone before the answer.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return new Response(null, { status: 413 });
    });
    const { status } = endless(port, headersFor(port));
    expect(await status).toBe(413);
  });

  it('answers an oversize MCP body with the SDK 413, not a reset', async () => {
    const port = server.port;
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: { pad: 'x'.repeat(5 * 1024 * 1024) },
    });
    const res = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: good() }, (r) => {
        r.resume();
        resolve(r.statusCode ?? 0);
      });
      req.on('error', reject);
      // Chunked (no Content-Length), so the SDK reads past its 4 MiB limit before it answers.
      req.end(body);
    });
    expect(res).toBe(413);
  });

  it('aborts the request signal and cancels the response body when the client goes away mid-stream', async () => {
    let signal: AbortSignal | undefined;
    let cancelled = false;
    const port = await serve((req) => {
      signal = req.signal;
      let timer: NodeJS.Timeout | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          timer = setInterval(() => {
            controller.enqueue(new TextEncoder().encode('data: tick\n\n'));
          }, 20);
        },
        cancel() {
          clearInterval(timer);
          cancelled = true;
        },
      });
      return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
    });
    await new Promise<void>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/x', method: 'POST', headers: headersFor(port) }, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => undefined);
      req.on('error', reject);
      req.end('{}');
    });
    await vi.waitFor(() => {
      expect(signal?.aborted).toBe(true);
      expect(cancelled).toBe(true);
    });
  });

  it('closes the connection of a rejected request whose chunked body never ends', async () => {
    let called = false;
    const port = await serve(() => {
      called = true;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const { status, closed } = endless(port, headersFor(port, false));
    let isClosed = false;
    void closed.then(() => (isClosed = true));
    expect(await status).toBe(401);
    // Kept alive, Node would drain the endless body for `requestTimeout` (300 s by default).
    await vi.waitFor(() => {
      expect(isClosed).toBe(true);
    }, 2_000);
    expect(called).toBe(false);
  });
});
