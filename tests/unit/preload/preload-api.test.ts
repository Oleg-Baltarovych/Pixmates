// M1-26 [security]: each preload exposes one small typed API as `window.pixmates` (rules/ipc.md): exactly the channels
// `src/shared/ipc.ts` lists for its window role, one named function per channel, never `ipcRenderer`, a generic
// send/invoke or the IpcRendererEvent; every `on*` hands the listener the payload only and returns an unsubscribe.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IPC, type ChannelName } from '../../../src/shared/ipc.ts';
import type { WindowRole } from '../../../src/shared/windows.ts';

type Handler = (...args: unknown[]) => unknown;

/** A stand-in for Electron's `contextBridge` + `ipcRenderer` that records which channel each call touches. */
const bridge = vi.hoisted(() => {
  const state = {
    exposed: new Map<string, unknown>(),
    listeners: new Map<string, Set<(...args: unknown[]) => void>>(),
    touched: [] as { op: 'send' | 'invoke' | 'on' | 'off'; channel: string; payload?: unknown }[],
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
  return bridge.state.exposed.get('pixmates') as Record<string, unknown>;
}

/** A valid sample argument per API function (shape only; main validates the real payloads). */
const SAMPLE_ARGS: Record<string, unknown[]> = {
  ping: ['nonce'],
  reportHit: [true],
  sendInput: [{ kind: 'click' }],
  reportLoaded: ['pixmates.maid', true],
  act: [{ kind: 'close' }],
};

/** Calls every exposed function (subscribing with a no-op) and returns the channels the preload touched. */
async function channelsOf(role: keyof typeof PRELOADS): Promise<Set<string>> {
  const api = await load(role);
  const call = (fn: unknown, name: string): void => {
    expect(typeof fn, name).toBe('function');
    const result: unknown = (fn as Handler)(...(name.startsWith('on') ? [() => undefined] : (SAMPLE_ARGS[name] ?? [])));
    if (name.startsWith('on')) expect(typeof result, `${name} returns an unsubscribe`).toBe('function');
  };
  for (const [key, value] of Object.entries(api)) {
    if (typeof value === 'function') call(value, key);
    else for (const [name, fn] of Object.entries(value as Record<string, unknown>)) call(fn, name);
  }
  return new Set(bridge.state.touched.map((t) => t.channel));
}

const channelsFor = (role: WindowRole): Set<string> =>
  new Set(
    (Object.keys(IPC) as ChannelName[]).filter((name) => (IPC[name].windows as readonly string[]).includes(role)),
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
    expect(Object.keys(api.stage as object).sort()).toEqual([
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
    expect(Object.keys(api.menu as object).sort()).toEqual(['act', 'onState']);
  });

  it.each(['chat', 'settings'] as const)('%s: ping only', async (role) => {
    expect(Object.keys(await load(role))).toEqual(['ping']);
  });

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
    const api = (await load('stage')).stage as Record<string, Handler>;
    api.reportHit?.(true);
    api.sendInput?.({ kind: 'drag-start' });
    api.reportLoaded?.('pixmates.goth', false);
    expect(bridge.state.touched).toEqual([
      { op: 'send', channel: 'stage:hit', payload: { overOpaque: true } },
      { op: 'send', channel: 'stage:input', payload: { kind: 'drag-start' } },
      { op: 'send', channel: 'stage:loaded', payload: { key: 'pixmates.goth', ok: false } },
    ]);
  });

  it('menu: act sends menu:action', async () => {
    const api = (await load('menu')).menu as Record<string, Handler>;
    api.act?.({ kind: 'switch', key: 'pixmates.witch' });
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
  ] as const)('%s.%s.%s (%s)', async (role, slice, name, channel) => {
    const api = (await load(role))[slice] as Record<string, (listener: Handler) => () => void>;
    const seen: unknown[][] = [];
    const subscribe = api[name];
    if (!subscribe) throw new Error(`${name} missing`);
    const off = subscribe((...args) => seen.push(args));
    const payload = { marker: channel };
    emit(channel, payload);
    expect(seen).toEqual([[payload]]);
    off();
    emit(channel, payload);
    expect(seen).toHaveLength(1);
    expect(bridge.state.listeners.get(channel)?.size ?? 0).toBe(0);
  });
});
