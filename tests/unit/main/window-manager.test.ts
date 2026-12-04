// WindowManager (SPEC §3.1, rules/main.md): the stage always alive, chat kept, settings per use, and the radial menu
// window (plan M1-25, ADR 015) created on open, raised above the stage, destroyed on blur / Esc / close.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WindowRole } from '../../../src/shared/windows.ts';
import { WINDOW_ROLES } from '../../../src/shared/windows.ts';

type Listener = (...args: unknown[]) => void;

interface FakeWindow {
  role: WindowRole;
  options: Record<string, unknown>;
  destroyed: boolean;
  /** What `isFocused()` answers (the foreground lock may refuse `focus()`). */
  focused: boolean;
  calls: string[];
  emit(event: string, ...args: unknown[]): void;
  emitContents(event: string, ...args: unknown[]): void;
}

const created: FakeWindow[] = [];
let nextId = 1;

function fake(role: WindowRole, options: Record<string, unknown>) {
  const on = new Map<string, Listener[]>();
  const onContents = new Map<string, Listener[]>();
  const add = (map: Map<string, Listener[]>, event: string, listener: Listener) => {
    map.set(event, [...(map.get(event) ?? []), listener]);
  };
  const record: FakeWindow = {
    role,
    options,
    destroyed: false,
    focused: true,
    calls: [],
    emit: (event, ...args) => {
      for (const l of on.get(event) ?? []) l(...args);
    },
    emitContents: (event, ...args) => {
      for (const l of onContents.get(event) ?? []) l(...args);
    },
  };
  const win = {
    webContents: {
      id: nextId++,
      on: (event: string, l: Listener) => {
        add(onContents, event, l);
      },
      once: (event: string, l: Listener) => {
        add(onContents, event, l);
      },
    },
    on: (event: string, l: Listener) => {
      add(on, event, l);
    },
    once: (event: string, l: Listener) => {
      add(on, event, l);
    },
    isDestroyed: () => record.destroyed,
    destroy: () => {
      if (record.destroyed) return;
      record.destroyed = true;
      record.calls.push('destroy');
      record.emit('closed');
    },
    show: () => record.calls.push('show'),
    showInactive: () => record.calls.push('showInactive'),
    focus: () => record.calls.push('focus'),
    isFocused: () => record.focused,
    setBounds: (b: { x: number; y: number; width: number; height: number }) =>
      record.calls.push(`bounds:${String(b.x)},${String(b.y)},${String(b.width)},${String(b.height)}`),
    moveTop: () => record.calls.push('moveTop'),
    setAlwaysOnTop: (flag: boolean, level?: string) => record.calls.push(`top:${String(flag)}:${level ?? ''}`),
    hide: () => record.calls.push('hide'),
  };
  created.push(record);
  return win;
}

vi.mock('../../../src/main/windows/secure.ts', () => ({
  createSecureWindow: ({ role, window }: { role: WindowRole; window: Record<string, unknown> }) => fake(role, window),
}));
const { WindowManager } = await import('../../../src/main/windows/manager.ts');

const paths = { mainDir: '', dev: false, devServerUrl: undefined };
const bounds = { x: 100, y: 200, width: 490, height: 490 };
const hooks = () => ({ onReady: vi.fn(), onLoad: vi.fn(), onClosed: vi.fn() });
const menuWindow = () => created.find((w) => w.role === 'menu' && !w.destroyed);
const chatHooks = () => ({ onReady: vi.fn(), onLoad: vi.fn(), onCloseRequest: vi.fn(), onClosed: vi.fn() });
const chatWindow = () => created.find((w) => w.role === 'chat' && !w.destroyed);

beforeEach(() => {
  created.length = 0;
});

describe('WindowManager menu window (M1-25)', () => {
  it('creates the menu on open with the menu shape at the given bounds; windowOf / roleOf resolve it', () => {
    const windows = new WindowManager(paths, () => ({}));
    expect(windows.windowOf('menu')).toBeUndefined();
    expect(windows.openMenu(bounds, hooks())).toBe(true);
    const menu = menuWindow();
    expect(menu?.options).toMatchObject({
      ...bounds,
      transparent: true,
      frame: false,
      skipTaskbar: true,
      focusable: true,
      resizable: false,
      movable: false,
      alwaysOnTop: true,
    });
    // roleOf in main (index.ts) resolves through windowOf.
    const win = windows.windowOf('menu');
    expect(win).toBeDefined();
    const ids = WINDOW_ROLES.map((role) => windows.windowOf(role)?.webContents.id);
    expect(ids[WINDOW_ROLES.indexOf('menu')]).toBe(win?.webContents.id);
  });

  it('refuses a second menu while one is open', () => {
    const windows = new WindowManager(paths, () => ({}));
    expect(windows.openMenu(bounds, hooks())).toBe(true);
    expect(windows.openMenu(bounds, hooks())).toBe(false);
    expect(created.filter((w) => w.role === 'menu')).toHaveLength(1);
  });

  it('shows, raises above the stage and focuses at ready-to-show, then reports ready', () => {
    const windows = new WindowManager(paths, () => ({}));
    const h = hooks();
    windows.openMenu(bounds, h);
    const menu = menuWindow();
    expect(menu?.calls).toEqual([]);
    menu?.emit('ready-to-show');
    expect(menu?.calls).toEqual(['bounds:100,200,490,490', 'top:true:screen-saver', 'show', 'moveTop', 'focus']);
    expect(h.onReady).toHaveBeenCalledTimes(1);
    menu?.emitContents('did-finish-load');
    expect(h.onLoad).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'blur',
      (w: FakeWindow) => {
        w.emit('blur');
      },
    ],
    [
      'Esc before the page loaded',
      (w: FakeWindow) => {
        w.emitContents('before-input-event', { preventDefault: vi.fn() }, { type: 'keyDown', key: 'Escape' });
      },
    ],
    [
      'closeMenu',
      (_w: FakeWindow, windows: InstanceType<typeof WindowManager>) => {
        windows.closeMenu();
      },
    ],
    // After did-finish-load the page owns Esc: a crashed or hung page would leave Esc dead and the transparent
    // topmost window taking clicks (M1-31 security review).
    [
      'a page crash after load',
      (w: FakeWindow) => {
        w.emitContents('did-finish-load');
        w.emitContents('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
      },
    ],
    [
      'a hung page after load',
      (w: FakeWindow) => {
        w.emitContents('did-finish-load');
        w.emit('unresponsive');
      },
    ],
  ])('is destroyed on %s; the slot frees and onClosed runs once', (_name, close) => {
    const windows = new WindowManager(paths, () => ({}));
    const h = hooks();
    windows.openMenu(bounds, h);
    const menu = menuWindow();
    if (!menu) throw new Error('no menu');
    menu.emit('ready-to-show');
    close(menu, windows);
    expect(menu.destroyed).toBe(true);
    expect(windows.windowOf('menu')).toBeUndefined();
    expect(h.onClosed).toHaveBeenCalledTimes(1);
    windows.closeMenu();
    expect(h.onClosed).toHaveBeenCalledTimes(1);
    expect(windows.openMenu(bounds, hooks())).toBe(true);
  });

  it('a menu that shows without gaining focus is destroyed one tick later (blur / Esc could never close it)', () => {
    vi.useFakeTimers();
    try {
      const windows = new WindowManager(paths, () => ({}));
      const h = hooks();
      windows.openMenu(bounds, h);
      const menu = menuWindow();
      if (!menu) throw new Error('no menu');
      menu.focused = false; // foreground lock, or the user clicked elsewhere before ready-to-show
      menu.emit('ready-to-show');
      expect(menu.destroyed).toBe(false);
      vi.advanceTimersByTime(0);
      expect(menu.destroyed).toBe(true);
      expect(h.onClosed).toHaveBeenCalledTimes(1);
      expect(windows.windowOf('menu')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a focused menu stays open after the tick; one closed before the tick is left alone', () => {
    vi.useFakeTimers();
    try {
      const windows = new WindowManager(paths, () => ({}));
      windows.openMenu(bounds, hooks());
      const kept = menuWindow();
      kept?.emit('ready-to-show');
      vi.advanceTimersByTime(0);
      expect(kept?.destroyed).toBe(false);
      windows.closeMenu();
      const h = hooks();
      windows.openMenu(bounds, h);
      const closed = menuWindow();
      if (!closed) throw new Error('no menu');
      closed.focused = false;
      closed.emit('ready-to-show');
      windows.closeMenu();
      windows.openMenu(bounds, hooks()); // a newer menu owns the slot
      vi.advanceTimersByTime(0);
      expect(h.onClosed).toHaveBeenCalledTimes(1);
      expect(menuWindow()?.destroyed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Esc is taken from a page that has not loaded; other keys and key-ups pass', () => {
    const windows = new WindowManager(paths, () => ({}));
    windows.openMenu(bounds, hooks());
    const menu = menuWindow();
    const other = { preventDefault: vi.fn() };
    menu?.emitContents('before-input-event', other, { type: 'keyDown', key: 'Enter' });
    menu?.emitContents('before-input-event', other, { type: 'keyUp', key: 'Escape' });
    expect(other.preventDefault).not.toHaveBeenCalled();
    expect(menu?.destroyed).toBe(false);
    const esc = { preventDefault: vi.fn() };
    menu?.emitContents('before-input-event', esc, { type: 'keyDown', key: 'Escape' });
    expect(esc.preventDefault).toHaveBeenCalled();
    expect(menu?.destroyed).toBe(true);
  });

  it('once the page loaded, Esc goes to it (Esc closes the gallery first, M1-31): main neither takes nor closes', () => {
    const windows = new WindowManager(paths, () => ({}));
    windows.openMenu(bounds, hooks());
    const menu = menuWindow();
    menu?.emitContents('did-finish-load');
    const esc = { preventDefault: vi.fn() };
    menu?.emitContents('before-input-event', esc, { type: 'keyDown', key: 'Escape' });
    expect(esc.preventDefault).not.toHaveBeenCalled();
    expect(menu?.destroyed).toBe(false);
  });

  it('destroyAll destroys every window it created, the menu included', () => {
    const windows = new WindowManager(paths, () => ({}));
    windows.createStage();
    windows.createChat(bounds, false, chatHooks());
    windows.showSettings();
    const h = hooks();
    windows.openMenu(bounds, h);
    windows.destroyAll();
    expect(created.map((c) => [c.role, c.destroyed])).toEqual([
      ['stage', true],
      ['chat', true],
      ['settings', true],
      ['menu', true],
    ]);
    expect(h.onClosed).toHaveBeenCalledTimes(1);
  });
});

// M2-18 (ADR 017 §1): the chat bubble window — created hidden with the bubble shape, its close turned into a request
// (the owner hides), Esc main's only until the page loads, a dead page destroyed; shown above the stage.
describe('WindowManager chat bubble (M2-18)', () => {
  it('creates one hidden transparent bubble at the bounds; a second create is refused', () => {
    const windows = new WindowManager(paths, () => ({}));
    expect(windows.createChat(bounds, false, chatHooks())).toBe(true);
    expect(windows.createChat(bounds, false, chatHooks())).toBe(false);
    expect(chatWindow()?.options).toMatchObject({
      ...bounds,
      transparent: true,
      frame: false,
      skipTaskbar: true,
      focusable: true,
      alwaysOnTop: true,
    });
    expect(chatWindow()?.calls).toEqual([]);
  });

  it('in compat mode the bubble window is opaque (ADR 017 §1)', () => {
    const windows = new WindowManager(paths, () => ({}));
    windows.createChat(bounds, true, chatHooks());
    expect(chatWindow()?.options).toMatchObject({ ...bounds, transparent: false, frame: false, focusable: true });
    expect(chatWindow()?.options['backgroundColor']).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('ready-to-show re-applies the bounds and reports; show raises it above the stage and focuses it', () => {
    const windows = new WindowManager(paths, () => ({}));
    const h = chatHooks();
    windows.createChat(bounds, false, h);
    chatWindow()?.emit('ready-to-show');
    expect(h.onReady).toHaveBeenCalledOnce();
    windows.showChat();
    expect(chatWindow()?.calls).toEqual([
      'bounds:100,200,490,490',
      'top:true:screen-saver',
      'show',
      'moveTop',
      'focus',
    ]);
  });

  it('a close is prevented and handed to the owner, except at quit', () => {
    const windows = new WindowManager(paths, () => ({}));
    const h = chatHooks();
    windows.createChat(bounds, false, h);
    const event = { preventDefault: vi.fn() };
    chatWindow()?.emit('close', event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(h.onCloseRequest).toHaveBeenCalledOnce();
    windows.destroyAll();
    expect(h.onClosed).toHaveBeenCalledOnce();
  });

  it('Esc is main’s until the page loads; then the page owns it', () => {
    const windows = new WindowManager(paths, () => ({}));
    const h = chatHooks();
    windows.createChat(bounds, false, h);
    const chat = chatWindow();
    const esc = { preventDefault: vi.fn() };
    chat?.emitContents('before-input-event', esc, { type: 'keyDown', key: 'Escape' });
    expect(h.onCloseRequest).toHaveBeenCalledOnce();
    chat?.emitContents('did-finish-load');
    expect(h.onLoad).toHaveBeenCalledOnce();
    chat?.emitContents('before-input-event', { preventDefault: vi.fn() }, { type: 'keyDown', key: 'Escape' });
    expect(h.onCloseRequest).toHaveBeenCalledOnce();
  });

  it('a crashed or hung page is destroyed; hide / destroy act on the live bubble only', () => {
    const windows = new WindowManager(paths, () => ({}));
    const h = chatHooks();
    windows.createChat(bounds, false, h);
    windows.hideChat();
    expect(chatWindow()?.calls).toEqual(['hide']);
    chatWindow()?.emitContents('render-process-gone');
    expect(h.onClosed).toHaveBeenCalledOnce();
    expect(windows.windowOf('chat')).toBeUndefined();
    windows.hideChat();
    windows.destroyChat();
    windows.createChat(bounds, false, chatHooks());
    chatWindow()?.emit('unresponsive');
    expect(windows.windowOf('chat')).toBeUndefined();
  });
});
