import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_SENSING } from '../../../src/content/desktop.ts';
import { INPUT_LIMITS } from '../../../src/content/behavior.ts';
import type { DesktopWindow, Rect } from '../../../src/core/types.ts';
import {
  DesktopSensor,
  WIN_EVENT,
  hwndOf,
  type DesktopBinding,
  type DesktopSensorDeps,
  type Hwnd,
  type PxRect,
  type WinEvent,
} from '../../../src/main/sensors/desktop.ts';

/** One top-level window as the fake binding reports it; an ordinary visible app window by default. */
interface FakeWindow {
  hwnd: Hwnd;
  bounds: PxRect | null;
  visible?: boolean;
  minimized?: boolean;
  childOrTool?: boolean;
  owned?: boolean;
  cloaked?: boolean;
  className?: string;
}

const SCALE_FACTOR = 1.25;
/** 1920 × 1080 px at 125 % with a 60-px taskbar: work area 1536 × 816 DIP at the screen origin. */
const WORK_AREA: Rect = { x: 0, y: 0, width: 1536, height: 816 };

const px = (left: number, top: number, right: number, bottom: number): PxRect => ({ left, top, right, bottom });

function fakeBinding(initial: FakeWindow[]) {
  const state = {
    windows: initial,
    enumerations: 0,
    hooks: 0,
    unhooks: 0,
    onEvent: undefined as ((event: WinEvent) => void) | undefined,
    hookFails: false,
    enumerateThrows: false,
  };
  const find = (hwnd: Hwnd): FakeWindow | undefined => state.windows.find((w) => w.hwnd === hwnd);
  const binding: DesktopBinding = {
    topLevel: () => {
      if (state.enumerateThrows) throw new Error('EnumWindows failed');
      state.enumerations++;
      return state.windows.map((w) => w.hwnd);
    },
    isVisible: (h) => find(h)?.visible ?? find(h) !== undefined,
    isMinimized: (h) => find(h)?.minimized ?? false,
    isChildOrTool: (h) => find(h)?.childOrTool ?? false,
    isOwned: (h) => find(h)?.owned ?? false,
    isCloaked: (h) => find(h)?.cloaked ?? false,
    className: (h) => find(h)?.className ?? 'AppWindow',
    bounds: (h) => find(h)?.bounds ?? null,
    isTopLevel: (h) => find(h) !== undefined,
    hook: (onEvent) => {
      if (state.hookFails) return null;
      state.hooks++;
      state.onEvent = onEvent;
      return () => {
        state.unhooks++;
        state.onEvent = undefined;
      };
    },
  };
  const fire = (event: number, hwnd: Hwnd, idObject: number = WIN_EVENT.objWindow): void => {
    state.onEvent?.({ event, hwnd, idObject, idChild: WIN_EVENT.childSelf });
  };
  return { state, binding, fire };
}

function makeSensor(windows: FakeWindow[], overrides: Partial<DesktopSensorDeps> = {}) {
  const fake = fakeBinding(windows);
  const snapshots: (readonly DesktopWindow[])[] = [];
  const warn = vi.fn<(message: string) => void>();
  const sensor = new DesktopSensor({
    binding: () => fake.binding,
    // screen.screenToDipRect on one display at the origin: divide by the scale factor.
    toDip: (r) => ({
      x: r.x / SCALE_FACTOR,
      y: r.y / SCALE_FACTOR,
      width: r.width / SCALE_FACTOR,
      height: r.height / SCALE_FACTOR,
    }),
    workArea: () => WORK_AREA,
    ownHandles: () => [],
    onWindows: (w) => snapshots.push(w),
    warn,
    ...overrides,
  });
  return { sensor, fake, snapshots, warn, last: () => snapshots.at(-1) };
}

const rects = (windows: readonly DesktopWindow[] | undefined) => windows?.map((w) => w.rect);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('DesktopSensor snapshot', () => {
  it('converts physical px to overlay DIP with integer edges, front to back', () => {
    const { sensor, last } = makeSensor([
      { hwnd: 11, bounds: px(250, 500, 1250, 1000) },
      // 251 / 1.25 = 200.8 → 201; 1001 / 1.25 = 800.8 → 801; right 1499 → 1199.2 → 1199.
      { hwnd: 12, bounds: px(251, 400, 1499, 1001) },
    ]);
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(rects(last())).toEqual([
      { x: 200, y: 400, width: 800, height: 400 },
      { x: 201, y: 320, width: 998, height: 481 },
    ]);
  });

  it('measures from the work-area origin (overlay DIP)', () => {
    const { sensor, last } = makeSensor([{ hwnd: 11, bounds: px(250, 500, 1250, 1000) }], {
      workArea: () => ({ x: 48, y: 30, width: 1488, height: 786 }),
    });
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(rects(last())).toEqual([{ x: 152, y: 370, width: 800, height: 400 }]);
  });

  it('drops invisible, minimised, child/tool, owned, cloaked, shell, own and boundless windows', () => {
    const good = { hwnd: 1, bounds: px(0, 500, 500, 900) };
    const { sensor, last } = makeSensor(
      [
        { hwnd: 2, bounds: px(0, 100, 500, 400), visible: false },
        { hwnd: 3, bounds: px(0, 100, 500, 400), minimized: true },
        { hwnd: 4, bounds: px(0, 100, 500, 400), childOrTool: true },
        { hwnd: 5, bounds: px(0, 100, 500, 400), owned: true },
        { hwnd: 6, bounds: px(0, 100, 500, 400), cloaked: true },
        { hwnd: 7, bounds: px(0, 0, 1920, 1080), className: 'Progman' },
        { hwnd: 8, bounds: px(0, 1020, 1920, 1080), className: 'Shell_TrayWnd' },
        { hwnd: 9, bounds: px(0, 100, 500, 400) },
        { hwnd: 10, bounds: null },
        good,
      ],
      { ownHandles: () => [9] },
    );
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(rects(last())).toEqual([{ x: 0, y: 400, width: 400, height: 320 }]);
  });

  it('drops windows that are empty after snapping and those wholly outside the work area', () => {
    const { sensor, last } = makeSensor([
      { hwnd: 1, bounds: px(100, 100, 100, 400) }, // zero width
      { hwnd: 2, bounds: px(100, 100, 100.4, 400) }, // < 1 DIP: snaps to zero width
      { hwnd: 3, bounds: px(-32000, -32000, -31840, -31973) }, // parked minimised position
      { hwnd: 4, bounds: px(1920, 0, 3840, 1080) }, // another monitor on the right
      { hwnd: 5, bounds: px(0, 1020, 600, 1080) }, // only over the taskbar
      { hwnd: 6, bounds: px(0, 500, 500, 900) },
    ]);
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(rects(last())).toEqual([{ x: 0, y: 400, width: 400, height: 320 }]);
  });

  it('clips a window that reaches past the work area to just outside it (its top there is never a surface)', () => {
    const { sensor, last } = makeSensor([
      { hwnd: 1, bounds: px(-40000, -500, 40000, 600) }, // huge, top above the screen
      { hwnd: 2, bounds: px(1500, 800, 9000, 9000) }, // past the right and the bottom
    ]);
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(rects(last())).toEqual([
      { x: -1, y: -1, width: 1538, height: 481 },
      { x: 1200, y: 640, width: 337, height: 177 },
    ]);
  });

  it('drops a rect the DIP conversion makes non-finite', () => {
    const { sensor, last } = makeSensor([{ hwnd: 1, bounds: px(0, 500, 500, 900) }], {
      toDip: () => ({ x: Number.NaN, y: 0, width: 10, height: 10 }),
    });
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(last()).toEqual([]);
  });

  it('keeps at most INPUT_LIMITS.windows, the front-most', () => {
    const many = Array.from({ length: INPUT_LIMITS.windows + 6 }, (_, i) => ({
      hwnd: 100 + i,
      bounds: px(i, 100 + i, 500 + i, 600 + i),
    }));
    const { sensor, last } = makeSensor(many);
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(last()).toHaveLength(INPUT_LIMITS.windows);
    expect(last()?.[0]?.rect.x).toBe(0);
    expect(last()?.at(-1)?.rect.x).toBe(Math.round((INPUT_LIMITS.windows - 1) / SCALE_FACTOR));
  });

  it('gives opaque ids, stable per window, never the handle; a destroyed handle that comes back gets a new id', () => {
    const windows: FakeWindow[] = [
      { hwnd: 0x1a2b, bounds: px(0, 500, 500, 900) },
      { hwnd: 0x3c4d, bounds: px(600, 500, 1100, 900) },
    ];
    const { sensor, fake, snapshots } = makeSensor(windows);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    const first = snapshots.at(-1)?.map((w) => w.id) ?? [];
    expect(new Set(first).size).toBe(2);
    for (const id of first) {
      expect(id).not.toContain(String(0x1a2b));
      expect(id).not.toContain(String(0x3c4d));
      expect(id.toLowerCase()).not.toContain('1a2b');
    }
    // Moves keep the id.
    windows[0] = { hwnd: 0x1a2b, bounds: px(0, 400, 500, 900) };
    fake.fire(WIN_EVENT.locationChange, 0x1a2b);
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.coalesceMs);
    expect(snapshots.at(-1)?.map((w) => w.id)).toEqual(first);
    // Destroyed, then the handle is reused by a new window at once.
    fake.fire(WIN_EVENT.destroy, 0x1a2b);
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.coalesceMs);
    const after = snapshots.at(-1)?.map((w) => w.id) ?? [];
    expect(after[1]).toBe(first[1]);
    expect(after[0]).not.toBe(first[0]);
  });
});

describe('DesktopSensor cadence (SetSensing)', () => {
  const one: FakeWindow[] = [{ hwnd: 1, bounds: px(0, 500, 500, 900) }];

  it('is off until asked: no enumeration, no hook, no timer', () => {
    const { fake } = makeSensor(one);
    vi.advanceTimersByTime(60_000);
    expect(fake.state.enumerations).toBe(0);
    expect(fake.state.hooks).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['slow', 'fast'] as const)('off → %s takes a snapshot at once and sends it even when empty', (rate) => {
    const { sensor, snapshots } = makeSensor([]);
    sensor.setRate(rate);
    vi.advanceTimersByTime(0);
    expect(snapshots).toEqual([[]]);
  });

  it('a snapshot is sent on every wake, even unchanged since the last one', () => {
    const { sensor, snapshots } = makeSensor(one);
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    sensor.setRate('off');
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toEqual(snapshots[0]);
  });

  it.each(['slow', 'fast'] as const)('%s re-lists every refreshMs and sends only changes', (rate) => {
    const windows = [...one];
    const { sensor, fake, snapshots } = makeSensor(windows);
    sensor.setRate(rate);
    vi.advanceTimersByTime(0);
    const { refreshMs } = DESKTOP_SENSING[rate];
    vi.advanceTimersByTime(refreshMs * 3);
    expect(fake.state.enumerations).toBe(4);
    expect(snapshots).toHaveLength(1);
    windows[0] = { hwnd: 1, bounds: px(0, 400, 500, 900) };
    vi.advanceTimersByTime(refreshMs - 1);
    expect(snapshots).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(snapshots).toHaveLength(2);
    expect(rects(snapshots[1])).toEqual([{ x: 0, y: 320, width: 400, height: 400 }]);
  });

  it('slow ↔ fast re-arms the refresh at the new period without an extra snapshot', () => {
    const { sensor, fake } = makeSensor(one);
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    expect(fake.state.enumerations).toBe(1);
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.refreshMs);
    expect(fake.state.enumerations).toBe(2);
    sensor.setRate('slow');
    vi.advanceTimersByTime(DESKTOP_SENSING.slow.refreshMs - 1);
    expect(fake.state.enumerations).toBe(2);
    vi.advanceTimersByTime(1);
    expect(fake.state.enumerations).toBe(3);
    expect(fake.state.hooks).toBe(1);
  });

  it('off unhooks and stops every timer; a later event does nothing', () => {
    const { sensor, fake } = makeSensor(one);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    const onEvent = fake.state.onEvent;
    sensor.setRate('off');
    expect(fake.state.unhooks).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    onEvent?.({ event: WIN_EVENT.locationChange, hwnd: 1, idObject: 0, idChild: 0 });
    vi.advanceTimersByTime(60_000);
    expect(fake.state.enumerations).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the same rate twice changes nothing', () => {
    const { sensor, fake } = makeSensor(one);
    sensor.setRate('fast');
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    expect(fake.state.enumerations).toBe(1);
    expect(fake.state.hooks).toBe(1);
  });

  it('refresh() re-lists at once while on and is a no-op while off', () => {
    const windows = [...one];
    const { sensor, fake, snapshots } = makeSensor(windows);
    sensor.refresh();
    vi.advanceTimersByTime(0);
    expect(fake.state.enumerations).toBe(0);
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    windows[0] = { hwnd: 1, bounds: px(0, 400, 500, 900) };
    sensor.refresh();
    vi.advanceTimersByTime(0);
    expect(fake.state.enumerations).toBe(2);
    expect(snapshots).toHaveLength(2);
    expect(sensor.windows).toEqual(snapshots[1]);
  });

  it('dispose unhooks, clears timers and stays off', () => {
    const { sensor, fake } = makeSensor(one);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    fake.fire(WIN_EVENT.locationChange, 1);
    sensor.dispose();
    sensor.dispose();
    expect(fake.state.unhooks).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    sensor.setRate('fast');
    vi.advanceTimersByTime(60_000);
    expect(fake.state.enumerations).toBe(1);
  });
});

describe('DesktopSensor WinEvents', () => {
  it.each(['fast', 'slow'] as const)('%s: a burst of relevant events gives one re-list after coalesceMs', (rate) => {
    const windows: FakeWindow[] = [{ hwnd: 1, bounds: px(0, 500, 500, 900) }];
    const { sensor, fake, snapshots } = makeSensor(windows);
    sensor.setRate(rate);
    vi.advanceTimersByTime(0);
    windows[0] = { hwnd: 1, bounds: px(0, 400, 500, 900) };
    const { coalesceMs } = DESKTOP_SENSING[rate];
    for (let t = 0; t < coalesceMs; t += 10) {
      fake.fire(WIN_EVENT.locationChange, 1);
      vi.advanceTimersByTime(10);
    }
    expect(fake.state.enumerations).toBe(2);
    expect(rects(snapshots.at(-1))).toEqual([{ x: 0, y: 320, width: 400, height: 400 }]);
  });

  it('a window dragged for a while is re-listed every coalesceMs, not only when it stops', () => {
    const { sensor, fake } = makeSensor([{ hwnd: 1, bounds: px(0, 500, 500, 900) }]);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    for (let t = 0; t < 1000; t += 16) {
      fake.fire(WIN_EVENT.locationChange, 1);
      vi.advanceTimersByTime(16);
    }
    expect(fake.state.enumerations).toBeGreaterThanOrEqual(1 + Math.floor(1000 / DESKTOP_SENSING.fast.coalesceMs) - 1);
  });

  it('ignores caret / cursor / child-object events and windows that are neither listed nor top-level', () => {
    const { sensor, fake } = makeSensor([{ hwnd: 1, bounds: px(0, 500, 500, 900) }]);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    const OBJID_CURSOR = -9;
    const OBJID_CARET = -8;
    fake.fire(WIN_EVENT.locationChange, 0, OBJID_CURSOR);
    fake.fire(WIN_EVENT.locationChange, 1, OBJID_CARET);
    fake.state.onEvent?.({ event: WIN_EVENT.locationChange, hwnd: 1, idObject: 0, idChild: 3 });
    fake.fire(WIN_EVENT.locationChange, 999); // a child control, not top-level
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.coalesceMs);
    expect(fake.state.enumerations).toBe(1);
  });

  it('re-lists for a top-level window that is not in the snapshot yet (shown, uncloaked, moved on screen)', () => {
    const windows: FakeWindow[] = [{ hwnd: 1, bounds: px(0, 500, 500, 900) }];
    const { sensor, fake, snapshots } = makeSensor(windows);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    windows.unshift({ hwnd: 2, bounds: px(600, 300, 900, 600) });
    fake.fire(WIN_EVENT.show, 2);
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.coalesceMs);
    expect(snapshots.at(-1)).toHaveLength(2);
  });

  it('a listed window that hides, minimises or is destroyed leaves the next snapshot', () => {
    const windows: FakeWindow[] = [
      { hwnd: 1, bounds: px(0, 500, 500, 900) },
      { hwnd: 2, bounds: px(600, 300, 900, 600) },
    ];
    const { sensor, fake, snapshots } = makeSensor(windows);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    windows.splice(0, 1);
    fake.fire(WIN_EVENT.destroy, 1);
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.coalesceMs);
    expect(rects(snapshots.at(-1))).toEqual([{ x: 480, y: 240, width: 240, height: 240 }]);
  });

  it('an event re-list pushes the next safety refresh back by refreshMs', () => {
    const { sensor, fake } = makeSensor([{ hwnd: 1, bounds: px(0, 500, 500, 900) }]);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    const { coalesceMs, refreshMs } = DESKTOP_SENSING.fast;
    vi.advanceTimersByTime(refreshMs - coalesceMs - 1);
    fake.fire(WIN_EVENT.foreground, 1);
    vi.advanceTimersByTime(coalesceMs);
    expect(fake.state.enumerations).toBe(2);
    vi.advanceTimersByTime(refreshMs - 1);
    expect(fake.state.enumerations).toBe(2);
    vi.advanceTimersByTime(1);
    expect(fake.state.enumerations).toBe(3);
  });
});

describe('DesktopSensor failures degrade, never throw', () => {
  it('a binding that cannot load: one warning, an empty snapshot on every wake, no retries', () => {
    const warn = vi.fn<(message: string) => void>();
    const snapshots: (readonly DesktopWindow[])[] = [];
    const binding = vi.fn((): DesktopBinding => {
      throw new Error('koffi missing');
    });
    const sensor = new DesktopSensor({
      binding,
      toDip: (r) => r,
      workArea: () => WORK_AREA,
      ownHandles: () => [],
      onWindows: (w) => snapshots.push(w),
      warn,
    });
    expect(() => {
      sensor.setRate('fast');
      vi.advanceTimersByTime(5_000);
      sensor.setRate('off');
      sensor.setRate('slow');
      vi.advanceTimersByTime(60_000);
    }).not.toThrow();
    expect(binding).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(snapshots).toEqual([[], []]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('no hook: one warning, the timer refresh still runs', () => {
    const { sensor, fake, warn } = makeSensor([{ hwnd: 1, bounds: px(0, 500, 500, 900) }]);
    fake.state.hookFails = true;
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.refreshMs * 2);
    expect(fake.state.enumerations).toBe(3);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('an enumeration that throws: warned once per failure streak, last snapshot kept, recovers', () => {
    const { sensor, fake, warn, snapshots } = makeSensor([{ hwnd: 1, bounds: px(0, 500, 500, 900) }]);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    fake.state.enumerateThrows = true;
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.refreshMs * 3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(snapshots).toHaveLength(1);
    expect(sensor.windows).toHaveLength(1);
    fake.state.enumerateThrows = false;
    fake.state.windows = [];
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.refreshMs);
    expect(snapshots.at(-1)).toEqual([]);
  });
});

describe('hwndOf', () => {
  it('reads the 8-byte little-endian HWND buffer', () => {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(0x0003_04a2n);
    expect(hwndOf(buffer)).toBe(0x0003_04a2);
  });
});
