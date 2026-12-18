// MenuService (plan M1-25, ADR 015): opens the radial menu window next to the character when the core asks, closes it
// whenever the behaviour leaves `menu` (hidden, a fall), pushes `menu:state`, and acts on `menu:action` — with the
// re-open and action floods cut in main.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as menuStateModule from '../../../src/main/menu/state.ts';
import { MENU_ACTIONS, MENU_REOPEN_GAP_MS, MENU_WINDOW_SIDE_DIP } from '../../../src/content/menu.ts';
import type { CoreState } from '../../../src/core/types.ts';
import { MenuService, type MenuServiceDeps } from '../../../src/main/menu/service.ts';
import type { MenuSwitching } from '../../../src/main/menu/state.ts';
import type { MenuBounds, MenuHooks } from '../../../src/main/windows/manager.ts';
import { IPC } from '../../../src/shared/ipc.ts';
import { rig, run, stubPack } from '../../fixtures/stage-controller.ts';

// Counts the state builds (a rebuild = gallery cells + serialisation), passing every call through.
vi.mock('../../../src/main/menu/state.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/menu/state.ts')>();
  return { ...actual, menuState: vi.fn(actual.menuState) };
});
const menuStateBuilds = vi.mocked(menuStateModule.menuState);

const packs = new Map(['pixmates.maid', 'pixmates.witch', 'pixmates.goth'].map((id) => [id, stubPack(id)]));

function harness(overrides: Partial<MenuServiceDeps> = {}) {
  let hooks: MenuHooks | undefined;
  let open = false;
  const opened: MenuBounds[] = [];
  const sent: [string, unknown][] = [];
  let kind: CoreState['behavior']['kind'] = 'idle';
  let switching: MenuSwitching = { kind: 'none' };
  const stage = {
    get core() {
      return { behavior: { kind } } as unknown as CoreState; // test stub: the service reads behavior.kind only
    },
    get active() {
      return 'pixmates.maid';
    },
    get menuSwitch() {
      return switching;
    },
    menuClosed: vi.fn(),
    requestSwitch: vi.fn(),
  };
  const windows = {
    openMenu: (bounds: MenuBounds, h: MenuHooks) => {
      if (open) return false;
      open = true;
      hooks = h;
      opened.push(bounds);
      return true;
    },
    closeMenu: () => {
      if (!open) return;
      open = false;
      hooks?.onClosed();
    },
    menuContents: () =>
      open
        ? { send: (channel: string, payload: unknown) => sent.push([channel, payload]), isDestroyed: () => false }
        : undefined,
  };
  const deps: MenuServiceDeps = {
    windows,
    stage,
    workArea: () => ({ x: 0, y: 0, width: 1920, height: 1032 }),
    gallery: () => [...packs.values()],
    switchable: () => [...packs.keys()],
    locale: () => 'uk',
    now: () => Date.now(),
    clock: () => performance.now(),
    hideStage: vi.fn(),
    showSettings: vi.fn(),
    ...overrides,
  };
  const menu = new MenuService(deps);
  const handlers = new Map<string, (request: unknown, role: 'menu') => void>();
  // test stub: register only calls `on(channel, handler)` on the router
  menu.register({
    on: (channel: string, handler: (r: unknown, role: 'menu') => void) => handlers.set(channel, handler),
  } as unknown as Parameters<MenuService['register']>[0]);
  const act = (action: unknown): void => {
    handlers.get('menu:action')?.(IPC['menu:action'].request.parse(action), 'menu');
  };
  /** The core entered `menu` and asked to open (OpenMenu), then the dispatch ended (syncMenu). */
  const openAt = (x: number, y: number): boolean => {
    kind = 'menu';
    const ok = menu.open(x, y);
    if (!ok) kind = 'idle';
    menu.sync();
    return ok;
  };
  return {
    menu,
    stage,
    deps,
    opened,
    sent,
    act,
    openAt,
    isOpen: () => open,
    hooks: () => hooks,
    setKind: (k: CoreState['behavior']['kind']) => {
      kind = k;
    },
    setSwitching: (s: MenuSwitching) => {
      switching = s;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('opening', () => {
  it('opens one window centred on the point (clamped to the work area) and refuses a second', () => {
    const h = harness();
    expect(h.openAt(900, 500)).toBe(true);
    expect(h.opened).toEqual([
      {
        x: 900 - MENU_WINDOW_SIDE_DIP / 2,
        y: 500 - MENU_WINDOW_SIDE_DIP / 2,
        width: MENU_WINDOW_SIDE_DIP,
        height: MENU_WINDOW_SIDE_DIP,
      },
    ]);
    expect(h.menu.open(900, 500)).toBe(false);
    expect(h.opened).toHaveLength(1);
  });

  it(`a re-open within ${String(MENU_REOPEN_GAP_MS)} ms of the last open or close opens nothing`, () => {
    const h = harness();
    h.openAt(900, 500);
    vi.advanceTimersByTime(MENU_REOPEN_GAP_MS + 1);
    h.act({ kind: 'close' });
    expect(h.isOpen()).toBe(false);
    vi.advanceTimersByTime(MENU_REOPEN_GAP_MS - 1);
    expect(h.openAt(900, 500)).toBe(false);
    vi.advanceTimersByTime(1);
    expect(h.openAt(900, 500)).toBe(true);
    expect(h.opened).toHaveLength(2);
  });

  it('reports the open latency at ready-to-show from the moment the core asked', () => {
    const onLatency = vi.fn();
    let t = 1_000;
    const h = harness({ onLatency, clock: () => t });
    h.openAt(900, 500);
    t = 1_180;
    h.hooks()?.onReady();
    expect(onLatency).toHaveBeenCalledWith(180);
  });
});

describe('a window that cannot be built', () => {
  it('opens nothing and logs the error name only (the controller then sends menu-closed)', () => {
    const warn = vi.fn();
    const h = harness({
      warn,
      windows: {
        openMenu: () => {
          throw new TypeError('C:\Users\someone\secret path');
        },
        closeMenu: () => undefined,
        menuContents: () => undefined,
      },
    });
    expect(h.openAt(900, 500)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('TypeError');
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('secret');
  });
});

describe('closing', () => {
  it('the window closing tells the core (menu-closed)', () => {
    const h = harness();
    h.openAt(900, 500);
    h.deps.windows.closeMenu();
    expect(h.stage.menuClosed).toHaveBeenCalledTimes(1);
  });

  it.each(['hidden', 'fall', 'drag', 'switch_out'] as const)('closes the window once the behaviour is %s', (kind) => {
    const h = harness();
    h.openAt(900, 500);
    h.setKind(kind);
    h.menu.sync();
    expect(h.isOpen()).toBe(false);
  });

  it('keeps it open while the behaviour stays menu', () => {
    const h = harness();
    h.openAt(900, 500);
    h.menu.sync();
    expect(h.isOpen()).toBe(true);
  });
});

describe('menu:state', () => {
  it('is pushed when the page loads, with the anchor, and again only when it changes', () => {
    const h = harness();
    h.openAt(30, 1000);
    expect(h.sent).toEqual([]);
    h.hooks()?.onLoad();
    expect(h.sent).toHaveLength(1);
    const [channel, state] = h.sent[0] ?? [];
    expect(channel).toBe('menu:state');
    expect(IPC['menu:state'].payload.safeParse(state).success).toBe(true);
    expect(state).toMatchObject({
      current: 'pixmates.maid',
      switching: { kind: 'none' },
      anchor: { x: 30, y: 1000 - (1032 - MENU_WINDOW_SIDE_DIP) },
    });
    h.menu.sync();
    expect(h.sent).toHaveLength(1);
    h.setSwitching({ kind: 'loading', key: 'pixmates.witch' });
    h.menu.sync();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]?.[1]).toMatchObject({ switching: { kind: 'loading', key: 'pixmates.witch' } });
  });

  it('an unchanged input (character, switch phase, targets, gallery) is not rebuilt or pushed again', () => {
    const h = harness();
    h.openAt(900, 500);
    h.hooks()?.onLoad();
    const builds = menuStateBuilds.mock.calls.length;
    for (let i = 0; i < 30; i++) h.menu.sync(); // one second of pointer dispatches
    expect(menuStateBuilds.mock.calls.length).toBe(builds);
    expect(h.sent).toHaveLength(1);
    h.setSwitching({ kind: 'loading', key: 'pixmates.witch' });
    h.menu.sync();
    expect(menuStateBuilds.mock.calls.length).toBe(builds + 1);
    h.menu.sync();
    expect(menuStateBuilds.mock.calls.length).toBe(builds + 1);
    h.setSwitching({ kind: 'loading', key: 'pixmates.witch' }); // a new object, the same phase
    h.menu.sync();
    expect(menuStateBuilds.mock.calls.length).toBe(builds + 1);
    expect(h.sent).toHaveLength(2);
  });

  it('a reloaded page gets the state again even when nothing changed', () => {
    const h = harness();
    h.openAt(900, 500);
    h.hooks()?.onLoad();
    h.hooks()?.onLoad();
    expect(h.sent).toHaveLength(2);
  });

  it('nothing is pushed before the page loads', () => {
    const h = harness();
    h.openAt(900, 500);
    h.setSwitching({ kind: 'loading', key: 'pixmates.witch' });
    h.menu.sync();
    expect(h.sent).toEqual([]);
  });
});

describe('menu:action', () => {
  it('switch asks the stage for a registered switch target only; the menu stays open to show the load', () => {
    const h = harness({ switchable: () => ['pixmates.maid', 'pixmates.witch'] });
    h.openAt(900, 500);
    h.act({ kind: 'switch', key: 'pixmates.witch' });
    h.act({ kind: 'switch', key: 'pixmates.goth' });
    h.act({ kind: 'switch', key: 'pixmates.nobody' });
    expect(h.stage.requestSwitch.mock.calls).toEqual([['pixmates.witch']]);
    expect(h.isOpen()).toBe(true);
  });

  it('hide closes the menu and hides the stage; settings closes it and opens settings; close closes it', () => {
    const h = harness();
    h.openAt(900, 500);
    h.act({ kind: 'hide' });
    expect(h.isOpen()).toBe(false);
    expect(h.deps.hideStage).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(MENU_REOPEN_GAP_MS);
    h.openAt(900, 500);
    h.act({ kind: 'settings' });
    expect(h.isOpen()).toBe(false);
    expect(h.deps.showSettings).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(MENU_REOPEN_GAP_MS);
    h.openAt(900, 500);
    h.act({ kind: 'close' });
    expect(h.isOpen()).toBe(false);
  });

  it('ignores actions while no menu window is open', () => {
    const h = harness();
    h.act({ kind: 'hide' });
    h.act({ kind: 'switch', key: 'pixmates.witch' });
    expect(h.deps.hideStage).not.toHaveBeenCalled();
    expect(h.stage.requestSwitch).not.toHaveBeenCalled();
  });

  it(`drops actions past ${String(MENU_ACTIONS.burst)} back to back`, () => {
    const h = harness();
    h.openAt(900, 500);
    for (let i = 0; i < 50; i++) h.act({ kind: 'switch', key: i % 2 === 0 ? 'pixmates.witch' : 'pixmates.goth' });
    expect(h.stage.requestSwitch).toHaveBeenCalledTimes(MENU_ACTIONS.burst);
  });

  it('each opened window gets its own action budget', () => {
    const h = harness();
    h.openAt(900, 500);
    for (let i = 0; i < MENU_ACTIONS.burst; i++) h.act({ kind: 'switch', key: 'pixmates.witch' });
    h.act({ kind: 'close' }); // past the burst: dropped
    expect(h.isOpen()).toBe(true);
    h.deps.windows.closeMenu();
    vi.advanceTimersByTime(MENU_REOPEN_GAP_MS);
    h.openAt(900, 500);
    for (let i = 0; i < MENU_ACTIONS.burst; i++) h.act({ kind: 'switch', key: 'pixmates.goth' });
    expect(h.stage.requestSwitch).toHaveBeenCalledTimes(2 * MENU_ACTIONS.burst);
  });

  it('after dispose nothing opens and actions do nothing', () => {
    const h = harness();
    h.menu.dispose();
    expect(h.openAt(900, 500)).toBe(false);
    h.act({ kind: 'hide' });
    expect(h.deps.hideStage).not.toHaveBeenCalled();
  });
});

describe('with the real stage controller and core', () => {
  function wired(build: () => void = () => undefined) {
    let open = false;
    let hooks: MenuHooks | undefined;
    const late: { menu?: MenuService } = {};
    const r = rig(
      {
        openMenu: (x, y) => late.menu?.open(x, y) ?? false,
        syncMenu: () => {
          late.menu?.sync();
        },
      },
      [stubPack('pixmates.maid')],
    );
    const menu = new MenuService({
      windows: {
        openMenu: (_bounds, h) => {
          build();
          if (open) return false;
          open = true;
          hooks = h;
          return true;
        },
        closeMenu: () => {
          if (!open) return;
          open = false;
          hooks?.onClosed();
        },
        menuContents: () => undefined,
      },
      stage: r.stage,
      workArea: () => r.display.workArea,
      gallery: () => [],
      switchable: () => [],
      locale: () => 'uk',
      now: () => Date.now(),
      clock: () => 0,
      hideStage: () => undefined,
      showSettings: () => undefined,
      warn: () => undefined,
    });
    late.menu = menu;
    r.stage.attach(r.window.win);
    run(0);
    /** Esc or focus loss: the window destroys itself (WindowManager), then reports closed. */
    const closeByUser = (): void => {
      open = false;
      hooks?.onClosed();
    };
    return { ...r, isOpen: () => open, closeByUser };
  }

  it('a forged right-click off the character opens nothing; over it the menu opens and the character attends', () => {
    const w = wired();
    w.send('stage:input', { kind: 'context-menu' });
    expect(w.isOpen()).toBe(false);
    w.send('stage:hit', { overOpaque: true });
    w.send('stage:input', { kind: 'context-menu' });
    expect(w.isOpen()).toBe(true);
    expect(w.stage.core?.behavior.kind).toBe('menu');
  });

  it('hiding the stage closes the menu window (hidden preempts menu)', () => {
    const w = wired();
    w.send('stage:hit', { overOpaque: true });
    w.send('stage:input', { kind: 'context-menu' });
    w.stage.setShown(false);
    expect(w.stage.core?.behavior.kind).toBe('hidden');
    expect(w.isOpen()).toBe(false);
  });

  it('a drag out of the menu closes the window; Esc / blur closing it returns the core to idle', () => {
    const w = wired();
    w.send('stage:hit', { overOpaque: true });
    w.send('stage:input', { kind: 'context-menu' });
    w.send('stage:input', { kind: 'drag-start' });
    expect(w.isOpen()).toBe(false);
    expect(w.stage.core?.behavior.kind).toBe('drag');
    w.send('stage:input', { kind: 'drag-end', x: 900, y: 1032, vx: 0, vy: 0 });
    run(5_000);
    w.send('stage:hit', { overOpaque: true });
    w.send('stage:input', { kind: 'context-menu' });
    expect(w.isOpen()).toBe(true);
    w.closeByUser();
    expect(w.stage.core?.behavior.kind).not.toBe('menu');
  });

  it('a window that throws while being built leaves the core out of menu (the step goes on)', () => {
    const w = wired(() => {
      throw new Error('window construction failed');
    });
    w.send('stage:hit', { overOpaque: true });
    w.send('stage:input', { kind: 'context-menu' });
    expect(w.isOpen()).toBe(false);
    expect(w.stage.core?.behavior.kind).not.toBe('menu');
    run(1_000);
    expect(w.stage.core?.behavior.kind).not.toBe('menu');
  });

  it('a refused open (the re-open gap) queues menu-closed: the core does not stay in menu', () => {
    const w = wired();
    w.send('stage:hit', { overOpaque: true });
    w.send('stage:input', { kind: 'context-menu' });
    expect(w.isOpen()).toBe(true);
    w.closeByUser();
    w.send('stage:input', { kind: 'context-menu' }); // < MENU_REOPEN_GAP_MS after the close
    expect(w.isOpen()).toBe(false);
    expect(w.stage.core?.behavior.kind).not.toBe('menu');
  });
});
