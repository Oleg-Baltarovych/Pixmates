// M1-26 [security]: each preload exposes one small typed API as `window.pixmates` (rules/ipc.md): exactly the channels
// `src/shared/ipc.ts` lists for its window role, one named function per channel, never `ipcRenderer`, a generic
// send/invoke or the IpcRendererEvent; every `on*` hands the listener the payload only and returns an unsubscribe.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IPC, isChannelName } from '../../../src/shared/ipc.ts';
import type { WindowRole } from '../../../src/shared/windows.ts';

type Handler = (...args: unknown[]) => unknown;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
// Only shape is known at runtime: the preload's real signatures are checked by its own typecheck.
const isHandler = (value: unknown): value is Handler => typeof value === 'function';

/** Narrows an exposed value to an object, failing the test (with what it was) when it is not one. */
function recordOf(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${what}: expected an object, got ${typeof value}`);
  return value;
}

/** Narrows an exposed value to a function, failing the test (with what it was) when it is not one. */
function handlerOf(value: unknown, what: string): Handler {
  if (!isHandler(value)) throw new Error(`${what}: expected a function, got ${typeof value}`);
  return value;
}

/** A stand-in for Electron's `contextBridge` + `ipcRenderer` that records which channel each call touches. */
const bridge = vi.hoisted(() => {
  const touched: { op: 'send' | 'invoke' | 'on' | 'off'; channel: string; payload?: unknown }[] = [];
  const state = {
    exposed: new Map<string, unknown>(),
    listeners: new Map<string, Set<(...args: unknown[]) => void>>(),
    touched,
  };
  const ipcRenderer = {
    send: (channel: string, payload: unknown) => state.touched.push({ op: 'send', channel, payload }),
    invoke: (channel: string, payload: unknown) => {
      state.touched.push({ op: 'invoke', channel, payload });
      return Promise.resolve({ ok: true, data: { nonce: 'n', version: '0' } });
    },
    on: (channel: string, handler: (...args: unknown[]) => void) => {
      state.touched.push({ op: 'on', channel });
      const set = state.listeners.get(channel) ?? new Set();
      set.add(handler);
      state.listeners.set(channel, set);
    },
    removeListener: (channel: string, handler: (...args: unknown[]) => void) => {
      state.touched.push({ op: 'off', channel });
      state.listeners.get(channel)?.delete(handler);
    },
  };
  return { state, ipcRenderer };
});

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, api: unknown) => bridge.state.exposed.set(key, api),
  },
  ipcRenderer: bridge.ipcRenderer,
}));

afterEach(() => {
  bridge.state.exposed.clear();
  bridge.state.listeners.clear();
  bridge.state.touched.length = 0;
  vi.resetModules();
});

const PRELOADS = {
  stage: () => import('../../../src/preload/stage.ts'),
  menu: () => import('../../../src/preload/menu.ts'),
  chat: () => import('../../../src/preload/chat.ts'),
  settings: () => import('../../../src/preload/settings.ts'),
} as const satisfies Partial<Record<WindowRole, () => Promise<unknown>>>;

async function load(role: keyof typeof PRELOADS): Promise<Record<string, unknown>> {
  await PRELOADS[role]();
  expect([...bridge.state.exposed.keys()]).toEqual(['pixmates']);
  return recordOf(bridge.state.exposed.get('pixmates'), 'window.pixmates');
}

/** A valid sample argument per API function (shape only; main validates the real payloads). */
const SAMPLE_ARGS: Record<string, unknown[]> = {
  ping: ['nonce'],
  reportHit: [true],
  sendInput: [{ kind: 'click' }],
  reportLoaded: ['pixmates.maid', true],
  act: [{ kind: 'close' }],
  // chat (M2-17)
  sendMessage: ['0b6f3c1e-2a4d-4c8e-9f10-7d2b5a6c8e91', 'Чому гальмує?'],
  chip: ['r-2', 'explain-clipboard'],
  abort: ['r-2'],
  newChat: [],
  copy: [12, 0],
  undoFact: [7],
  ackPrivacy: ['https://api.anthropic.com', true],
  openLink: ['https://platform.claude.com/settings/billing'],
  close: [],
  getState: [],
  openSettings: ['memory'],
  // settings, «General» (language switch LS-04)
  getLocale: [],
  setLocale: ['en'],
  // settings (M2-17)
  getAi: [],
  setAi: [{ preset: 'haiku' }],
  setKey: [{ preset: 'openai-compatible', key: ' sk-FAKE-key ', destination: 'https://llm.example.com' }],
  clearKey: ['opus'],
  resetKeys: [],
  testProvider: [],
  usage: [],
  listMemory: [],
  updateMemory: [3, 'likes green tea'],
  deleteMemory: [3],
  clearMemory: [],
  // chat, dev companion (M4-16)
  transferHandoff: ['0b6f3c1e-2a4d-4c8e-9f10-7d2b5a6c8e91', 'Fix the date test', 'Pin the clock.'],
  cancelHandoff: ['0b6f3c1e-2a4d-4c8e-9f10-7d2b5a6c8e91'],
  // chat, notice bubble (M4-17)
  noticeHold: [true],
  noticeSize: [180],
  // settings, dev companion (M4-16): no call carries a token, a path or a slug
  getDev: [],
  setDev: [{ hooks: true }],
  copySnippet: ['mcp-add'],
  rotateToken: [],
  newPort: [],
  pickRepo: [],
  confirmRepo: [],
  clearRepo: [],
  checkGh: [],
  checkConnection: [],
  withdrawHandoff: [2],
};

/** The arguments to call an exposed function with; a function without a `SAMPLE_ARGS` entry fails the test. */
function argsFor(name: string): unknown[] {
  if (name.startsWith('on')) return [() => undefined];
  const args = Object.hasOwn(SAMPLE_ARGS, name) ? SAMPLE_ARGS[name] : undefined;
  if (!args) throw new Error(`${name}: no SAMPLE_ARGS entry (add one for the new API function)`);
  return args;
}

/** Calls every exposed function (subscribing with a no-op) and returns the channels the preload touched. */
async function channelsOf(role: keyof typeof PRELOADS): Promise<Set<string>> {
  const api = await load(role);
  const call = (fn: unknown, name: string): void => {
    const result = handlerOf(fn, name)(...argsFor(name));
    if (name.startsWith('on')) expect(typeof result, `${name} returns an unsubscribe`).toBe('function');
  };
  for (const [key, value] of Object.entries(api)) {
    if (isHandler(value)) call(value, key);
    else for (const [name, fn] of Object.entries(recordOf(value, key))) call(fn, name);
  }
  return new Set(bridge.state.touched.map((t) => t.channel));
}

const channelsFor = (role: WindowRole): Set<string> =>
  new Set(
    Object.entries(IPC)
      .filter(([, contract]) => contract.windows.some((window: WindowRole) => window === role))
      .map(([name]) => name),
  );

/** Emits a main → renderer push the way Electron does: the IpcRendererEvent first, then the payload. */
const emit = (channel: string, payload: unknown): void => {
  const event = { sender: bridge.ipcRenderer, senderFrame: {}, ports: [] };
  for (const handler of bridge.state.listeners.get(channel) ?? []) handler(event, payload);
};

describe('preload API shape [security]', () => {
  it.each(['stage', 'menu', 'chat', 'settings'] as const)(
    '%s: uses exactly the channels its role has in the IPC registry',
    async (role) => {
      expect(await channelsOf(role)).toEqual(channelsFor(role));
    },
  );

  it('stage: ping + the stage slice, with one named function per stage channel', async () => {
    const api = await load('stage');
    expect(Object.keys(api).sort()).toEqual(['ping', 'stage']);
    expect(Object.keys(recordOf(api.stage, 'stage')).sort()).toEqual([
      'onCharacters',
      'onFrameState',
      'reportHit',
      'reportLoaded',
      'sendInput',
    ]);
  });

  it('menu: only the menu slice (no ping: app:ping does not list the menu role)', async () => {
    const api = await load('menu');
    expect(Object.keys(api)).toEqual(['menu']);
    expect(Object.keys(recordOf(api.menu, 'menu')).sort()).toEqual(['act', 'onState']);
  });

  it('chat: ping + the chat slice (M2-17)', async () => {
    const api = await load('chat');
    expect(Object.keys(api).sort()).toEqual(['chat', 'ping']);
    expect(Object.keys(recordOf(api.chat, 'chat')).sort()).toEqual([
      'abort',
      'ackPrivacy',
      'cancelHandoff',
      'chip',
      'close',
      'copy',
      'getState',
      'newChat',
      'noticeHold',
      'noticeSize',
      'onHandoff',
      'onNotice',
      'onState',
      'onStream',
      'openLink',
      'openSettings',
      'sendMessage',
      'transferHandoff',
      'undoFact',
    ]);
  });

  it('settings: ping + the settings slice, with no function that reads a key (M2-17)', async () => {
    const api = await load('settings');
    expect(Object.keys(api).sort()).toEqual(['ping', 'settings']);
    const names = Object.keys(recordOf(api.settings, 'settings')).sort();
    expect(names).toEqual([
      'checkConnection',
      'checkGh',
      'clearKey',
      'clearMemory',
      'clearRepo',
      'confirmRepo',
      'copySnippet',
      'deleteMemory',
      'getAi',
      'getDev',
      'getLocale',
      'listMemory',
      'newPort',
      'onDevStatus',
      'onShowSection',
      'openLink',
      'pickRepo',
      'resetKeys',
      'rotateToken',
      'setAi',
      'setDev',
      'setKey',
      'setLocale',
      'testProvider',
      'updateMemory',
      'usage',
      'withdrawHandoff',
    ]);
    expect(names.filter((name) => /getkey|readkey|haskey|gettoken|readtoken/iu.test(name))).toEqual([]);
  });

  it.each(['stage', 'menu', 'chat', 'settings'] as const)(
    '%s: every sample call sends a payload its contract accepts (preload ↔ main round trip)',
    async (role) => {
      await channelsOf(role);
      const sent = bridge.state.touched.filter((t) => t.op === 'send' || t.op === 'invoke');
      expect(sent.length).toBeGreaterThan(0);
      for (const { channel, payload } of sent) {
        const contract = isChannelName(channel) ? IPC[channel] : undefined;
        if (!contract || contract.kind === 'event') throw new Error(`${channel}: not a renderer → main channel`);
        expect(contract.request.safeParse(payload).success, `${channel} ${JSON.stringify(payload)}`).toBe(true);
      }
    },
  );

  it.each(['stage', 'menu', 'chat', 'settings'] as const)(
    '%s: exposes no ipcRenderer, no Electron object and no generic send/invoke/on',
    async (role) => {
      const api = await load(role);
      const values: unknown[] = Object.values(api).flatMap((v): unknown[] =>
        typeof v === 'object' && v !== null ? Object.values(v) : [v],
      );
      for (const value of values) {
        expect(typeof value).toBe('function');
        expect(value).not.toBe(bridge.ipcRenderer);
        for (const fn of Object.values(bridge.ipcRenderer)) expect(value).not.toBe(fn);
      }
      const names = Object.values(api).flatMap((v) => (typeof v === 'object' && v !== null ? Object.keys(v) : []));
      for (const generic of ['send', 'invoke', 'on', 'once', 'ipcRenderer', 'removeListener']) {
        expect(Object.keys(api)).not.toContain(generic);
        expect(names).not.toContain(generic);
      }
    },
  );
});

describe('sends go to their own channel with the given payload', () => {
  it('stage: hit, input, loaded', async () => {
    const api = recordOf((await load('stage')).stage, 'stage');
    handlerOf(api.reportHit, 'reportHit')(true);
    handlerOf(api.sendInput, 'sendInput')({ kind: 'drag-start' });
    handlerOf(api.reportLoaded, 'reportLoaded')('pixmates.goth', false);
    expect(bridge.state.touched).toEqual([
      { op: 'send', channel: 'stage:hit', payload: { overOpaque: true } },
      { op: 'send', channel: 'stage:input', payload: { kind: 'drag-start' } },
      { op: 'send', channel: 'stage:loaded', payload: { key: 'pixmates.goth', ok: false } },
    ]);
  });

  it('chat: copy without a block sends the message id only; the key-free settings sends keep their fields', async () => {
    const chat = recordOf((await load('chat')).chat, 'chat');
    void handlerOf(chat.copy, 'copy')(4);
    handlerOf(chat.abort, 'abort')('r-9');
    expect(bridge.state.touched).toEqual([
      { op: 'invoke', channel: 'chat:copy', payload: { messageId: 4 } },
      { op: 'send', channel: 'chat:abort', payload: { requestId: 'r-9' } },
    ]);
    bridge.state.touched.length = 0;
    vi.resetModules();
    bridge.state.exposed.clear();
    const settings = recordOf((await load('settings')).settings, 'settings');
    void handlerOf(settings.setKey, 'setKey')({ preset: 'haiku', key: 'sk-x' });
    void handlerOf(settings.setAi, 'setAi')({ dailyTokenBudget: 60_000 });
    expect(bridge.state.touched).toEqual([
      { op: 'invoke', channel: 'ai:set-key', payload: { preset: 'haiku', key: 'sk-x' } },
      { op: 'invoke', channel: 'ai:set', payload: { dailyTokenBudget: 60_000 } },
    ]);
  });

  it('menu: act sends menu:action', async () => {
    const api = recordOf((await load('menu')).menu, 'menu');
    handlerOf(api.act, 'act')({ kind: 'switch', key: 'pixmates.witch' });
    expect(bridge.state.touched).toEqual([
      { op: 'send', channel: 'menu:action', payload: { kind: 'switch', key: 'pixmates.witch' } },
    ]);
  });
});

describe('subscriptions get the payload only and unsubscribe', () => {
  it.each([
    ['stage', 'stage', 'onCharacters', 'stage:characters'],
    ['stage', 'stage', 'onFrameState', 'stage:frame-state'],
    ['menu', 'menu', 'onState', 'menu:state'],
    ['chat', 'chat', 'onStream', 'chat:stream'],
    ['chat', 'chat', 'onState', 'chat:state'],
    ['chat', 'chat', 'onNotice', 'chat:notice'],
    ['chat', 'chat', 'onHandoff', 'chat:handoff'],
    ['settings', 'settings', 'onDevStatus', 'dev:status'],
  ] as const)('%s.%s.%s (%s)', async (role, slice, name, channel) => {
    const api = recordOf((await load(role))[slice], slice);
    const seen: unknown[][] = [];
    const off = handlerOf(
      handlerOf(api[name], name)((...args: unknown[]) => seen.push(args)),
      `${name} unsubscribe`,
    );
    expect(off).not.toBe(bridge.ipcRenderer.removeListener);
    const payload = { marker: channel };
    emit(channel, payload);
    expect(seen).toEqual([[payload]]);
    off();
    emit(channel, payload);
    expect(seen).toHaveLength(1);
    expect(bridge.state.listeners.get(channel)?.size ?? 0).toBe(0);
  });
});
