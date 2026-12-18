// M2-17 [security]: the chat and settings AI channels in main, driven through the real `IpcRouter` with a fake
// `ipcMain`: wrong senders and malformed / oversize payloads are refused before a handler runs; `ai:set-key` comes only
// from the settings page, stores the trimmed key and answers a `SetKeyResult` only; no response ever carries the key;
// the rate limits answer `rate-limited`; settings and memory handlers act on the stores they are given; `ai:set`
// normalises the merged settings per preset (M2-17 review); `app:open-link` is one channel with one budget.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AI_TEST_RATE,
  CHAT_ACTION_RATE,
  CHAT_CONTROL_RATE,
  CHAT_SEND_RATE,
  IPC_READ_RATE,
  MEASURED_HINT_MIN_MESSAGES,
  MEMORY_FACTS,
  SETTINGS_WRITE_RATE,
} from '../../../src/content/ai.ts';
import { registerAiSettingsIpc, type AiSettingsDeps } from '../../../src/main/ai-host/settings-ipc.ts';
import { registerOpenLinkIpc } from '../../../src/main/app/open-link-ipc.ts';
import { registerChatIpc, type ChatIpcHandlers } from '../../../src/main/chat/ipc.ts';
import { IpcRouter, type IpcMainLike, type SenderRegistry } from '../../../src/main/ipc/handle.ts';
import type { MeasuredReplies, StoredFact, UpdateFactResult, UsageRow } from '../../../src/main/storage/db.ts';
import { openSecrets, type SafeStorageLike, type SecretsStore } from '../../../src/main/storage/secrets.ts';
import { DEFAULT_SETTINGS, type Settings } from '../../../src/main/storage/settings.ts';
import { CHANNEL, IPC, type ResponseOf, type SettingsSection } from '../../../src/shared/ipc.ts';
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
    isAsyncEncryptionAvailable: () => Promise.resolve(fake.available),
    encryptStringAsync: (plain: string) =>
      Promise.resolve(Buffer.from(Buffer.from(plain, 'utf8').map((b) => b ^ 0x5a))),
    decryptStringAsync: (blob: Buffer) =>
      Promise.resolve({ shouldReEncrypt: false, result: Buffer.from(blob.map((b) => b ^ 0x5a)).toString('utf8') }),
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

function fakeDb(
  facts: StoredFact[] = [],
  usage: readonly UsageRow[] | 'unreadable' = [],
  writable = true,
  measured: MeasuredReplies | undefined = { replies: 0, tokens: 0 },
) {
  const rows = [...facts];
  return {
    rows,
    replyQueries: [] as number[],
    /** Rows `loadMemoryFacts` skips (over the text cap, invalid): `clearMemoryFacts` deletes them too. */
    hidden: 0,
    usageQueries: [] as [number, number][],
    loadMemoryFacts: (limit: number) => rows.slice(0, limit),
    deleteMemoryFact: (id: number) => {
      const at = rows.findIndex((fact) => fact.id === id);
      if (at < 0) return false;
      rows.splice(at, 1);
      return true;
    },
    clearMemoryFacts() {
      if (!writable) return undefined;
      const deleted = rows.length + this.hidden;
      rows.length = 0;
      this.hidden = 0;
      return deleted;
    },
    updateMemoryFact(id: number, text: string, updatedAt: number): UpdateFactResult {
      if (!writable) return { ok: false, code: 'not-stored' };
      const at = rows.findIndex((f) => f.id === id);
      if (at < 0) return { ok: false, code: 'not-found' };
      if (rows.some((f) => f.id !== id && f.text.toLowerCase() === text.toLowerCase())) {
        return { ok: false, code: 'duplicate' };
      }
      const old = rows[at];
      if (old) rows[at] = { ...old, text, source: 'user', updatedAt };
      return { ok: true };
    },
    measuredReplies(fromMs: number) {
      this.replyQueries.push(fromMs);
      return measured;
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

/** A store over `dir`, availability known (`ready`). */
const openReady = async (): Promise<SecretsStore> => {
  const store = openSecrets({ dir, log: () => undefined, safeStorage: safe });
  await store.ready;
  return store;
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pixmates-ai-ipc-'));
  safe = fakeSafeStorage();
  secrets = await openReady();
  ms = 0;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const CHAT_STATE: ResponseOf<'chat:get-state'> = {
  status: { kind: 'disabled', reason: 'no-provider' },
  characterKey: 'pixmates.maid',
  nameKey: 'character.maid.name',
  side: 'left',
  opaque: false,
  locale: 'uk',
  ciFailure: false,
  mode: 'chat',
  history: [],
};

function rig(
  overrides: Partial<AiSettingsDeps> = {},
  settings = fakeSettings(),
  db = fakeDb(),
  chat: Partial<ChatIpcHandlers> = {},
) {
  const fake = fakeIpcMain();
  const router = new IpcRouter(fake.ipcMain, registry);
  const undone: number[] = [];
  const opened: string[] = [];
  const settingsOpened: (SettingsSection | undefined)[] = [];
  registerAiSettingsIpc(router, {
    settings,
    secrets,
    db,
    now: () => Date.UTC(2026, 11, 2, 12),
    tzOffsetMin: () => 0,
    clock: () => ms,
    probe: () => Promise.resolve({ ok: true }),
    changed: () => undefined,
    ...overrides,
  });
  // Inert handlers (the controller's behaviour is tested in chat-controller / chat-turns tests); undo is recorded.
  registerChatIpc(
    router,
    {
      send: () => ({ accepted: false, reason: 'disabled' }),
      chip: () => ({ accepted: false, reason: 'disabled' }),
      abort: () => undefined,
      newChat: () => undefined,
      copy: () => ({ copied: false }),
      undoFact: (factId) => {
        undone.push(factId);
        return factId === 7;
      },
      ackPrivacy: () => undefined,
      close: () => undefined,
      getState: () => CHAT_STATE,
      openSettings: (section) => {
        settingsOpened.push(section);
      },
      transferHandoff: () => ({ ok: false, code: 'disabled' }),
      cancelHandoff: () => undefined,
      noticeHold: () => undefined,
      noticeSize: () => undefined,
      ...chat,
    },
    () => ms,
  );
  registerOpenLinkIpc(
    router,
    (url) => opened.push(url),
    () => ms,
  );
  return { ...fake, router, settings, db, undone, opened, settingsOpened };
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
  [CHANNEL.openLink]: { url: 'https://platform.claude.com/' },
  // Last: it removes the keys the «no key in any response» test saved.
  [CHANNEL.aiResetKeys]: {},
};

const DRAFT = '0b6f3c1e-2a4d-4c8e-9f10-7d2b5a6c8e91';
const CHAT_SAMPLES: Record<string, unknown> = {
  [CHANNEL.chatSend]: { requestId: 'r1', text: 'hi' },
  [CHANNEL.chatChip]: { requestId: 'r1', chip: 'slow' },
  [CHANNEL.chatAbort]: { requestId: 'r1' },
  [CHANNEL.chatNew]: {},
  [CHANNEL.chatCopy]: { messageId: 1 },
  [CHANNEL.chatUndoFact]: { factId: 7 },
  [CHANNEL.chatPrivacyAck]: { destination: 'https://api.anthropic.com' },
  [CHANNEL.chatClose]: {},
  [CHANNEL.chatGetState]: {},
  [CHANNEL.chatOpenSettings]: {},
  [CHANNEL.openLink]: { url: 'https://ollama.com/' },
  [CHANNEL.chatHandoffTransfer]: { draftId: DRAFT, title: 'Fix the date test', body: 'Pin the clock.' },
  [CHANNEL.chatHandoffCancel]: { draftId: DRAFT },
};

describe('registration', () => {
  it('registers every renderer → main chat and settings channel of the registry, nothing else', () => {
    const { handlers } = rig();
    const expected = Object.entries(IPC)
      .filter(
        ([, def]) => def.kind !== 'event' && def.windows.some((w: WindowRole) => w === 'chat' || w === 'settings'),
      )
      .map(([name]) => name)
      // The settings' dev companion channels have their own module (`companion-settings-ipc.test.ts`, M4-16), the
      // language ones too (`locale-ipc.test.ts`, LS-04).
      .filter(
        (name) =>
          name !== CHANNEL.ping &&
          !name.startsWith('dev:') &&
          !name.startsWith('handoff:') &&
          !name.startsWith('settings:locale-'),
      );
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

  it('chat:send / undo-fact from the wrong window or a foreign page never reach their handlers', async () => {
    const sent: string[] = [];
    const { call, undone } = rig({}, fakeSettings(), fakeDb(), {
      send: ({ text }) => {
        sent.push(text);
        return { accepted: true };
      },
    });
    for (const role of ['settings', 'stage', 'menu'] as const) {
      await call(CHANNEL.chatSend, { requestId: 'r1', text: 'hi' }, role);
      await call(CHANNEL.chatUndoFact, { factId: 7 }, role);
    }
    await call(CHANNEL.chatSend, { requestId: 'r1', text: 'hi' }, 'chat', 'https://evil.example/');
    expect(sent).toEqual([]);
    expect(undone).toEqual([]);
    expect(await call(CHANNEL.chatSend, { requestId: 'r1', text: 'hi' }, 'chat')).toEqual({
      ok: true,
      data: { accepted: true },
    });
    expect(sent).toEqual(['hi']);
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
    expect(await secrets.getKey('opus')).toEqual({ kind: 'key', key: KEY });
  });

  it('the custom key is bound to the endpoint the user sees: refused unless it is still the stored one', async () => {
    const custom = { preset: 'openai-compatible', key: KEY, destination: CUSTOM_ORIGIN } as const;
    for (const ai of [
      {},
      { preset: 'haiku' as const },
      { preset: 'openai-compatible' as const, baseUrl: 'https://other.example.test/v1' },
      // A stored endpoint of another preset is not the custom endpoint.
      { preset: 'ollama' as const, baseUrl: 'http://127.0.0.1:11434' },
    ]) {
      const stale = rig({}, fakeSettings(ai));
      expect(await stale.call(CHANNEL.aiSetKey, custom), JSON.stringify(ai)).toEqual({
        ok: true,
        data: { ok: false, code: 'stale-destination' },
      });
    }
    expect(secrets.hasKey('openai-compatible', CUSTOM_ORIGIN)).toBe(false);
    const local = rig({}, fakeSettings({ preset: 'ollama', baseUrl: 'http://127.0.0.1:11434' }));
    expect(await local.call(CHANNEL.aiSetKey, { ...custom, destination: 'http://127.0.0.1:11434' })).toEqual({
      ok: true,
      data: { ok: false, code: 'stale-destination' },
    });
    const shown = rig({}, fakeSettings({ preset: 'openai-compatible', baseUrl: `${CUSTOM_ORIGIN}/v1` }));
    expect(await shown.call(CHANNEL.aiSetKey, custom)).toEqual({ ok: true, data: { ok: true } });
    expect(secrets.hasKey('openai-compatible', CUSTOM_ORIGIN)).toBe(true);
    const view = await shown.call(CHANNEL.aiGet, {});
    // The page shows this destination and sends it back with the key (M2-23).
    expect(view).toMatchObject({
      ok: true,
      data: { keyDestination: CUSTOM_ORIGIN, keySaved: { 'openai-compatible': true } },
    });
    expect(await local.call(CHANNEL.aiGet, {})).toMatchObject({ ok: true, data: { keyDestination: null } });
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
    await rig().call(CHANNEL.aiSetKey, { preset: 'opus', key: KEY });
    // Availability is read at open (and before each encrypt / decrypt): the next launch sees it gone.
    safe.available = false;
    secrets = await openReady();
    const { call } = rig();
    expect(await call(CHANNEL.aiGet, {})).toMatchObject({
      ok: true,
      data: { secrets: 'no-secrets', keySaved: { haiku: true, opus: true, 'openai-compatible': false } },
    });
    expect(await call(CHANNEL.aiClearKey, { preset: 'haiku' })).toEqual({ ok: true, data: { ok: true } });
    expect(secrets.hasKey('opus')).toBe(false);
  });
});

describe('ai:reset-keys (M2-23: «Reset keys» for a keys file this version cannot use)', () => {
  it('a locked file shows as keysLocked; reset moves it aside, tells the chat, and keys save again', async () => {
    writeFileSync(join(dir, 'secrets.json'), '{ not json');
    secrets = await openReady();
    const changed = vi.fn();
    const { call } = rig({ changed });
    expect(await call(CHANNEL.aiGet, {})).toMatchObject({ ok: true, data: { keysLocked: true } });
    expect(await call(CHANNEL.aiSetKey, { preset: 'haiku', key: KEY })).toEqual({
      ok: true,
      data: { ok: false, code: 'write-failed' },
    });
    expect(await call(CHANNEL.aiResetKeys, {})).toEqual({ ok: true, data: { ok: true } });
    expect(changed).toHaveBeenCalledOnce();
    expect(readFileSync(join(dir, 'secrets.json.bak'), 'utf8')).toBe('{ not json');
    expect(await call(CHANNEL.aiGet, {})).toMatchObject({ ok: true, data: { keysLocked: false } });
    expect(await call(CHANNEL.aiSetKey, { preset: 'haiku', key: KEY })).toEqual({ ok: true, data: { ok: true } });
  });

  it('a file that cannot be moved → write-failed, the chat is not told', async () => {
    mkdirSync(join(dir, 'secrets.json'));
    mkdirSync(join(dir, 'secrets.json.bak', 'inner'), { recursive: true });
    secrets = await openReady();
    const changed = vi.fn();
    expect(await rig({ changed }).call(CHANNEL.aiResetKeys, {})).toEqual({
      ok: true,
      data: { ok: false, code: 'write-failed' },
    });
    expect(changed).not.toHaveBeenCalled();
  });

  it('is a settings write: refused from the chat window, under SETTINGS_WRITE_RATE', async () => {
    await secrets.setKey('haiku', KEY);
    const { call } = rig();
    expect(await call(CHANNEL.aiResetKeys, {}, 'chat')).toEqual({ ok: false, code: 'forbidden' });
    expect(secrets.hasKey('haiku')).toBe(true);
    const answers: unknown[] = [];
    for (let i = 0; i < SETTINGS_WRITE_RATE.burst + 1; i += 1) answers.push(await call(CHANNEL.aiResetKeys, {}));
    expect(answers.at(-1)).toEqual({ ok: false, code: 'rate-limited' });
  });
});

describe('chat:open-settings (M2-23)', () => {
  it('the chat window asks main to open settings (at a section when given); other windows and bad sections are refused', async () => {
    const { call, settingsOpened } = rig();
    await call(CHANNEL.chatOpenSettings, {}, 'chat');
    await call(CHANNEL.chatOpenSettings, { section: 'memory' }, 'chat');
    expect(settingsOpened).toEqual([undefined, 'memory']);
    await call(CHANNEL.chatOpenSettings, {}, 'settings');
    await call(CHANNEL.chatOpenSettings, { section: 'memory' }, 'stage');
    await call(CHANNEL.chatOpenSettings, { x: 1 }, 'chat');
    await call(CHANNEL.chatOpenSettings, { section: 'keys' }, 'chat');
    expect(settingsOpened).toEqual([undefined, 'memory']);
  });
});

describe('ai:set: the merged settings are normalised per preset (M2-17 review)', () => {
  const ANTHROPIC = 'https://api.anthropic.com';
  const set = async (ai: Partial<Settings['ai']>, change: Record<string, unknown>) => {
    const settings = fakeSettings(ai);
    const answer = await rig({}, settings).call(CHANNEL.aiSet, change);
    return { answer, ai: settings.get().ai };
  };

  it('a written change tells the chat (its state, a request held for the disclosure); a refused one does not', async () => {
    const changed = vi.fn();
    const settings = fakeSettings({ preset: 'haiku' });
    const { call } = rig({ changed }, settings);
    await call(CHANNEL.aiSet, { preset: 'opus' });
    expect(changed).toHaveBeenCalledOnce();
    await call(CHANNEL.aiSet, { preset: 'ollama', baseUrl: 'https://not-loopback.example' });
    expect(changed).toHaveBeenCalledOnce();
  });

  it('a budget-only change writes the budget and answers the new view', async () => {
    const { answer, ai } = await set({ preset: 'haiku', disclosureAck: ANTHROPIC }, { dailyTokenBudget: 60_000 });
    expect(ai).toEqual({ ...DEFAULT_SETTINGS.ai, preset: 'haiku', disclosureAck: ANTHROPIC, dailyTokenBudget: 60_000 });
    expect(answer).toMatchObject({ ok: true, data: { ok: true, view: { preset: 'haiku', dailyTokenBudget: 60_000 } } });
  });

  it('a cloud → cloud change on the same origin keeps the disclosure ack; the model is the preset own', async () => {
    const { ai } = await set({ preset: 'haiku', disclosureAck: ANTHROPIC }, { preset: 'opus' });
    expect(ai).toEqual({ ...DEFAULT_SETTINGS.ai, preset: 'opus', disclosureAck: ANTHROPIC });
    const named = await set(
      { preset: 'haiku', disclosureAck: ANTHROPIC },
      { preset: 'opus', model: 'claude-opus-5-5' },
    );
    expect(named.ai).toEqual({ ...DEFAULT_SETTINGS.ai, preset: 'opus', disclosureAck: ANTHROPIC });
  });

  it('selecting a loopback destination clears the ack; a new preset gets its defaults unless sent with it', async () => {
    const custom = { preset: 'openai-compatible' as const, baseUrl: 'https://llm.example.test/v1', model: 'mine' };
    const ollama = await set({ ...custom, disclosureAck: ANTHROPIC }, { preset: 'ollama' });
    expect(ollama.ai).toEqual({
      ...DEFAULT_SETTINGS.ai,
      preset: 'ollama',
      model: null,
      baseUrl: 'http://127.0.0.1:11434',
      disclosureAck: null,
    });
    const sent = await set(
      { disclosureAck: ANTHROPIC },
      { preset: 'ollama', model: 'qwen3:8b', baseUrl: 'http://localhost:11500' },
    );
    expect(sent.ai).toMatchObject({ model: 'qwen3:8b', baseUrl: 'http://localhost:11500', disclosureAck: null });
    const loopbackCustom = await set(
      { preset: 'haiku', disclosureAck: ANTHROPIC },
      { preset: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1' },
    );
    expect(loopbackCustom.ai).toMatchObject({ baseUrl: 'http://127.0.0.1:1234/v1', model: null, disclosureAck: null });
    const back = await set({ ...custom, disclosureAck: ANTHROPIC }, { preset: 'haiku' });
    expect(back.ai).toEqual({ ...DEFAULT_SETTINGS.ai, preset: 'haiku', disclosureAck: ANTHROPIC });
  });

  it('a same-preset change keeps the other stored fields', async () => {
    const { ai } = await set(
      { preset: 'openai-compatible', baseUrl: 'https://llm.example.test/v1', model: 'a', disclosureAck: ANTHROPIC },
      { preset: 'openai-compatible', model: 'b' },
    );
    expect(ai).toMatchObject({ baseUrl: 'https://llm.example.test/v1', model: 'b', disclosureAck: ANTHROPIC });
  });

  it.each([
    ['a cloud preset with a base URL', { preset: 'haiku' }, { baseUrl: 'https://evil.example/v1' }],
    ['a cloud preset with another model', { preset: 'haiku' }, { model: 'claude-opus-5-5' }],
    ['selecting a cloud preset with a base URL', {}, { preset: 'opus', baseUrl: 'https://evil.example' }],
    ['a local preset on a non-loopback host', { preset: 'ollama' }, { baseUrl: 'https://ollama.example.test' }],
    ['a local preset without a base URL', { preset: 'ollama', baseUrl: 'http://127.0.0.1:11434' }, { baseUrl: null }],
    ['selecting the custom preset without an endpoint', { preset: 'haiku' }, { preset: 'openai-compatible' }],
    [
      'clearing the custom endpoint',
      { preset: 'openai-compatible', baseUrl: 'https://x.example/v1' },
      { baseUrl: null },
    ],
    ['a model with no preset chosen', {}, { model: 'm' }],
    ['a base URL with no preset chosen', {}, { baseUrl: 'https://x.example/v1' }],
  ] as const)('%s → invalid, nothing written', async (_name, ai, change) => {
    const settings = fakeSettings(ai);
    const before = JSON.stringify(settings.get());
    expect(await rig({}, settings).call(CHANNEL.aiSet, change)).toEqual({
      ok: true,
      data: { ok: false, code: 'invalid' },
    });
    expect(JSON.stringify(settings.get())).toBe(before);
  });
});

describe('ai:test (main preconditions, then the worker probe)', () => {
  it('the custom endpoint needs no saved key (keyless / loopback endpoints): it goes to the probe', async () => {
    const custom = fakeSettings({ preset: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1' });
    const probed = rig({ probe: () => Promise.resolve({ ok: false, code: 'auth' }) }, custom);
    expect(await probed.call(CHANNEL.aiTest, {})).toEqual({ ok: true, data: { ok: false, code: 'auth' } });
    safe.available = false;
    expect(await rig({ probe: () => Promise.resolve({ ok: true }) }, custom).call(CHANNEL.aiTest, {})).toEqual({
      ok: true,
      data: { ok: true },
    });
  });

  it('passes the probe answer through', async () => {
    const { call } = rig(
      { probe: () => Promise.resolve({ ok: false, code: 'local-down' }) },
      fakeSettings({ preset: 'ollama', baseUrl: 'http://127.0.0.1:11434' }),
    );
    expect(await call(CHANNEL.aiTest, {})).toEqual({ ok: true, data: { ok: false, code: 'local-down' } });
  });

  it.each([
    [{ preset: null }, 'no-provider'],
    [{ preset: 'haiku' as const }, 'no-key'],
  ])('%j → %s', async (ai, code) => {
    const { call } = rig({}, fakeSettings(ai));
    expect(await call(CHANNEL.aiTest, {})).toEqual({ ok: true, data: { ok: false, code } });
  });

  it('unreadable keys → no-secrets; Ollama needs no key and goes to the probe', async () => {
    safe.available = false;
    secrets = await openReady();
    expect(await rig({}, fakeSettings({ preset: 'opus' })).call(CHANNEL.aiTest, {})).toEqual({
      ok: true,
      data: { ok: false, code: 'no-secrets' },
    });
    const probed = rig(
      { probe: () => Promise.resolve({ ok: true }) },
      fakeSettings({ preset: 'ollama', baseUrl: 'http://127.0.0.1:11434' }),
    );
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

  it('chat sends and chips share CHAT_SEND_RATE; a refused call never reaches the handler', async () => {
    const started: string[] = [];
    const accept = (requestId: string) => {
      started.push(requestId);
      return { accepted: true } as const;
    };
    const { call } = rig({}, fakeSettings(), fakeDb(), {
      send: ({ requestId }) => accept(requestId),
      chip: ({ requestId }) => accept(requestId),
    });
    for (let i = 0; i < CHAT_SEND_RATE.burst; i++) {
      expect(await call(CHANNEL.chatSend, { requestId: `r${String(i)}`, text: 'hi' }, 'chat')).toEqual({
        ok: true,
        data: { accepted: true },
      });
    }
    expect(await call(CHANNEL.chatChip, { requestId: 'r9', chip: 'disk' }, 'chat')).toEqual({
      ok: false,
      code: 'rate-limited',
    });
    expect(started).toEqual(['r0', 'r1', 'r2'].slice(0, CHAT_SEND_RATE.burst));
    ms += 60_000;
    expect(await call(CHANNEL.chatChip, { requestId: 'r10', chip: 'disk' }, 'chat')).toMatchObject({ ok: true });
  });

  it('reads (ai:get, ai:usage, memory:list) share IPC_READ_RATE (M2-29 review)', async () => {
    const { call } = rig();
    const reads = [CHANNEL.aiGet, CHANNEL.aiUsage, CHANNEL.memoryList] as const;
    for (let i = 0; i < IPC_READ_RATE.burst; i++) {
      expect(await call(reads[i % reads.length] ?? CHANNEL.aiGet, {})).toMatchObject({ ok: true });
    }
    for (const channel of reads) expect(await call(channel, {})).toEqual({ ok: false, code: 'rate-limited' });
    ms += 60_000;
    expect(await call(CHANNEL.memoryList, {})).toMatchObject({ ok: true });
  });

  it('chat:get-state has its own IPC_READ_RATE budget', async () => {
    const { call } = rig();
    for (let i = 0; i < IPC_READ_RATE.burst; i++) {
      expect(await call(CHANNEL.chatGetState, {}, 'chat')).toMatchObject({ ok: true });
    }
    expect(await call(CHANNEL.chatGetState, {}, 'chat')).toEqual({ ok: false, code: 'rate-limited' });
    expect(await call(CHANNEL.aiGet, {})).toMatchObject({ ok: true });
  });

  it('chat abort / new / close share CHAT_CONTROL_RATE; a dropped send never reaches the handler', () => {
    const seen: string[] = [];
    const { call } = rig({}, fakeSettings(), fakeDb(), {
      abort: () => seen.push('abort'),
      newChat: () => seen.push('new'),
      close: () => seen.push('close'),
    });
    const sends = [
      [CHANNEL.chatAbort, { requestId: 'r1' }],
      [CHANNEL.chatNew, {}],
      [CHANNEL.chatClose, {}],
    ] as const;
    for (let i = 0; i <= CHAT_CONTROL_RATE.burst; i++) {
      const [channel, payload] = sends[i % sends.length] ?? sends[0];
      call(channel, payload, 'chat');
    }
    expect(seen).toHaveLength(CHAT_CONTROL_RATE.burst);
    ms += 60_000;
    call(CHANNEL.chatClose, {}, 'chat');
    expect(seen.at(-1)).toBe('close');
    expect(seen).toHaveLength(CHAT_CONTROL_RATE.burst + 1);
  });

  it('chat:privacy-ack is gated by CHAT_ACTION_RATE (shared with copy / undo)', () => {
    const acks: [string, boolean][] = [];
    const { call } = rig({}, fakeSettings(), fakeDb(), { ackPrivacy: (d, dev) => acks.push([d, dev]) });
    for (let i = 0; i <= CHAT_ACTION_RATE.burst; i++) {
      call(CHANNEL.chatPrivacyAck, { destination: 'https://api.anthropic.com', dev: true }, 'chat');
    }
    expect(acks).toHaveLength(CHAT_ACTION_RATE.burst);
    expect(acks[0]).toEqual(['https://api.anthropic.com', true]);
  });

  it('chat:handoff-transfer / -cancel (M4-16): the parsed draft reaches the handler; one CHAT_ACTION_RATE budget', async () => {
    const seen: unknown[] = [];
    const { call } = rig({}, fakeSettings(), fakeDb(), {
      transferHandoff: (request) => {
        seen.push(request);
        return { ok: true, handoffId: 3 };
      },
      cancelHandoff: (draftId) => seen.push(draftId),
    });
    expect(await call(CHANNEL.chatHandoffTransfer, { draftId: DRAFT, title: 'T', body: 'B' }, 'chat')).toEqual({
      ok: true,
      data: { ok: true, handoffId: 3 },
    });
    call(CHANNEL.chatHandoffCancel, { draftId: DRAFT }, 'chat');
    expect(seen).toEqual([{ draftId: DRAFT, title: 'T', body: 'B' }, DRAFT]);
    // Malformed: not a uuid, an extra field, an oversize body (raw cap = 2 × HANDOFF_BODY_MAX).
    for (const bad of [
      { draftId: 'd1', title: 'T', body: 'B' },
      { draftId: DRAFT, title: 'T', body: 'B', tainted: false },
      { draftId: DRAFT, title: 'T', body: 'x'.repeat(8_001) },
    ]) {
      expect(await call(CHANNEL.chatHandoffTransfer, bad, 'chat')).toEqual({ ok: false, code: 'invalid' });
    }
    for (let i = 0; i < CHAT_ACTION_RATE.burst; i++) call(CHANNEL.chatHandoffCancel, { draftId: DRAFT }, 'chat');
    expect(await call(CHANNEL.chatHandoffTransfer, { draftId: DRAFT, title: 'T', body: 'B' }, 'chat')).toEqual({
      ok: false,
      code: 'rate-limited',
    });
  });

  it('chat:notice-hold (M4-17): chat window only, strict, its own CHAT_CONTROL_RATE budget (never the close)', () => {
    const held: boolean[] = [];
    let closed = 0;
    const { call } = rig({}, fakeSettings(), fakeDb(), {
      noticeHold: (value) => held.push(value),
      close: () => {
        closed++;
      },
    });
    call(CHANNEL.chatNoticeHold, { held: true }, 'chat');
    call(CHANNEL.chatNoticeHold, { held: true }, 'settings');
    call(CHANNEL.chatNoticeHold, { held: 'yes' }, 'chat');
    call(CHANNEL.chatNoticeHold, { held: false, extra: 1 }, 'chat');
    expect(held).toEqual([true]);
    for (let i = 0; i < CHAT_CONTROL_RATE.burst + 5; i++) call(CHANNEL.chatNoticeHold, { held: i % 2 === 0 }, 'chat');
    expect(held).toHaveLength(CHAT_CONTROL_RATE.burst);
    call(CHANNEL.chatClose, {}, 'chat');
    expect(closed).toBe(1);
  });

  it('chat:notice-size (M4-24): chat window only, strict, a positive whole bounded height, its own budget', () => {
    const sizes: number[] = [];
    const held: boolean[] = [];
    const { call } = rig({}, fakeSettings(), fakeDb(), {
      noticeSize: (value) => sizes.push(value),
      noticeHold: (value) => held.push(value),
    });
    call(CHANNEL.chatNoticeSize, { heightDip: 140 }, 'chat');
    call(CHANNEL.chatNoticeSize, { heightDip: 140 }, 'settings');
    call(CHANNEL.chatNoticeSize, { heightDip: 0 }, 'chat');
    call(CHANNEL.chatNoticeSize, { heightDip: 12.5 }, 'chat');
    call(CHANNEL.chatNoticeSize, { heightDip: 100_000 }, 'chat');
    call(CHANNEL.chatNoticeSize, { heightDip: 140, extra: 1 }, 'chat');
    expect(sizes).toEqual([140]);
    for (let i = 0; i < CHAT_CONTROL_RATE.burst + 5; i++) call(CHANNEL.chatNoticeSize, { heightDip: 100 + i }, 'chat');
    expect(sizes).toHaveLength(CHAT_CONTROL_RATE.burst);
    call(CHANNEL.chatNoticeHold, { held: true }, 'chat');
    expect(held).toEqual([true]);
  });

  it('app:open-link: one channel for chat and settings, one rate budget, the handler gets the parsed url', () => {
    const { call, opened } = rig();
    for (let i = 0; i <= CHAT_ACTION_RATE.burst; i++) {
      call(CHANNEL.openLink, { url: `https://ollama.com/${String(i)}` }, i % 2 === 0 ? 'chat' : 'settings');
    }
    call(CHANNEL.openLink, { url: 'https://ollama.com/stage' }, 'stage');
    expect(opened).toEqual(Array.from({ length: CHAT_ACTION_RATE.burst }, (_, i) => `https://ollama.com/${String(i)}`));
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

  it('ai:usage: the measured cost per message = month cost per token × tokens per model reply, once enough replies exist', async () => {
    // 165 tokens cost 33 µUSD this month; the replies hold all of them.
    const usage = [row(monthStart, 100, 50, 30), row(today, 10, 5, 3)];
    const ask = async (measured: MeasuredReplies | undefined, preset: Settings['ai']['preset'] = 'haiku') => {
      const db = fakeDb([], usage, true, measured);
      const answer = await rig({}, fakeSettings({ preset }), db).call(CHANNEL.aiUsage, {});
      return { answer, db };
    };
    const n = MEASURED_HINT_MIN_MESSAGES;
    const enough = await ask({ replies: n, tokens: 165 });
    expect(enough.answer).toMatchObject({
      ok: true,
      data: { perMessage: { costMicroUsd: Math.round(33 / n), messages: n } },
    });
    // From the local month start (UTC here, tz 0).
    expect(enough.db.replyQueries).toEqual([monthStart * DAY_MS]);
    for (const measured of [{ replies: n - 1, tokens: 165 }, { replies: 0, tokens: 0 }, undefined]) {
      expect((await ask(measured)).answer).toMatchObject({ ok: true, data: { perMessage: null } });
    }
    // Another preset is selected now: this month's figure is not its cost.
    expect((await ask({ replies: n, tokens: 165 }, 'opus')).answer).toMatchObject({ data: { perMessage: null } });
    expect((await ask({ replies: n, tokens: 165 }, null)).answer).toMatchObject({ data: { perMessage: null } });
  });

  it('ai:usage: a month with usage of two providers has no measured cost per message', async () => {
    const opus: UsageRow = { ...row(today, 10, 5, 300), provider: 'opus', model: 'claude-opus-5-5' };
    const db = fakeDb([], [row(monthStart, 100, 50, 30), opus], true, {
      replies: MEASURED_HINT_MIN_MESSAGES,
      tokens: 165,
    });
    const answer = await rig({}, fakeSettings({ preset: 'haiku' }), db).call(CHANNEL.aiUsage, {});
    expect(answer).toMatchObject({ ok: true, data: { kind: 'ok', perMessage: null } });
  });

  it('ai:usage: tokens charged for failed or aborted turns (no reply row) do not raise the cost per message', async () => {
    // 150 tokens of replies + 150 tokens charged for unfinished steps; 60 µUSD in all.
    const usage = [row(monthStart, 200, 100, 60)];
    const n = MEASURED_HINT_MIN_MESSAGES;
    const db = fakeDb([], usage, true, { replies: n, tokens: 150 });
    const answer = await rig({}, fakeSettings({ preset: 'haiku' }), db).call(CHANNEL.aiUsage, {});
    // Only the replies' share: 60 × 150/300 = 30 µUSD over n replies (not 60 / n).
    expect(answer).toMatchObject({ data: { perMessage: { costMicroUsd: Math.round(30 / n), messages: n } } });
  });

  it('ai:usage: an unreadable table → unavailable', async () => {
    const { call } = rig({}, fakeSettings(), fakeDb([], 'unreadable'));
    expect(await call(CHANNEL.aiUsage, {})).toEqual({ ok: true, data: { kind: 'unavailable' } });
  });

  it('memory: list, delete one, clear the rest', async () => {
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
    expect(await call(CHANNEL.memoryClear, {})).toEqual({ ok: true, data: { ok: true, deleted: 2 } });
    expect(db.rows).toEqual([]);
  });

  it('memory:clear deletes every row, those the list skips included; an unwritable DB → not-stored', async () => {
    const db = fakeDb([fact(1, 'has a cat')]);
    db.hidden = 2;
    expect(await rig({}, fakeSettings(), db).call(CHANNEL.memoryClear, {})).toEqual({
      ok: true,
      data: { ok: true, deleted: 3 },
    });
    expect(db.hidden).toBe(0);
    const locked = fakeDb([fact(1, 'has a cat')], [], false);
    expect(await rig({}, fakeSettings(), locked).call(CHANNEL.memoryClear, {})).toEqual({
      ok: true,
      data: { ok: false, code: 'not-stored' },
    });
    expect(locked.rows).toHaveLength(1);
  });

  it('memory:update edits the fact (the user own now); not-found / duplicate / not-stored pass through', async () => {
    const db = fakeDb([fact(3, 'likes tea'), fact(2, 'has a cat')]);
    const changedAt = Date.UTC(2026, 11, 2, 12);
    const { call } = rig({}, fakeSettings(), db);
    expect(await call(CHANNEL.memoryUpdate, { id: 3, text: ' likes  green\u200b tea ' })).toEqual({
      ok: true,
      data: { ok: true },
    });
    expect(db.rows[0]).toEqual({ ...fact(3, 'likes green tea'), source: 'user', updatedAt: changedAt });
    expect(await call(CHANNEL.memoryUpdate, { id: 9, text: 'x' })).toEqual({
      ok: true,
      data: { ok: false, code: 'not-found' },
    });
    expect(await call(CHANNEL.memoryUpdate, { id: 2, text: 'LIKES GREEN TEA' })).toEqual({
      ok: true,
      data: { ok: false, code: 'duplicate' },
    });
    const locked = fakeDb([fact(3, 'likes tea')], [], false);
    expect(await rig({}, fakeSettings(), locked).call(CHANNEL.memoryUpdate, { id: 3, text: 'y' })).toEqual({
      ok: true,
      data: { ok: false, code: 'not-stored' },
    });
  });

  it('memory:update refuses text that looks like a secret (as remember_fact does); the fact is unchanged', async () => {
    const db = fakeDb([fact(3, 'likes tea')]);
    expect(await rig({}, fakeSettings(), db).call(CHANNEL.memoryUpdate, { id: 3, text: `my key ${KEY}` })).toEqual({
      ok: true,
      data: { ok: false, code: 'secret' },
    });
    expect(db.rows.map((f) => f.text)).toEqual(['likes tea']);
    // Full-width «ｓｋ－ａｎｔ－…» folds to a key under NFKC.
    const wide = 'my key ｓｋ－ａｎｔ－ａｐｉ０３Ａｂｃｄｅｆ';
    expect(await rig({}, fakeSettings(), db).call(CHANNEL.memoryUpdate, { id: 3, text: wide })).toEqual({
      ok: true,
      data: { ok: false, code: 'secret' },
    });
    expect(db.rows.map((f) => f.text)).toEqual(['likes tea']);
    // M2-29 review: a keyword with a value and a card-like digit run are refused too.
    for (const text of ['Пароль від пошти: kotyk', 'card 4111 1111 1111 1111']) {
      expect(await rig({}, fakeSettings(), db).call(CHANNEL.memoryUpdate, { id: 3, text })).toEqual({
        ok: true,
        data: { ok: false, code: 'secret' },
      });
    }
    expect(db.rows.map((f) => f.text)).toEqual(['likes tea']);
  });

  it('chat:undo-fact goes to the tool host and answers whether it undid', async () => {
    const { call, undone } = rig();
    expect(await call(CHANNEL.chatUndoFact, { factId: 7 }, 'chat')).toEqual({ ok: true, data: { undone: true } });
    expect(await call(CHANNEL.chatUndoFact, { factId: 8 }, 'chat')).toEqual({ ok: true, data: { undone: false } });
    expect(undone).toEqual([7, 8]);
  });
});
