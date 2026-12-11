// StageController effect interpretation (plan M1-22): the wake timer, `stage:frame-state` snapshots, click-through,
// the switch's main side, persistence and sensing — on a fake stage window, the real core, fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POINTER_SAMPLES, POKE, STAGE_ACTIONS, STAGE_HIT } from '../../../src/content/cursor.ts';
import { SWITCH_LOAD_TIMEOUT_MS, SWITCH_POOF, USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import { shownAt } from '../../../src/core/behavior/engine.ts';
import { FX_ATLAS_URL } from '../../../src/shared/app-scheme.ts';
import { IPC } from '../../../src/shared/ipc.ts';
import { restOf } from '../../../src/main/stage/controller.ts';
import { ALL_ANIMS, CURSOR_ON_BODY_DIP, memoryMoods, rig, run, stubPack } from '../../fixtures/stage-controller.ts';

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

describe('floor sleep stands on its lowest opaque row (D-32)', () => {
  /** The built-in seat pivot (row 46 of 56): placed by it on the floor, the legs would hang below the work area. */
  const SEAT = { x: 0.5, y: 0.8214 };
  const seatedPack = () => stubPack('pixmates.maid', [...ALL_ANIMS, 'sleep'], {}, { sleep: SEAT, sit_edge: SEAT });
  const asleepOnFloor = (overrides: Parameters<typeof rig>[0] = {}) => {
    const r = rig(overrides, [seatedPack()]);
    r.stage.attach(r.window.win);
    run(0);
    r.stage.onUserIdle(USER_IDLE_SLEEP_MS);
    run(20_000);
    return r;
  };

  it('main states the rest: a seated pivot on the floor stands on its lowest row, anywhere else on its anchor', () => {
    const seated = { anchor: SEAT };
    expect(restOf('floor', seated)).toBe('lowest-row');
    expect(restOf('window_top', seated)).toBe('anchor');
    expect(restOf('floor', {})).toBe('anchor');
    expect(restOf('floor', undefined)).toBe('anchor');
  });

  it('a floor sleeper is pushed with rest lowest-row; awake on the floor it stands on its feet anchor again', () => {
    const { stage, window } = asleepOnFloor();
    expect(stage.core?.pos.surface.kind).toBe('floor');
    expect(window.lastFrame()).toMatchObject({ anim: 'sleep', rest: 'lowest-row' });
    stage.onUserIdle(0);
    expect(window.lastFrame()?.anim).not.toBe('sleep');
    expect(window.lastFrame()?.rest).toBe('anchor');
  });

  it('a floor sleeper switched by poof: the idle under the cover stands on its anchor, the new sleeper on its lowest row (D-33)', () => {
    const anims = [...ALL_ANIMS.filter((anim) => anim !== 'walk'), 'sleep'];
    const maid = stubPack('pixmates.maid', anims, {}, { sleep: SEAT, sit_edge: SEAT });
    const goth = stubPack('pixmates.goth', anims, {}, { sleep: SEAT, sit_edge: SEAT });
    const r = rig({ pack: (id) => (id === goth.id ? goth : undefined) }, [maid]);
    r.stage.attach(r.window.win);
    run(0);
    r.stage.onUserIdle(USER_IDLE_SLEEP_MS);
    run(20_000);
    expect(r.window.lastFrame()).toMatchObject({ anim: 'sleep', rest: 'lowest-row' });
    r.stage.requestSwitch(goth.id);
    r.send('stage:loaded', { key: goth.id, ok: true });
    expect(r.stage.core?.behavior).toMatchObject({ kind: 'switch_out', mode: 'poof' });
    expect(r.window.lastFrame()).toMatchObject({ key: 'pixmates.maid', anim: 'idle_a', rest: 'anchor' });
    run(SWITCH_POOF.swapMs + 10, 10);
    expect(r.window.lastFrame()).toMatchObject({ key: goth.id, anim: 'idle_a', rest: 'anchor' });
    run(20_000);
    expect(r.stage.core?.behavior.kind).toBe('sleep');
    expect(r.window.lastFrame()).toMatchObject({ key: goth.id, anim: 'sleep', rest: 'lowest-row' });
  });

  it("main's right-click box follows: under a floor sleeper's feet is not on the character", () => {
    const openMenu = vi.fn(() => true);
    let dy = 5;
    const r = asleepOnFloor({
      openMenu,
      cursor: () => {
        const core = r.stage.core;
        const pos = core ? shownAt(core, Date.now()) : { x: 0, y: 0 };
        return { x: pos.x, y: pos.y + dy };
      },
    });
    r.send('stage:hit', { overOpaque: true });
    r.send('stage:input', { kind: 'context-menu' });
    run(1_000);
    expect(openMenu).not.toHaveBeenCalled();
    dy = -CURSOR_ON_BODY_DIP;
    r.send('stage:hit', { overOpaque: true });
    r.send('stage:input', { kind: 'context-menu' });
    expect(openMenu).toHaveBeenCalledTimes(1);
  });
});

describe('FX atlas in stage:characters (M1-29)', () => {
  const atlas = {
    url: FX_ATLAS_URL,
    frameSize: { w: 16, h: 16 },
    marks: { zzz: { frames: 4, fps: 3, loop: true, origin: { x: 0, y: 0 } } },
    covers: {},
  };
  it('sends the loaded FX atlas with the characters on every (re)load, and with a switch target', () => {
    const { stage, window, send } = rig({
      fx: atlas,
      pack: (id) => (id === 'pixmates.goth' ? stubPack(id) : undefined),
    });
    stage.attach(window.win);
    window.reload();
    run(0);
    expect(window.characters()).toHaveLength(1);
    expect(window.characters().at(-1)?.fx).toEqual(atlas);
    stage.requestSwitch('pixmates.goth');
    send('stage:loaded', { key: 'pixmates.goth', ok: true });
    run(10_000, 100);
    expect(window.characters().length).toBeGreaterThan(1);
    for (const payload of window.characters()) expect(payload.fx).toEqual(atlas);
  });
  it('none loaded → null (the stage draws no marks)', () => {
    const { stage, window } = rig();
    stage.attach(window.win);
    window.reload();
    run(0);
    expect(window.characters().at(-1)?.fx).toBeNull();
  });
});

describe('Fx marks: ends', () => {
  it('hiding a sleeper pushes a snapshot without its Zzz (no Show while hidden)', () => {
    const { stage, window } = rig();
    stage.attach(window.win);
    run(0);
    stage.onUserIdle(USER_IDLE_SLEEP_MS);
    run(20_000);
    expect(window.lastFrame()?.fx).toEqual([{ mark: 'zzz', untilMs: null }]);
    stage.setShown(false);
    expect(stage.core?.behavior.kind).toBe('hidden');
    expect(window.lastFrame()?.fx).toEqual([]);
  });

  it('a timed mark is pruned from the first snapshot after its end', () => {
    const { stage, window, send } = rig();
    stage.attach(window.win);
    run(0);
    send('stage:hit', { overOpaque: true });
    for (let i = 0; i < POKE.burst; i++) {
      send('stage:input', { kind: 'click' });
      run(100, 100);
    }
    let sweat: { untilMs: number | null } | undefined;
    for (let t = 0; t < 100 && !sweat; t++) {
      run(100, 100);
      sweat = window.lastFrame()?.fx.find((f) => f.mark === 'sweat');
    }
    expect(sweat?.untilMs).toBeGreaterThan(Date.now());
    const until = sweat?.untilMs ?? 0;
    run(until - Date.now() + 60_000, 100);
    const after = window.frames().filter((f) => f.sinceMs >= until);
    expect(after.length).toBeGreaterThan(0);
    for (const frame of after) expect(frame.fx.map((f) => f.mark)).not.toContain('sweat');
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

describe('frame-state visible = the core is not hidden (M1-26)', () => {
  const visibility = (frames: readonly { visible: boolean }[]) => frames.map((f) => f.visible);

  it('a core hidden pushes one visible:false snapshot, nothing while it lasts, and visible:true on showing again', () => {
    const { stage, window } = rig();
    stage.attach(window.win);
    run(0);
    expect(window.lastFrame()?.visible).toBe(true);
    const before = window.frames().length;
    stage.setShown(false);
    expect(stage.core?.behavior.kind).toBe('hidden');
    expect(window.frames().length).toBe(before + 1);
    expect(window.lastFrame()?.visible).toBe(false);
    run(10 * 60_000);
    stage.onUserIdle(1_000);
    expect(window.frames().length).toBe(before + 1);
    window.reload(); // a reloaded stage resumes hidden
    expect(window.lastFrame()?.visible).toBe(false);
    stage.setShown(true);
    expect(stage.core?.behavior.kind).not.toBe('hidden');
    expect(window.lastFrame()?.visible).toBe(true);
    const all = window.frames();
    for (const frame of all) expect(IPC['stage:frame-state'].payload.safeParse(frame).success).toBe(true);
    expect(visibility(all.slice(before))).toEqual([false, false, true]);
  });

  it('follows the core, not the window: a hide during a drag turns visible:false only when the core enters hidden', () => {
    const { stage, window, send } = rig();
    stage.attach(window.win);
    run(0);
    send('stage:input', { kind: 'drag-start' });
    stage.setShown(false);
    expect(stage.core?.behavior.kind).toBe('drag'); // hidden (95) waits for the drag row to end
    expect(window.lastFrame()?.visible).toBe(true);
    send('stage:input', { kind: 'drag-end', x: 500, y: 600, vx: 0, vy: 0 });
    run(5_000, 100);
    expect(stage.core?.behavior.kind).toBe('hidden');
    expect(window.lastFrame()?.visible).toBe(false);
    expect(visibility(window.frames()).filter((v) => !v)).toHaveLength(1);
  });

  it('away (lock) is sleep, not hidden (SPEC §4.1): the sleeper stays visible', () => {
    const { stage, window } = rig();
    stage.attach(window.win);
    run(0);
    stage.onPower('lock');
    run(20_000);
    expect(stage.core?.behavior.kind).toBe('sleep');
    expect(visibility(window.frames()).every(Boolean)).toBe(true);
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

describe('stage:hit and the discrete stage:input kinds are rate-limited (security review M1-22)', () => {
  it(`stage:hit floods are cut to ${String(STAGE_HIT.hz)} Hz, and the latest hit always lands`, () => {
    const { stage, window, send } = rig();
    stage.attach(window.win);
    run(0);
    const before = window.ignoreCount();
    // 200 alternating hits in one instant, ending on "over the character".
    for (let i = 0; i < 200; i++) send('stage:hit', { overOpaque: i % 2 === 1 });
    expect(window.ignoreCount() - before).toBeLessThanOrEqual(STAGE_HIT.burst);
    run(1_000, 10);
    expect(window.ignore()).toBe(false);
    // A dropped "not over it" is delivered once the gate opens: the stage stops capturing the mouse.
    for (let i = 0; i < STAGE_HIT.burst; i++) send('stage:hit', { overOpaque: true });
    send('stage:hit', { overOpaque: false });
    expect(window.ignore()).toBe(false);
    run((2 * 1_000) / STAGE_HIT.hz + 1, 1); // ≤ two gate periods
    expect(window.ignore()).toBe(true);
  });

  it(`clicks / context-menus / drag-starts past ${String(STAGE_ACTIONS.burst)} back to back are dropped`, () => {
    const openMenu = vi.fn(() => false);
    const { stage, window, send } = rig({ openMenu });
    stage.attach(window.win);
    run(0);
    send('stage:hit', { overOpaque: true });
    for (let i = 0; i < 50; i++) send('stage:input', { kind: 'context-menu' });
    expect(openMenu).toHaveBeenCalledTimes(STAGE_ACTIONS.burst);
    run(1_000);
    send('stage:input', { kind: 'context-menu' });
    expect(openMenu).toHaveBeenCalledTimes(STAGE_ACTIONS.burst + 1);
  });

  it('fast clicking still reaches the poke burst', () => {
    const { stage, window, send } = rig();
    stage.attach(window.win);
    run(0);
    send('stage:hit', { overOpaque: true });
    for (let i = 0; i < POKE.burst; i++) {
      send('stage:input', { kind: 'click' });
      run(100, 100);
    }
    run(5_000, 100); // the queued pokes play after the first one
    expect(window.frames().some((f) => f.fx.some((m) => m.mark === 'sweat'))).toBe(true);
  });

  it('a drag-end or pointer-leave after a flood of clicks still lands (no stuck drag / hover)', () => {
    const { stage, window, send } = rig();
    stage.attach(window.win);
    run(0);
    send('stage:input', { kind: 'drag-start' });
    expect(stage.core?.behavior.kind).toBe('drag');
    for (let i = 0; i < 50; i++) send('stage:input', { kind: 'click' });
    send('stage:input', { kind: 'drag-end', x: 500, y: 600, vx: 0, vy: 0 });
    expect(stage.core?.behavior.kind).not.toBe('drag');
    run(5_000);
    send('stage:input', { kind: 'pointer', x: 500, y: 600 });
    expect(stage.core?.cursor.trail.length).toBe(1);
    for (let i = 0; i < 50; i++) send('stage:input', { kind: 'click' });
    send('stage:input', { kind: 'pointer-leave' });
    expect(stage.core?.cursor.trail.length).toBe(0);
  });
});

describe('faults and quit', () => {
  it('an effect sink that throws on a timer tick is logged without its message and the wake timer lives on', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const goth = stubPack('pixmates.goth');
    const persistActive = vi.fn(() => {
      throw new Error('C:\\Users\\someone\\secret');
    });
    const { stage, window, send } = rig({ pack: (id) => (id === goth.id ? goth : undefined), persistActive });
    stage.attach(window.win);
    run(0);
    stage.requestSwitch(goth.id);
    send('stage:loaded', { key: goth.id, ok: true });
    run(10_000, 100);
    expect(persistActive).toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('[core] step failed: Error');
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret');
    expect(vi.getTimerCount()).toBe(1);
    const frames = window.frames().length;
    run(10 * 60_000);
    expect(window.frames().length).toBeGreaterThan(frames);
  });

  it('a Windows session end flushes the moods (no before-quit is guaranteed then)', () => {
    const { moods, calls } = memoryMoods();
    const { stage, window } = rig({ moods });
    stage.attach(window.win);
    window.emit('session-end');
    expect(calls).toEqual(['flush']);
  });

  it('after dispose, late tray / menu / sensor calls are no-ops and never throw', () => {
    const { moods } = memoryMoods();
    const load = vi.spyOn(moods, 'load');
    const { stage, window, send } = rig({ moods, pack: () => stubPack('pixmates.goth') });
    stage.attach(window.win);
    run(0);
    const core = stage.core;
    const pushed = window.log().length;
    load.mockClear();
    stage.dispose();
    stage.requestSwitch('pixmates.goth');
    stage.onUserIdle(USER_IDLE_SLEEP_MS);
    stage.setShown(false);
    send('stage:input', { kind: 'click' });
    send('stage:hit', { overOpaque: true });
    run(60_000);
    expect(load).not.toHaveBeenCalled();
    expect(stage.core).toBe(core);
    expect(
      window
        .log()
        .slice(pushed)
        .filter(([channel]) => channel === 'stage:frame-state'),
    ).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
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
    send('stage:hit', { overOpaque: true });
    send('stage:input', { kind: 'context-menu' });
    expect(stage.core?.behavior.kind).not.toBe('menu');
  });

  it('with a menu window it opens at the cursor (overlay DIP) and the character attends', () => {
    const openMenu = vi.fn(() => true);
    const { stage, window, send } = rig({ openMenu });
    stage.attach(window.win);
    run(0);
    const core = stage.core;
    if (!core) throw new Error('no core');
    const pos = shownAt(core, Date.now());
    send('stage:hit', { overOpaque: true });
    send('stage:input', { kind: 'context-menu' });
    expect(stage.core).toMatchObject({ behavior: { kind: 'menu' } });
    expect(openMenu).toHaveBeenCalledWith(pos.x, pos.y - CURSOR_ON_BODY_DIP);
  });

  it("a forged opaque stage:hit + context-menu with main's cursor away from the character opens nothing", () => {
    const openMenu = vi.fn(() => true);
    let away = { dx: 0, dy: -200 };
    const r = rig({
      openMenu,
      cursor: () => {
        const core = r.stage.core;
        const pos = core ? shownAt(core, Date.now()) : { x: 0, y: 0 };
        return { x: pos.x + away.dx, y: pos.y + away.dy };
      },
    });
    r.stage.attach(r.window.win);
    run(0);
    for (const offset of [
      { dx: 0, dy: -200 }, // above the head
      { dx: -200, dy: -10 }, // beside it
      { dx: 0, dy: 5 }, // under the feet
    ]) {
      away = offset;
      r.send('stage:hit', { overOpaque: true });
      r.send('stage:input', { kind: 'context-menu' });
      run(1_000);
    }
    expect(openMenu).not.toHaveBeenCalled();
    expect(r.stage.core?.behavior.kind).not.toBe('menu');
    away = { dx: 0, dy: -10 };
    r.send('stage:input', { kind: 'context-menu' });
    expect(openMenu).toHaveBeenCalledTimes(1);
  });

  it('a stage:hit held by the hit gate is applied before a context-menu from the same sender (M1-28 review)', () => {
    // The stage re-checks the hit right before a right-click; if the gate holds that report, the menu must still see
    // it rather than the stale "not over the character".
    const openMenu = vi.fn(() => true);
    const { stage, window, send } = rig({ openMenu });
    stage.attach(window.win);
    run(0);
    for (let i = 0; i < STAGE_HIT.burst - 1; i++) send('stage:hit', { overOpaque: true });
    send('stage:hit', { overOpaque: false }); // the burst is used up on a stale "not over it"
    send('stage:hit', { overOpaque: true }); // held by the gate
    expect(stage.core?.hitThrough).toBe(true);
    send('stage:input', { kind: 'context-menu' });
    expect(openMenu).toHaveBeenCalledTimes(1);
    expect(stage.core?.behavior.kind).toBe('menu');
    run(1_000);
    expect(window.ignore()).toBe(false); // the held hit is not delivered again later
  });

  it('a context-menu flushes a held "not over it" too, and then opens nothing', () => {
    const openMenu = vi.fn(() => true);
    const { stage, window, send } = rig({ openMenu });
    stage.attach(window.win);
    run(0);
    for (let i = 0; i < STAGE_HIT.burst; i++) send('stage:hit', { overOpaque: true });
    send('stage:hit', { overOpaque: false }); // held
    send('stage:input', { kind: 'context-menu' });
    expect(openMenu).not.toHaveBeenCalled();
    expect(stage.core?.hitThrough).toBe(true);
  });

  it('a context-menu while the cursor is not over the character (no opaque stage:hit) opens nothing', () => {
    const openMenu = vi.fn(() => true);
    const { stage, window, send } = rig({ openMenu });
    stage.attach(window.win);
    run(0);
    send('stage:input', { kind: 'context-menu' });
    send('stage:hit', { overOpaque: true });
    run(1_000);
    send('stage:hit', { overOpaque: false });
    run(1_000);
    send('stage:input', { kind: 'context-menu' });
    expect(openMenu).not.toHaveBeenCalled();
    expect(stage.core?.behavior.kind).not.toBe('menu');
  });

  it('menuClosed returns the character from menu; outside menu it changes nothing', () => {
    const { stage, window, send } = rig({ openMenu: () => true });
    stage.attach(window.win);
    run(0);
    const before = stage.core;
    stage.menuClosed();
    expect(stage.core).toBe(before);
    send('stage:hit', { overOpaque: true });
    send('stage:input', { kind: 'context-menu' });
    expect(stage.core?.behavior.kind).toBe('menu');
    stage.menuClosed();
    expect(stage.core?.behavior.kind).not.toBe('menu');
  });

  it('syncMenu runs after every dispatch, so the menu side sees the behaviour leave menu (hide, fall)', () => {
    const seen: (string | undefined)[] = [];
    const late: { stage?: ReturnType<typeof rig>['stage'] } = {};
    const r = rig({ openMenu: () => true, syncMenu: () => seen.push(late.stage?.core?.behavior.kind) });
    late.stage = r.stage;
    r.stage.attach(r.window.win);
    run(0);
    r.send('stage:hit', { overOpaque: true });
    r.send('stage:input', { kind: 'context-menu' });
    expect(seen.at(-1)).toBe('menu');
    r.stage.setShown(false);
    expect(seen.at(-1)).toBe('hidden');
  });

  it('menuSwitch follows the core request and remembers a failed target until the next request', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { stage, window } = rig({ pack: (id) => stubPack(id) });
    stage.attach(window.win);
    run(0);
    expect(stage.menuSwitch).toEqual({ kind: 'none' });
    stage.requestSwitch('pixmates.witch');
    expect(stage.menuSwitch).toEqual({ kind: 'loading', key: 'pixmates.witch' });
    run(SWITCH_LOAD_TIMEOUT_MS + 1_000);
    expect(stage.menuSwitch).toEqual({ kind: 'failed', key: 'pixmates.witch' });
    stage.requestSwitch('pixmates.goth');
    expect(stage.menuSwitch).toEqual({ kind: 'loading', key: 'pixmates.goth' });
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

  it('stage:characters with the new pack active goes out before any frame of it, and its frames resolve through its own manifest', () => {
    // Goth has no walk / turn / happy: what the core names for the arrival must resolve through goth's fallbacks.
    const gothAnims = ['idle_a', 'idle_b', 'wave', 'drag', 'fall'];
    const lean = stubPack('pixmates.goth', gothAnims, { walk: 'idle_b', turn: 'idle_b', happy: 'wave' });
    const { stage, window, send } = rig({ pack: (id) => (id === lean.id ? lean : undefined) });
    stage.attach(window.win);
    run(0);
    stage.requestSwitch(lean.id);
    send('stage:loaded', { key: lean.id, ok: true });
    run(10_000, 100);
    expect(stage.core?.character.id).toBe(lean.id);
    const log = window.log();
    const committed = log.findIndex(
      ([channel, payload]) =>
        channel === 'stage:characters' &&
        (payload as { entries: { key: string; slot: string }[] }).entries.every(
          (e) => e.key === lean.id && e.slot === 'active',
        ),
    );
    const firstGothFrame = log.findIndex(
      ([channel, payload]) => channel === 'stage:frame-state' && (payload as { key: string }).key === lean.id,
    );
    expect(committed).toBeGreaterThan(-1);
    expect(firstGothFrame).toBeGreaterThan(committed);
    const before = log.slice(0, committed).filter(([channel]) => channel === 'stage:frame-state');
    for (const [, frame] of before) expect((frame as { key: string }).key).toBe('pixmates.maid');
    const after = window.frames().filter((f) => f.key === lean.id);
    expect(after.length).toBeGreaterThan(0);
    for (const frame of after) expect(gothAnims).toContain(frame.anim);
    // The arrival names an anim goth lacks (walk-in → walk, poof → its smoke pose); it is drawn as goth's fallback.
    expect(after.some((f) => f.anim === 'idle_b' || f.anim === 'wave')).toBe(true);
  });

  it('a poof left early (drag) drops the cover from the next snapshot: an Fx whose end has passed deletes it (D-33)', () => {
    // A maid without `walk` never walks off: she always poofs.
    const still = stubPack(
      'pixmates.maid',
      ALL_ANIMS.filter((anim) => anim !== 'walk'),
    );
    const { stage, window, send } = rig({ pack: (id) => packs.get(id) }, [still]);
    stage.attach(window.win);
    run(0);
    stage.requestSwitch('pixmates.goth');
    send('stage:loaded', { key: 'pixmates.goth', ok: true });
    expect(stage.core?.behavior).toMatchObject({ kind: 'switch_out', mode: 'poof' });
    expect(window.lastFrame()?.fx.map((f) => f.mark)).toEqual(['poof']);
    run(SWITCH_POOF.swapMs + 10, 10);
    expect(stage.core?.behavior).toMatchObject({ kind: 'switch_in', mode: 'poof' });
    // The cloud carries on over the swap with the same end.
    expect(window.lastFrame()?.key).toBe('pixmates.goth');
    expect(window.lastFrame()?.fx.map((f) => f.mark)).toEqual(['poof']);
    send('stage:hit', { overOpaque: true });
    send('stage:input', { kind: 'drag-start' });
    expect(stage.core?.behavior.kind).toBe('drag');
    expect(window.lastFrame()?.fx).toEqual([]);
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

  it('tells main who is on stage: the committed pack after a switch, nothing on a timeout (tray icon, M1-23)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const committed = vi.fn();
    const { stage, window, send } = rig({ pack: (id) => packs.get(id), onCommit: committed });
    stage.attach(window.win);
    run(0);
    expect(stage.active).toBe('pixmates.maid');
    stage.requestSwitch('pixmates.goth');
    run(SWITCH_LOAD_TIMEOUT_MS + 1_000, 100);
    expect(committed).not.toHaveBeenCalled();
    expect(stage.active).toBe('pixmates.maid');
    stage.requestSwitch('pixmates.goth');
    send('stage:loaded', { key: 'pixmates.goth', ok: true });
    run(10_000, 100);
    expect(committed).toHaveBeenCalledTimes(1);
    expect(committed).toHaveBeenCalledWith(goth);
    expect(stage.active).toBe('pixmates.goth');
  });

  it('"next" counts from the pending target while it loads, from the one on stage once it is dropped (M1-23 review)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { stage, window } = rig({ pack: (id) => packs.get(id) });
    expect(stage.heading).toBe('pixmates.maid'); // before attach: no core yet
    stage.attach(window.win);
    run(0);
    stage.requestSwitch('pixmates.goth');
    expect(stage.active).toBe('pixmates.maid');
    expect(stage.heading).toBe('pixmates.goth');
    run(SWITCH_LOAD_TIMEOUT_MS + 1_000, 100);
    expect(stage.heading).toBe('pixmates.maid');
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

describe('dev sync (M4-14)', () => {
  it('calls syncDev after each dispatch, so the git/CI watcher sees sleep / lock / suspend', () => {
    const syncDev = vi.fn();
    const { stage, window } = rig({ syncDev });
    stage.attach(window.win);
    run(0);
    syncDev.mockClear();
    stage.onPower('lock');
    expect(syncDev).toHaveBeenCalledTimes(1);
    expect(stage.core?.presence.away).toBe('lock');
  });
});

// M2-18: the chat's main side of the core — `chat` / `turn` events in, `EndChat` out to the chat controller, the shown
// frame for the bubble placement, and the post-dispatch chat sync.
describe('chat (M2-18)', () => {
  it('opens the core chat session; the body faces the bubble and the controller syncs after each dispatch', () => {
    const syncChat = vi.fn();
    const { stage, window } = rig({ syncChat });
    stage.attach(window.win);
    run(0);
    syncChat.mockClear();
    stage.chatEvent({ type: 'chat', op: 'open', side: 'left' });
    expect(stage.core?.chat).toEqual({ side: 'left', phase: 'listening' });
    expect(stage.chatting).toBe(true);
    expect(syncChat).toHaveBeenCalled();
    stage.chatEvent({ type: 'turn', phase: 'thinking' });
    expect(window.lastFrame()?.anim).toBe('think');
    stage.chatEvent({ type: 'chat', op: 'close' });
    expect(stage.core?.chat).toBeNull();
  });

  it('EndChat reaches the chat controller: a hide with the chat open, and an open refused while hidden', () => {
    const endChat = vi.fn();
    const { stage, window } = rig({ endChat });
    stage.attach(window.win);
    run(0);
    stage.chatEvent({ type: 'chat', op: 'open', side: 'right' });
    stage.setShown(false);
    expect(endChat).toHaveBeenCalledWith('hidden');
    endChat.mockClear();
    stage.chatEvent({ type: 'chat', op: 'open', side: 'right' });
    expect(endChat).toHaveBeenCalledWith('hidden');
  });

  it('chatFrame is the shown frame in screen DIP: the foot pivot inside it, its size the pack frame at the stage scale', () => {
    const { stage, window, display } = rig();
    stage.attach(window.win);
    run(0);
    const core = stage.core;
    const frame = stage.chatFrame();
    if (!core || !frame) throw new Error('no core / frame');
    const foot = shownAt(core, Date.now());
    const x = display.workArea.x + foot.x;
    const y = display.workArea.y + foot.y;
    expect(x).toBeGreaterThan(frame.x);
    expect(x).toBeLessThan(frame.x + frame.width);
    expect(y).toBeGreaterThan(frame.y);
    expect(y).toBeLessThanOrEqual(frame.y + frame.height);
    expect(frame.width / frame.height).toBeCloseTo(48 / 56, 5);
  });
});
