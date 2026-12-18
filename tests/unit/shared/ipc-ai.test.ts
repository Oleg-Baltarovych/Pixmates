// M2-17 [security]: the chat and settings AI contracts (plan M2 Design → Shared → `shared/ipc.ts`) accept what the
// chat controller (M2-18), the chat renderer (M2-21) and the settings UI (M2-23) need, and reject malformed, oversize
// or mis-tagged payloads. No response or event can carry an API key. Sender checks: tests/unit/main/ipc-handle.test.ts;
// handlers: tests/unit/main/ai-ipc.test.ts.
import { describe, expect, expectTypeOf, it } from 'vitest';
import { CHAT_EMOTIONS } from '../../../src/content/ai-actions.ts';
import {
  CLEAN_RAW_FACTOR,
  DAILY_BUDGET_MIN,
  HISTORY_ROWS_MAX,
  MEMORY_FACTS,
  SAY_MAX,
  USER_MESSAGE_MAX,
} from '../../../src/content/ai.ts';
import { PRESET_IDS } from '../../../src/content/providers.ts';
import type { ChatSide } from '../../../src/core/types.ts';
import { keySlotOf, type ClearKeyResult, type SetKeyResult } from '../../../src/main/storage/secrets.ts';
import type { ToolTrace } from '../../../src/main/ai-host/tools.ts';
import { AI_WORKER_LIMITS } from '../../../src/shared/limits.ts';
import {
  CHANNEL,
  CHAT_SIDE_VALUES,
  IPC,
  KEYED_PRESETS,
  LIMITS,
  type PayloadOf,
  type RequestOf,
  type ResponseOf,
} from '../../../src/shared/ipc.ts';

const accepts = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown): boolean =>
  schema.safeParse(value).success;

const REQUEST_ID = '0b6f3c1e-2a4d-4c8e-9f10-7d2b5a6c8e91';
const KEY = 'sk-ant-api03-FAKE-test-key-0123456789';

type DeepWritable<T> = T extends readonly (infer U)[]
  ? DeepWritable<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: DeepWritable<T[K]> }
    : T;

describe('type parity with main (M2-17)', () => {
  it('ai:set-key answers exactly a SetKeyResult and ai:clear-key a ClearKeyResult', () => {
    // Plus main's own refusal: the custom endpoint shown is no longer the stored one (M2-17 review).
    type Codes<T> = T extends { readonly ok: false; readonly code: infer C } ? C : never;
    expectTypeOf<Codes<ResponseOf<'ai:set-key'>>>().toEqualTypeOf<Codes<SetKeyResult> | 'stale-destination'>();
    expectTypeOf<DeepWritable<Extract<ResponseOf<'ai:set-key'>, { ok: true }>>>().toEqualTypeOf<
      DeepWritable<Extract<SetKeyResult, { ok: true }>>
    >();
    expectTypeOf<DeepWritable<ResponseOf<'ai:clear-key'>>>().toEqualTypeOf<DeepWritable<ClearKeyResult>>();
  });

  it('the chat sides are the core ChatSide', () => {
    expectTypeOf<(typeof CHAT_SIDE_VALUES)[number]>().toEqualTypeOf<ChatSide>();
  });

  it('a trace carries the tool host trace statuses; its tools are exactly the host tools (M4-16: the dev tools too)', () => {
    type Trace = Extract<PayloadOf<'chat:stream'>, { kind: 'trace' }>;
    expectTypeOf<ToolTrace['status']>().toExtend<Trace['state']>();
    expectTypeOf<Trace['tool']>().toEqualTypeOf<ToolTrace['tool']>();
  });

  it('keyed presets are exactly the presets with a key slot', () => {
    expect([...KEYED_PRESETS].sort()).toEqual(PRESET_IDS.filter((id) => keySlotOf(id) !== null).sort());
  });
});

describe('chat:send / chat:chip (chat → main, invoke)', () => {
  const send = IPC[CHANNEL.chatSend];
  const chip = IPC[CHANNEL.chatChip];

  it('accepts a request id and the typed text up to USER_MESSAGE_MAX', () => {
    expect(accepts(send.request, { requestId: REQUEST_ID, text: 'Чому комп’ютер гальмує?' })).toBe(true);
    expect(accepts(send.request, { requestId: 'r-1', text: 'x'.repeat(USER_MESSAGE_MAX) })).toBe(true);
  });

  it('rejects oversize, blank or missing text, bad request ids and extra fields', () => {
    for (const bad of [
      { requestId: REQUEST_ID, text: 'x'.repeat(USER_MESSAGE_MAX + 1) },
      { requestId: REQUEST_ID, text: '' },
      { requestId: REQUEST_ID, text: ' \n\t ' },
      { requestId: REQUEST_ID },
      { requestId: '', text: 'hi' },
      { requestId: 'a b', text: 'hi' },
      { requestId: 'x'.repeat(LIMITS.requestIdMax + 1), text: 'hi' },
      { requestId: REQUEST_ID, text: 'hi', key: KEY },
      { requestId: REQUEST_ID, text: 42 },
    ]) {
      expect(accepts(send.request, bad), JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
  });

  it('chip: only the three chips, never free text or a clipboard payload', () => {
    for (const c of ['slow', 'disk', 'explain-clipboard']) {
      expect(accepts(chip.request, { requestId: REQUEST_ID, chip: c })).toBe(true);
    }
    expect(accepts(chip.request, { requestId: REQUEST_ID, chip: 'shell' })).toBe(false);
    expect(accepts(chip.request, { requestId: REQUEST_ID, chip: 'explain-clipboard', clipboard: 'x' })).toBe(false);
  });

  it('answers accepted, or refused with a reason (a turn is running, the chat is disabled)', () => {
    for (const r of [send.response, chip.response]) {
      expect(accepts(r, { accepted: true })).toBe(true);
      expect(accepts(r, { accepted: false, reason: 'turn-running' })).toBe(true);
      expect(accepts(r, { accepted: false, reason: 'disabled' })).toBe(true);
      expect(accepts(r, { accepted: false, reason: 'other' })).toBe(false);
      expect(accepts(r, { accepted: true, reason: 'disabled' })).toBe(false);
    }
  });
});

describe('the other chat → main messages', () => {
  it('abort takes the request id only', () => {
    const s = IPC[CHANNEL.chatAbort].request;
    expect(accepts(s, { requestId: REQUEST_ID })).toBe(true);
    expect(accepts(s, {})).toBe(false);
    expect(accepts(s, { requestId: REQUEST_ID, x: 1 })).toBe(false);
  });

  it('open-settings takes nothing or a known section (strict); settings:show-section names one', () => {
    const s = IPC[CHANNEL.chatOpenSettings].request;
    expect(accepts(s, {})).toBe(true);
    expect(accepts(s, { section: 'memory' })).toBe(true);
    expect(accepts(s, { section: 'ai' })).toBe(false);
    expect(accepts(s, { section: 'memory', x: 1 })).toBe(false);
    expect(accepts(s, { x: 1 })).toBe(false);
    expect(accepts(s, undefined)).toBe(false);
    const e = IPC[CHANNEL.settingsShowSection].payload;
    expect(accepts(e, { section: 'memory' })).toBe(true);
    expect(accepts(e, {})).toBe(false);
    expect(accepts(e, { section: '#memory' })).toBe(false);
    expect(accepts(e, { section: 'memory', x: 1 })).toBe(false);
  });

  it.each([CHANNEL.chatNew, CHANNEL.chatClose])('%s takes an empty object', (channel) => {
    const s = IPC[channel].request;
    expect(accepts(s, {})).toBe(true);
    expect(accepts(s, { x: 1 })).toBe(false);
    expect(accepts(s, undefined)).toBe(false);
  });

  it('copy takes a stored message id and an optional code block index; main reads the text itself', () => {
    const c = IPC[CHANNEL.chatCopy];
    expect(accepts(c.request, { messageId: 12 })).toBe(true);
    expect(accepts(c.request, { messageId: 12, block: 0 })).toBe(true);
    expect(accepts(c.request, { messageId: 12, block: LIMITS.codeBlocksMax })).toBe(false);
    expect(accepts(c.request, { messageId: 0 })).toBe(false);
    expect(accepts(c.request, { messageId: 1.5 })).toBe(false);
    expect(accepts(c.request, { messageId: 12, text: 'rm -rf' })).toBe(false);
    expect(accepts(c.response, { copied: true })).toBe(true);
    expect(accepts(c.response, { copied: true, text: 'x' })).toBe(false);
  });

  it('undo-fact takes a fact id and answers whether it was undone', () => {
    const u = IPC[CHANNEL.chatUndoFact];
    expect(accepts(u.request, { factId: 3 })).toBe(true);
    expect(accepts(u.request, { factId: -1 })).toBe(false);
    expect(accepts(u.request, { factId: '3' })).toBe(false);
    expect(accepts(u.response, { undone: false })).toBe(true);
  });

  it('privacy-ack names the destination the user was shown (an origin as destinationOf gives it)', () => {
    const s = IPC[CHANNEL.chatPrivacyAck].request;
    expect(accepts(s, { destination: 'https://api.anthropic.com', dev: false })).toBe(true);
    expect(accepts(s, { destination: 'https://api.anthropic.com', dev: true })).toBe(true);
    for (const bad of [
      {},
      { destination: 'https://api.anthropic.com' },
      { destination: 'https://api.anthropic.com', dev: 1 },
      { destination: 'https://api.anthropic.com/', dev: false },
      { destination: 'https://API.anthropic.com', dev: false },
      { destination: 'https://api.anthropic.com/v1', dev: false },
      { destination: 'http://example.com', dev: false },
      { destination: 'https://u:p@example.com', dev: false },
    ]) {
      expect(accepts(s, bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('app:open-link (chat + settings, one channel) takes an https URL only, bounded', () => {
    const s = IPC[CHANNEL.openLink].request;
    expect(accepts(s, { url: 'https://platform.claude.com/settings/billing' })).toBe(true);
    for (const url of [
      'http://platform.claude.com/',
      'file:///C:/Windows/System32/cmd.exe',
      'javascript:alert(1)',
      'app://renderer/chat/index.html',
      `https://example.com/${'a'.repeat(LIMITS.linkMax)}`,
      'not a url',
    ]) {
      expect(accepts(s, { url }), url.slice(0, 60)).toBe(false);
    }
  });
});

describe('chat:stream (main → chat)', () => {
  const s = IPC[CHANNEL.chatStream].payload;

  it('is a discriminated union on kind (refined members included)', () => {
    expect(s.def.type).toBe('union');
    expect('discriminator' in s.def && s.def.discriminator).toBe('kind');
  });
  const at = (event: Record<string, unknown>): Record<string, unknown> => ({ requestId: REQUEST_ID, ...event });

  it('accepts start, emotion, delta, trace, done and error', () => {
    for (const event of [
      { kind: 'start' },
      { kind: 'emotion', emotion: 'happy' },
      { kind: 'delta', text: 'Привіт' },
      {
        kind: 'trace',
        traceId: 0,
        tool: 'get_top_processes',
        source: 'builtin',
        state: 'running',
        ms: null,
        factId: null,
      },
      { kind: 'trace', traceId: 0, tool: 'get_top_processes', source: 'builtin', state: 'ok', ms: 1040, factId: null },
      { kind: 'trace', traceId: 1, tool: 'remember_fact', source: 'builtin', state: 'ok', ms: 3, factId: 17 },
      { kind: 'trace', traceId: 2, tool: 'remember_fact', source: 'builtin', state: 'full', ms: 2, factId: null },
      { kind: 'done', messageId: 5, say: 'Ось що я бачу.', emotion: 'neutral', action: 'wave' },
      { kind: 'done', messageId: null, say: 'x'.repeat(SAY_MAX), emotion: 'think', action: null },
      { kind: 'error', code: 'busy', say: null, retryAfterS: 30 },
      { kind: 'error', code: 'model-unavailable', say: null, retryAfterS: null },
      { kind: 'error', code: 'budget', say: 'На сьогодні все.', retryAfterS: null },
      { kind: 'error', code: 'aborted', say: null, retryAfterS: null },
    ]) {
      expect(accepts(s, at(event)), JSON.stringify(event)).toBe(true);
    }
  });

  it('every chat emotion and every end code passes', () => {
    for (const emotion of CHAT_EMOTIONS) expect(accepts(s, at({ kind: 'emotion', emotion }))).toBe(true);
    for (const code of ['provider', 'auth', 'local-down', 'offline', 'timeout', 'no-provider', 'no-secrets']) {
      expect(accepts(s, at({ kind: 'error', code, say: null, retryAfterS: null })), code).toBe(true);
    }
  });

  it('rejects unknown kinds and emotions, oversize text, stray fields and a missing request id', () => {
    for (const event of [
      { kind: 'reply', say: 'x' },
      { kind: 'emotion', emotion: 'angry' },
      { kind: 'delta', text: '' },
      { kind: 'delta', text: 'x'.repeat(SAY_MAX + 1) },
      { kind: 'done', messageId: 5, say: 'x'.repeat(SAY_MAX + 1), emotion: 'happy', action: null },
      { kind: 'done', messageId: 5, say: 'hi', emotion: 'happy', action: 'shell' },
      { kind: 'done', messageId: 5, say: 'hi', emotion: 'happy', action: null, key: KEY },
      { kind: 'error', code: 'crash', say: null, retryAfterS: null },
      { kind: 'error', code: 'provider', say: null, retryAfterS: null, message: 'Invalid API key sk-…' },
      { kind: 'start', text: 'x' },
    ]) {
      expect(accepts(s, at(event)), JSON.stringify(event).slice(0, 80)).toBe(false);
    }
    expect(accepts(s, { kind: 'start' })).toBe(false);
  });

  it('retry-after: whole seconds, bounded, only on busy (M2-14 review)', () => {
    const err = (code: string, retryAfterS: unknown) => at({ kind: 'error', code, say: null, retryAfterS });
    expect(accepts(s, err('busy', LIMITS.retryAfterMaxS))).toBe(true);
    expect(accepts(s, err('busy', null))).toBe(true);
    expect(accepts(s, err('busy', 0))).toBe(false);
    expect(accepts(s, err('busy', 1.5))).toBe(false);
    expect(accepts(s, err('busy', LIMITS.retryAfterMaxS + 1))).toBe(false);
    expect(accepts(s, err('provider', 30))).toBe(false);
  });

  it('a trace: ms only once finished, a fact id only on a saved fact, a bounded trace id', () => {
    const trace = (over: Record<string, unknown>) =>
      at({
        kind: 'trace',
        traceId: 0,
        tool: 'remember_fact',
        source: 'builtin',
        state: 'ok',
        ms: 1,
        factId: 4,
        ...over,
      });
    expect(accepts(s, trace({ state: 'running', ms: 1, factId: null }))).toBe(false);
    expect(accepts(s, trace({ state: 'ok', ms: null }))).toBe(false);
    expect(accepts(s, trace({ state: 'duplicate' }))).toBe(false);
    expect(accepts(s, trace({ tool: 'get_disk_usage' }))).toBe(false);
    expect(accepts(s, trace({ source: 'mcp' }))).toBe(false);
    expect(accepts(s, trace({ traceId: LIMITS.tracesMax }))).toBe(false);
    expect(accepts(s, trace({ state: 'ok', ms: AI_WORKER_LIMITS.msMax + 1 }))).toBe(false);
  });
});

describe('chat:state (main → chat)', () => {
  const s = IPC[CHANNEL.chatState].payload;
  const state = {
    status: { kind: 'enabled', disclosure: { kind: 'none' } },
    characterKey: 'pixmates.maid',
    nameKey: 'character.maid.name',
    side: 'left',
    opaque: false,
    ciFailure: false,
    mode: 'chat',
    locale: 'uk',
    history: [
      { id: 1, role: 'user', text: 'x'.repeat(USER_MESSAGE_MAX) },
      { id: 2, role: 'assistant', text: 'x'.repeat(SAY_MAX) },
    ],
  };
  const needed = { kind: 'needed', destination: 'https://api.anthropic.com', dev: false };

  it('accepts enabled (with its disclosure) / disabled with a reason code, and history', () => {
    expect(accepts(s, state)).toBe(true);
    for (const reason of ['no-provider', 'no-key', 'no-secrets']) {
      expect(accepts(s, { ...state, status: { kind: 'disabled', reason } }), reason).toBe(true);
    }
    expect(accepts(s, { ...state, status: { kind: 'enabled', disclosure: needed } })).toBe(true);
    expect(accepts(s, { ...state, status: { kind: 'enabled', disclosure: { ...needed, dev: true } } })).toBe(true);
    // M4-17: the notice bubble's mode; the mode is required and closed.
    expect(accepts(s, { ...state, mode: 'notice' })).toBe(true);
    expect(accepts(s, { ...state, mode: 'popup' })).toBe(false);
    expect(accepts(s, { ...state, mode: undefined })).toBe(false);
    // The interface language (LS-04, D-61): required, a closed enum.
    expect(accepts(s, { ...state, locale: 'en' })).toBe(true);
    for (const locale of ['de', 'uk-UA', '', undefined]) expect(accepts(s, { ...state, locale }), locale).toBe(false);
    // The dev flag is required (M4-15 ai review): the page must know which text it shows.
    const noDev = { kind: needed.kind, destination: needed.destination };
    expect(accepts(s, { ...state, status: { kind: 'enabled', disclosure: noDev } })).toBe(false);
    expect(accepts(s, { ...state, status: { kind: 'enabled', disclosure: { ...needed, dev: 'yes' } } })).toBe(false);
  });

  it('one «cannot chat» rule: a disabled chat has no disclosure, an enabled one always has one (M2-17 review)', () => {
    expect(accepts(s, { ...state, status: { kind: 'disabled', reason: 'no-key', disclosure: needed } })).toBe(false);
    expect(accepts(s, { ...state, status: { kind: 'enabled' } })).toBe(false);
    expect(accepts(s, { ...state, disclosure: { kind: 'none' } })).toBe(false);
  });

  it('chat:get-state (chat only) pulls the same state', () => {
    const g = IPC[CHANNEL.chatGetState];
    expect(accepts(g.request, {})).toBe(true);
    expect(accepts(g.request, { x: 1 })).toBe(false);
    expect(g.response).toBe(s);
  });

  it('rejects a free-text reason, a bad side or key, oversize rows and history, a non-origin destination', () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, role: 'user', text: 'hi' }));
    for (const bad of [
      { ...state, status: { kind: 'disabled', reason: 'Your key is sk-…' } },
      { ...state, status: { kind: 'enabled', disclosure: { kind: 'none' }, reason: 'no-key' } },
      { ...state, side: 'up' },
      { ...state, characterKey: '__proto__' },
      { ...state, nameKey: 'tray.chat' },
      { ...state, history: rows(HISTORY_ROWS_MAX + 1) },
      { ...state, history: [{ id: 1, role: 'user', text: 'x'.repeat(USER_MESSAGE_MAX + 1) }] },
      { ...state, history: [{ id: 1, role: 'assistant', text: 'x'.repeat(SAY_MAX + 1) }] },
      { ...state, history: [{ id: 1, role: 'system', text: 'x' }] },
      { ...state, history: [{ id: 1, role: 'user', text: 'x', taint: [] }] },
      { ...state, status: { kind: 'enabled', disclosure: { ...needed, destination: 'https://api.anthropic.com/v1' } } },
      { ...state, status: { kind: 'enabled', disclosure: { kind: 'needed' } } },
      { ...state, key: KEY },
    ]) {
      expect(accepts(s, bad), JSON.stringify(bad).slice(0, 120)).toBe(false);
    }
    expect(accepts(s, { ...state, history: rows(HISTORY_ROWS_MAX) })).toBe(true);
  });
});

describe('settings:locale-get / settings:locale-set (language switch LS-04)', () => {
  const get = IPC[CHANNEL.settingsLocaleGet];
  const set = IPC[CHANNEL.settingsLocaleSet];

  it('settings only, invoke', () => {
    expect(get).toMatchObject({ kind: 'invoke', windows: ['settings'] });
    expect(set).toMatchObject({ kind: 'invoke', windows: ['settings'] });
  });

  it('set takes exactly {locale: uk | en}', () => {
    expect(accepts(set.request, { locale: 'uk' })).toBe(true);
    expect(accepts(set.request, { locale: 'en' })).toBe(true);
    for (const bad of [{ locale: 'de' }, { locale: 'EN' }, { locale: 'en-US' }, {}, { locale: 'en', system: true }]) {
      expect(accepts(set.request, bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('get takes nothing; both answer {locale} only', () => {
    expect(accepts(get.request, {})).toBe(true);
    expect(accepts(get.request, { locale: 'en' })).toBe(false);
    for (const response of [get.response, set.response]) {
      expect(accepts(response, { locale: 'en' })).toBe(true);
      expect(accepts(response, { locale: 'fr' })).toBe(false);
      expect(accepts(response, { locale: 'en', source: 'system' })).toBe(false);
    }
  });
});

describe('ai:get / ai:set (settings ↔ main)', () => {
  const view = {
    preset: 'haiku',
    model: null,
    baseUrl: null,
    dailyTokenBudget: 500_000,
    secrets: 'available',
    keysLocked: false,
    keyDestination: null,
    keySaved: { haiku: true, opus: true, 'openai-compatible': false },
  };

  it('ai:get takes nothing and answers the view: whether a key is saved, never the key', () => {
    const g = IPC[CHANNEL.aiGet];
    expect(accepts(g.request, {})).toBe(true);
    expect(accepts(g.request, { preset: 'haiku' })).toBe(false);
    expect(accepts(g.response, view)).toBe(true);
    expect(accepts(g.response, { ...view, preset: null, secrets: 'no-secrets' })).toBe(true);
    expect(accepts(g.response, { ...view, keysLocked: true })).toBe(true);
    expect(accepts(g.response, { ...view, keyDestination: 'https://llm.example.com' })).toBe(true);
    // An origin exactly as `destinationOf` gives it: no path.
    expect(accepts(g.response, { ...view, keyDestination: 'https://llm.example.com/v1' })).toBe(false);
    expect(accepts(g.response, { ...view, keysLocked: undefined })).toBe(false);
    expect(accepts(g.response, { ...view, key: KEY })).toBe(false);
    expect(accepts(g.response, { ...view, keySaved: { ...view.keySaved, haiku: KEY } })).toBe(false);
    expect(accepts(g.response, { ...view, keySaved: { ...view.keySaved, ollama: false } })).toBe(false);
    expect(accepts(g.response, { ...view, disclosureAck: 'https://api.anthropic.com' })).toBe(false);
  });

  it('ai:set takes a partial change without a key or a disclosure ack; the budget has its floor', () => {
    const s = IPC[CHANNEL.aiSet];
    for (const ok of [
      { preset: 'ollama' },
      { model: 'qwen3:8b', baseUrl: 'http://127.0.0.1:11434' },
      { model: null, baseUrl: null },
      { dailyTokenBudget: DAILY_BUDGET_MIN },
      { preset: 'openai-compatible', baseUrl: 'https://llm.example.com/v1' },
    ]) {
      expect(accepts(s.request, ok), JSON.stringify(ok)).toBe(true);
    }
    for (const bad of [
      {},
      { preset: null },
      { preset: 'gpt' },
      { key: KEY },
      { preset: 'haiku', key: KEY },
      { disclosureAck: 'https://api.anthropic.com' },
      { dailyTokenBudget: DAILY_BUDGET_MIN - 1 },
      { dailyTokenBudget: 0 },
      { dailyTokenBudget: 1.5 },
      { baseUrl: 'http://example.com' },
      { baseUrl: 'https://u:p@example.com' },
      { model: '' },
      { model: 'm'.repeat(AI_WORKER_LIMITS.modelIdMax + 1) },
    ]) {
      expect(accepts(s.request, bad), JSON.stringify(bad)).toBe(false);
    }
    expect(accepts(s.response, { ok: true, view })).toBe(true);
    expect(accepts(s.response, { ok: false, code: 'invalid' })).toBe(true);
    expect(accepts(s.response, view)).toBe(false);
    expect(accepts(s.response, { ok: false, code: 'invalid', view })).toBe(false);
  });
});

describe('ai:set-key / ai:clear-key', () => {
  const setKey = IPC[CHANNEL.aiSetKey];

  it('trims the pasted key, then validates it with apiKeySchema (M2-08/09 review)', () => {
    const parsed = setKey.request.safeParse({ preset: 'haiku', key: `  ${KEY}\r\n` });
    expect(parsed.success && parsed.data).toEqual({ preset: 'haiku', key: KEY });
    const custom = setKey.request.safeParse({
      preset: 'openai-compatible',
      key: ` ${KEY} `,
      destination: 'https://llm.example.com',
    });
    expect(custom.success && custom.data).toEqual({
      preset: 'openai-compatible',
      key: KEY,
      destination: 'https://llm.example.com',
    });
    const keyMax = 'k'.repeat(AI_WORKER_LIMITS.keyMax);
    expect(accepts(setKey.request, { preset: 'opus', key: ` ${keyMax} ` })).toBe(true);
  });

  it('rejects an empty, spaced, non-ASCII or oversize key, Ollama and extra fields', () => {
    for (const bad of [
      { preset: 'haiku', key: '' },
      { preset: 'haiku', key: '   ' },
      { preset: 'haiku', key: 'sk ant' },
      { preset: 'haiku', key: 'ключ' },
      { preset: 'haiku', key: 'k'.repeat(AI_WORKER_LIMITS.keyMax + 1) },
      { preset: 'haiku', key: ` ${'k'.repeat(LIMITS.pastedKeyMax)}` },
      { preset: 'ollama', key: KEY },
      { preset: 'haiku' },
      { preset: 'haiku', key: KEY, destination: 'https://api.anthropic.com' },
      // The custom key names the endpoint the user sees (an origin as destinationOf gives it).
      { preset: 'openai-compatible', key: KEY },
      { preset: 'openai-compatible', key: KEY, destination: 'https://llm.example.com/v1' },
      { preset: 'openai-compatible', key: KEY, destination: 'http://llm.example.com' },
    ]) {
      expect(accepts(setKey.request, bad), JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
  });

  it('answers a SetKeyResult only: ok, or a code — never the key', () => {
    expect(accepts(setKey.response, { ok: true })).toBe(true);
    for (const code of [
      'invalid',
      'invalid-destination',
      'stale-destination',
      'no-slot',
      'no-secrets',
      'write-failed',
      'newer-file',
    ]) {
      expect(accepts(setKey.response, { ok: false, code }), code).toBe(true);
    }
    expect(accepts(setKey.response, { ok: true, key: KEY })).toBe(false);
    expect(accepts(setKey.response, { ok: true, keySaved: true })).toBe(false);
    expect(accepts(setKey.response, { ok: false, code: KEY })).toBe(false);
  });

  it('clear-key takes a keyed preset and answers ok or a write refusal', () => {
    const c = IPC[CHANNEL.aiClearKey];
    expect(accepts(c.request, { preset: 'openai-compatible' })).toBe(true);
    expect(accepts(c.request, { preset: 'ollama' })).toBe(false);
    expect(accepts(c.response, { ok: true })).toBe(true);
    expect(accepts(c.response, { ok: false, code: 'newer-file' })).toBe(true);
    expect(accepts(c.response, { ok: false, code: 'invalid' })).toBe(false);
  });
});

describe('ai:test / ai:usage', () => {
  it('ai:test takes nothing and answers ok or a failure code', () => {
    const t = IPC[CHANNEL.aiTest];
    expect(accepts(t.request, {})).toBe(true);
    expect(accepts(t.request, { baseUrl: 'https://x.example' })).toBe(false);
    expect(accepts(t.response, { ok: true })).toBe(true);
    for (const code of ['auth', 'local-down', 'model-unavailable', 'no-provider', 'no-key', 'no-secrets']) {
      expect(accepts(t.response, { ok: false, code }), code).toBe(true);
    }
    // M2-18: the probe is connected; `not-ready` is gone.
    expect(accepts(t.response, { ok: false, code: 'not-ready' })).toBe(false);
    expect(accepts(t.response, { ok: false, code: 'aborted' })).toBe(false);
    expect(accepts(t.response, { ok: false, code: 'auth', status: 401 })).toBe(false);
  });

  it('ai:usage answers day and month tallies, the limit and the measured cost per message', () => {
    const u = IPC[CHANNEL.aiUsage];
    const tally = { tokens: 1200, costMicroUsd: 340, requests: 3 };
    const ok = { kind: 'ok', day: tally, month: tally, dailyTokenBudget: 500_000, perMessage: null };
    expect(accepts(u.request, {})).toBe(true);
    expect(accepts(u.response, ok)).toBe(true);
    expect(accepts(u.response, { ...ok, perMessage: { costMicroUsd: 120, messages: 20 } })).toBe(true);
    expect(accepts(u.response, { kind: 'unavailable' })).toBe(true);
    expect(accepts(u.response, { ...ok, day: { ...tally, tokens: -1 } })).toBe(false);
    expect(accepts(u.response, { ...ok, day: { ...tally, costMicroUsd: 0.5 } })).toBe(false);
  });
});

describe('memory:* (settings memory editor)', () => {
  it('list answers bounded facts', () => {
    const l = IPC[CHANNEL.memoryList];
    const fact = { id: 1, text: 'Любить зелений чай', source: 'model', createdAt: 1, updatedAt: 2 };
    expect(accepts(l.request, {})).toBe(true);
    expect(accepts(l.response, { facts: [fact] })).toBe(true);
    expect(accepts(l.response, { facts: Array.from({ length: MEMORY_FACTS.storedMax + 1 }, () => fact) })).toBe(false);
    expect(accepts(l.response, { facts: [{ ...fact, text: 'x'.repeat(MEMORY_FACTS.textMax + 1) }] })).toBe(false);
    expect(accepts(l.response, { facts: [{ ...fact, source: 'mcp' }] })).toBe(false);
  });

  it('update takes an id and a cleaned, bounded text', () => {
    const m = IPC[CHANNEL.memoryUpdate];
    const parsed = m.request.safeParse({ id: 2, text: '  likes\u200b   tea ' });
    expect(parsed.success && parsed.data.text).toBe('likes tea');
    expect(accepts(m.request, { id: 2, text: '\u200b' })).toBe(false);
    expect(accepts(m.request, { id: 2, text: 'x'.repeat(MEMORY_FACTS.textMax + 1) })).toBe(false);
    expect(accepts(m.request, { id: 0, text: 'x' })).toBe(false);
    // Raw cap before cleaning (M4-07 security review): refused on length alone, the cleaner never runs.
    const overRaw = m.request.safeParse({ id: 2, text: `x${' '.repeat(MEMORY_FACTS.textMax * CLEAN_RAW_FACTOR)}` });
    expect(overRaw.error?.issues).toEqual([
      expect.objectContaining({ code: 'too_big', maximum: MEMORY_FACTS.textMax * CLEAN_RAW_FACTOR, path: ['text'] }),
    ]);
    expect(accepts(m.response, { ok: true })).toBe(true);
    for (const code of ['not-found', 'duplicate', 'secret', 'not-stored']) {
      expect(accepts(m.response, { ok: false, code }), code).toBe(true);
    }
    // M2-23: the DB edit exists; the stub code is gone.
    expect(accepts(m.response, { ok: false, code: 'not-ready' })).toBe(false);
  });

  it('delete takes an id; clear takes nothing and answers the count', () => {
    expect(accepts(IPC[CHANNEL.memoryDelete].request, { id: 9 })).toBe(true);
    expect(accepts(IPC[CHANNEL.memoryDelete].request, { id: 9, all: true })).toBe(false);
    expect(accepts(IPC[CHANNEL.memoryDelete].response, { deleted: true })).toBe(true);
    expect(accepts(IPC[CHANNEL.memoryClear].request, {})).toBe(true);
    const clear = IPC[CHANNEL.memoryClear].response;
    // Every row goes, over-cap and invalid rows included, so the count is not capped at storedMax.
    expect(accepts(clear, { ok: true, deleted: MEMORY_FACTS.storedMax + 3 })).toBe(true);
    expect(accepts(clear, { ok: false, code: 'not-stored' })).toBe(true);
    expect(accepts(clear, { ok: true, deleted: -1 })).toBe(false);
    expect(accepts(clear, { deleted: 2 })).toBe(false);
  });
});

describe('ai:reset-keys (M2-23)', () => {
  it('takes nothing and answers ok or write-failed only', () => {
    const r = IPC[CHANNEL.aiResetKeys];
    expect(accepts(r.request, {})).toBe(true);
    expect(accepts(r.request, { preset: 'haiku' })).toBe(false);
    expect(accepts(r.response, { ok: true })).toBe(true);
    expect(accepts(r.response, { ok: false, code: 'write-failed' })).toBe(true);
    expect(accepts(r.response, { ok: false, code: 'newer-file' })).toBe(false);
  });
});

describe('directions and window roles (M2-17)', () => {
  const CHAT = [
    [CHANNEL.chatSend, 'invoke'],
    [CHANNEL.chatChip, 'invoke'],
    [CHANNEL.chatAbort, 'send'],
    [CHANNEL.chatNew, 'send'],
    [CHANNEL.chatCopy, 'invoke'],
    [CHANNEL.chatUndoFact, 'invoke'],
    [CHANNEL.chatPrivacyAck, 'send'],
    [CHANNEL.chatClose, 'send'],
    [CHANNEL.chatGetState, 'invoke'],
    [CHANNEL.chatOpenSettings, 'send'],
    [CHANNEL.chatStream, 'event'],
    [CHANNEL.chatState, 'event'],
  ] as const;
  const SETTINGS = [
    [CHANNEL.aiGet, 'invoke'],
    [CHANNEL.aiSet, 'invoke'],
    [CHANNEL.aiSetKey, 'invoke'],
    [CHANNEL.aiClearKey, 'invoke'],
    [CHANNEL.aiResetKeys, 'invoke'],
    [CHANNEL.aiTest, 'invoke'],
    [CHANNEL.aiUsage, 'invoke'],
    [CHANNEL.memoryList, 'invoke'],
    [CHANNEL.memoryUpdate, 'invoke'],
    [CHANNEL.memoryDelete, 'invoke'],
    [CHANNEL.memoryClear, 'invoke'],
    [CHANNEL.settingsShowSection, 'event'],
  ] as const;

  it.each(CHAT)('%s is a %s channel of the chat window only', (channel, kind) => {
    expect([IPC[channel].kind, IPC[channel].windows]).toEqual([kind, ['chat']]);
  });

  it.each(SETTINGS)('%s is a %s channel of the settings window only', (channel, kind) => {
    expect([IPC[channel].kind, IPC[channel].windows]).toEqual([kind, ['settings']]);
  });

  it('app:open-link is one send channel of the chat and settings windows (one rate budget in main)', () => {
    expect([IPC[CHANNEL.openLink].kind, IPC[CHANNEL.openLink].windows]).toEqual(['send', ['chat', 'settings']]);
    expect(Object.values(CHANNEL).filter((name) => name.endsWith('open-link'))).toEqual([CHANNEL.openLink]);
  });

  it('no chat or settings response or event schema has a field named like a key or a secret', () => {
    const names = (schema: unknown): string[] =>
      JSON.stringify(schema).match(/"(?:key|apiKey|secret|token)":/giu) ?? [];
    for (const [channel] of [...CHAT, ...SETTINGS]) {
      const def = IPC[channel];
      const out = def.kind === 'invoke' ? def.response : def.kind === 'event' ? def.payload : undefined;
      if (out) expect(names(out.toJSONSchema({ io: 'output', unrepresentable: 'any' })), channel).toEqual([]);
    }
  });

  it('request types stay narrow (compile-time)', () => {
    expectTypeOf<RequestOf<'ai:set-key'>['preset']>().toEqualTypeOf<(typeof KEYED_PRESETS)[number]>();
  });
});
