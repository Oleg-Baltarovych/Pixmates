import { describe, expect, it, vi } from 'vitest';
import {
  checkMessage,
  sendEvent,
  IpcRouter,
  type IpcMainLike,
  type Sender,
  type SenderRegistry,
} from '../../../src/main/ipc/handle.ts';
import { CHANNEL, LIMITS, type PayloadOf } from '../../../src/shared/ipc.ts';
import type { WindowRole } from '../../../src/shared/windows.ts';

const URLS: Record<WindowRole, string> = {
  stage: 'app://renderer/stage/index.html',
  chat: 'app://renderer/chat/index.html',
  settings: 'app://renderer/settings/index.html',
  menu: 'app://renderer/menu/index.html',
};
const ID_OF: Record<WindowRole, number> = { stage: 1, chat: 2, settings: 3, menu: 4 };
const registry: SenderRegistry = {
  roleOf: (id) => (Object.keys(ID_OF) as WindowRole[]).find((role) => ID_OF[role] === id),
  expectedUrl: (role) => URLS[role],
};

const from = (role: WindowRole, overrides: Partial<Sender> = {}): Sender => ({
  webContentsId: ID_OF[role],
  frameUrl: URLS[role],
  isMainFrame: true,
  ...overrides,
});

describe('checkMessage', () => {
  it.each(['stage', 'chat', 'settings'] as const)('accepts a valid ping from %s', (role) => {
    expect(checkMessage(CHANNEL.ping, from(role), { nonce: 'n-1' }, registry)).toEqual({
      ok: true,
      data: { nonce: 'n-1' },
      role,
    });
  });

  it('ignores the query and hash of the sender URL', () => {
    const sender = from('stage', { frameUrl: `${URLS.stage}?x=1#y` });
    expect(checkMessage(CHANNEL.stageHit, sender, { overOpaque: true }, registry).ok).toBe(true);
  });

  it.each([
    ['an extra field', { nonce: 'n', extra: 1 }],
    ['a nonce over the limit', { nonce: 'x'.repeat(LIMITS.pingNonceMax + 1) }],
    ['an empty nonce', { nonce: '' }],
    ['a wrong type', { nonce: 42 }],
    ['no payload', undefined],
  ])('rejects a ping with %s as invalid', (_label, payload) => {
    expect(checkMessage(CHANNEL.ping, from('chat'), payload, registry)).toEqual({ ok: false, code: 'invalid' });
  });

  it('rejects an unknown channel as invalid', () => {
    expect(checkMessage('app:exec', from('stage'), {}, registry)).toEqual({ ok: false, code: 'invalid' });
    expect(checkMessage('__proto__', from('stage'), {}, registry)).toEqual({ ok: false, code: 'invalid' });
  });

  it.each([
    ['a window not allowed on the channel', CHANNEL.stageHit, from('chat')],
    ['an unknown web contents', CHANNEL.ping, from('stage', { webContentsId: 99 })],
    ['a foreign page in a known window', CHANNEL.ping, from('stage', { frameUrl: 'https://evil.example/' })],
    ['the page of another window', CHANNEL.ping, from('stage', { frameUrl: URLS.chat })],
    ['a sub-frame', CHANNEL.ping, from('stage', { isMainFrame: false })],
    ['a destroyed frame', CHANNEL.ping, from('stage', { frameUrl: undefined })],
  ])('rejects %s as forbidden', (_label, channel, sender) => {
    const payload = channel === CHANNEL.stageHit ? { overOpaque: true } : { nonce: 'n' };
    expect(checkMessage(channel, sender, payload, registry)).toEqual({ ok: false, code: 'forbidden' });
  });

  it('checks the sender before parsing (a forbidden sender learns nothing about the schema)', () => {
    expect(checkMessage(CHANNEL.stageInput, from('settings'), { bogus: true }, registry)).toEqual({
      ok: false,
      code: 'forbidden',
    });
  });

  it('accepts only the declared stage input kinds', () => {
    expect(checkMessage(CHANNEL.stageInput, from('stage'), { kind: 'drag-start' }, registry).ok).toBe(true);
    const dragEnd = { kind: 'drag-end', x: 1, y: 2, vx: 0, vy: 0 };
    expect(checkMessage(CHANNEL.stageInput, from('stage'), dragEnd, registry)).toEqual({
      ok: true,
      data: dragEnd,
      role: 'stage',
    });
    expect(checkMessage(CHANNEL.stageInput, from('stage'), { kind: 'drop-table' }, registry)).toEqual({
      ok: false,
      code: 'invalid',
    });
  });
});

describe('checkMessage: M1 channel roles (M1-17)', () => {
  const MESSAGES = {
    [CHANNEL.stageInput]: { kind: 'click' },
    [CHANNEL.stageLoaded]: { key: 'pixmates.maid', ok: true },
    [CHANNEL.menuAction]: { kind: 'close' },
  } as const;
  const SENDERS = {
    [CHANNEL.stageInput]: 'stage',
    [CHANNEL.stageLoaded]: 'stage',
    [CHANNEL.menuAction]: 'menu',
  } as const;
  const ROLES = ['stage', 'chat', 'settings', 'menu'] as const;

  it.each(Object.keys(MESSAGES) as (keyof typeof MESSAGES)[])('%s: only its own window may send', (channel) => {
    for (const role of ROLES) {
      const result = checkMessage(channel, from(role), MESSAGES[channel], registry);
      expect(result.ok, `${channel} from ${role}`).toBe(role === SENDERS[channel]);
      if (!result.ok) expect(result.code).toBe('forbidden');
    }
  });

  it('the menu window is held to its own page URL', () => {
    const action = MESSAGES[CHANNEL.menuAction];
    expect(checkMessage(CHANNEL.menuAction, from('menu', { frameUrl: URLS.stage }), action, registry).ok).toBe(false);
    expect(checkMessage(CHANNEL.menuAction, from('menu', { isMainFrame: false }), action, registry).ok).toBe(false);
  });

  it.each([CHANNEL.stageFrameState, CHANNEL.menuState, CHANNEL.stageCharacters])(
    '%s flows main → renderer only: a renderer sending on it is forbidden',
    (channel) => {
      for (const role of ROLES) {
        expect(checkMessage(channel, from(role), {}, registry)).toEqual({ ok: false, code: 'forbidden' });
      }
    },
  );
});

type InvokeListener = (event: unknown, payload: unknown) => Promise<unknown>;
type SendListener = (event: unknown, payload: unknown) => void;

function fakeIpcMain() {
  const invoke = new Map<string, InvokeListener>();
  const send = new Map<string, SendListener>();
  const ipcMain = {
    handle: (channel: string, listener: InvokeListener) => invoke.set(channel, listener),
    on: (channel: string, listener: SendListener) => send.set(channel, listener),
    removeHandler: (channel: string) => invoke.delete(channel),
    removeAllListeners: (channel: string) => send.delete(channel),
  };
  // Electron-shaped event from a sender.
  const event = (sender: Sender) => ({
    sender: { id: sender.webContentsId },
    senderFrame:
      sender.frameUrl === undefined ? null : { url: sender.frameUrl, parent: sender.isMainFrame ? null : {} },
  });
  // The fake implements only what IpcRouter calls; Electron's IpcMain overloads and event types are much wider.
  return { ipcMain: ipcMain as unknown as IpcMainLike, invoke, send, event };
}

describe('IpcRouter', () => {
  it('round-trips a valid invoke and returns typed errors otherwise', async () => {
    const fake = fakeIpcMain();
    const router = new IpcRouter(fake.ipcMain, registry);
    router.handle(CHANNEL.ping, ({ nonce }) => ({ nonce, version: '0.0.0' }));
    const call = fake.invoke.get(CHANNEL.ping);

    expect(await call?.(fake.event(from('chat')), { nonce: 'abc' })).toEqual({
      ok: true,
      data: { nonce: 'abc', version: '0.0.0' },
    });
    expect(await call?.(fake.event(from('chat')), { nonce: 'abc', x: 1 })).toEqual({ ok: false, code: 'invalid' });
    expect(await call?.(fake.event(from('chat', { webContentsId: 7 })), { nonce: 'abc' })).toEqual({
      ok: false,
      code: 'forbidden',
    });
  });

  it('turns a throwing handler or an off-contract response into internal, without the stack', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fake = fakeIpcMain();
    new IpcRouter(fake.ipcMain, registry).handle(CHANNEL.ping, () => {
      throw new Error('secret detail');
    });
    const result = await fake.invoke.get(CHANNEL.ping)?.(fake.event(from('stage')), { nonce: 'n' });
    expect(result).toEqual({ ok: false, code: 'internal' });
    expect(JSON.stringify(result)).not.toContain('secret');

    const fake2 = fakeIpcMain();
    new IpcRouter(fake2.ipcMain, registry).handle(CHANNEL.ping, () => ({ nonce: 'n', version: 'v'.repeat(100) }));
    expect(await fake2.invoke.get(CHANNEL.ping)?.(fake2.event(from('stage')), { nonce: 'n' })).toEqual({
      ok: false,
      code: 'internal',
    });
  });

  it('logs only the error name of a throwing handler, never its message or stack (M2-29 review)', async () => {
    const logged: unknown[][] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });
    const fake = fakeIpcMain();
    const router = new IpcRouter(fake.ipcMain, registry);
    router.handle(CHANNEL.ping, () => {
      throw new TypeError('secret detail at C:/Users/someone');
    });
    router.on(CHANNEL.stageHit, () => {
      // A thrown non-Error (a string) has no name to log.
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the case under test
      throw 'sk-ant-FAKE-thrown-string';
    });
    await fake.invoke.get(CHANNEL.ping)?.(fake.event(from('stage')), { nonce: 'n' });
    fake.send.get(CHANNEL.stageHit)?.(fake.event(from('stage')), { overOpaque: true });
    expect(logged).toEqual([
      ['[ipc] app:ping: handler failed (TypeError)'],
      ['[ipc] stage:hit: handler failed (unknown)'],
    ]);
  });

  it('delivers valid send messages and drops the rest', () => {
    const fake = fakeIpcMain();
    const router = new IpcRouter(fake.ipcMain, registry);
    const received: unknown[] = [];
    router.on(CHANNEL.stageHit, (request, role) => received.push([request, role]));
    const deliver = fake.send.get(CHANNEL.stageHit);

    deliver?.(fake.event(from('stage')), { overOpaque: true });
    deliver?.(fake.event(from('chat')), { overOpaque: true });
    deliver?.(fake.event(from('stage')), { overOpaque: 'yes' });
    expect(received).toEqual([[{ overOpaque: true }, 'stage']]);
  });

  it('rate-limits after the sender check and the parse: a refused call answers rate-limited, a dropped send is lost', async () => {
    const fake = fakeIpcMain();
    const router = new IpcRouter(fake.ipcMain, registry);
    let budget = 1;
    const rate = (): boolean => budget-- > 0;
    router.handle(CHANNEL.ping, ({ nonce }) => ({ nonce, version: '1' }), { rate });
    const received: unknown[] = [];
    router.on(CHANNEL.stageHit, (request) => received.push(request), { rate: () => received.length === 0 });
    const call = fake.invoke.get(CHANNEL.ping);

    // A forbidden sender or a malformed payload never spends the budget.
    expect(await call?.(fake.event(from('menu')), { nonce: 'n' })).toEqual({ ok: false, code: 'forbidden' });
    expect(await call?.(fake.event(from('chat')), { nonce: '' })).toEqual({ ok: false, code: 'invalid' });
    expect(await call?.(fake.event(from('chat')), { nonce: 'n' })).toEqual({
      ok: true,
      data: { nonce: 'n', version: '1' },
    });
    expect(await call?.(fake.event(from('chat')), { nonce: 'n' })).toEqual({ ok: false, code: 'rate-limited' });

    fake.send.get(CHANNEL.stageHit)?.(fake.event(from('stage')), { overOpaque: true });
    fake.send.get(CHANNEL.stageHit)?.(fake.event(from('stage')), { overOpaque: false });
    expect(received).toEqual([{ overOpaque: true }]);
  });

  it('refuses double registration and removes everything on dispose', () => {
    const fake = fakeIpcMain();
    const router = new IpcRouter(fake.ipcMain, registry);
    router.handle(CHANNEL.ping, ({ nonce }) => ({ nonce, version: '1' }));
    router.on(CHANNEL.stageInput, () => undefined);
    expect(() => {
      router.on(CHANNEL.stageInput, () => undefined);
    }).toThrow(/already registered/);

    router.dispose();
    expect(fake.invoke.size).toBe(0);
    expect(fake.send.size).toBe(0);
  });
});

describe('sendEvent (main → renderer, M1-17 security review)', () => {
  const frame: PayloadOf<'stage:frame-state'> = {
    seq: 1,
    key: 'pixmates.maid',
    anim: 'idle_a',
    facing: 'front',
    playback: 'fwd',
    motion: { kind: 'still', x: 10, y: 20 },
    sinceMs: 0,
    fx: [],
    visible: true,
    rest: 'anchor',
  };
  const rig = () => {
    const sent: { role: WindowRole; channel: string; payload: unknown }[] = [];
    const contents = (role: WindowRole) => ({
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => sent.push({ role, channel, payload }),
    });
    return { sent, resolve: (role: WindowRole) => contents(role) };
  };

  it('delivers a valid payload to a window the channel lists', () => {
    const { sent, resolve } = rig();
    expect(sendEvent(resolve, 'stage', CHANNEL.stageFrameState, frame)).toBe(true);
    expect(sent).toEqual([{ role: 'stage', channel: CHANNEL.stageFrameState, payload: frame }]);
  });

  it.each(['chat', 'settings', 'menu'] as const)('refuses to push stage:frame-state to the %s window', (role) => {
    const { sent, resolve } = rig();
    expect(sendEvent(resolve, role, CHANNEL.stageFrameState, frame)).toBe(false);
    expect(sent).toEqual([]);
  });

  it('refuses to push menu:state to the stage window', () => {
    const { sent, resolve } = rig();
    const state: PayloadOf<'menu:state'> = {
      items: [],
      characters: [
        {
          key: 'pixmates.maid',
          nameKey: 'character.maid.name',
          thumb: { url: 'app://characters/pixmates.maid/sprites/atlas.png', rect: { x: 0, y: 0, w: 48, h: 56 } },
        },
      ],
      current: 'pixmates.maid',
      switching: { kind: 'none' },
      anchor: { x: 0, y: 0 },
      locale: 'uk',
    };
    expect(sendEvent(resolve, 'menu', CHANNEL.menuState, state)).toBe(true);
    expect(sendEvent(resolve, 'stage', CHANNEL.menuState, state)).toBe(false);
    expect(sent.map((s) => s.role)).toEqual(['menu']);
  });

  it('sends nothing without a live window or with a payload outside the contract', () => {
    const { sent } = rig();
    expect(sendEvent(() => undefined, 'stage', CHANNEL.stageFrameState, frame)).toBe(false);
    const destroyed = { isDestroyed: () => true, send: () => sent.push({ role: 'stage', channel: '', payload: 0 }) };
    expect(sendEvent(() => destroyed, 'stage', CHANNEL.stageFrameState, frame)).toBe(false);
    const bad = { ...frame, seq: -1 };
    expect(sendEvent(rig().resolve, 'stage', CHANNEL.stageFrameState, bad)).toBe(false);
    expect(sent).toEqual([]);
  });
});
