// Language switch LS-04 (D-61): `settings:locale-get` / `-set` in main through the real `IpcRouter` with a fake
// `ipcMain`: only the settings page may call them, only `uk | en` with no extra keys reaches the service, and a write
// answers the locale now current.
import { describe, expect, it, vi } from 'vitest';
import { SETTINGS_WRITE_RATE } from '../../../src/content/ai.ts';
import { createLocaleService } from '../../../src/main/app/locale.ts';
import { registerLocaleIpc } from '../../../src/main/app/locale-ipc.ts';
import type { Locale } from '../../../src/main/i18n.ts';
import { IpcRouter, type IpcMainLike, type SenderRegistry } from '../../../src/main/ipc/handle.ts';
import { CHANNEL } from '../../../src/shared/ipc.ts';
import { WINDOW_ROLES, type WindowRole } from '../../../src/shared/windows.ts';

const URL_OF = (role: WindowRole): string => `app://renderer/${role}/index.html`;
const ID_OF: Record<WindowRole, number> = { stage: 1, chat: 2, settings: 3, menu: 4 };
const registry: SenderRegistry = {
  roleOf: (id) => WINDOW_ROLES.find((role) => ID_OF[role] === id),
  expectedUrl: URL_OF,
};
type Listener = (event: unknown, payload: unknown) => unknown;

function setup(stored: Locale | null = 'uk') {
  const handlers = new Map<string, Listener>();
  const ipcMain = {
    handle: (channel: string, listener: Listener) => handlers.set(channel, listener),
    on: (channel: string, listener: Listener) => handlers.set(channel, listener),
    removeHandler: (channel: string) => handlers.delete(channel),
    removeAllListeners: (channel: string) => handlers.delete(channel),
  };
  let value = stored;
  const save = vi.fn((change: { locale: Locale }) => {
    value = change.locale;
  });
  const locale = createLocaleService({
    settings: { get: () => ({ locale: value }), set: save },
    detect: () => ({ locale: 'en', source: 'system' }),
    log: () => undefined,
  });
  const changed = vi.fn();
  locale.onChange(changed);
  const now = 0;
  // The fake implements only what IpcRouter calls; Electron's IpcMain overloads and event types are much wider.
  registerLocaleIpc(new IpcRouter(ipcMain as unknown as IpcMainLike, registry), locale, () => now);
  const call = (channel: string, payload: unknown, role: WindowRole = 'settings') => {
    const listener = handlers.get(channel);
    if (!listener) throw new Error(`${channel} is not registered`);
    return listener({ sender: { id: ID_OF[role] }, senderFrame: { url: URL_OF(role), parent: null } }, payload);
  };
  return { call, save, changed };
}

describe('settings:locale-get / settings:locale-set', () => {
  it('get answers the stored choice, else the detected language', async () => {
    expect(await setup('uk').call(CHANNEL.settingsLocaleGet, {})).toEqual({ ok: true, data: { locale: 'uk' } });
    expect(await setup(null).call(CHANNEL.settingsLocaleGet, {})).toEqual({ ok: true, data: { locale: 'en' } });
  });

  it('set stores the choice, applies it (listeners) and answers the locale now current', async () => {
    const h = setup('uk');
    expect(await h.call(CHANNEL.settingsLocaleSet, { locale: 'en' })).toEqual({ ok: true, data: { locale: 'en' } });
    expect(h.save).toHaveBeenCalledWith({ locale: 'en' });
    expect(h.changed).toHaveBeenCalledWith('en');
    expect(await h.call(CHANNEL.settingsLocaleGet, {})).toEqual({ ok: true, data: { locale: 'en' } });
  });

  it.each([
    ['an unknown locale', { locale: 'de' }],
    ['a region tag', { locale: 'en-US' }],
    ['an extra key', { locale: 'en', system: true }],
    ['no locale', {}],
    ['not an object', 'en'],
  ])('set refuses %s; nothing is stored', async (_, payload) => {
    const h = setup('uk');
    expect(await h.call(CHANNEL.settingsLocaleSet, payload)).toMatchObject({ ok: false, code: 'invalid' });
    expect(h.save).not.toHaveBeenCalled();
  });

  it('get refuses a payload with keys', async () => {
    expect(await setup().call(CHANNEL.settingsLocaleGet, { locale: 'en' })).toMatchObject({ ok: false });
  });

  it.each(['chat', 'menu', 'stage'] as const)('the %s window may not call either', async (role) => {
    const h = setup('uk');
    expect(await h.call(CHANNEL.settingsLocaleSet, { locale: 'en' }, role)).toMatchObject({ ok: false });
    expect(await h.call(CHANNEL.settingsLocaleGet, {}, role)).toMatchObject({ ok: false });
    expect(h.save).not.toHaveBeenCalled();
  });

  it('writes are rate-limited (SETTINGS_WRITE_RATE)', async () => {
    const h = setup('uk');
    for (let i = 0; i < SETTINGS_WRITE_RATE.burst; i += 1) {
      await h.call(CHANNEL.settingsLocaleSet, { locale: i % 2 === 0 ? 'en' : 'uk' });
    }
    expect(await h.call(CHANNEL.settingsLocaleSet, { locale: 'en' })).toEqual({ ok: false, code: 'rate-limited' });
  });
});
