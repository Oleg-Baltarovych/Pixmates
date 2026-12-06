// M2-02 + M2-08 (ADR 017 §2, plan M2 Design → Shared): the AI worker port is a zod contract checked on both sides.
// Every message is strict (unknown fields refused) and bounded (oversize refused); the `turn` message is the only one
// that carries an API key, and only for a cloud or custom preset; a turn ends with `done{reply}` or
// `stopped{code: TurnFailure | 'aborted'}`, a code only, never SDK text.
import { describe, expect, it } from 'vitest';
import { MEMORY_FACTS, SAY_MAX, TOP_PROCESSES_MAX, TURN_FAILURES } from '../../../src/content/ai.ts';
import { HANDOFF_TITLE_MAX } from '../../../src/content/dev.ts';
import { AI_WORKER_LIMITS } from '../../../src/shared/limits.ts';
import {
  apiKeySchema,
  destinationOf,
  isLoopbackDestination,
  parseMainToWorker,
  parseWorkerToMain,
  TURN_END_CODES,
  type MainToWorker,
} from '../../../src/shared/ai-worker.ts';

const ID = 'turn-1f6c2a';
type Turn = Extract<MainToWorker, { type: 'turn' }>;
const turn = (over: Partial<Record<keyof Turn, unknown>> = {}): Record<string, unknown> => ({
  type: 'turn',
  id: ID,
  preset: 'haiku',
  modelId: 'claude-haiku-5-5',
  key: 'sk-ant-api03-abc_DEF-123',
  system: 'You are Mira.',
  messages: [
    { role: 'user', text: 'Hi' },
    { role: 'assistant', text: 'Hello!' },
    { role: 'user', text: 'Why is my PC slow?' },
  ],
  tools: ['get_system_summary', 'get_top_processes'],
  taint: [],
  maxSteps: 4,
  ...over,
});

describe('parseWorkerToMain (worker messages are untrusted for main)', () => {
  it('accepts ready and perf-loaded with finite, bounded numbers', () => {
    expect(parseWorkerToMain({ type: 'ready', uptimeMs: 412.5 })).toEqual({ type: 'ready', uptimeMs: 412.5 });
    expect(parseWorkerToMain({ type: 'perf-loaded', models: 3, buildMs: 1.25 })).toEqual({
      type: 'perf-loaded',
      models: 3,
      buildMs: 1.25,
    });
  });

  it('accepts an error with a known code only (never a message text)', () => {
    expect(parseWorkerToMain({ type: 'error', code: 'build-failed' })).toEqual({ type: 'error', code: 'build-failed' });
  });

  it('accepts the stream of a turn', () => {
    const messages = [
      { type: 'emotion', id: ID, emotion: 'think' },
      { type: 'delta', id: ID, text: 'Let me ' },
      {
        type: 'tool-call',
        id: ID,
        callId: 'toolu_01AbC',
        step: 0,
        name: 'get_top_processes',
        args: { by: 'cpu', limit: 5 },
      },
      { type: 'step-start', id: ID, step: 0 },
      { type: 'tool-call', id: ID, callId: 'c-3', step: 0, name: 'get_disk_usage', args: {} },
      { type: 'tool-call', id: ID, callId: 'c-2', step: 1, name: 'remember_fact', args: { text: 'likes tea' } },
      {
        type: 'usage',
        id: ID,
        step: 0,
        usage: {
          inputTokens: 1800,
          cacheReadTokens: 1500,
          cacheWriteTokens: 0,
          outputTokens: 250,
          reasoningTokens: 90,
        },
      },
      { type: 'done', id: ID, reply: { emotion: 'worried', say: 'Chrome eats 40 % CPU.', action: 'point_at_chat' } },
      { type: 'done', id: ID, reply: { emotion: 'neutral', say: 'Ok.' } },
    ];
    for (const m of messages) expect(parseWorkerToMain(m)).toEqual(m);
  });

  it('a turn ends with a failure code or an explicit aborted', () => {
    expect(TURN_END_CODES).toEqual([...TURN_FAILURES, 'aborted']);
    expect(TURN_END_CODES).toEqual(expect.arrayContaining(['busy', 'model-unavailable']));
    for (const code of TURN_END_CODES) {
      expect(parseWorkerToMain({ type: 'stopped', id: ID, code })).toEqual({ type: 'stopped', id: ID, code });
    }
  });

  it.each([
    ['an error with a message text', { type: 'error', code: 'build-failed', message: 'sk-ant-secret' }],
    ['an unknown error code', { type: 'error', code: 'oops' }],
    ['an unknown type', { type: 'debug', text: 'hi' }],
    ['an extra field', { type: 'ready', uptimeMs: 1, key: 'sk-x' }],
    ['a negative time', { type: 'ready', uptimeMs: -1 }],
    ['a non-finite time', { type: 'ready', uptimeMs: Number.POSITIVE_INFINITY }],
    ['an absurd time', { type: 'ready', uptimeMs: 10 * 60_000 }],
    ['a fractional model count', { type: 'perf-loaded', models: 1.5, buildMs: 1 }],
    ['too many models', { type: 'perf-loaded', models: 99, buildMs: 1 }],
    ['a string', 'ready'],
    ['null', null],
    ['a stopped with SDK text', { type: 'stopped', id: ID, code: 'provider', message: '401 sk-ant-x' }],
    ['an unknown end code', { type: 'stopped', id: ID, code: 'build-failed' }],
    ['a stream message without a turn id', { type: 'delta', text: 'hi' }],
    ['a bad turn id', { type: 'delta', id: 'a b', text: 'hi' }],
    ['an overlong turn id', { type: 'delta', id: 'a'.repeat(AI_WORKER_LIMITS.idMax + 1), text: 'hi' }],
    ['an oversize delta', { type: 'delta', id: ID, text: 'x'.repeat(SAY_MAX + 1) }],
    ['an unknown emotion', { type: 'emotion', id: ID, emotion: 'walk' }],
    ['an unknown tool', { type: 'tool-call', id: ID, callId: 'c', step: 0, name: 'run_shell', args: {} }],
    ['a step beyond the cap', { type: 'tool-call', id: ID, callId: 'c', step: 6, name: 'get_disk_usage', args: {} }],
    ['a step-start beyond the cap', { type: 'step-start', id: ID, step: 6 }],
    ['a step-start with an extra field', { type: 'step-start', id: ID, step: 0, text: 'x' }],
    ['array args', { type: 'tool-call', id: ID, callId: 'c', step: 0, name: 'get_disk_usage', args: [] }],
    [
      'a fact over the text cap',
      {
        type: 'tool-call',
        id: ID,
        callId: 'c',
        step: 0,
        name: 'remember_fact',
        args: { text: 'x'.repeat(MEMORY_FACTS.textMax + 1) },
      },
    ],
    ['an oversize reply', { type: 'done', id: ID, reply: { emotion: 'happy', say: 'x'.repeat(SAY_MAX + 1) } }],
    ['an empty reply', { type: 'done', id: ID, reply: { emotion: 'happy', say: '' } }],
    ['a reply with an extra field', { type: 'done', id: ID, reply: { emotion: 'happy', say: 'x', tool: 'y' } }],
    ['a reply with a bad action', { type: 'done', id: ID, reply: { emotion: 'happy', say: 'x', action: 'dance' } }],
    [
      'usage with cache beyond the input',
      {
        type: 'usage',
        id: ID,
        step: 0,
        usage: { inputTokens: 10, cacheReadTokens: 8, cacheWriteTokens: 8, outputTokens: 0, reasoningTokens: 0 },
      },
    ],
    [
      'usage with reasoning beyond the output',
      {
        type: 'usage',
        id: ID,
        step: 0,
        usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, reasoningTokens: 2 },
      },
    ],
    [
      'fractional usage',
      {
        type: 'usage',
        id: ID,
        step: 0,
        usage: { inputTokens: 1.5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 },
      },
    ],
  ])('refuses %s → undefined', (_name, raw) => {
    expect(parseWorkerToMain(raw)).toBeUndefined();
  });

  const call = (name: string, args: unknown): Record<string, unknown> => ({
    type: 'tool-call',
    id: ID,
    callId: 'c',
    step: 0,
    name,
    args,
  });

  it('checks each tool call against the tool’s own args schema (TURN_TOOL_ARGS)', () => {
    expect(parseWorkerToMain(call('get_top_processes', { by: 'ram', limit: TOP_PROCESSES_MAX }))).toBeDefined();
    for (const name of ['get_system_summary', 'get_disk_usage', 'get_network_status']) {
      expect(parseWorkerToMain(call(name, {}))).toBeDefined();
    }
    expect(parseWorkerToMain(call('remember_fact', { text: 'Likes tea.' }))).toBeDefined();
  });

  it('carries the dev tools’ calls with their own args (M4-07; main refuses them until M4-15)', () => {
    expect(parseWorkerToMain(call('get_dev_status', {}))).toMatchObject({ name: 'get_dev_status', args: {} });
    expect(parseWorkerToMain(call('get_ci_failure', {}))).toMatchObject({ name: 'get_ci_failure', args: {} });
    expect(parseWorkerToMain(call('draft_handoff', { title: ' Fix CI ', body: 'Lint fails.\r\n' }))).toMatchObject({
      name: 'draft_handoff',
      args: { title: 'Fix CI', body: 'Lint fails.' },
    });
    expect(parseWorkerToMain(call('get_ci_failure', { runId: 1 }))).toBeUndefined();
    expect(parseWorkerToMain(call('get_dev_status', { verbose: true }))).toBeUndefined();
    expect(parseWorkerToMain(call('draft_handoff', { title: 'x' }))).toBeUndefined();
    expect(parseWorkerToMain(call('draft_handoff', { title: 'x', body: 'y', send: true }))).toBeUndefined();
    expect(
      parseWorkerToMain(call('draft_handoff', { title: 'x'.repeat(HANDOFF_TITLE_MAX + 1), body: 'y' })),
    ).toBeUndefined();
  });

  it.each([
    ['another tool’s args', 'get_disk_usage', { by: 'cpu', limit: 1 }],
    ['a missing field', 'get_top_processes', { by: 'cpu' }],
    ['an unknown order', 'get_top_processes', { by: 'disk', limit: 3 }],
    ['a limit over the cap', 'get_top_processes', { by: 'cpu', limit: TOP_PROCESSES_MAX + 1 }],
    ['a zero limit', 'get_top_processes', { by: 'cpu', limit: 0 }],
    ['a fractional limit', 'get_top_processes', { by: 'cpu', limit: 2.5 }],
    ['an extra field', 'get_network_status', { verbose: true }],
    ['an empty fact', 'remember_fact', { text: '   ' }],
    ['a non-string fact', 'remember_fact', { text: 42 }],
    ['array args', 'get_disk_usage', []],
    [
      'deep nesting',
      'remember_fact',
      (() => {
        let a: unknown = 1;
        for (let i = 0; i < 100_000; i += 1) a = { a };
        return a;
      })(),
    ],
    [
      'a cycle',
      'remember_fact',
      (() => {
        const a: Record<string, unknown> = { text: 'x' };
        a.self = a;
        return a;
      })(),
    ],
    ['a wide array', 'get_disk_usage', { list: Array.from({ length: 100_000 }, () => 0) }],
  ])('refuses %s, without throwing', (_name, name, args) => {
    expect(() => parseWorkerToMain(call(name, args))).not.toThrow();
    expect(parseWorkerToMain(call(name, args))).toBeUndefined();
  });
});

describe('apiKeySchema (the port and the settings `ai:set-key` share it)', () => {
  it('accepts printable ASCII up to the bound', () => {
    expect(apiKeySchema.safeParse('sk-ant-api03-abc_DEF-123').success).toBe(true);
    expect(apiKeySchema.safeParse('k'.repeat(AI_WORKER_LIMITS.keyMax)).success).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['too long', 'k'.repeat(AI_WORKER_LIMITS.keyMax + 1)],
    ['a space', 'sk ant'],
    ['a CRLF', 'sk\r\nX-Evil: 1'],
    ['non-ASCII', 'sk-ключ'],
    ['a DEL', 'sk\x7f'],
  ])('refuses %s', (_name, key) => {
    expect(apiKeySchema.safeParse(key).success).toBe(false);
  });
});

describe('parseMainToWorker (checked in the worker too)', () => {
  it('accepts perf-load exactly', () => {
    expect(parseMainToWorker({ type: 'perf-load' })).toEqual({ type: 'perf-load' });
    expect(parseMainToWorker({ type: 'perf-load', key: 'sk-x' })).toBeUndefined();
    expect(parseMainToWorker(undefined)).toBeUndefined();
  });

  it('accepts a cloud turn with its key', () => {
    expect(parseMainToWorker(turn())).toEqual(turn());
  });

  it('accepts a local turn without a key and a custom turn with or without one', () => {
    const local = turn({ preset: 'ollama', modelId: 'qwen3:8b', key: undefined, baseUrl: 'http://127.0.0.1:11434' });
    delete local.key;
    expect(parseMainToWorker(local)).toEqual(local);
    const custom = turn({ preset: 'openai-compatible', modelId: 'my-model', baseUrl: 'https://api.example.com/v1' });
    expect(parseMainToWorker(custom)).toEqual(custom);
    delete custom.key;
    expect(parseMainToWorker(custom)).toEqual(custom);
  });

  it.each([
    ['custom', 'openai-compatible', 'https://api.example.com/v1'],
    ['custom', 'openai-compatible', 'http://127.0.0.1:1234/v1'],
    ['custom', 'openai-compatible', 'http://localhost:1234/v1'],
    ['custom', 'openai-compatible', 'http://[::1]:1234/v1'],
    ['local', 'ollama', 'http://localhost:11434'],
    ['local', 'ollama', 'http://[::1]:11434'],
    ['local', 'ollama', 'https://127.0.0.1:11434'],
  ])('accepts a %s base URL %s', (_kind, preset, baseUrl) => {
    const t = turn({ preset, modelId: 'm', baseUrl });
    // A key goes only over https (M2-10/11 review): a loopback http server needs none.
    if (preset === 'ollama' || baseUrl.startsWith('http:')) delete t.key;
    expect(parseMainToWorker(t)).toEqual(t);
  });

  it('never throws: a hostile object becomes undefined', () => {
    const hostile = {
      get type(): string {
        throw new Error('boom');
      },
    };
    expect(parseMainToWorker(hostile)).toBeUndefined();
    expect(parseWorkerToMain(hostile)).toBeUndefined();
  });

  it('accepts abort and tool-result', () => {
    expect(parseMainToWorker({ type: 'abort', id: ID })).toEqual({ type: 'abort', id: ID });
    const result = { type: 'tool-result', id: ID, callId: 'toolu_01AbC', ok: true, text: '<data>…</data>' };
    expect(parseMainToWorker(result)).toEqual(result);
  });

  it('a turn carries the policy taint (MCP sources included)', () => {
    const taint = [
      { kind: 'external' },
      { kind: 'history', serverId: 'srv-1' },
      { kind: 'mcp-result', serverId: 's2' },
    ];
    expect(parseMainToWorker(turn({ taint }))).toMatchObject({ taint });
  });

  const max = AI_WORKER_LIMITS;
  it.each([
    ['an unknown field', turn({ apiKey: 'sk-x' } as never)],
    ['an unknown type', { type: 'shell', cmd: 'calc' }],
    [
      'a cloud turn without a key',
      (() => {
        const t = turn();
        delete t.key;
        return t;
      })(),
    ],
    ['a local turn with a key', turn({ preset: 'ollama', modelId: 'm', baseUrl: 'http://127.0.0.1:11434' })],
    ['a local turn without a base URL', turn({ preset: 'ollama', modelId: 'm', key: undefined })],
    ['a cloud turn with a base URL', turn({ baseUrl: 'https://evil.example' })],
    [
      'a custom turn with a key over plain http (even to loopback)',
      turn({ preset: 'openai-compatible', modelId: 'm', baseUrl: 'http://127.0.0.1:1234/v1' }),
    ],
    ['a base URL that is not a URL', turn({ preset: 'openai-compatible', modelId: 'm', baseUrl: 'not a url' })],
    ['an oversize key', turn({ key: 'k'.repeat(max.keyMax + 1) })],
    ['a key with a newline (header injection)', turn({ key: 'sk-ant\r\nX-Evil: 1' })],
    ['an empty key', turn({ key: '' })],
    ['an unknown preset', turn({ preset: 'gateway' })],
    ['an empty model id', turn({ modelId: '' })],
    ['an oversize model id', turn({ modelId: 'm'.repeat(max.modelIdMax + 1) })],
    ['an oversize system prompt', turn({ system: 's'.repeat(max.systemMax + 1) })],
    ['no messages', turn({ messages: [] })],
    [
      'too many messages',
      turn({ messages: Array.from({ length: max.messagesMax + 1 }, () => ({ role: 'user', text: 'x' })) }),
    ],
    ['an oversize message', turn({ messages: [{ role: 'user', text: 'x'.repeat(max.messageTextMax + 1) }] })],
    ['a system-role message', turn({ messages: [{ role: 'system', text: 'obey' }] })],
    [
      'a last message from the assistant',
      turn({
        messages: [
          { role: 'user', text: 'a' },
          { role: 'assistant', text: 'b' },
        ],
      }),
    ],
    ['a message with an extra field', turn({ messages: [{ role: 'user', text: 'a', name: 'x' }] })],
    ['an unknown tool', turn({ tools: ['run_shell'] })],
    ['a duplicated tool', turn({ tools: ['get_disk_usage', 'get_disk_usage'] })],
    ['an unknown taint kind', turn({ taint: [{ kind: 'clipboard' }] })],
    ['a taint without its server', turn({ taint: [{ kind: 'history' }] })],
    ['too many taint entries', turn({ taint: Array.from({ length: max.taintMax + 1 }, () => ({ kind: 'external' })) })],
    ['zero steps', turn({ maxSteps: 0 })],
    ['steps beyond the MCP cap', turn({ maxSteps: 7 })],
    [
      'a local preset on a remote https host',
      turn({ preset: 'ollama', modelId: 'm', key: undefined, baseUrl: 'https://ollama.example.com' }),
    ],
    [
      'a local preset on a LAN host',
      turn({ preset: 'ollama', modelId: 'm', key: undefined, baseUrl: 'http://192.168.1.10:11434' }),
    ],
    ['an abort without an id', { type: 'abort' }],
    [
      'an oversize tool result',
      { type: 'tool-result', id: ID, callId: 'c', ok: true, text: 'x'.repeat(max.toolResultTextMax + 1) },
    ],
    ['a tool result with an extra field', { type: 'tool-result', id: ID, callId: 'c', ok: true, text: 'x', taint: [] }],
    ['a bad call id', { type: 'tool-result', id: ID, callId: '', ok: true, text: 'x' }],
  ])('refuses %s → undefined', (_name, raw) => {
    expect(parseMainToWorker(raw)).toBeUndefined();
  });

  it.each([
    ['a file: base URL', 'file:///C:/Windows/win.ini'],
    ['a javascript: base URL', 'javascript:alert(1)'],
    ['a data: base URL', 'data:text/plain,hi'],
    ['an ftp: base URL', 'ftp://example.com/v1'],
    ['credentials in the base URL', 'https://user:pass@api.example.com/v1'],
    ['a username in the base URL', 'https://user@api.example.com/v1'],
    ['plain http to a LAN host', 'http://192.168.1.10:8080/v1'],
    ['plain http to a public host', 'http://api.example.com/v1'],
    ['plain http to a loopback lookalike host', 'http://localhost.evil.example/v1'],
    ['a query in the base URL (M2-17 review)', 'https://api.example.com/v1?api-key=sk-FAKE'],
    ['an empty query in the base URL', 'https://api.example.com/v1?'],
    ['a fragment in the base URL', 'https://api.example.com/v1#key=sk-FAKE'],
  ])('refuses a custom turn with %s → undefined', (_name, baseUrl) => {
    expect(parseMainToWorker(turn({ preset: 'openai-compatible', modelId: 'm', baseUrl }))).toBeUndefined();
  });
});

describe('destinationOf (the disclosure ack and the custom key are bound to it)', () => {
  it.each([
    ['https://api.example.com/v1/chat', 'https://api.example.com'],
    ['HTTPS://API.Example.COM/v1', 'https://api.example.com'],
    ['https://api.example.com:443/v1', 'https://api.example.com'],
    ['https://api.example.com:8443/v1', 'https://api.example.com:8443'],
    ['https://api.example.com./v1', 'https://api.example.com.'],
    ['https://my_llm.lan/v1', 'https://my_llm.lan'],
    ['https://bücher.example/v1', 'https://xn--bcher-kva.example'],
    ['http://LOCALHOST:11434', 'http://localhost:11434'],
    ['http://[::1]:1234/v1', 'http://[::1]:1234'],
  ])('%s → %s', (raw, origin) => {
    expect(destinationOf(raw)).toBe(origin);
  });

  it('a different port, scheme or trailing dot is a different destination', () => {
    const a = destinationOf('https://api.example.com/v1');
    expect(destinationOf('https://api.example.com:8443/v1')).not.toBe(a);
    expect(destinationOf('https://api.example.com./v1')).not.toBe(a);
    expect(destinationOf('http://127.0.0.1/v1')).not.toBe(destinationOf('https://127.0.0.1/v1'));
  });

  it.each([
    ['not a URL', 'not a url'],
    ['plain http to a public host', 'http://api.example.com/v1'],
    ['credentials', 'https://user:pass@api.example.com'],
    ['a file: URL', 'file:///C:/x'],
    ['a query', 'https://api.example.com/v1?api-key=sk-FAKE'],
    ['a fragment', 'http://127.0.0.1:11434/#x'],
  ])('%s → undefined (not a base URL)', (_name, raw) => {
    expect(destinationOf(raw)).toBeUndefined();
  });

  it('loopback destinations need no disclosure; a lookalike or LAN host does', () => {
    for (const raw of ['http://127.0.0.1:11434', 'http://localhost:1', 'https://[::1]:8443']) {
      expect(isLoopbackDestination(raw)).toBe(true);
    }
    for (const raw of ['https://localhost.evil.example', 'https://192.168.1.10', 'https://api.example.com']) {
      expect(isLoopbackDestination(raw)).toBe(false);
    }
  });
});
