// Sensors wired into the stage controller (plan M1-22): cadence from the core, reports into it, and the quit teardown
// that leaves no timer, hook or listener behind. Fake binding / powerMonitor, real core, fake timers.
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerLifecycle, type LifecycleApp, type QuitEvent } from '../../../src/main/app/lifecycle.ts';
import type { CharacterPack } from '../../../src/main/characters/registry.ts';
import type { DesktopBinding, PxRect, WinEventHook } from '../../../src/main/sensors/desktop.ts';
import type { PowerBinding, PowerEventName } from '../../../src/main/sensors/idle.ts';
import { StageController } from '../../../src/main/stage/controller.ts';
import { connectSensors, ownHandles } from '../../../src/main/stage/sensing.ts';
import type { Manifest } from '../../../src/shared/pack.ts';

const pack = (): CharacterPack => {
  const animations = { idle_a: { frames: 1, fps: 6, loop: true, origin: { x: 0, y: 0 } } };
  const manifest = { frameSize: { w: 48, h: 56 }, anchor: { x: 0.5, y: 1 }, scaleRef: 48, animations, fallbacks: {} };
  // test stub: the controller reads sizing, animations, fallbacks and anchor only
  return {
    id: 'pixmates.maid',
    dir: '',
    manifest: manifest as unknown as Manifest,
    atlas: 'sprites/atlas.png',
    atlasSize: { width: 48, height: 56 },
  };
};

/** One visible app window (physical px = DIP at scale 1) and live-hook bookkeeping. */
function fakeBinding() {
  const hooks: { live: boolean }[] = [];
  const bounds: PxRect = { left: 100, top: 400, right: 900, bottom: 900 };
  const binding: DesktopBinding = {
    topLevel: () => [42],
    isVisible: () => true,
    isMinimized: () => false,
    style: () => 0,
    exStyle: () => 0,
    isCloaked: () => false,
    className: () => 'AppWindow',
    bounds: () => bounds,
    isTopLevel: () => true,
    hook: (): WinEventHook => {
      const hook = { live: true };
      hooks.push(hook);
      return {
        failed: 0,
        unhook: () => {
          hook.live = false;
        },
      };
    },
  };
  return { binding, liveHooks: () => hooks.filter((h) => h.live).length };
}

function fakeMonitor(idleSeconds = 0) {
  const listeners = new Map<PowerEventName, Set<() => void>>();
  const monitor: PowerBinding = {
    getSystemIdleTime: () => idleSeconds,
    on: (event, listener) => {
      listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
    },
    removeListener: (event, listener) => {
      listeners.get(event)?.delete(listener);
    },
  };
  const count = (): number => [...listeners.values()].reduce((n, set) => n + set.size, 0);
  const emit = (event: PowerEventName): void => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener();
  };
  return { monitor, count, emit };
}

function fakeApp() {
  const listeners = new Map<string, (event: QuitEvent) => void>();
  let markReady = (): void => undefined;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const app: LifecycleApp = {
    on: (event: string, listener: (event: QuitEvent) => void) => listeners.set(event, listener),
    whenReady: () => ready,
    quit: () => undefined,
  };
  return { app, emit: (event: string) => listeners.get(event)?.({ preventDefault: () => undefined }), markReady };
}

const fakeWindow = (): BrowserWindow =>
  ({
    setIgnoreMouseEvents: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    on: vi.fn(),
    webContents: { on: vi.fn(), send: vi.fn(), isDestroyed: () => false },
  }) as unknown as BrowserWindow; // test stub: the controller touches only these members

const workArea = { x: 0, y: 0, width: 1920, height: 1032 };

function wire() {
  const desktop = fakeBinding();
  const power = fakeMonitor();
  const stage = new StageController({
    stage: () => undefined,
    display: () => ({ workArea, scaleFactor: 1 }),
    cursor: () => ({ x: 0, y: 0 }),
    now: () => Date.now(),
    seed: 3,
    characters: () => [{ key: 'pixmates.maid', pack: pack() }],
  });
  const { app, emit, markReady } = fakeApp();
  const started = registerLifecycle(app, {
    ready: () => {
      stage.attach(fakeWindow());
      const sensors = connectSensors(stage, {
        desktop: {
          binding: () => desktop.binding,
          toDip: (rect) => rect,
          workArea: () => workArea,
          ownHandles: () => [],
        },
        monitor: power.monitor,
      });
      return () => {
        sensors.dispose();
        stage.dispose();
      };
    },
    secondInstance: () => undefined,
    beforeQuit: () => undefined,
    willQuit: () => undefined,
  });
  return { stage, desktop, power, emit, markReady, started };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('sensors wired to the core (M1-20/21 → M1-22)', () => {
  it('the idle sensor is listening in the same tick as ready (first setRate from sensingOf)', async () => {
    const { power, markReady, started } = wire();
    markReady();
    await started;
    expect(power.count()).toBe(4);
  });

  it('window snapshots reach the core world; a lock puts the character to sleep', async () => {
    const { stage, power, markReady, started } = wire();
    markReady();
    await started;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(stage.core?.world.windows).toEqual([{ id: 'w1', rect: { x: 100, y: 400, width: 800, height: 500 } }]);
    power.emit('lock-screen');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(stage.core?.behavior.kind).toBe('sleep');
  });

  it('before-quit with both sensors running leaves no timer, hook or listener', async () => {
    const { desktop, power, emit, markReady, started } = wire();
    markReady();
    await started;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(desktop.liveHooks()).toBeGreaterThan(0);
    expect(power.count()).toBe(4);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    emit('before-quit');
    expect(desktop.liveHooks()).toBe(0);
    expect(power.count()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('ownHandles', () => {
  it('keeps the HWND of every 8-byte handle and drops missing or malformed ones', () => {
    const handle = (n: number): Buffer => {
      const buffer = Buffer.alloc(8);
      buffer.writeBigInt64LE(BigInt(n));
      return buffer;
    };
    expect(ownHandles([handle(42), undefined, Buffer.alloc(4), handle(7)])).toEqual([42, 7]);
  });
});
