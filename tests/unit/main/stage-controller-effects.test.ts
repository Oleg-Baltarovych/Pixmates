// StageController effect interpretation (plan M1-22): the wake timer, `stage:frame-state` snapshots, click-through,
// the switch's main side, persistence and sensing — on a fake stage window, the real core, fake timers.
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POINTER_SAMPLES } from '../../../src/content/cursor.ts';
import { SWITCH_LOAD_TIMEOUT_MS, USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import type { CharacterPack } from '../../../src/main/characters/registry.ts';
import { StageController, type MoodPort, type StageControllerDeps } from '../../../src/main/stage/controller.ts';
import type { MoodState } from '../../../src/core/types.ts';
import { IPC, type PayloadOf } from '../../../src/shared/ipc.ts';
import type { Manifest } from '../../../src/shared/pack.ts';

type FrameState = PayloadOf<'stage:frame-state'>;
type Characters = PayloadOf<'stage:characters'>;

const ALL_ANIMS = ['idle_a', 'idle_b', 'walk', 'turn', 'happy', 'wave', 'think', 'talk', 'sit_edge', 'drag', 'fall'];

/** A manifest the `stage:characters` contract accepts: one 48 × 56 frame per animation. */
function stubPack(id: string, anims: readonly string[] = ALL_ANIMS, fallbacks: Record<string, string> = {}) {
  const animations = Object.fromEntries(
    anims.map((name, i) => [
      name,
      { file: 'sprites/atlas.png', frames: 1, fps: 6, loop: true, origin: { x: i * 48, y: 0 } },
    ]),
  );
  const manifest = {
    id,
    frameSize: { w: 48, h: 56 },
    anchor: { x: 0.5, y: 1 },
    scaleRef: 48,
    animations,
    fallbacks,
  } as unknown as Manifest; // test stub: the controller reads sizing, animations, fallbacks and anchor only
  return { id, dir: '', manifest, atlas: 'sprites/atlas.png', atlasSize: { width: 48, height: 56 } } as CharacterPack;
}

/** A stage window that records what main sends and the click-through it sets. */
function fakeWindow() {
  const loadHandlers: (() => void)[] = [];
  const send = vi.fn<(channel: string, payload: unknown) => void>();
  const setIgnoreMouseEvents = vi.fn<(ignore: boolean) => void>();
  const win = {
    setIgnoreMouseEvents,
    setAlwaysOnTop: vi.fn(),
    setBounds: vi.fn(),
    webContents: {
      on: (event: string, handler: () => void) => {
        if (event === 'did-finish-load') loadHandlers.push(handler);
      },
      send,
      isDestroyed: () => false,
    },
  } as unknown as BrowserWindow; // test stub: the controller touches only these members
  const sent = (channel: string): unknown[] => send.mock.calls.filter(([c]) => c === channel).map(([, p]) => p);
  return {
    win,
    frames: () => sent('stage:frame-state') as FrameState[],
    characters: () => sent('stage:characters') as Characters[],
    lastFrame: () => (sent('stage:frame-state') as FrameState[]).at(-1),
    ignore: () => setIgnoreMouseEvents.mock.calls.at(-1)?.[0],
    reload: () => {
      for (const handler of loadHandlers) handler();
    },
  };
}

type Handler = (request: unknown, role: 'stage') => void;

function rig(overrides: Partial<StageControllerDeps> = {}, packs: CharacterPack[] = [stubPack('pixmates.maid')]) {
  const display = { workArea: { x: 0, y: 0, width: 1920, height: 1032 }, scaleFactor: 1.25 };
  const window = fakeWindow();
  const stage = new StageController({
    stage: () => window.win,
    display: () => display,
    cursor: () => ({ x: 0, y: 0 }),
    now: () => Date.now(),
    seed: 7,
    characters: () => packs.map((pack) => ({ key: pack.id, pack })),
    ...overrides,
  });
  const handlers = new Map<string, Handler>();
  // test stub: register only calls `on(channel, handler)` on the router
  stage.register({ on: (channel: string, handler: Handler) => handlers.set(channel, handler) } as unknown as Parameters<
    StageController['register']
  >[0]);
  // The router parses with the contract before a handler runs; so does this stand-in.
  const send = (channel: 'stage:input' | 'stage:hit' | 'stage:loaded', payload: unknown): void => {
    handlers.get(channel)?.(IPC[channel].request.parse(payload), 'stage');
  };
  return { stage, display, window, send };
}

/** Advances the fake clock in `step` ms slices (timers fire on the way). */
const run = (ms: number, step = 1_000): void => {
  vi.advanceTimersByTime(0);
  for (let t = 0; t < ms; t += step) vi.advanceTimersByTime(Math.min(step, ms - t));
};

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('wake timer (one timer to EngineStep.wakeAt)', () => {
  it('the first pick happens on the timer after attach, and the timer stays a single one', () => {
    const { stage, window } = rig();
    stage.attach(window.win);
    expect(window.frames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    run(0);
    expect(window.frames().length).toBe(1);
    run(10 * 60_000);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
    expect(window.frames().length).toBeGreaterThan(3);
  });

  it('dispose leaves no timer', () => {
    const { stage, window } = rig();
    stage.attach(window.win);
    run(5_000);
    stage.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('stage:frame-state from Show', () => {
  it('every snapshot passes the contract, seq grows and sinceMs = main time at the Show', () => {
    const { stage, window } = rig();
    stage.attach(window.win);
    run(0);
    const first = window.lastFrame();
    expect(first?.sinceMs).toBe(Date.now());
    run(10 * 60_000, 250);
    const frames = window.frames();
    for (const frame of frames) expect(IPC['stage:frame-state'].payload.safeParse(frame).success).toBe(true);
    expect(frames.map((f) => f.seq)).toEqual(frames.map((_, i) => i + 1));
    expect(new Set(frames.map((f) => f.key))).toEqual(new Set(['pixmates.maid']));
  });

  it('a click on the character shows its poke reaction', () => {
    const { stage, window, send } = rig();
    stage.attach(window.win);
    run(0);
    send('stage:hit', { overOpaque: true });
    expect(window.ignore()).toBe(false);
    send('stage:input', { kind: 'click' });
    expect(window.lastFrame()?.anim).toBe('happy'); // maid's poke anim (content/characters/maid.ts)
  });

  it('a reloaded stage gets the characters and the same last snapshot again', () => {
    const { stage, window } = rig();
    stage.attach(window.win);
    run(0);
    const last = window.lastFrame();
    const characters = window.characters().length;
    window.reload();
    expect(window.characters().length).toBe(characters + 1);
    expect(window.lastFrame()).toEqual(last);
  });

  it('a floor stander re-homed to a new y (taskbar grew) is re-shown there', () => {
    const { stage, window, display } = rig();
    stage.attach(window.win);
    run(0);
    display.workArea = { ...display.workArea, height: 1000 };
    stage.onDisplayChanged();
    const motion = window.lastFrame()?.motion;
    expect(motion?.kind === 'still' ? motion.y : motion?.kind === 'walk' ? motion.y : undefined).toBe(1000);
  });
});

describe('Fx marks', () => {
  it('sleep shows the Zzz until the next Show; a re-show while asleep carries it again; waking drops it', () => {
    const { stage, window, display } = rig();
    stage.attach(window.win);
    run(0);
    stage.onUserIdle(USER_IDLE_SLEEP_MS);
    run(20_000);
    expect(stage.core?.behavior.kind).toBe('sleep');
    expect(window.lastFrame()?.fx).toEqual([{ mark: 'zzz', untilMs: null }]);
    display.workArea = { ...display.workArea, height: 1000 };
    stage.onDisplayChanged();
    expect(window.lastFrame()?.motion).toMatchObject({ kind: 'still', y: 1000 });
    expect(window.lastFrame()?.fx).toEqual([{ mark: 'zzz', untilMs: null }]);
    stage.onUserIdle(0);
    expect(stage.core?.behavior.kind).not.toBe('sleep');
    expect(window.lastFrame()?.fx).toEqual([]);
  });
});

describe('hidden stage', () => {
  it('lets every click through while hidden, whatever the hover said, and shows again on unhide', () => {
    const { stage, window, send } = rig();
    stage.attach(window.win);
    run(0);
    send('stage:hit', { overOpaque: true });
    expect(window.ignore()).toBe(false);
    stage.setShown(false);
    expect(stage.core?.behavior.kind).toBe('hidden');
    expect(window.ignore()).toBe(true);
    send('stage:hit', { overOpaque: true });
    expect(window.ignore()).toBe(true);
    const before = window.frames().length;
    stage.setShown(true);
    expect(window.frames().length).toBe(before + 1);
    expect(window.ignore()).toBe(true); // the cursor is not over the character until the stage says so
  });
});

describe('stage:input pointer samples', () => {
  it('samples faster than 30 Hz are dropped in main before the core', () => {
    const { stage, window, send } = rig();
    stage.attach(window.win);
    run(0);
    for (let i = 0; i < 50; i++) send('stage:input', { kind: 'pointer', x: 100 + i, y: 500 });
    expect(stage.core?.cursor.trail.length).toBe(POINTER_SAMPLES.burst);
  });
});

describe('manifest fallback: a pack without walk / turn never freezes the stage', () => {
  it.each([
    ['no walk, no turn', ['idle_a', 'happy', 'drag', 'fall']],
    ['walk but no turn', ['idle_a', 'walk', 'happy']],
  ])('%s: the stage keeps getting snapshots of animations the pack has', (_name, anims) => {
    const pack = stubPack('pixmates.maid', anims);
    const { stage, window } = rig({}, [pack]);
    stage.attach(window.win);
    run(60 * 60_000, 500);
    const frames = window.frames();
    expect(frames.length).toBeGreaterThan(10);
    for (const frame of frames) expect(anims).toContain(frame.anim);
    expect(vi.getTimerCount()).toBe(1);
    // Still moving on: snapshots keep arriving in the last quarter of the hour.
    expect(frames.some((f) => f.sinceMs > Date.now() - 15 * 60_000)).toBe(true);
  });

  it('a walk with no turn plays the turn as its fallback', () => {
    const pack = stubPack('pixmates.maid', ['idle_a', 'walk'], { turn: 'walk' });
    const { stage, window } = rig({}, [pack]);
    stage.attach(window.win);
    run(60 * 60_000, 500);
    expect(window.frames().some((f) => f.motion.kind === 'walk')).toBe(true);
    for (const frame of window.frames()) expect(['idle_a', 'walk']).toContain(frame.anim);
  });
});

describe('menu', () => {
  it('without a menu window the core is told it closed at once (never stuck in menu)', () => {
    const { stage, window, send } = rig();
    stage.attach(window.win);
    run(0);
    send('stage:input', { kind: 'context-menu' });
    expect(stage.core?.behavior.kind).not.toBe('menu');
  });

  it('with a menu window it opens at the core point and the character attends', () => {
    const openMenu = vi.fn(() => true);
    const { stage, window, send } = rig({ openMenu, cursor: () => ({ x: 400, y: 300 }) });
    stage.attach(window.win);
    run(0);
    send('stage:input', { kind: 'context-menu' });
    expect(stage.core?.behavior.kind).toBe('menu');
    expect(openMenu).toHaveBeenCalledWith(400, 300);
  });
});

describe('sensing', () => {
  it('the sink gets the initial cadence (sensingOf) and every SetSensing', () => {
    const sink = vi.fn();
    const { stage, window } = rig();
    stage.onSensing(sink);
    expect(sink).not.toHaveBeenCalled(); // no core before attach
    stage.attach(window.win);
    expect(sink).toHaveBeenLastCalledWith({ desktop: 'slow', idle: 'slow' });
    stage.setLayer('desktop');
    expect(sink).toHaveBeenLastCalledWith({ desktop: 'off', idle: 'slow' });
    stage.onUserIdle(USER_IDLE_SLEEP_MS);
    run(20_000);
    expect(sink).toHaveBeenLastCalledWith({ desktop: 'off', idle: 'fast' });
  });

  it('a sink set after attach gets the current cadence at once', () => {
    const sink = vi.fn();
    const { stage, window } = rig();
    stage.attach(window.win);
    stage.onSensing(sink);
    expect(sink).toHaveBeenCalledWith({ desktop: 'slow', idle: 'slow' });
  });

  it('desktop snapshots reach the core world', () => {
    const { stage, window } = rig();
    stage.attach(window.win);
    stage.onWindows([{ id: 'w1', rect: { x: 100, y: 400, width: 800, height: 500 } }]);
    expect(stage.core?.world.windows).toEqual([{ id: 'w1', rect: { x: 100, y: 400, width: 800, height: 500 } }]);
  });
});

/** An in-memory `MoodPort` that records the calls in order. */
function memoryMoods(stored: Record<string, MoodState> = {}) {
  const calls: string[] = [];
  const moods: MoodPort = {
    load: (id) => stored[id],
    persist: (id, mood) => {
      calls.push(`persist ${id}`);
      stored[id] = mood;
    },
    flush: () => calls.push('flush'),
  };
  return { moods, calls, stored };
}

describe('character switch (main side)', () => {
  const goth = stubPack('pixmates.goth');
  const packs = new Map([['pixmates.goth', goth]]);

  it('loads the target as incoming, commits after stage:loaded, flushes the old mood first and persists the active one', () => {
    const { moods, calls } = memoryMoods();
    const persistActive = vi.fn((id: string) => calls.push(`active ${id}`));
    const { stage, window, send } = rig({ pack: (id) => packs.get(id), moods, persistActive });
    stage.attach(window.win);
    run(0);
    stage.requestSwitch('pixmates.goth');
    expect(
      window
        .characters()
        .at(-1)
        ?.entries.map((e) => [e.key, e.slot]),
    ).toEqual([
      ['pixmates.maid', 'active'],
      ['pixmates.goth', 'incoming'],
    ]);
    send('stage:loaded', { key: 'pixmates.goth', ok: true });
    run(10_000, 100);
    expect(stage.core?.character.id).toBe('pixmates.goth');
    expect(
      window
        .characters()
        .at(-1)
        ?.entries.map((e) => [e.key, e.slot]),
    ).toEqual([['pixmates.goth', 'active']]);
    expect(calls).toEqual(['persist pixmates.maid', 'flush', 'active pixmates.goth']);
    expect(window.lastFrame()?.key).toBe('pixmates.goth');
  });

  it('the target arrives with its stored mood', () => {
    const stored = { mood: 80, affinity: 12, updatedAt: Date.now() };
    const { moods } = memoryMoods({ 'pixmates.goth': stored });
    const { stage, window, send } = rig({ pack: (id) => packs.get(id), moods });
    stage.attach(window.win);
    run(0);
    stage.requestSwitch('pixmates.goth');
    send('stage:loaded', { key: 'pixmates.goth', ok: true });
    run(10_000, 100);
    expect(stage.core?.mood).toEqual(stored);
  });

  it('an unknown pack fails the load at once: nothing incoming, no switch pending', () => {
    const { stage, window } = rig({ pack: () => undefined });
    stage.attach(window.win);
    run(0);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stage.requestSwitch('pixmates.nobody');
    expect(stage.core?.switching).toBeNull();
    expect(window.characters().some((c) => c.entries.some((e) => e.slot === 'incoming'))).toBe(false);
  });

  it('stage:loaded for a key that is not the pending target changes nothing', () => {
    const { stage, window, send } = rig({ pack: (id) => packs.get(id) });
    stage.attach(window.win);
    run(0);
    stage.requestSwitch('pixmates.goth');
    const before = stage.core;
    send('stage:loaded', { key: 'pixmates.witch', ok: true });
    expect(stage.core).toBe(before);
  });

  it('a load that never reports times out: the incoming atlas is dropped, the current character stays', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { stage, window } = rig({ pack: (id) => packs.get(id) });
    stage.attach(window.win);
    run(0);
    stage.requestSwitch('pixmates.goth');
    run(SWITCH_LOAD_TIMEOUT_MS + 1_000, 100);
    expect(stage.core?.character.id).toBe('pixmates.maid');
    expect(
      window
        .characters()
        .at(-1)
        ?.entries.map((e) => e.slot),
    ).toEqual(['active']);
    expect(warn).toHaveBeenCalledWith('[switch] pixmates.goth: timeout');
  });
});

describe('persistence', () => {
  it('the core starts with the stored mood of the character on stage', () => {
    const stored = { mood: 70, affinity: 3, updatedAt: Date.now() - 1_000 };
    const { moods } = memoryMoods({ 'pixmates.maid': stored });
    const { stage, window } = rig({ moods });
    stage.attach(window.win);
    expect(stage.core?.mood).toEqual(stored);
  });
});
