// MCP tools on a real `127.0.0.1:0` listener with the official client, on both protocol eras (plan M4 criterion 4;
// ADR 018 §3, §6): exactly 4 tools with strict bounded schemas and no server instructions; each happy path dispatches
// its signal and holds the wire text for the notice; bad args, an over-cap raw text and `say` over its rate are tool
// errors with no signal; `MCP_RATE` → 429; `get_handoff` with a fake queue (result shape, taint note); a non-refusal
// throw → the fixed failure text; a raw `__proto__` argument key refused; no wire text in any log line.
import { type Client, SdkHttpError } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_EMOTIONS } from '../../../src/content/ai-actions.ts';
import { CLEAN_RAW_FACTOR } from '../../../src/content/ai.ts';
import { LOCAL_SERVER, MCP_RATE, MCP_SAY_MAX, MCP_SAY_RATE, NOTIFY_TITLE_MAX } from '../../../src/content/dev.ts';
import { NOTIFY_LEVELS } from '../../../src/core/dev/signals.ts';
import { mcpRoute, PROTO_KEY_REFUSAL } from '../../../src/main/companion/mcp-route.ts';
import { type HandoffSource, type HandoffTake, MCP_RESULT } from '../../../src/main/companion/mcp-tools.ts';
import { type LocalServer, startLocalServer } from '../../../src/main/companion/server.ts';
import { connectMcp, goodHeaders, MODERN_ERA, type McpEra, mcpDeps, raw, TEST_TOKEN } from './companion-client.ts';

const SAY_PER_MS = 60_000 / MCP_SAY_RATE.perMin;

let servers: LocalServer[] = [];
let clients: Client[] = [];
let logs: string[];
let clock: number;

beforeEach(() => {
  logs = [];
  clock = 0;
});

afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await Promise.all(servers.map((s) => s.close()));
  clients = [];
  servers = [];
  vi.restoreAllMocks();
});

/** A listener with only `/mcp`, the client connected on `era`, and what the tools did. */
async function setup(era: McpEra, handoffs?: HandoffSource) {
  const deps = mcpDeps({ now: () => clock, ...(handoffs === undefined ? {} : { handoffs }) });
  const route = mcpRoute(deps);
  const server = await startLocalServer({
    port: 0,
    tokens: () => [{ token: 'a'.repeat(43), via: 'manual' }],
    routes: () => [route],
    limits: LOCAL_SERVER,
    now: () => clock,
    log: (line) => logs.push(line),
  });
  servers.push(server);
  const { client } = await connectMcp(server.port, era);
  clients.push(client);
  return { client, deps, port: server.port };
}

type CallResult = Awaited<ReturnType<Client['callTool']>>;

const textOf = (result: CallResult): string => {
  const [first] = result.content;
  return first?.type === 'text' ? first.text : '';
};

/** A handoff queue holding `items` in order; each is taken once. */
function fakeQueue(items: HandoffTake[]): HandoffSource & { readonly takenAt: number[] } {
  const takenAt: number[] = [];
  return {
    takeOldest(now) {
      takenAt.push(now);
      return items.shift() ?? null;
    },
    takenAt,
  };
}

describe.each<McpEra>(['modern', 'legacy'])('MCP tools on the %s era', (era) => {
  it('lists exactly the 4 tools with strict, bounded schemas and no server instructions', async () => {
    const { client } = await setup(era);
    expect(client.getInstructions() ?? '').toBe('');
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName)).toEqual(['say', 'emote', 'notify', 'get_handoff']);
    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(tool.description?.length).toBeGreaterThan(0);
    }
    expect(byName.say?.inputSchema).toMatchObject({
      required: ['text'],
      properties: { text: { type: 'string', minLength: 1, maxLength: MCP_SAY_MAX } },
    });
    expect(byName.emote?.inputSchema).toMatchObject({
      required: ['emotion'],
      properties: { emotion: { enum: [...CHAT_EMOTIONS] } },
    });
    expect(byName.notify?.inputSchema).toMatchObject({
      required: ['level', 'title'],
      properties: {
        level: { enum: [...NOTIFY_LEVELS] },
        title: { type: 'string', minLength: 1, maxLength: NOTIFY_TITLE_MAX },
      },
    });
    expect(byName.get_handoff?.inputSchema.properties ?? {}).toEqual({});
  });

  it('say: dispatches mcp say, holds the cleaned text for the quote notice, answers a fixed text', async () => {
    const { client, deps } = await setup(era);
    const result = await client.callTool({ name: 'say', arguments: { text: '  Tests​ are   green\n' } });
    expect(result.isError ?? false).toBe(false);
    expect(textOf(result)).toBe(MCP_RESULT.sent);
    expect(deps.signals).toEqual([{ source: 'mcp', kind: 'say' }]);
    expect(deps.quotes.take('quote')).toBe('Tests are green');
    expect(deps.quotes.take('quote')).toBeNull();
  });

  it('emote: dispatches mcp emote with the emotion', async () => {
    const { client, deps } = await setup(era);
    const result = await client.callTool({ name: 'emote', arguments: { emotion: 'happy' } });
    expect(textOf(result)).toBe(MCP_RESULT.sent);
    expect(deps.signals).toEqual([{ source: 'mcp', kind: 'emote', emotion: 'happy' }]);
  });

  it('notify: dispatches mcp notify with the level and holds the cleaned title', async () => {
    const { client, deps } = await setup(era);
    const result = await client.callTool({ name: 'notify', arguments: { level: 'warn', title: ' Build\tslow ' } });
    expect(textOf(result)).toBe(MCP_RESULT.sent);
    expect(deps.signals).toEqual([{ source: 'mcp', kind: 'notify', level: 'warn' }]);
    expect(deps.quotes.take('notify')).toBe('Build slow');
  });

  it('say / notify: every bidi override and isolate (U+202A–202E, U+2066–2069) is stripped (M4-24)', async () => {
    const { client, deps } = await setup(era);
    const bidi = [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map((c) =>
      String.fromCodePoint(c),
    );
    const text = `ok${bidi.join('')}done`;
    await client.callTool({ name: 'say', arguments: { text } });
    clock += SAY_PER_MS;
    await client.callTool({ name: 'notify', arguments: { level: 'info', title: `‮evil⁦ title` } });
    expect(deps.quotes.take('quote')).toBe('okdone');
    expect(deps.quotes.take('notify')).toBe('evil title');
  });

  it.each([
    ['say', {}],
    ['say', { text: '' }],
    ['say', { text: ' ​ ' }],
    ['say', { text: 'x'.repeat(MCP_SAY_MAX + 1) }],
    ['say', { text: 'hi', extra: 1 }],
    ['say', { text: 42 }],
    ['emote', { emotion: 'furious' }],
    ['emote', { emotion: 'happy', text: 'x' }],
    ['notify', { level: 'fatal', title: 'x' }],
    ['notify', { level: 'info', title: 'x'.repeat(NOTIFY_TITLE_MAX + 1) }],
    ['notify', { level: 'info' }],
    ['get_handoff', { id: 1 }],
  ])('%s with bad args %j: a tool error, no signal', async (name, args) => {
    const { client, deps } = await setup(era);
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^Input validation error/);
    expect(deps.signals).toEqual([]);
    expect(deps.quotes.take('quote')).toBeNull();
    expect(deps.quotes.take('notify')).toBeNull();
  });

  it('refuses a raw text over the cap × CLEAN_RAW_FACTOR before cleaning (it would clean to one char)', async () => {
    const { client, deps } = await setup(era);
    const padded = `a${' '.repeat(MCP_SAY_MAX * CLEAN_RAW_FACTOR)}`;
    const say = await client.callTool({ name: 'say', arguments: { text: padded } });
    const notify = await client.callTool({
      name: 'notify',
      arguments: { level: 'info', title: `a${' '.repeat(NOTIFY_TITLE_MAX * CLEAN_RAW_FACTOR)}` },
    });
    expect([say.isError, notify.isError]).toEqual([true, true]);
    expect(deps.signals).toEqual([]);
    // Within the raw cap the same padding cleans down and passes.
    const within = await client.callTool({ name: 'say', arguments: { text: `a${' '.repeat(MCP_SAY_MAX)}` } });
    expect(within.isError ?? false).toBe(false);
    expect(deps.quotes.take('quote')).toBe('a');
  });

  it('say over MCP_SAY_RATE: a tool error with a fixed text and no signal; the bucket refills with time', async () => {
    const { client, deps } = await setup(era);
    for (let i = 0; i < MCP_SAY_RATE.burst; i++) {
      expect((await client.callTool({ name: 'say', arguments: { text: `ok ${String(i)}` } })).isError ?? false).toBe(
        false,
      );
    }
    deps.quotes.take('quote');
    const over = await client.callTool({ name: 'say', arguments: { text: 'one too many' } });
    expect(over.isError).toBe(true);
    expect(textOf(over)).toBe(MCP_RESULT.sayRate);
    expect(deps.signals).toHaveLength(MCP_SAY_RATE.burst);
    expect(deps.quotes.take('quote')).toBeNull();
    // Other tools are not limited by the say bucket.
    expect((await client.callTool({ name: 'emote', arguments: { emotion: 'think' } })).isError ?? false).toBe(false);
    clock += SAY_PER_MS;
    expect((await client.callTool({ name: 'say', arguments: { text: 'later' } })).isError ?? false).toBe(false);
  });

  it('get_handoff with an empty queue: JSON {none: true}, no signal', async () => {
    const { client, deps } = await setup(era);
    const result = await client.callTool({ name: 'get_handoff', arguments: {} });
    expect(result.isError ?? false).toBe(false);
    expect(JSON.parse(textOf(result))).toEqual({ none: true });
    expect(deps.signals).toEqual([]);
  });

  it('get_handoff describes the result shape and the external-data flag', async () => {
    const { client } = await setup(era);
    const { tools } = await client.listTools();
    const description = tools.find((t) => t.name === 'get_handoff')?.description ?? '';
    expect(description).toContain('drafted_after_external_data');
    expect(description).toContain('{"none":true}');
    expect(description).toContain('task');
  });

  it('get_handoff takes a tainted handoff once: the fixed note first, the user text under task, then none', async () => {
    const queue = fakeQueue([
      { title: 'Fix the red test', body: 'Line 1\nLine 2', createdAt: Date.UTC(2026, 11, 7, 9), tainted: true },
    ]);
    const { client, deps } = await setup(era, queue);
    const text = textOf(await client.callTool({ name: 'get_handoff', arguments: {} }));
    const taken: unknown = JSON.parse(text);
    expect(taken).toEqual({
      note: MCP_RESULT.taintNote,
      drafted_after_external_data: true,
      created_at: '2026-12-07T09:00:00.000Z',
      task: { title: 'Fix the red test', body: 'Line 1\nLine 2' },
    });
    // The note comes before the task text in what Claude Code reads.
    expect(text.indexOf(MCP_RESULT.taintNote)).toBeLessThan(text.indexOf('Fix the red test'));
    expect(Object.keys(taken as object)[0]).toBe('note');
    expect(deps.signals).toEqual([{ source: 'handoff', kind: 'taken' }]);
    expect(deps.quotes.take('handoff-taken')).toBe('Fix the red test');
    expect(JSON.parse(textOf(await client.callTool({ name: 'get_handoff', arguments: {} })))).toEqual({ none: true });
    expect(deps.signals).toHaveLength(1);
    expect(queue.takenAt).toEqual([0, 0]);
  });

  it('get_handoff with an untainted handoff: no note, the flag false', async () => {
    const queue = fakeQueue([{ title: 'Tidy README', body: 'Typo in §2', createdAt: 0, tainted: false }]);
    const { client } = await setup(era, queue);
    expect(JSON.parse(textOf(await client.callTool({ name: 'get_handoff', arguments: {} })))).toEqual({
      drafted_after_external_data: false,
      created_at: '1970-01-01T00:00:00.000Z',
      task: { title: 'Tidy README', body: 'Typo in §2' },
    });
  });

  it('a tool that throws anything but a refusal answers the fixed failure text; the log names route + tool only', async () => {
    const secretPath = 'C:\\Users\\someone\\AppData\\Roaming\\Pixmates\\pixmates.db';
    const broken: HandoffSource = {
      takeOldest: () => {
        throw new Error(`SQLITE_BUSY: database is locked at ${secretPath}`);
      },
    };
    const { client, deps } = await setup(era, broken);
    const result = await client.callTool({ name: 'get_handoff', arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(MCP_RESULT.toolFailed);
    expect(JSON.stringify(result)).not.toContain('SQLITE_BUSY');
    expect(deps.signals).toEqual([]);
    expect(deps.logs).toEqual(['[companion] /mcp tool get_handoff failed']);
  });
});

/** The per-request `_meta` envelope the 2026-07-28 era requires (what the official client sends). */
const ENVELOPE = `"_meta":{"io.modelcontextprotocol/protocolVersion":"${MODERN_ERA}","io.modelcontextprotocol/clientCapabilities":{}}`;

describe('raw MCP requests (no client SDK)', () => {
  it('say with a `__proto__` key in the raw JSON arguments: refused (JSON-RPC invalid params), no signal', async () => {
    const deps = mcpDeps({ now: () => clock });
    const server = await startLocalServer({
      port: 0,
      tokens: () => [{ token: TEST_TOKEN, via: 'manual' }],
      routes: () => [mcpRoute(deps)],
      limits: LOCAL_SERVER,
      now: () => clock,
      log: (line) => logs.push(line),
    });
    servers.push(server);
    const post = (body: string) =>
      raw(
        {
          port: server.port,
          headers: {
            ...goodHeaders(server.port),
            'MCP-Protocol-Version': MODERN_ERA,
            'Mcp-Method': 'tools/call',
            'Mcp-Name': 'say',
          },
        },
        body,
      );
    const call = (args: string) =>
      `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"say","arguments":${args},${ENVELOPE}}}`;
    // Control: the same raw request without the extra key is served.
    const ok = await post(call('{"text":"hi"}'));
    expect(ok).toMatchObject({ status: 200 });
    expect(deps.signals).toEqual([{ source: 'mcp', kind: 'say' }]);
    deps.signals.length = 0;
    deps.quotes.take('quote');

    // The SDK's `arguments` record would drop the key silently and serve the call: the route refuses the body first.
    const outcome = await post(call('{"text":"hi","__proto__":{"x":1}}'));
    expect(outcome).toMatchObject({ status: 400 });
    const body = 'body' in outcome ? outcome.body : '';
    expect(JSON.parse(body)).toEqual({ jsonrpc: '2.0', id: 2, error: { code: -32602, message: PROTO_KEY_REFUSAL } });
    expect(deps.signals).toEqual([]);
    expect(deps.quotes.take('quote')).toBeNull();
  });
});

describe('MCP rate and logs', () => {
  it('over MCP_RATE the next request is an empty 429 and calls nothing', async () => {
    const { client, deps } = await setup('modern');
    let refused: unknown;
    // The connect already spent part of the burst; call until the bucket refuses.
    for (let i = 0; i <= MCP_RATE.burst && refused === undefined; i++) {
      await client.callTool({ name: 'emote', arguments: { emotion: 'happy' } }).catch((error: unknown) => {
        refused = error;
      });
    }
    expect(refused).toBeInstanceOf(SdkHttpError);
    expect(refused instanceof SdkHttpError && refused.status).toBe(429);
    // Every call before the refused one was served; the refused one dispatched nothing.
    expect(deps.signals.length).toBeLessThan(MCP_RATE.burst);
    expect(logs).toContain('[companion] /mcp 429');
  });

  it('no say / notify / handoff text reaches a log line or the console', async () => {
    const console_ = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    for (const spy of console_) spy.mockImplementation(() => undefined);
    const secret = 'SECRETWORD';
    const queue = fakeQueue([{ title: `${secret} title`, body: `${secret} body`, createdAt: 0, tainted: false }]);
    const { client } = await setup('legacy', queue);
    await client.callTool({ name: 'say', arguments: { text: `${secret} say` } });
    await client.callTool({ name: 'notify', arguments: { level: 'error', title: `${secret} notify` } });
    await client.callTool({ name: 'say', arguments: { text: `${secret} bad`, extra: secret } });
    await client.callTool({ name: 'get_handoff', arguments: {} });
    await client.callTool({ name: 'say', arguments: { text: `${secret} over` } });
    const lines = [...logs, ...console_.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(' ')))];
    for (const line of lines) expect(line).not.toContain(secret);
  });
});

// Security review of 05f39d2 (minor): a `get_handoff` whose answer can no longer reach the client must not mark the
// handoff taken. Pins the SDK behaviour the route relies on: a request whose signal aborted before dispatch (the
// client left while the route read the body, or during the first call's SDK chunk import) is answered 499 without
// running the tool. Once loaded, the SDK reaches the tool in the same microtask run, so a socket event cannot land
// before the take; a drop after the take (the answer in flight) is not covered: MCP has no receipt to roll back on.
describe('get_handoff for a request no longer accepted', () => {
  const handoff = (): HandoffTake => ({ title: 'Fix the red test', body: 'Line 1', createdAt: 0, tainted: false });
  const CALL = `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_handoff","arguments":{},${ENVELOPE}}}`;
  /** A raw `get_handoff` call on `signal`. */
  const getHandoff = (signal: AbortSignal): Request =>
    new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': MODERN_ERA,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'get_handoff',
      },
      body: CALL,
    });

  it('takes nothing when the request aborts before the SDK dispatches it; a live request takes it', async () => {
    const queue = fakeQueue([handoff()]);
    const deps = mcpDeps({ handoffs: queue });
    const { handle } = mcpRoute(deps);
    const gone = new AbortController();
    gone.abort();
    const refused = await handle(getHandoff(gone.signal), 'plugin');
    expect(refused.status).toBe(499);
    expect(queue.takenAt).toEqual([]);
    expect(deps.signals).toEqual([]);

    const answer = await handle(getHandoff(new AbortController().signal), 'plugin');
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain('Fix the red test');
    expect(queue.takenAt).toEqual([0]);
    expect(deps.vias).toEqual(['plugin']);
  });
});
