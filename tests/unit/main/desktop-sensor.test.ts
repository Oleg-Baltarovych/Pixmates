import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_SENSING, PX_COORD_MAX } from '../../../src/content/desktop.ts';
import { INPUT_LIMITS } from '../../../src/content/behavior.ts';
import type { DesktopWindow, Rect } from '../../../src/core/types.ts';
import {
  DesktopSensor,
  WIN_EVENT,
  WIN_EVENT_RANGES,
  WS,
  WS_EX,
  hwndOf,
  type DesktopBinding,
  type DesktopSensorDeps,
  type Hwnd,
  type PxRect,
  type WinEvent,
  type WinEventRange,
} from '../../../src/main/sensors/desktop.ts';

/** One top-level window as the fake binding reports it; an ordinary visible app window by default. */
interface FakeWindow {
  hwnd: Hwnd;
  bounds: PxRect | null;
  visible?: boolean;
  minimized?: boolean;
  style?: number;
  exStyle?: number;
  cloaked?: boolean;
  className?: string;
  /** Every probe on this handle throws (a binding fault on one window). */
  throws?: boolean;
}

interface FakeHook {
  ranges: readonly WinEventRange[];
  onEvent: (event: WinEvent) => void;
  live: boolean;
}

const SCALE_FACTOR = 1.25;
/** 1920 × 1080 px at 125 % with a 60-px taskbar: work area 1536 × 816 DIP at the screen origin. */
const WORK_AREA: Rect = { x: 0, y: 0, width: 1536, height: 816 };

const px = (left: number, top: number, right: number, bottom: number): PxRect => ({ left, top, right, bottom });

const hasLocation = (ranges: readonly WinEventRange[]): boolean =>
  ranges.some(([min, max]) => min <= WIN_EVENT.locationChange && WIN_EVENT.locationChange <= max);

function fakeBinding(initial: FakeWindow[]) {
  const state = {
    windows: initial,
    enumerations: 0,
    hooks: [] as FakeHook[],
    /** null = the hook call fails; a number = that many ranges fail to install. */
    hookFails: false as boolean,
    rangesFailing: 0,
    unhookThrows: false,
    enumerateThrows: false,
  };
  const find = (hwnd: Hwnd): FakeWindow | undefined => {
    const w = state.windows.find((x) => x.hwnd === hwnd);
    if (w?.throws === true) throw new Error('probe failed');
    return w;
  };
  const binding: DesktopBinding = {
    topLevel: () => {
      if (state.enumerateThrows) throw new Error('EnumWindows failed');
      state.enumerations++;
      return state.windows.map((w) => w.hwnd);
    },
    isVisible: (h) => find(h)?.visible ?? find(h) !== undefined,
    isMinimized: (h) => find(h)?.minimized ?? false,
    style: (h) => find(h)?.style ?? 0,
    exStyle: (h) => find(h)?.exStyle ?? 0,
    isCloaked: (h) => find(h)?.cloaked ?? false,
    className: (h) => find(h)?.className ?? 'AppWindow',
    bounds: (h) => find(h)?.bounds ?? null,
    isTopLevel: (h) => find(h) !== undefined,
    hook: (ranges, onEvent) => {
      if (state.hookFails) return null;
      const hook: FakeHook = { ranges, onEvent, live: true };
      state.hooks.push(hook);
      return {
        failed: Math.min(state.rangesFailing, ranges.length),
        unhook: () => {
          if (state.unhookThrows) throw new Error('UnhookWinEvent failed');
          hook.live = false;
        },
      };
    },
  };
  const live = () => state.hooks.filter((h) => h.live);
  /** Delivers an event the way Windows does: only to live hooks whose ranges include it. */
  const fire = (event: number, hwnd: Hwnd, idObject: number = WIN_EVENT.objWindow): void => {
    for (const hook of live()) {
      if (hook.ranges.some(([min, max]) => min <= event && event <= max)) {
        hook.onEvent({ event, hwnd, idObject, idChild: WIN_EVENT.childSelf });
      }
    }
  };
  return { state, binding, fire, live };
}

const byScale = (r: Rect): Rect => ({
  x: r.x / SCALE_FACTOR,
  y: r.y / SCALE_FACTOR,
  width: r.width / SCALE_FACTOR,
  height: r.height / SCALE_FACTOR,
});

function makeSensor(windows: FakeWindow[], overrides: Partial<DesktopSensorDeps> = {}) {
  const fake = fakeBinding(windows);
  const snapshots: (readonly DesktopWindow[])[] = [];
  const warn = vi.fn<(message: string) => void>();
  const sensor = new DesktopSensor({
    binding: () => fake.binding,
    // screen.screenToDipRect on one display at the origin: divide by the scale factor.
    toDip: byScale,
    workArea: () => WORK_AREA,
    ownHandles: () => [],
    onWindows: (w) => snapshots.push(w),
    warn,
    ...overrides,
  });
  return { sensor, fake, snapshots, warn, last: () => snapshots.at(-1) };
}

const rects = (windows: readonly DesktopWindow[] | undefined) => windows?.map((w) => w.rect);
const ids = (windows: readonly DesktopWindow[] | undefined) => windows?.map((w) => w.id) ?? [];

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

  it('mixed DPI: uses toDip per rect as given and applies no scale of its own', () => {
    // Stage display 1920 × 1080 at 125 % on the left; a second display at 150 % to its right whose DIP origin is
    // (1536, 0). screenToDipRect picks the display per rect; the sensor must take its answer as is.
    const toDip = (r: Rect): Rect =>
      r.x >= 1920
        ? { x: 1536 + (r.x - 1920) / 1.5, y: r.y / 1.5, width: r.width / 1.5, height: r.height / 1.5 }
        : byScale(r);
    const { sensor, last } = makeSensor(
      [
        { hwnd: 1, bounds: px(250, 500, 1250, 1000) },
        // On the 150 % display: 600 × 600 px → 400 × 400 DIP at its own origin (a 3000-DIP work area spans both).
        { hwnd: 2, bounds: px(1920, 300, 2520, 900) },
      ],
      { toDip, workArea: () => ({ x: 0, y: 0, width: 3000, height: 816 }) },
    );
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(rects(last())).toEqual([
      { x: 200, y: 400, width: 800, height: 400 },
      { x: 1536, y: 200, width: 400, height: 400 },
    ]);
  });

  it('drops invisible, minimised, child, tool, click-through, cloaked, shell, own and boundless windows', () => {
    const good = { hwnd: 1, bounds: px(0, 500, 500, 900) };
    const r = px(0, 100, 500, 400);
    const { sensor, last } = makeSensor(
      [
        { hwnd: 2, bounds: r, visible: false },
        { hwnd: 3, bounds: r, minimized: true },
        { hwnd: 4, bounds: r, style: WS.child },
        { hwnd: 5, bounds: r, exStyle: WS_EX.toolWindow },
        { hwnd: 6, bounds: r, exStyle: WS_EX.layered | WS_EX.transparent | WS_EX.topmost },
        { hwnd: 7, bounds: r, cloaked: true },
        { hwnd: 8, bounds: px(0, 0, 1920, 1080), className: 'Progman' },
        { hwnd: 9, bounds: px(0, 1020, 1920, 1080), className: 'Shell_TrayWnd' },
        { hwnd: 10, bounds: r },
        { hwnd: 11, bounds: null },
        good,
      ],
      { ownHandles: () => [10] },
    );
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(rects(last())).toEqual([{ x: 0, y: 400, width: 400, height: 320 }]);
  });

  it('keeps app-window tool windows, owned dialogs, layered-only, transparent-only and no-activate topmost windows', () => {
    const r = (i: number) => px(i * 100, 500, i * 100 + 80, 900);
    const { sensor, last } = makeSensor([
      { hwnd: 1, bounds: r(0), exStyle: WS_EX.toolWindow | WS_EX.appWindow },
      // An owned dialog (owner is not a style; the sensor has no owner filter): an ordinary window here.
      { hwnd: 2, bounds: r(1), exStyle: WS_EX.dlgModalFrame },
      { hwnd: 3, bounds: r(2), exStyle: WS_EX.layered },
      { hwnd: 4, bounds: r(3), exStyle: WS_EX.transparent },
      { hwnd: 5, bounds: r(4), exStyle: WS_EX.noActivate | WS_EX.topmost },
    ]);
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(last()).toHaveLength(5);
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

  it('a maximised window comes through as is, top at the work-area top (core never makes it a ledge)', () => {
    const { sensor, last } = makeSensor([{ hwnd: 1, bounds: px(0, 0, 1920, 1020) }]);
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(rects(last())).toEqual([{ x: 0, y: 0, width: 1536, height: 816 }]);
  });

  it('drops a rect the DIP conversion makes non-finite', () => {
    const { sensor, last } = makeSensor([{ hwnd: 1, bounds: px(0, 500, 500, 900) }], {
      toDip: () => ({ x: Number.NaN, y: 0, width: 10, height: 10 }),
    });
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(last()).toEqual([]);
  });

  it('drops px bounds outside ±PX_COORD_MAX before converting them', () => {
    const toDip = vi.fn(byScale);
    const { sensor, last } = makeSensor(
      [
        { hwnd: 1, bounds: px(-PX_COORD_MAX - 1, 0, 100, 100) },
        { hwnd: 2, bounds: px(0, 0, 100, PX_COORD_MAX + 1) },
        { hwnd: 3, bounds: px(0, 0, Number.POSITIVE_INFINITY, 100) },
        { hwnd: 4, bounds: px(0, 500, 500, 900) },
      ],
      { toDip },
    );
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(rects(last())).toEqual([{ x: 0, y: 400, width: 400, height: 320 }]);
    expect(toDip).toHaveBeenCalledTimes(1);
  });

  it('skips a window whose probe or DIP conversion throws, keeps the others, warns once', () => {
    const { sensor, last, warn } = makeSensor(
      [
        { hwnd: 1, bounds: px(0, 100, 500, 400), throws: true },
        { hwnd: 2, bounds: px(600, 100, 1100, 400) },
        { hwnd: 3, bounds: px(0, 500, 500, 900) },
      ],
      {
        toDip: (r) => {
          if (r.x === 600) throw new RangeError('no display');
          return byScale(r);
        },
      },
    );
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    expect(rects(last())).toEqual([{ x: 0, y: 400, width: 400, height: 320 }]);
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.refreshMs * 3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).not.toMatch(/\d{3,}/); // no handle or coordinates in the log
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
});

describe('DesktopSensor ids', () => {
  it('gives opaque ids, stable per window, never the handle; a destroyed handle that comes back gets a new id', () => {
    const windows: FakeWindow[] = [
      { hwnd: 0x1a2b, bounds: px(0, 500, 500, 900) },
      { hwnd: 0x3c4d, bounds: px(600, 500, 1100, 900) },
    ];
    const { sensor, fake, snapshots } = makeSensor(windows);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    const first = ids(snapshots.at(-1));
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
    expect(ids(snapshots.at(-1))).toEqual(first);
    // Destroyed, then the handle is reused by a new window at once.
    fake.fire(WIN_EVENT.destroy, 0x1a2b);
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.coalesceMs);
    const after = ids(snapshots.at(-1));
    expect(after[1]).toBe(first[1]);
    expect(after[0]).not.toBe(first[0]);
  });

  it('a handle that vanishes from the enumeration and returns gets a new id; a hidden one keeps its id', () => {
    const a = { hwnd: 1, bounds: px(0, 500, 500, 900) };
    const b = { hwnd: 2, bounds: px(600, 500, 1100, 900) };
    const { sensor, fake, snapshots } = makeSensor([a, b]);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    const [idA, idB] = ids(snapshots.at(-1));
    fake.state.windows = [{ ...a, visible: false }]; // a hidden (still enumerated), b gone
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.refreshMs);
    expect(snapshots.at(-1)).toEqual([]);
    fake.state.windows = [a, b];
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.refreshMs);
    const [againA, againB] = ids(snapshots.at(-1));
    expect(againA).toBe(idA);
    expect(againB).not.toBe(idB);
  });

  it('off → on keeps an id only for a handle whose rect did not change while sensing was off', () => {
    const windows: FakeWindow[] = [
      { hwnd: 1, bounds: px(0, 500, 500, 900) },
      { hwnd: 2, bounds: px(600, 500, 1100, 900) },
    ];
    const { sensor, snapshots } = makeSensor(windows);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    const before = ids(snapshots.at(-1));
    sensor.setRate('off');
    // While off no destroy events arrive: handle 2 may now be another window (moved, or reused).
    windows[1] = { hwnd: 2, bounds: px(600, 300, 1100, 900) };
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    const after = ids(snapshots.at(-1));
    expect(after[0]).toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
    expect(new Set([...before, ...after]).size).toBe(3);
    // The wake's first list decided; later ids follow the normal rule.
    windows[1] = { hwnd: 2, bounds: px(600, 200, 1100, 900) };
    vi.advanceTimersByTime(DESKTOP_SENSING.slow.refreshMs);
    expect(ids(snapshots.at(-1))).toEqual(after);
  });
});

describe('DesktopSensor cadence (SetSensing)', () => {
  const one: FakeWindow[] = [{ hwnd: 1, bounds: px(0, 500, 500, 900) }];

  it('is off until asked: no enumeration, no hook, no timer', () => {
    const { fake } = makeSensor(one);
    vi.advanceTimersByTime(60_000);
    expect(fake.state.enumerations).toBe(0);
    expect(fake.state.hooks).toHaveLength(0);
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

  it('location changes are hooked only while fast; the other ranges whenever on', () => {
    const { sensor, fake } = makeSensor(one);
    const { live } = fake;
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(live().some((h) => hasLocation(h.ranges))).toBe(false);
    expect(live().flatMap((h) => h.ranges)).toEqual(WIN_EVENT_RANGES.filter((r) => !hasLocation([r])));
    sensor.setRate('fast');
    expect(live().some((h) => hasLocation(h.ranges))).toBe(true);
    sensor.setRate('slow');
    expect(live().some((h) => hasLocation(h.ranges))).toBe(false);
    expect(live()).toHaveLength(1);
    expect(fake.state.hooks).toHaveLength(2);
  });

  it('slow → fast re-lists within the fast coalesce (locations were not watched), then refreshes at the fast period', () => {
    const windows = [...one];
    const { sensor, fake, snapshots } = makeSensor(windows);
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    windows[0] = { hwnd: 1, bounds: px(0, 400, 500, 900) }; // moved with no event slow listens to
    sensor.setRate('fast');
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.coalesceMs);
    expect(fake.state.enumerations).toBe(2);
    expect(snapshots).toHaveLength(2);
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.refreshMs);
    expect(fake.state.enumerations).toBe(3);
    expect(snapshots).toHaveLength(2); // unchanged: not sent
    sensor.setRate('slow');
    vi.advanceTimersByTime(DESKTOP_SENSING.slow.refreshMs - 1);
    expect(fake.state.enumerations).toBe(3);
    vi.advanceTimersByTime(1);
    expect(fake.state.enumerations).toBe(4);
  });

  it('slow → fast pulls a pending slow-coalesced re-list in to the fast coalesce', () => {
    const windows = [...one];
    const { sensor, fake } = makeSensor(windows);
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    fake.fire(WIN_EVENT.foreground, 1); // schedules a re-list 1 s out
    vi.advanceTimersByTime(10);
    sensor.setRate('fast');
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.coalesceMs - 1);
    expect(fake.state.enumerations).toBe(1);
    vi.advanceTimersByTime(1);
    expect(fake.state.enumerations).toBe(2);
    // Past where the slow timer would have fired (t = 1000), before the fast refresh (t = 1110).
    vi.advanceTimersByTime(900);
    expect(fake.state.enumerations).toBe(2);
  });

  it('slow ↔ fast with a binding that never loaded arms no timer', () => {
    const sensor = new DesktopSensor({
      binding: () => {
        throw new Error('koffi missing');
      },
      toDip: (r) => r,
      workArea: () => WORK_AREA,
      ownHandles: () => [],
      onWindows: () => undefined,
      warn: () => undefined,
    });
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    sensor.setRate('fast');
    expect(vi.getTimerCount()).toBe(0);
    sensor.setRate('slow');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('off unhooks and stops every timer; a later event does nothing', () => {
    const { sensor, fake } = makeSensor(one);
    const { live } = fake;
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    const hooks = live();
    sensor.setRate('off');
    expect(live()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    for (const h of hooks) h.onEvent({ event: WIN_EVENT.locationChange, hwnd: 1, idObject: 0, idChild: 0 });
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
    expect(fake.state.hooks).toHaveLength(2);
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

  it('refresh() after a work-area change re-measures every window from the new origin', () => {
    let area: Rect = WORK_AREA;
    const { sensor, snapshots } = makeSensor([{ hwnd: 1, bounds: px(250, 500, 1250, 1000) }], {
      workArea: () => area,
    });
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    area = { x: 0, y: 40, width: 1536, height: 776 }; // taskbar moved to the top
    sensor.refresh();
    vi.advanceTimersByTime(0);
    expect(rects(snapshots.at(-1))).toEqual([{ x: 200, y: 360, width: 800, height: 400 }]);
  });

  it('dispose unhooks, clears timers and stays off', () => {
    const { sensor, fake } = makeSensor(one);
    const { live } = fake;
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    fake.fire(WIN_EVENT.locationChange, 1);
    sensor.dispose();
    sensor.dispose();
    expect(live()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    sensor.setRate('fast');
    vi.advanceTimersByTime(60_000);
    expect(fake.state.enumerations).toBe(1);
  });

  it('dispose with an unhook that throws still clears timers and stays off', () => {
    const { sensor, fake } = makeSensor(one);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    fake.fire(WIN_EVENT.foreground, 1);
    fake.state.unhookThrows = true;
    expect(() => {
      sensor.dispose();
    }).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
    sensor.setRate('slow');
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
      fake.fire(WIN_EVENT.moveSizeStart, 1);
      fake.fire(WIN_EVENT.locationChange, 1);
      vi.advanceTimersByTime(10);
    }
    expect(fake.state.enumerations).toBe(2);
    expect(rects(snapshots.at(-1))).toEqual([{ x: 0, y: 320, width: 400, height: 400 }]);
  });

  it('a window dragged for a while is re-listed every coalesceMs after the event that follows a list', () => {
    const { sensor, fake } = makeSensor([{ hwnd: 1, bounds: px(0, 500, 500, 900) }]);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    for (let t = 0; t < 1000; t += 16) {
      fake.fire(WIN_EVENT.locationChange, 1);
      vi.advanceTimersByTime(16);
    }
    // Events every 16 ms from t = 0: lists at 100, 212, 324, 436, 548, 660, 772, 884, 996 (each 100 ms after the first
    // event past the previous list), plus the wake's list at 0.
    expect(fake.state.enumerations).toBe(10);
  });

  it('ignores caret / cursor / child-object events and windows that are neither listed nor top-level', () => {
    const { sensor, fake } = makeSensor([{ hwnd: 1, bounds: px(0, 500, 500, 900) }]);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    const OBJID_CURSOR = -9;
    const OBJID_CARET = -8;
    fake.fire(WIN_EVENT.locationChange, 0, OBJID_CURSOR);
    fake.fire(WIN_EVENT.locationChange, 1, OBJID_CARET);
    for (const h of fake.live()) h.onEvent({ event: WIN_EVENT.locationChange, hwnd: 1, idObject: 0, idChild: 3 });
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

  it.each([
    ['hides', WIN_EVENT.hide, (w: FakeWindow): FakeWindow => ({ ...w, visible: false })],
    ['is minimised', WIN_EVENT.minimizeStart, (w: FakeWindow): FakeWindow => ({ ...w, minimized: true })],
    ['is cloaked', WIN_EVENT.cloaked, (w: FakeWindow): FakeWindow => ({ ...w, cloaked: true })],
    ['is destroyed', WIN_EVENT.destroy, null],
  ] as const)('a listed window that %s leaves the next snapshot', (_name, event, change) => {
    const windows: FakeWindow[] = [
      { hwnd: 1, bounds: px(0, 500, 500, 900) },
      { hwnd: 2, bounds: px(600, 300, 900, 600) },
    ];
    const { sensor, fake, snapshots } = makeSensor(windows);
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    const [first] = windows;
    if (first === undefined) throw new Error('fixture');
    if (change === null) windows.splice(0, 1);
    else windows[0] = change(first);
    fake.fire(event, 1);
    vi.advanceTimersByTime(DESKTOP_SENSING.slow.coalesceMs);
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

  it('no hook: one warning for the whole run, the timer refresh still runs', () => {
    const { sensor, fake, warn } = makeSensor([{ hwnd: 1, bounds: px(0, 500, 500, 900) }]);
    fake.state.hookFails = true;
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.refreshMs * 2);
    expect(fake.state.enumerations).toBe(3);
    sensor.setRate('slow');
    sensor.setRate('off');
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('some hook ranges failing: one warning, the installed ones still deliver', () => {
    const windows: FakeWindow[] = [{ hwnd: 1, bounds: px(0, 500, 500, 900) }];
    const { sensor, fake, warn } = makeSensor(windows);
    fake.state.rangesFailing = 1;
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/hook/i);
    fake.fire(WIN_EVENT.foreground, 1);
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.coalesceMs);
    expect(fake.state.enumerations).toBe(2);
    sensor.setRate('slow');
    sensor.setRate('fast');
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

  it('an enumeration that throws on a wake still sends one empty snapshot (a waking core waits for one)', () => {
    const { sensor, fake, snapshots } = makeSensor([{ hwnd: 1, bounds: px(0, 500, 500, 900) }]);
    sensor.setRate('fast');
    vi.advanceTimersByTime(0);
    sensor.setRate('off');
    fake.state.enumerateThrows = true;
    sensor.setRate('slow');
    vi.advanceTimersByTime(0);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toEqual([]);
    vi.advanceTimersByTime(DESKTOP_SENSING.slow.refreshMs * 3);
    expect(snapshots).toHaveLength(2);
    fake.state.enumerateThrows = false;
    vi.advanceTimersByTime(DESKTOP_SENSING.slow.refreshMs);
    expect(snapshots).toHaveLength(3);
    expect(snapshots[2]).toHaveLength(1);
  });

  it('onWindows throwing: warned once, the snapshot is not committed and is sent again on the next list', () => {
    const windows: FakeWindow[] = [{ hwnd: 1, bounds: px(0, 500, 500, 900) }];
    let throwing = true;
    const received: (readonly DesktopWindow[])[] = [];
    const { sensor, warn } = makeSensor(windows, {
      onWindows: (w) => {
        if (throwing) throw new Error('consumer bug');
        received.push(w);
      },
    });
    expect(() => {
      sensor.setRate('fast');
      vi.advanceTimersByTime(0);
      vi.advanceTimersByTime(DESKTOP_SENSING.fast.refreshMs);
    }).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(sensor.windows).toEqual([]);
    throwing = false;
    vi.advanceTimersByTime(DESKTOP_SENSING.fast.refreshMs);
    expect(received).toHaveLength(1);
    expect(sensor.windows).toEqual(received[0]);
  });
});

describe('hwndOf', () => {
  it('reads the 8-byte little-endian HWND buffer', () => {
    const buffer = Buffer.alloc(8);
    buffer.writeBigInt64LE(0x0003_04a2n);
    expect(hwndOf(buffer)).toBe(0x0003_04a2);
  });

  it.each([
    ['4 bytes', Buffer.alloc(4, 1)],
    ['9 bytes', Buffer.alloc(9, 1)],
    ['beyond a safe integer', Buffer.from([0, 0, 0, 0, 0, 0, 0x40, 0])],
    ['negative beyond a safe integer', Buffer.from([0, 0, 0, 0, 0, 0, 0, 0x80])],
  ])('is undefined for %s', (_name, buffer) => {
    expect(hwndOf(buffer)).toBeUndefined();
  });
});
