// The dev companion's loopback listener on real `127.0.0.1:0` sockets (ADR 018 §1, §3, §4; plan M4 criterion 1).
// M4-01: the `/mcp` round trip with the official MCP client on both protocol eras (the tools themselves: M4-11,
// `companion-mcp-tools.test.ts`). M4-09: every guard rung and their
// order, `415` variants, per-route body caps (hook drain → 204 + the event without fields, MCP 413, beyond the drain
// cap → closed), rates (hook 204 + dropped, MCP 429), the server limits (timeouts, `maxConnections`), the token read
// per request, and logs that carry route + status only.
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOOK_BODY_MAX,
  HOOK_ACTIVITY_RATE,
  HOOK_DRAIN_MAX,
  HOOK_LIFECYCLE_RATE,
  LOCAL_SERVER,
  LOCAL_SERVER_LOG_GAP_MS,
  type LocalServerLimits,
  MCP_BODY_MAX,
  MCP_RATE,
} from '../../../src/content/dev.ts';
import type { AcceptedToken, RateBucket } from '../../../src/main/companion/guard.ts';
import { createHookRoutes } from '../../../src/main/companion/hooks-route.ts';
import { sendWebResponse } from '../../../src/main/companion/bridge.ts';
import { mcpRoute } from '../../../src/main/companion/mcp-route.ts';
import { MCP_TOOL_NAMES } from '../../../src/main/companion/mcp-tools.ts';
import {
  type HookBody,
  type LocalServer,
  readBody,
  type Route,
  startLocalServer,
  type WebRoute,
} from '../../../src/main/companion/server.ts';
import type { TokenVia } from '../../../src/shared/claude-code.ts';
import { bareHook, HOOK_EVENT_NAMES, HOOK_EVENTS, type HookFields } from '../../../src/shared/hooks.ts';
import {
  connectMcp,
  endless,
  goodHeaders,
  mcpDeps,
  type Outcome,
  raw,
  settlesWithin,
  tcp,
  TEST_TOKEN,
} from './companion-client.ts';

/** The listener's accepted tokens when only the stored (manual) token is in use. */
const MANUAL_ONLY = (): readonly AcceptedToken[] => [{ token: TEST_TOKEN, via: 'manual' }];
const PLUGIN_TOKEN = 'P'.repeat(43);
/** Both credentials (ADR 021 §2): the stored token and the per-start plugin token. */
const BOTH = (): readonly AcceptedToken[] => [
  { token: TEST_TOKEN, via: 'manual' },
  { token: PLUGIN_TOKEN, via: 'plugin' },
];

let servers: LocalServer[] = [];
let logs: string[];
let produced: HookFields[];
/** The rate clock: frozen unless a test moves it, so a bucket never refills mid-test. */
let clock: number;

beforeEach(() => {
  logs = [];
  produced = [];
  clock = 0;
});

afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});

/** `token` = one accepted token (`via: manual`; null = none); `tokens` = the whole list (wins over `token`). */
async function serve({
  routes,
  token = () => TEST_TOKEN,
  tokens,
  limits = LOCAL_SERVER,
}: {
  readonly routes: readonly Route[];
  readonly token?: () => string | null;
  readonly tokens?: () => readonly AcceptedToken[];
  readonly limits?: LocalServerLimits;
}): Promise<number> {
  const server = await startLocalServer({
    port: 0,
    tokens:
      tokens ??
      (() => {
        const t = token();
        return t === null ? [] : [{ token: t, via: 'manual' }];
      }),
    routes: () => routes,
    limits,
    now: () => clock,
    log: (line) => logs.push(line),
  });
  servers.push(server);
  return server.port;
}

const hookRoutes = (): readonly Route[] => createHookRoutes((fields) => produced.push(fields));
/** Every route the companion serves: the 9 hooks + `/mcp`. */
const allRoutes = (): readonly Route[] => [...hookRoutes(), mcpRoute(mcpDeps())];

/** A hook payload as Claude Code sends it (extra fields included: they are dropped unread). */
const hookBody = (event: (typeof HOOK_EVENTS)[number], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    hook_event_name: HOOK_EVENT_NAMES[event],
    session_id: 'session-1',
    cwd: 'C:\\secret-cwd',
    transcript_path: 'C:\\secret-transcript.jsonl',
    ...extra,
  });

const INIT = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
});

const EMPTY_204: Outcome = { status: 204, body: '' };

/** A web route answering 204, with a bucket that counts the requests that reached the rate rung. */
function probeRoute(pass = true, bodyMax = MCP_BODY_MAX): { route: WebRoute; takes: () => number; bodies: string[] } {
  let takes = 0;
  const bodies: string[] = [];
  const rate: RateBucket = {
    take: () => {
      takes++;
      return pass;
    },
  };
  const route: WebRoute = {
    kind: 'web',
    path: '/x',
    method: 'POST',
    bodyMax,
    rate,
    handle: async (request) => {
      bodies.push(await request.text());
      return new Response(null, { status: 204 });
    },
  };
  return { route, takes: () => takes, bodies };
}

describe('/mcp round trip (M4-01)', () => {
  let port: number;
  beforeEach(async () => {
    port = await serve({ routes: [mcpRoute(mcpDeps())] });
  });

  it('lists and calls a tool on the 2026-07-28 era with plain JSON responses', async () => {
    const { client, types } = await connectMcp(port, 'modern');
    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...MCP_TOOL_NAMES]);
    expect(await client.callTool({ name: 'get_handoff', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: JSON.stringify({ none: true }) }],
    });
    expect(types.length).toBeGreaterThan(0);
    expect(types.every((t) => t.startsWith('application/json'))).toBe(true);
    await client.close();
  });

  it('initializes, lists and calls a tool on a 2025 era through the SDK SSE fallback', async () => {
    const { client, types } = await connectMcp(port, 'legacy');
    expect(client.getNegotiatedProtocolVersion()).toMatch(/^2025-/);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...MCP_TOOL_NAMES]);
    expect(await client.callTool({ name: 'get_handoff', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: JSON.stringify({ none: true }) }],
    });
    expect(types.filter((t) => t.startsWith('text/event-stream')).length).toBeGreaterThanOrEqual(3);
    await client.close();
  });

  it('answers a raw 2025-06-18 initialize as one SSE event', async () => {
    const res = await raw({ port, headers: goodHeaders(port) }, INIT);
    expect(res).toMatchObject({ status: 200 });
    expect('body' in res && res.body).toMatch(/^event: message\ndata: \{.*"protocolVersion":"2025-06-18"/s);
  });
});

describe('guard rungs, each alone (criterion 1)', () => {
  let port: number;
  beforeEach(async () => {
    port = await serve({ routes: allRoutes() });
  });
  const stop = (headers: Record<string, string>): Promise<Outcome> =>
    raw({ port, path: '/hook/stop', headers }, hookBody('stop'));

  it('serves the good request, so each rejection below is caused by the one header changed', async () => {
    expect(await stop(goodHeaders(port))).toEqual(EMPTY_204);
    expect(produced).toEqual([{ event: 'stop', session: 'session-1' }]);
  });

  it.each([
    ['localhost', (p: string) => `localhost:${p}`],
    ['another port', () => '127.0.0.1:1'],
    ['no port', () => '127.0.0.1'],
    ['a rebinding name', (p: string) => `evil.example:${p}`],
  ])('rejects Host %s with an empty 403', async (_name, host) => {
    expect(await stop({ ...goodHeaders(port), Host: host(String(port)) })).toEqual({ status: 403, body: '' });
  });

  it.each(['http://127.0.0.1', 'null', 'https://evil.example', ''])(
    'rejects any Origin header (%j) with an empty 403',
    async (origin) => {
      expect(await stop({ ...goodHeaders(port), Origin: origin })).toEqual({ status: 403, body: '' });
    },
  );

  it.each([
    ['no Authorization', undefined],
    ['a wrong token', `Bearer ${TEST_TOKEN}x`],
    ['a token prefix', `Bearer ${TEST_TOKEN.slice(0, -1)}`],
    ['another scheme', `Basic ${TEST_TOKEN}`],
    ['an empty bearer', 'Bearer '],
  ])('rejects %s with an empty 401', async (_name, authorization) => {
    const headers = goodHeaders(port);
    if (authorization === undefined) delete headers.Authorization;
    else headers.Authorization = authorization;
    expect(await stop(headers)).toEqual({ status: 401, body: '' });
  });

  it.each([
    ['no Content-Type', undefined],
    ['text/plain', 'text/plain'],
    ['a JSON suffix type', 'application/json-patch+json'],
    ['a longer essence', 'application/jsonx'],
    ['form data', 'application/x-www-form-urlencoded'],
    ['an empty value', ''],
  ])('rejects %s with an empty 415, on hooks and on /mcp', async (_name, contentType) => {
    const headers = goodHeaders(port);
    if (contentType === undefined) delete headers['Content-Type'];
    else headers['Content-Type'] = contentType;
    expect(await stop(headers)).toEqual({ status: 415, body: '' });
    expect(await raw({ port, headers }, INIT)).toEqual({ status: 415, body: '' });
    expect(produced).toEqual([]);
  });

  it.each(['application/json; charset=utf-8', 'Application/JSON', 'application/json ; charset=UTF-8'])(
    'accepts Content-Type %j',
    async (contentType) => {
      expect(await stop({ ...goodHeaders(port), 'Content-Type': contentType })).toEqual(EMPTY_204);
      expect(produced).toHaveLength(1);
    },
  );

  it.each(['GET', 'DELETE', 'PUT'])('answers %s with an empty 405, even unauthenticated', async (method) => {
    const host = { Host: `127.0.0.1:${String(port)}` };
    expect(await raw({ port, method, headers: host })).toEqual({ status: 405, body: '' });
    expect(await raw({ port, method, path: '/hook/stop', headers: host })).toEqual({ status: 405, body: '' });
  });

  it.each(['/mcp/x', '/hook/', '/hook/pre-tool-use', '/hook/stop/', '/'])(
    'answers the unknown path %s with an empty 404',
    async (path) => {
      expect(await raw({ port, path, headers: goodHeaders(port) }, '{}')).toEqual({ status: 404, body: '' });
    },
  );

  it('answers a route of a disabled feature with 404 (the route list is read per request)', async () => {
    let routes: readonly Route[] = [mcpRoute(mcpDeps())];
    const server = await startLocalServer({
      port: 0,
      tokens: MANUAL_ONLY,
      routes: () => routes,
      limits: LOCAL_SERVER,
      now: () => clock,
      log: () => undefined,
    });
    servers.push(server);
    const p = server.port;
    expect(await raw({ port: p, path: '/hook/stop', headers: goodHeaders(p) }, hookBody('stop'))).toEqual({
      status: 404,
      body: '',
    });
    routes = hookRoutes();
    expect(await raw({ port: p, path: '/hook/stop', headers: goodHeaders(p) }, hookBody('stop'))).toEqual(EMPTY_204);
    expect(await raw({ port: p, headers: goodHeaders(p) }, INIT)).toEqual({ status: 404, body: '' });
  });
});

describe('guard order (ADR 018 §4): the first failing rung decides, and no rung after it runs', () => {
  it.each([
    ['unknown path over a bad method', 404, { path: '/nope', method: 'GET' }],
    ['method over a bad Host', 405, { method: 'GET', host: 'evil:1' }],
    ['Host over an Origin', 403, { host: 'evil:1', origin: 'https://evil.example' }],
    ['Origin over a bad token', 403, { origin: 'https://evil.example', auth: 'Bearer nope' }],
    ['token over a bad Content-Type', 401, { auth: 'Bearer nope', type: 'text/plain' }],
    ['Content-Type over an oversize body', 415, { type: 'text/plain', length: MCP_BODY_MAX + 1 }],
    ['body cap over the rate', 413, { length: MCP_BODY_MAX + 1, rate: false }],
    ['rate last', 429, { rate: false }],
  ] as const)('%s → %i', async (_name, status, change) => {
    const c: {
      path?: string;
      method?: string;
      host?: string;
      origin?: string;
      auth?: string;
      type?: string;
      length?: number;
      rate?: boolean;
    } = change;
    const probe = probeRoute(c.rate ?? true);
    const port = await serve({ routes: [probe.route] });
    const headers = goodHeaders(port);
    if (c.host !== undefined) headers.Host = c.host;
    if (c.origin !== undefined) headers.Origin = c.origin;
    if (c.auth !== undefined) headers.Authorization = c.auth;
    if (c.type !== undefined) headers['Content-Type'] = c.type;
    // A declared length with only the first bytes sent: a rejection never waits for the rest.
    if (c.length !== undefined) headers['Content-Length'] = String(c.length);
    const res = await raw({ port, method: c.method ?? 'POST', path: c.path ?? '/x', headers });
    expect(res).toEqual({ status, body: '' });
    // The rate rung is reached (and spent) only when every rung before it passed.
    expect(probe.takes()).toBe(status === 429 ? 1 : 0);
    expect(probe.bodies).toEqual([]);
  });

  it('a rejected request never spends the rate: a full bucket still serves after a flood of bad tokens', async () => {
    const route = mcpRoute(mcpDeps());
    const port = await serve({ routes: [route] });
    const bad = { ...goodHeaders(port), Authorization: 'Bearer nope' };
    for (let i = 0; i < MCP_RATE.burst * 2; i++)
      expect(await raw({ port, headers: bad }, INIT)).toMatchObject({ status: 401 });
    for (let i = 0; i < MCP_RATE.burst; i++)
      expect(await raw({ port, headers: goodHeaders(port) }, INIT)).toMatchObject({ status: 200 });
  });
});

describe('hooks (criterion 1)', () => {
  let port: number;
  beforeEach(async () => {
    port = await serve({ routes: hookRoutes() });
  });
  const post = (path: string, body: string | Buffer, headers: Record<string, string> = {}): Promise<Outcome> =>
    raw({ port, path, headers: { ...goodHeaders(port), ...headers } }, body);

  it('answers each of the 9 event paths with an empty 204 and produces the kept fields only', async () => {
    for (const event of HOOK_EVENTS) {
      expect(await post(`/hook/${event}`, hookBody(event, { tool_name: 'Bash', agent_type: 'Explore' }))).toEqual(
        EMPTY_204,
      );
    }
    expect(produced.map((f) => f.event)).toEqual([...HOOK_EVENTS]);
    expect(produced.every((f) => f.session === 'session-1')).toBe(true);
    expect(JSON.stringify(produced)).not.toMatch(/secret/);
  });

  it('answers 204 and produces nothing when hook_event_name names another event', async () => {
    expect(await post('/hook/stop', hookBody('session-start'))).toEqual(EMPTY_204);
    expect(produced).toEqual([]);
  });

  it.each([
    ['not JSON', '{"hook_event_name":'],
    ['not UTF-8', Buffer.from([0x7b, 0xff, 0x7d])],
    ['an array', '[]'],
    ['no session', JSON.stringify({ hook_event_name: 'Stop' })],
  ])('answers 204 and produces nothing for a body that is %s', async (_name, body) => {
    expect(await post('/hook/stop', body)).toEqual(EMPTY_204);
    expect(produced).toEqual([]);
  });

  it('drains a declared oversize body, answers 204 and produces the event without fields', async () => {
    const body = hookBody('permission-request', { tool_name: 'Bash', tool_input: 'x'.repeat(HOOK_BODY_MAX) });
    expect(Buffer.byteLength(body)).toBeGreaterThan(HOOK_BODY_MAX);
    expect(await post('/hook/permission-request', body, { 'Content-Length': String(Buffer.byteLength(body)) })).toEqual(
      EMPTY_204,
    );
    expect(produced).toEqual([bareHook('permission-request')]);
  });

  it('drains a chunked oversize body the same way', async () => {
    const body = hookBody('stop-failure', { error: 'rate_limit', padding: 'y'.repeat(HOOK_BODY_MAX * 2) });
    expect(await post('/hook/stop-failure', body)).toEqual(EMPTY_204);
    expect(produced).toEqual([bareHook('stop-failure')]);
  });

  it('serves a body of exactly HOOK_BODY_MAX bytes with its fields', async () => {
    const base = hookBody('notification', { notification_type: 'idle_prompt', pad: '' });
    const body = base.replace('"pad":""', `"pad":"${'z'.repeat(HOOK_BODY_MAX - Buffer.byteLength(base))}"`);
    expect(Buffer.byteLength(body)).toBe(HOOK_BODY_MAX);
    expect(await post('/hook/notification', body)).toEqual(EMPTY_204);
    expect(produced).toEqual([{ event: 'notification', session: 'session-1', notificationType: 'idle_prompt' }]);
  });

  it('closes the connection unanswered when the declared length is over HOOK_DRAIN_MAX', async () => {
    const res = await raw({
      port,
      path: '/hook/stop',
      headers: { ...goodHeaders(port), 'Content-Length': String(HOOK_DRAIN_MAX + 1) },
    });
    expect(res).toEqual({ closed: true });
    expect(produced).toEqual([]);
    expect(logs).toEqual(['[companion] /hook/stop closed']);
  });

  it('closes the connection unanswered when a chunked body passes HOOK_DRAIN_MAX', async () => {
    const { outcome, closed } = endless({ port, path: '/hook/stop', headers: goodHeaders(port) }, 256 * 1024);
    expect(await outcome).toEqual({ closed: true });
    await closed;
    expect(produced).toEqual([]);
  });

  it('over HOOK_LIFECYCLE_RATE answers 204 and drops the event (Claude Code sees no error)', async () => {
    const results: Outcome[] = [];
    for (let i = 0; i <= HOOK_LIFECYCLE_RATE.burst; i++) results.push(await post('/hook/stop', hookBody('stop')));
    expect(results.every((r) => 'status' in r && r.status === 204 && r.body === '')).toBe(true);
    expect(produced).toHaveLength(HOOK_LIFECYCLE_RATE.burst);
    // The lifecycle paths share one bucket.
    expect(await post('/hook/session-end', hookBody('session-end'))).toEqual(EMPTY_204);
    expect(produced).toHaveLength(HOOK_LIFECYCLE_RATE.burst);
    expect(logs).toEqual(['[companion] /hook/stop 204 dropped', '[companion] /hook/session-end 204 dropped']);
    // One average gap later, one more passes.
    clock += 60_000 / HOOK_LIFECYCLE_RATE.perMin;
    expect(await post('/hook/stop', hookBody('stop'))).toEqual(EMPTY_204);
    expect(produced).toHaveLength(HOOK_LIFECYCLE_RATE.burst + 1);
  });

  // M4-09 security review m4: a subagent storm spends its own bucket, so the turn's Stop still arrives.
  it('a flood of subagent / tool-failure hooks never drops a following lifecycle event', async () => {
    const chatty = ['subagent-start', 'subagent-stop', 'post-tool-use-failure'] as const;
    for (let i = 0; i < HOOK_ACTIVITY_RATE.burst * 2; i++) {
      const event = chatty[i % chatty.length] ?? 'subagent-start';
      expect(await post(`/hook/${event}`, hookBody(event))).toEqual(EMPTY_204);
    }
    expect(produced).toHaveLength(HOOK_ACTIVITY_RATE.burst);
    for (const event of [
      'stop',
      'stop-failure',
      'session-start',
      'session-end',
      'permission-request',
      'notification',
    ] as const)
      expect(await post(`/hook/${event}`, hookBody(event))).toEqual(EMPTY_204);
    expect(produced.slice(HOOK_ACTIVITY_RATE.burst).map((f) => f.event)).toEqual([
      'stop',
      'stop-failure',
      'session-start',
      'session-end',
      'permission-request',
      'notification',
    ]);
  });

  it('answers 500 (empty) when the sink throws, and keeps serving', async () => {
    let calls = 0;
    const p = await serve({
      routes: createHookRoutes(() => {
        calls++;
        if (calls === 1) throw new Error('sink bug');
      }),
    });
    const send = (): Promise<Outcome> =>
      raw({ port: p, path: '/hook/stop', headers: goodHeaders(p) }, hookBody('stop'));
    expect(await send()).toEqual({ status: 500, body: '' });
    expect(await send()).toEqual(EMPTY_204);
  });
});

describe('/mcp body cap and rate (criterion 1, 4)', () => {
  it('answers a declared body over MCP_BODY_MAX with 413 before the SDK reads it', async () => {
    const probe = probeRoute();
    const port = await serve({ routes: [probe.route] });
    const res = await raw({
      port,
      path: '/x',
      headers: { ...goodHeaders(port), 'Content-Length': String(MCP_BODY_MAX + 1) },
    });
    expect(res).toEqual({ status: 413, body: '' });
    expect(probe.bodies).toEqual([]);
  });

  it('answers a chunked body that passes MCP_BODY_MAX with 413 and closes the connection', async () => {
    const probe = probeRoute();
    const port = await serve({ routes: [probe.route] });
    const { outcome, closed } = endless({ port, path: '/x', headers: goodHeaders(port) }, 1024);
    // The client sees the 413, or a reset: `reject()` destroys the socket once the answer is flushed, and a chunk the
    // client wrote between the server's last read and that destroy is unread, so Windows resets the connection and
    // may discard the 413 before the client parsed it (the same race as the 401 below; reproduced 50 of 50 with a
    // chunk sent on the 413 log line). The server's log line pins the 413; the declared-length test above proves it
    // on the wire.
    expect([{ status: 413, body: '' }, { closed: true }]).toContainEqual(await outcome);
    expect(await settlesWithin(closed, 2_000)).toBe(true);
    expect(probe.bodies).toEqual([]);
    expect(logs).toEqual(['[companion] /x 413']);
  });

  it('hands a body of exactly MCP_BODY_MAX bytes to the route intact', async () => {
    const probe = probeRoute();
    const port = await serve({ routes: [probe.route] });
    const body = `"${'q'.repeat(MCP_BODY_MAX - 2)}"`;
    expect(await raw({ port, path: '/x', headers: goodHeaders(port) }, body)).toEqual(EMPTY_204);
    expect(probe.bodies).toEqual([body]);
  });

  it('answers over MCP_RATE with an empty 429; the bucket refills with time', async () => {
    const port = await serve({ routes: [mcpRoute(mcpDeps())] });
    for (let i = 0; i < MCP_RATE.burst; i++) {
      expect(await raw({ port, headers: goodHeaders(port) }, INIT)).toMatchObject({ status: 200 });
    }
    expect(await raw({ port, headers: goodHeaders(port) }, INIT)).toEqual({ status: 429, body: '' });
    expect(logs).toEqual(['[companion] /mcp 429']);
    clock += 60_000 / MCP_RATE.perMin;
    expect(await raw({ port, headers: goodHeaders(port) }, INIT)).toMatchObject({ status: 200 });
  });
});

describe('token read per request', () => {
  it('a rotated token applies from the next request without a restart; null refuses all', async () => {
    let token: string | null = TEST_TOKEN;
    const port = await serve({ routes: hookRoutes(), token: () => token });
    const send = (t: string): Promise<Outcome> =>
      raw({ port, path: '/hook/stop', headers: goodHeaders(port, t) }, hookBody('stop'));
    expect(await send(TEST_TOKEN)).toEqual(EMPTY_204);
    token = 'b'.repeat(43);
    expect(await send(TEST_TOKEN)).toEqual({ status: 401, body: '' });
    expect(await send('b'.repeat(43))).toEqual(EMPTY_204);
    token = null;
    expect(await send('b'.repeat(43))).toEqual({ status: 401, body: '' });
  });
});

describe('server limits (LOCAL_SERVER, injected small)', () => {
  const SMALL: LocalServerLimits = {
    maxConnections: 2,
    headersTimeoutMs: 300,
    requestTimeoutMs: 600,
    keepAliveTimeoutMs: 300,
    checkIntervalMs: 50,
  };
  const SLACK_MS = 3_000;

  it('closes a connection whose headers never end (headersTimeout)', async () => {
    const port = await serve({ routes: hookRoutes(), limits: SMALL });
    const { socket, closed } = await tcp(port);
    socket.write(`POST /hook/stop HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\n`);
    expect(await settlesWithin(closed, SLACK_MS)).toBe(true);
    expect(produced).toEqual([]);
  });

  it('closes a request whose body never ends (requestTimeout), producing nothing', async () => {
    const port = await serve({ routes: hookRoutes(), limits: SMALL });
    const { socket, closed } = await tcp(port);
    const head = Object.entries({ ...goodHeaders(port), 'Content-Length': '100' })
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join('');
    socket.write(`POST /hook/stop HTTP/1.1\r\n${head}\r\n{"hook`);
    expect(await settlesWithin(closed, SLACK_MS)).toBe(true);
    expect(produced).toEqual([]);
  });

  it('closes an idle keep-alive connection after keepAliveTimeout', async () => {
    const port = await serve({ routes: hookRoutes(), limits: SMALL });
    const { socket, received, closed } = await tcp(port);
    const body = hookBody('stop');
    const head = Object.entries({ ...goodHeaders(port), 'Content-Length': String(Buffer.byteLength(body)) })
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join('');
    socket.write(`POST /hook/stop HTTP/1.1\r\n${head}\r\n${body}`);
    expect(await settlesWithin(closed, SLACK_MS)).toBe(true);
    expect(received()).toMatch(/^HTTP\/1\.1 204 /);
    expect(produced).toHaveLength(1);
  });

  it('drops connections beyond maxConnections and keeps the ones it holds', async () => {
    const port = await serve({
      routes: hookRoutes(),
      limits: { ...SMALL, keepAliveTimeoutMs: LOCAL_SERVER.keepAliveTimeoutMs },
    });
    const held = [await tcp(port), await tcp(port)];
    const body = hookBody('stop');
    const request = `POST /hook/stop HTTP/1.1\r\n${Object.entries({
      ...goodHeaders(port),
      'Content-Length': String(Buffer.byteLength(body)),
    })
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join('')}\r\n${body}`;
    // Answered = accepted and counted by the server.
    for (const h of held) h.socket.write(request);
    await vi.waitFor(() => {
      expect(held.every((h) => h.received().startsWith('HTTP/1.1 204'))).toBe(true);
    });
    const extra = await tcp(port);
    extra.socket.write(request);
    expect(await settlesWithin(extra.closed, SLACK_MS)).toBe(true);
    expect(extra.received()).toBe('');
    expect(await settlesWithin(Promise.race(held.map((h) => h.closed)), 100)).toBe(false);
    for (const h of held) h.socket.destroy();
  });
});

describe('logs (criterion 1): route + status only', () => {
  it('never carry the token, a header value, the request path or body text', async () => {
    const port = await serve({ routes: allRoutes() });
    const marker = 'MARKER-0123456789';
    const markedBody = hookBody('stop', { last_assistant_message: marker, tool_input: marker });
    const big = hookBody('stop', { tool_input: marker.repeat(HOOK_BODY_MAX / marker.length + 1) });
    await raw({ port, path: `/${marker}`, headers: goodHeaders(port) }, markedBody);
    await raw({ port, path: '/hook/stop', headers: { ...goodHeaders(port), Origin: `https://${marker}.example` } });
    await raw({ port, path: '/hook/stop', headers: { ...goodHeaders(port), Host: `${marker}:1` } });
    await raw({ port, path: '/hook/stop', headers: { ...goodHeaders(port), Authorization: `Bearer ${marker}` } });
    await raw({ port, path: '/hook/stop', headers: { ...goodHeaders(port), 'Content-Type': `text/${marker}` } });
    await raw({ port, path: '/hook/stop', headers: goodHeaders(port) }, markedBody);
    await raw({ port, path: '/hook/stop', headers: goodHeaders(port) }, big);
    await raw({
      port,
      path: `/mcp?${marker}`,
      headers: { ...goodHeaders(port), 'Content-Length': String(MCP_BODY_MAX + 1) },
    });
    for (let i = 0; i <= HOOK_LIFECYCLE_RATE.burst; i++)
      await raw({ port, path: '/hook/stop', headers: goodHeaders(port) }, markedBody);
    expect(logs.length).toBeGreaterThanOrEqual(6);
    for (const line of logs) {
      expect(line).toMatch(
        /^\[companion\] (\/hook\/[a-z-]+|\/mcp|\(other\)) (\d{3}|closed|204 dropped)( \(\+\d+ more\))?$/,
      );
      expect(line).not.toContain(marker);
      expect(line).not.toContain(TEST_TOKEN);
    }
  });
});

describe('listener (M4-01 review)', () => {
  it('binds 127.0.0.1 only and stops accepting after close', async () => {
    const server = await startLocalServer({
      port: 0,
      tokens: MANUAL_ONLY,
      routes: () => [mcpRoute(mcpDeps())],
      limits: LOCAL_SERVER,
      now: () => clock,
      log: () => undefined,
    });
    const { port } = server;
    expect(await raw({ port, headers: { ...goodHeaders(port) } }, INIT)).toMatchObject({ status: 200 });
    const v6 = await new Promise<boolean>((resolve) => {
      void import('node:net').then(({ connect }) => {
        const s = connect({ host: '::1', port });
        s.once('connect', () => {
          s.destroy();
          resolve(true);
        });
        s.once('error', () => {
          resolve(false);
        });
      });
    });
    expect(v6).toBe(false);
    await server.close();
    expect(await raw({ port, headers: goodHeaders(port) }, INIT)).toEqual({ closed: true });
  });

  it('close waits for an in-flight route handler to settle (the quit closes the DB only after it)', async () => {
    let entered = (): void => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release = (): void => undefined;
    let finished = false;
    const route: WebRoute = {
      ...probeRoute().route,
      handle: async () => {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        finished = true;
        return new Response(null, { status: 204 });
      },
    };
    const server = await startLocalServer({
      port: 0,
      tokens: MANUAL_ONLY,
      routes: () => [route],
      limits: LOCAL_SERVER,
      now: () => clock,
      log: () => undefined,
    });
    void raw({ port: server.port, path: '/x', headers: goodHeaders(server.port) }, '{}');
    await inside;
    const closed = server.close();
    expect(await settlesWithin(closed, 200)).toBe(false);
    release();
    expect(await settlesWithin(closed, 2_000)).toBe(true);
    expect(finished).toBe(true);
  });

  // M4-25 finding 5: `pipeline(Readable.from(body), res)` never settled once the socket was gone while the body still
  // had a read pending, so `close()` (and every toggle queued behind it) hung with the listener already closed.
  it('close settles while a web response body is still streaming, and cancels that body', async () => {
    let cancelled = false;
    const route: WebRoute = {
      ...probeRoute().route,
      handle: () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('event: message\n\n'));
              },
              cancel() {
                cancelled = true;
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' } },
          ),
        ),
    };
    const server = await startLocalServer({
      port: 0,
      tokens: MANUAL_ONLY,
      routes: () => [route],
      limits: LOCAL_SERVER,
      now: () => clock,
      log: () => undefined,
    });
    const { port } = server;
    const started = new Promise<void>((resolve) => {
      void import('node:http').then(({ request }) => {
        const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/x', headers: goodHeaders(port) });
        req.on('error', () => undefined);
        req.on('response', (res) => {
          res.once('data', () => {
            resolve();
          });
          res.on('error', () => undefined);
        });
        req.end('{}');
      });
    });
    await started;
    expect(await settlesWithin(server.close(), 1_000)).toBe(true);
    expect(cancelled).toBe(true);
  });

  it('answers a route that throws synchronously with an empty 500 and keeps serving', async () => {
    let calls = 0;
    const route: WebRoute = {
      ...probeRoute().route,
      handle: () => {
        calls++;
        if (calls === 1) throw new Error('boom');
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    };
    const port = await serve({ routes: [route] });
    const send = (): Promise<Outcome> => raw({ port, path: '/x', headers: goodHeaders(port) }, '{}');
    expect(await send()).toEqual({ status: 500, body: '' });
    expect(await send()).toEqual(EMPTY_204);
    expect(logs).toContain('[companion] /x 500');
  });

  it('aborts the request signal and cancels the response body when the client goes away mid-stream', async () => {
    let signal: AbortSignal | undefined;
    let cancelled = false;
    const route: WebRoute = {
      ...probeRoute().route,
      handle: (req) => {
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
      },
    };
    const port = await serve({ routes: [route] });
    const { request } = await import('node:http');
    await new Promise<void>((resolve) => {
      const req = request(
        { host: '127.0.0.1', port, path: '/x', method: 'POST', headers: goodHeaders(port) },
        (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', () => undefined);
      req.end('{}');
    });
    await vi.waitFor(() => {
      expect(signal?.aborted).toBe(true);
      expect(cancelled).toBe(true);
    });
  });

  it('closes the connection of a rejected request whose chunked body never ends', async () => {
    const probe = probeRoute();
    const port = await serve({ routes: [probe.route] });
    const headers = { ...goodHeaders(port), Authorization: 'Bearer nope' };
    const { outcome, closed } = endless({ port, path: '/x', headers }, 1024);
    // The client sees the 401, or a reset: Node destroys the socket as soon as the answer is flushed (the body can
    // never be reused), and on Windows a socket closed with the client's unread body bytes resets the connection,
    // which may discard the 401 before the client parsed it. The server's log line pins the 401 either way.
    expect([{ status: 401, body: '' }, { closed: true }]).toContainEqual(await outcome);
    expect(logs).toEqual(['[companion] /x 401']);
    // Kept alive, Node would drain the endless body until `requestTimeout`.
    expect(await settlesWithin(closed, 2_000)).toBe(true);
    expect(probe.bodies).toEqual([]);
  });
});

// ADR 021 §2, plan M4b criterion 3: the credential that matched reaches the route (status only; same access).
describe('via: which credential authenticated (M4B-04)', () => {
  it('a hook route receives via plugin / manual per request, and the sink gets it with the fields', async () => {
    const vias: TokenVia[] = [];
    const port = await serve({
      routes: createHookRoutes((fields, via) => {
        produced.push(fields);
        vias.push(via);
      }),
      tokens: BOTH,
    });
    const send = (token: string): Promise<Outcome> =>
      raw({ port, path: '/hook/stop', headers: goodHeaders(port, token) }, hookBody('stop'));
    expect(await send(PLUGIN_TOKEN)).toEqual(EMPTY_204);
    expect(await send(TEST_TOKEN)).toEqual(EMPTY_204);
    expect(await send('z'.repeat(43))).toEqual({ status: 401, body: '' });
    expect(vias).toEqual(['plugin', 'manual']);
    expect(produced).toHaveLength(2);
  });

  it('an oversize hook body still carries its via', async () => {
    const seen: [HookBody['kind'], TokenVia][] = [];
    const [route] = createHookRoutes(() => undefined);
    if (route === undefined) throw new Error('no hook route');
    const port = await serve({
      routes: [{ ...route, receive: (body, via) => seen.push([body.kind, via]) }],
      tokens: BOTH,
    });
    await raw({ port, path: route.path, headers: goodHeaders(port, PLUGIN_TOKEN) }, `"${'p'.repeat(HOOK_BODY_MAX)}"`);
    expect(seen).toEqual([['oversize', 'plugin']]);
  });

  it('an MCP tool call signals with the via of the token that made it', async () => {
    const deps = mcpDeps();
    const port = await serve({ routes: [mcpRoute(deps)], tokens: BOTH });
    for (const [token, era] of [
      [PLUGIN_TOKEN, 'modern'],
      [TEST_TOKEN, 'modern'],
      [PLUGIN_TOKEN, 'legacy'],
    ] as const) {
      const { client } = await connectMcp(port, era, token);
      await client.callTool({ name: 'emote', arguments: { emotion: 'happy' } });
      await client.close();
    }
    expect(deps.signals).toHaveLength(3);
    expect(deps.vias).toEqual(['plugin', 'manual', 'plugin']);
  });
});

// The `HookBody` seam M4-10 fills: an oversize body reaches the route as `oversize`, never as bytes.
describe('hook route seam', () => {
  it('passes bytes within the cap and `oversize` past it', async () => {
    const seen: HookBody['kind'][] = [];
    const [route] = createHookRoutes(() => undefined);
    if (route === undefined) throw new Error('no hook route');
    const port = await serve({ routes: [{ ...route, receive: (body) => seen.push(body.kind) }] });
    const path = route.path;
    await raw({ port, path, headers: goodHeaders(port) }, '{}');
    await raw({ port, path, headers: goodHeaders(port) }, `"${'p'.repeat(HOOK_BODY_MAX)}"`);
    expect(seen).toEqual(['body', 'oversize']);
  });
});

// M4-09 security review (low): a flood of rejected or dropped requests writes one line per burst, not one per request.
describe('log throttle', () => {
  it('logs the first rejection of a kind, counts the rest, and summarizes them after LOCAL_SERVER_LOG_GAP_MS', async () => {
    const port = await serve({ routes: hookRoutes() });
    const bad = { ...goodHeaders(port), Authorization: 'Bearer nope' };
    for (let i = 0; i < 5; i++) await raw({ port, path: '/hook/stop', headers: bad }, hookBody('stop'));
    // Another status (or path) is its own kind.
    await raw({ port, path: '/nope', headers: goodHeaders(port) }, '{}');
    expect(logs).toEqual(['[companion] /hook/stop 401', '[companion] (other) 404']);
    clock += LOCAL_SERVER_LOG_GAP_MS - 1;
    await raw({ port, path: '/hook/stop', headers: bad }, hookBody('stop'));
    expect(logs).toHaveLength(2);
    clock += 1;
    await raw({ port, path: '/hook/stop', headers: bad }, hookBody('stop'));
    expect(logs.slice(2)).toEqual(['[companion] /hook/stop 401 (+5 more)']);
    // A quiet gap after it: the next one is a plain first line again.
    clock += LOCAL_SERVER_LOG_GAP_MS;
    await raw({ port, path: '/hook/stop', headers: bad }, hookBody('stop'));
    expect(logs.slice(3)).toEqual(['[companion] /hook/stop 401']);
  });

  it('logs one line per burst of rate-dropped hooks and flushes the count on close', async () => {
    const routes = hookRoutes();
    const server = await startLocalServer({
      port: 0,
      tokens: MANUAL_ONLY,
      routes: () => routes,
      limits: LOCAL_SERVER,
      now: () => clock,
      log: (line) => logs.push(line),
    });
    const { port } = server;
    for (let i = 0; i < HOOK_LIFECYCLE_RATE.burst + 10; i++)
      await raw({ port, path: '/hook/stop', headers: goodHeaders(port) }, hookBody('stop'));
    expect(logs).toEqual(['[companion] /hook/stop 204 dropped']);
    await server.close();
    expect(logs).toEqual(['[companion] /hook/stop 204 dropped', '[companion] /hook/stop 204 dropped (+9 more)']);
  });
});

// M4-09 security review m3: the Bearer token (and any cookie) stays in the listener, never reaching the MCP SDK.
describe('web request bridge', () => {
  it('hands the route no authorization, cookie or proxy-authorization header', async () => {
    let seen: Headers | undefined;
    const route: WebRoute = {
      ...probeRoute().route,
      handle: (request) => {
        seen = request.headers;
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    };
    const port = await serve({ routes: [route] });
    const headers = { ...goodHeaders(port), Cookie: 'c=1', 'Proxy-Authorization': `Basic ${TEST_TOKEN}` };
    expect(await raw({ port, path: '/x', headers }, '{}')).toEqual(EMPTY_204);
    expect(seen?.get('content-type')).toBe('application/json');
    for (const name of ['authorization', 'cookie', 'proxy-authorization']) expect(seen?.has(name), name).toBe(false);
    expect([...(seen?.values() ?? [])].join('\n')).not.toContain(TEST_TOKEN);
  });
});

// Security review of 05f39d2: a response that is already closed, or closes between two reads, still cancels the body.
describe('web response bridge', () => {
  /** A body that never ends on its own: it sends one chunk per read and counts its cancels. */
  function endlessBody(onPull?: () => void): { body: ReadableStream<Uint8Array>; cancelled: () => boolean } {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          onPull?.();
          controller.enqueue(new TextEncoder().encode('data: tick\n\n'));
        },
        cancel() {
          cancelled = true;
        },
      },
      // Pulled only when the bridge reads, so `onPull` runs inside that read.
      { highWaterMark: 0 },
    );
    return { body, cancelled: () => cancelled };
  }

  it('cancels the body when the client left before the route answered (close settles)', async () => {
    let cancelled = (): boolean => false;
    let answered = false;
    const route: WebRoute = {
      ...probeRoute().route,
      // Answers only once the client is gone: the response's `close` has fired before the bridge listens for it.
      handle: (request) =>
        new Promise((resolve) => {
          request.signal.addEventListener('abort', () => {
            setTimeout(() => {
              let gone = false;
              cancelled = () => gone;
              // Nothing more to send and never closes, like an SDK stream whose answer never comes.
              const silent = new ReadableStream<Uint8Array>({
                cancel() {
                  gone = true;
                },
              });
              answered = true;
              resolve(new Response(silent, { headers: { 'Content-Type': 'text/event-stream' } }));
            }, 20);
          });
        }),
    };
    const server = await startLocalServer({
      port: 0,
      tokens: MANUAL_ONLY,
      routes: () => [route],
      limits: LOCAL_SERVER,
      now: () => clock,
      log: () => undefined,
    });
    const { port } = server;
    const { request } = await import('node:http');
    const req = request({ host: '127.0.0.1', port, path: '/x', method: 'POST', headers: goodHeaders(port) });
    req.on('error', () => undefined);
    req.end('{}');
    // Let the server read the body and call the route, then leave.
    await new Promise((resolve) => setTimeout(resolve, 50));
    req.destroy();
    await vi.waitFor(() => {
      expect(answered).toBe(true);
    });
    expect(await settlesWithin(server.close(), 1_000)).toBe(true);
    expect(cancelled()).toBe(true);
  });

  it('cancels the body when the response is destroyed during a read', async () => {
    const res = new ServerResponse(new IncomingMessage(new Socket()));
    const endless = endlessBody(() => {
      res.destroy();
    });
    expect(await settlesWithin(sendWebResponse(res, new Response(endless.body)), 1_000)).toBe(true);
    expect(endless.cancelled()).toBe(true);
  });
});

// M4-09 security review (low): a request already gone when its body read starts never leaves a pending promise.
describe('readBody', () => {
  it('resolves aborted at once for a request destroyed before the read starts', async () => {
    const req = new IncomingMessage(new Socket());
    req.destroy();
    await new Promise((resolve) => req.once('close', resolve));
    expect(await settlesWithin(readBody(req, MCP_BODY_MAX, null), 1_000)).toBe(true);
    expect(await readBody(req, MCP_BODY_MAX, HOOK_DRAIN_MAX)).toEqual({ kind: 'aborted' });
  });
});
