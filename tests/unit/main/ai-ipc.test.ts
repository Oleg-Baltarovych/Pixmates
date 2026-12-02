// M2-17 [security]: the chat and settings AI channels in main, driven through the real `IpcRouter` with a fake
// `ipcMain`: wrong senders and malformed / oversize payloads are refused before a handler runs; `ai:set-key` comes only
// from the settings page, stores the trimmed key and answers a `SetKeyResult` only; no response ever carries the key;
// the rate limits answer `rate-limited`; settings and memory handlers act on the stores they are given.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AI_TEST_RATE, CHAT_SEND_RATE, MEMORY_FACTS, SETTINGS_WRITE_RATE } from '../../../src/content/ai.ts';
import { registerAiSettingsIpc, type AiSettingsDeps } from '../../../src/main/ai-host/settings-ipc.ts';
import { chatIpcStubs, registerChatIpc } from '../../../src/main/chat/ipc.ts';
import { IpcRouter, type IpcMainLike, type SenderRegistry } from '../../../src/main/ipc/handle.ts';
import type { StoredFact, UsageRow } from '../../../src/main/storage/db.ts';
import { openSecrets, type SafeStorageLike, type SecretsStore } from '../../../src/main/storage/secrets.ts';
import { DEFAULT_SETTINGS, type Settings } from '../../../src/main/storage/settings.ts';
import { CHANNEL, IPC } from '../../../src/shared/ipc.ts';
import { WINDOW_ROLES, type WindowRole } from '../../../src/shared/windows.ts';

/** Fake keys only. */
const KEY = 'sk-ant-FAKE-ipc-test-key-0123456789';
const CUSTOM_ORIGIN = 'https://llm.example.test';
const DAY_MS = 86_400_000;

const URL_OF = (role: WindowRole): string => `app://renderer/${role}/index.html`;
const ID_OF: Record<WindowRole, number> = { stage: 1, chat: 2, settings: 3, menu: 4 };
const registry: SenderRegistry = {
  roleOf: (id) => WINDOW_ROLES.find((role) => ID_OF[role] === id),
  expectedUrl: URL_OF,
};

type Listener = (event: unknown, payload: unknown) => unknown;

function fakeIpcMain() {
  const handlers = new Map<string, Listener>();
  const ipcMain = {
    handle: (channel: string, listener: Listener) => handlers.set(channel, listener),
    on: (channel: string, listener: Listener) => handlers.set(channel, listener),
    removeHandler: (channel: string) => handlers.delete(channel),
    removeAllListeners: (channel: string) => handlers.delete(channel),
  };
  const eventFrom = (role: WindowRole, frameUrl = URL_OF(role)) => ({
    sender: { id: ID_OF[role] },
    senderFrame: { url: frameUrl, parent: null },
  });
  /** Calls a channel the way Electron would, from `role`'s page. */
  const call = (channel: string, payload: unknown, role: WindowRole = 'settings', frameUrl?: string): unknown => {
    const listener = handlers.get(channel);
    if (!listener) throw new Error(`${channel} is not registered`);
    return listener(eventFrom(role, frameUrl), payload);
  };
  // The fake implements only what IpcRouter calls; Electron's IpcMain overloads and event types are much wider.
  return { ipcMain: ipcMain as unknown as IpcMainLike, handlers, call };
}

function fakeSafeStorage(): SafeStorageLike & { available: boolean } {
  const fake = {
    available: true,
    isEncryptionAvailable: () => fake.available,
    encryptString: (plain: string) => Buffer.from(Buffer.from(plain, 'utf8').map((b) => b ^ 0x5a)),
    decryptString: (blob: Buffer) => Buffer.from(blob.map((b) => b ^ 0x5a)).toString('utf8'),
  };
  return fake;
}

function fakeSettings(ai: Partial<Settings['ai']> = {}) {
  let current: Settings = { ...DEFAULT_SETTINGS, ai: { ...DEFAULT_SETTINGS.ai, ...ai } };
  return {
    get: () => current,
    set: (change: Partial<Settings>) => {
      current = { ...current, ...change };
    },
  };
}

function fakeDb(facts: StoredFact[] = [], usage: readonly UsageRow[] | 'unreadable' = []) {
  const rows = [...facts];
  return {
    rows,
    usageQueries: [] as [number, number][],
    loadMemoryFacts: (limit: number) => rows.slice(0, limit),
    deleteMemoryFact: (id: number) => {
      const at = rows.findIndex((fact) => fact.id === id);
      if (at < 0) return false;
      rows.splice(at, 1);
      return true;
    },
    loadUsage(from: number, to: number) {
      this.usageQueries.push([from, to]);
      return usage === 'unreadable' ? undefined : usage.filter((row) => row.day >= from && row.day <= to);
    },
  };
}

const fact = (id: number, text: string): StoredFact => ({
  id,
  text,
  source: 'model',
  conversationId: null,
  createdAt: id,
  updatedAt: id,
});

let dir: string;
let secrets: SecretsStore;
let safe: ReturnType<typeof fakeSafeStorage>;
let ms: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pixmates-ai-ipc-'));
  safe = fakeSafeStorage();
  secrets = openSecrets({ dir, log: () => undefined, safeStorage: safe });
  ms = 0;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function rig(overrides: Partial<AiSettingsDeps> = {}, settings = fakeSettings(), db = fakeDb()) {
  const fake = fakeIpcMain();
  const router = new IpcRouter(fake.ipcMain, registry);
  const undone: number[] = [];
  registerAiSettingsIpc(router, {
    settings,
    secrets,
    db,
    now: () => Date.UTC(2026, 11, 2, 12),
    tzOffsetMin: () => 0,
    clock: () => ms,
    ...overrides,
  });
  registerChatIpc(
    router,
    chatIpcStubs((factId) => {
      undone.push(factId);
      return factId === 7;
    }),
    () => ms,
  );
  return { ...fake, router, settings, db, undone };
}

const SETTINGS_SAMPLES: Record<string, unknown> = {
  [CHANNEL.aiGet]: {},
  [CHANNEL.aiSet]: { preset: 'haiku' },
  [CHANNEL.aiSetKey]: { preset: 'haiku', key: KEY },
  [CHANNEL.aiClearKey]: { preset: 'opus' },
  [CHANNEL.aiTest]: {},
  [CHANNEL.aiUsage]: {},
  [CHANNEL.memoryList]: {},
  [CHANNEL.memoryUpdate]: { id: 1, text: 'x' },
  [CHANNEL.memoryDelete]: { id: 1 },
  [CHANNEL.memoryClear]: {},
  [CHANNEL.settingsOpenLink]: { url: 'https://platform.claude.com/' },
};

const CHAT_SAMPLES: Record<string, unknown> = {
  [CHANNEL.chatSend]: { requestId: 'r1', text: 'hi' },
  [CHANNEL.chatChip]: { requestId: 'r1', chip: 'slow' },
  [CHANNEL.chatAbort]: { requestId: 'r1' },
  [CHANNEL.chatNew]: {},
  [CHANNEL.chatCopy]: { messageId: 1 },
  [CHANNEL.chatUndoFact]: { factId: 7 },
  [CHANNEL.chatPrivacyAck]: { destination: 'https://api.anthropic.com' },
  [CHANNEL.chatOpenLink]: { url: 'https://ollama.com/' },
  [CHANNEL.chatClose]: {},
};

describe('registration', () => {
  it('registers every renderer → main chat and settings channel of the registry, nothing else', () => {
    const { handlers } = rig();
    const expected = Object.entries(IPC)
      .filter(
        ([, def]) => def.kind !== 'event' && def.windows.some((w: WindowRole) => w === 'chat' || w === 'settings'),
      )
      .map(([name]) => name)
      .filter((name) => name !== CHANNEL.ping);
    expect([...handlers.keys()].sort()).toEqual(expected.sort());
  });
});

describe('sender checks [security]', () => {
  it.each(Object.entries(SETTINGS_SAMPLES).filter(([c]) => IPC[c as keyof typeof IPC].kind === 'invoke'))(
    '%s: refused from the chat, stage and menu windows and from a foreign page in the settings window',
    async (channel, payload) => {
      const { call } = rig();
      for (const role of ['chat', 'stage', 'menu'] as const) {
        expect(await call(channel, payload, role), role).toEqual({ ok: false, code: 'forbidden' });
      }
      expect(await call(channel, payload, 'settings', 'https://evil.example/')).toEqual({
        ok: false,
        code: 'forbidden',
      });
    },
  );

  it.each(Object.entries(CHAT_SAMPLES).filter(([c]) => IPC[c as keyof typeof IPC].kind === 'invoke'))(
    '%s: refused from the settings, stage and menu windows',
    async (channel, payload) => {
      const { call } = rig();
      for (const role of ['settings', 'stage', 'menu'] as const) {
        expect(await call(channel, payload, role), role).toEqual({ ok: false, code: 'forbidden' });
      }
    },
  );

  it('ai:set-key from any window but settings stores nothing', async () => {
    const { call } = rig();
    for (const role of ['chat', 'stage', 'menu'] as const)
      await call(CHANNEL.aiSetKey, { preset: 'haiku', key: KEY }, role);
    expect(secrets.hasKey('haiku')).toBe(false);
  });

  it('a chat send from the wrong window never reaches the handler (undo-fact stays untouched)', async () => {
    const { call, undone } = rig();
    await call(CHANNEL.chatUndoFact, { factId: 7 }, 'settings');
    expect(undone).toEqual([]);
  });
});

describe('malformed and oversize payloads [security]', () => {
  it.each([
    [CHANNEL.aiSetKey, { preset: 'haiku', key: 'k'.repeat(10_000) }],
    [CHANNEL.aiSetKey, { preset: 'haiku', key: 'two words' }],
    [CHANNEL.aiSetKey, { preset: 'ollama', key: KEY }],
    [CHANNEL.aiSet, { key: KEY }],
    [CHANNEL.aiSet, { disclosureAck: 'https://evil.example' }],
    [CHANNEL.aiSet, { dailyTokenBudget: 1 }],
    [CHANNEL.memoryUpdate, { id: 1, text: 'x'.repeat(MEMORY_FACTS.textMax + 1) }],
    [CHANNEL.memoryDelete, { id: '1' }],
    [CHANNEL.aiGet, undefined],
  ])('%s %j → invalid, store untouched', async (channel, payload) => {
    const settings = fakeSettings();
    const before = JSON.stringify(settings.get());
    const { call } = rig({}, settings);
    expect(await call(channel, payload)).toEqual({ ok: false, code: 'invalid' });
    expect(JSON.stringify(settings.get())).toBe(before);
    expect(secrets.hasKey('haiku')).toBe(false);
  });

  it.each([
    [CHANNEL.chatSend, { requestId: 'r1', text: 'x'.repeat(100_000) }],
    [CHANNEL.chatSend, { requestId: 'r 1', text: 'hi' }],
    [CHANNEL.chatChip, { requestId: 'r1', chip: 'rm' }],
    [CHANNEL.chatUndoFact, { factId: 0 }],
  ])('%s %j → invalid', async (channel, payload) => {
    const { call } = rig();
    expect(await call(channel, payload, 'chat')).toEqual({ ok: false, code: 'invalid' });
  });
});

describe('keys never leave main [security]', () => {
  it('ai:set-key stores the trimmed key and answers {ok: true} only', async () => {
    const { call } = rig();
    expect(await call(CHANNEL.aiSetKey, { preset: 'haiku', key: `  ${KEY}\n` })).toEqual({
      ok: true,
      data: { ok: true },
    });
    expect(secrets.getKey('opus')).toEqual({ kind: 'key', key: KEY });
  });

  it('the custom endpoint key is bound to the stored endpoint; without one it is refused', async () => {
    const none = rig();
    expect(await none.call(CHANNEL.aiSetKey, { preset: 'openai-compatible', key: KEY })).toEqual({
      ok: true,
      data: { ok: false, code: 'invalid-destination' },
    });
    const custom = rig({}, fakeSettings({ preset: 'openai-compatible', baseUrl: `${CUSTOM_ORIGIN}/v1` }));
    expect(await custom.call(CHANNEL.aiSetKey, { preset: 'openai-compatible', key: KEY })).toEqual({
      ok: true,
      data: { ok: true },
    });
    expect(secrets.hasKey('openai-compatible', CUSTOM_ORIGIN)).toBe(true);
    const view = await custom.call(CHANNEL.aiGet, {});
    expect(view).toMatchObject({ ok: true, data: { keySaved: { 'openai-compatible': true } } });
  });

  it('after a key is saved, no chat or settings response contains it', async () => {
    const settings = fakeSettings({ preset: 'haiku' });
    const { call } = rig({}, settings, fakeDb([fact(1, 'likes tea')], []));
    await call(CHANNEL.aiSetKey, { preset: 'haiku', key: KEY });
    await call(CHANNEL.aiSetKey, { preset: 'opus', key: KEY });
    const answers: unknown[] = [];
    for (const [channel, payload] of Object.entries(SETTINGS_SAMPLES)) answers.push(await call(channel, payload));
    for (const [channel, payload] of Object.entries(CHAT_SAMPLES)) answers.push(await call(channel, payload, 'chat'));
    const text = JSON.stringify(answers);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(KEY.slice(4, 20));
    expect(answers[0]).toMatchObject({ ok: true, data: { keySaved: { haiku: true, opus: true } } });
  });

  it('ai:get reports the secrets state and saved flags, and ai:clear-key clears', async () => {
    const { call } = rig();
    await call(CHANNEL.aiSetKey, { preset: 'opus', key: KEY });
    safe.available = false;
    expect(await call(CHANNEL.aiGet, {})).toMatchObject({
      ok: true,
      data: { secrets: 'no-secrets', keySaved: { haiku: true, opus: true, 'openai-compatible': false } },
    });
    expect(await call(CHANNEL.aiClearKey, { preset: 'haiku' })).toEqual({ ok: true, data: { ok: true } });
    expect(secrets.hasKey('opus')).toBe(false);
  });
});

describe('ai:set', () => {
  it('saves only the fields sent and answers the new view; the disclosure ack is untouched', async () => {
    const settings = fakeSettings({ disclosureAck: 'https://api.anthropic.com', model: 'm1' });
    const { call } = rig({}, settings);
    const answer = await call(CHANNEL.aiSet, { preset: 'ollama', baseUrl: 'http://127.0.0.1:11434' });
    expect(settings.get().ai).toEqual({
      ...DEFAULT_SETTINGS.ai,
      preset: 'ollama',
      model: 'm1',
      baseUrl: 'http://127.0.0.1:11434',
      disclosureAck: 'https://api.anthropic.com',
    });
    expect(answer).toMatchObject({
      ok: true,
      data: { preset: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'm1' },
    });
  });
});

describe('ai:test (main preconditions; the probe is M2-18)', () => {
  it.each([
    [{ preset: null }, 'no-provider'],
    [{ preset: 'haiku' as const }, 'no-key'],
  ])('%j → %s', async (ai, code) => {
    const { call } = rig({}, fakeSettings(ai));
    expect(await call(CHANNEL.aiTest, {})).toEqual({ ok: true, data: { ok: false, code } });
  });

  it('unreadable keys → no-secrets; Ollama needs no key and goes to the probe', async () => {
    safe.available = false;
    expect(await rig({}, fakeSettings({ preset: 'opus' })).call(CHANNEL.aiTest, {})).toEqual({
      ok: true,
      data: { ok: false, code: 'no-secrets' },
    });
    const probed = rig({ probe: () => Promise.resolve({ ok: true }) }, fakeSettings({ preset: 'ollama' }));
    expect(await probed.call(CHANNEL.aiTest, {})).toEqual({ ok: true, data: { ok: true } });
  });

  it('is rate-limited to AI_TEST_RATE', async () => {
    const { call } = rig({}, fakeSettings({ preset: null }));
    const answers = [];
    for (let i = 0; i <= AI_TEST_RATE.burst; i++) answers.push(await call(CHANNEL.aiTest, {}));
    expect(answers.at(-1)).toEqual({ ok: false, code: 'rate-limited' });
    ms += 60_000;
    expect(await call(CHANNEL.aiTest, {})).toMatchObject({ ok: true });
  });
});

describe('rate limits', () => {
  it('settings writes share SETTINGS_WRITE_RATE: past the burst a key is not stored', async () => {
    const { call } = rig();
    for (let i = 0; i < SETTINGS_WRITE_RATE.burst; i++) await call(CHANNEL.aiSet, { dailyTokenBudget: 60_000 });
    expect(await call(CHANNEL.aiSetKey, { preset: 'haiku', key: KEY })).toEqual({ ok: false, code: 'rate-limited' });
    expect(secrets.hasKey('haiku')).toBe(false);
  });

  it('chat sends and chips share CHAT_SEND_RATE; reads are not limited', async () => {
    const { call } = rig();
    for (let i = 0; i < CHAT_SEND_RATE.burst; i++) {
      expect(await call(CHANNEL.chatSend, { requestId: `r${String(i)}`, text: 'hi' }, 'chat')).toEqual({
        ok: true,
        data: { accepted: false, reason: 'disabled' },
      });
    }
    expect(await call(CHANNEL.chatChip, { requestId: 'r9', chip: 'disk' }, 'chat')).toEqual({
      ok: false,
      code: 'rate-limited',
    });
    for (let i = 0; i < 50; i++) expect(await call(CHANNEL.aiGet, {})).toMatchObject({ ok: true });
  });
});

describe('usage and memory', () => {
  const row = (day: number, input: number, output: number, cost: number): UsageRow => ({
    day,
    provider: 'haiku',
    model: 'claude-haiku-5-5',
    requests: 1,
    input,
    cacheRead: 0,
    cacheWrite: 0,
    output,
    costMicroUsd: cost,
  });
  const today = Math.floor(Date.UTC(2026, 11, 2, 12) / DAY_MS);
  const monthStart = Math.floor(Date.UTC(2026, 11, 1) / DAY_MS);

  it('ai:usage: today and this calendar month (local days), all providers, with the daily limit', async () => {
    const db = fakeDb([], [row(monthStart - 1, 999, 999, 999), row(monthStart, 100, 50, 30), row(today, 10, 5, 3)]);
    const { call } = rig({}, fakeSettings({ dailyTokenBudget: 60_000 }), db);
    expect(await call(CHANNEL.aiUsage, {})).toEqual({
      ok: true,
      data: {
        kind: 'ok',
        day: { tokens: 15, costMicroUsd: 3, requests: 1 },
        month: { tokens: 165, costMicroUsd: 33, requests: 2 },
        dailyTokenBudget: 60_000,
        perMessage: null,
      },
    });
    expect(db.usageQueries).toEqual([[monthStart, today]]);
  });

  it('ai:usage: an unreadable table → unavailable', async () => {
    const { call } = rig({}, fakeSettings(), fakeDb([], 'unreadable'));
    expect(await call(CHANNEL.aiUsage, {})).toEqual({ ok: true, data: { kind: 'unavailable' } });
  });

  it('memory: list, delete one, clear the rest; update is a stub (not-stored) until M2-23', async () => {
    const db = fakeDb([fact(3, 'likes tea'), fact(2, 'works nights'), fact(1, 'has a cat')]);
    const { call } = rig({}, fakeSettings(), db);
    expect(await call(CHANNEL.memoryList, {})).toEqual({
      ok: true,
      data: {
        facts: [
          { id: 3, text: 'likes tea', source: 'model', createdAt: 3, updatedAt: 3 },
          { id: 2, text: 'works nights', source: 'model', createdAt: 2, updatedAt: 2 },
          { id: 1, text: 'has a cat', source: 'model', createdAt: 1, updatedAt: 1 },
        ],
      },
    });
    expect(await call(CHANNEL.memoryDelete, { id: 2 })).toEqual({ ok: true, data: { deleted: true } });
    expect(await call(CHANNEL.memoryDelete, { id: 2 })).toEqual({ ok: true, data: { deleted: false } });
    expect(await call(CHANNEL.memoryUpdate, { id: 3, text: 'likes green tea' })).toEqual({
      ok: true,
      data: { ok: false, code: 'not-stored' },
    });
    expect(await call(CHANNEL.memoryClear, {})).toEqual({ ok: true, data: { deleted: 2 } });
    expect(db.rows).toEqual([]);
  });

  it('chat:undo-fact goes to the tool host and answers whether it undid', async () => {
    const { call, undone } = rig();
    expect(await call(CHANNEL.chatUndoFact, { factId: 7 }, 'chat')).toEqual({ ok: true, data: { undone: true } });
    expect(await call(CHANNEL.chatUndoFact, { factId: 8 }, 'chat')).toEqual({ ok: true, data: { undone: false } });
    expect(undone).toEqual([7, 8]);
  });
});
