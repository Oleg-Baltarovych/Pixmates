// Engine world handling (plan M1-14): every `world` re-homes or drops the character via `surfaceUnder` (never segment
// equality), re-plans a fall, re-shows a still pose whose y moved (a sleeper with its Zzz), re-clamps into the work
// area; on a wake from sleep / hidden it re-checks support and holds the activity pick until the first world snapshot.
import { describe, expect, it } from 'vitest';
import { USER_IDLE_SLEEP_MS, WAKE_WORLD_WAIT_MS } from '../../../src/content/behavior.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import type { Behavior, CoreEvent, CoreState, Surface, World } from '../../../src/core/types.ts';
import { makeCoreState, makeWindow, makeWorld } from '../../fixtures/core-state.ts';
import { drive, effectsOf, input, shownAnims, shows, TICK } from '../../fixtures/engine.ts';

const WINDOW = makeWindow('w1', 400, 500, 800, 400);
const TOP: Surface = { kind: 'window_top', id: 'w1', left: 400, right: 1_200, y: 500 };
const onWindow = makeWorld({ windows: [WINDOW] });
const worldEvent = (world: World): CoreEvent => ({ type: 'world', world });
const gone = worldEvent(makeWorld());

/** Standing on the w1 top at x 800 in `behavior` (default: idle with nothing due). */
const onTop = (behavior?: Behavior, wakeAt: number | null = null): CoreState =>
  makeCoreState({
    world: onWindow,
    pos: { surface: TOP, x: 800, y: 500 },
    ...(behavior ? { behavior } : {}),
    wakeAt,
  });

describe('the window under the character', () => {
  it('closes under a stander → it falls from rest and lands on the floor', () => {
    const fell = step(onTop(), gone, 2_000);
    expect(fell.state.behavior.kind).toBe('fall');
    expect(shownAnims(fell.effects)).toEqual(['fall']);
    expect(fell.state.pos).toMatchObject({ surface: { kind: 'floor' }, y: 1_032 });
    // A fall keeps desktop sensing fast (drag row); it slows down once it stands on the floor.
    expect(effectsOf(fell.effects, 'SetSensing')).toEqual([]);
    const landed = drive(fell.state, [], 5_000);
    expect(landed.state.pos.surface).toEqual({ kind: 'floor' });
    expect(effectsOf(landed.effects, 'SetSensing')).toEqual([{ type: 'SetSensing', desktop: 'slow', idle: 'slow' }]);
  });

  it('vanishes under a walker → it falls from its live stride x', () => {
    const walk: Behavior = {
      kind: 'walk',
      dir: 'right',
      x0: 800,
      x1: 1_000,
      steps: 25,
      stepDip: 8,
      since: 2_000,
      until: 4_500,
    };
    const fell = step(onTop(walk, 4_500), gone, 3_000);
    expect(fell.state.behavior.kind).toBe('fall');
    const [shown] = shows(fell.effects);
    if (shown?.motion.kind !== 'path') throw new Error('expected a path');
    expect(shown.motion.segments[0]?.x0).toBe(880);
  });

  it('moves by ≤ 1 DIP or loses an occluded end → re-homed onto the fresh segment, no fall', () => {
    const nudged = makeWorld({
      windows: [makeWindow('front', 1_000, 300, 400, 400), makeWindow('w1', 410, 500.5, 800, 400)],
    });
    const result = step(onTop(), worldEvent(nudged), 2_000);
    expect(result.state.behavior).toEqual(onTop().behavior);
    expect(result.state.pos.surface).toEqual({ kind: 'window_top', id: 'w1', left: 410, right: 1_000, y: 500.5 });
    // y moved by half a DIP: the still pose is shown again there.
    expect(shows(result.effects)).toEqual([
      { type: 'Show', anim: 'idle_a', facing: 'front', playback: 'fwd', motion: { kind: 'still', x: 800, y: 500.5 } },
    ]);
  });

  it('shrinks under a walker so its arrival is off the edge → the walk ends early with the reversed turn', () => {
    const walk: Behavior = {
      kind: 'walk',
      dir: 'right',
      x0: 800,
      x1: 1_150,
      steps: 44,
      stepDip: 8,
      since: 2_000,
      until: 6_400,
    };
    const occluded = makeWorld({ windows: [makeWindow('front', 1_000, 300, 400, 400), WINDOW] });
    const result = step(onTop(walk, 6_400), worldEvent(occluded), 3_000);
    expect(result.state.behavior).toMatchObject({ kind: 'turn', then: { kind: 'front' } });
    expect(shows(result.effects)[0]).toMatchObject({ anim: 'turn', playback: 'rev' });
  });

  it('appears below a falling character → the fall is re-planned and lands on it', () => {
    const dragged = step(makeCoreState({ wakeAt: null }), input({ kind: 'drag-start' }), 1_000).state;
    const falling = step(dragged, input({ kind: 'drag-end', x: 800, y: 200, vx: 0, vy: 0 }), 1_100).state;
    expect(falling.pos.surface).toEqual({ kind: 'floor' });
    const caught = step(falling, worldEvent(onWindow), 1_120);
    expect(caught.state.behavior.kind).toBe('fall');
    expect(caught.state.pos.surface).toMatchObject({ kind: 'window_top', id: 'w1' });
    const landed = drive(caught.state, [], 4_000);
    expect(landed.state.pos.surface).toMatchObject({ kind: 'window_top', id: 'w1' });
  });

  it('while dragged, a vanished window is never kept as the settled surface', () => {
    const dragged = step(onTop(), input({ kind: 'drag-start' }), 1_500).state;
    const result = step(dragged, gone, 1_600);
    expect(result.state.behavior.kind).toBe('drag');
    expect(result.state.pos.surface).toEqual({ kind: 'floor' });
    expect(shows(result.effects)).toEqual([]);
  });
});

describe('the work area changes', () => {
  it('the taskbar grows → the floor stander is re-shown at the new floor y', () => {
    const start = makeCoreState({ wakeAt: null });
    const result = step(start, worldEvent(makeWorld({ workArea: { width: 1920, height: 1000 } })), 2_000);
    expect(result.state.pos.y).toBe(1_000);
    expect(shows(result.effects)).toEqual([
      {
        type: 'Show',
        anim: 'idle_a',
        facing: 'front',
        playback: 'fwd',
        motion: { kind: 'still', x: start.pos.x, y: 1_000 },
      },
    ]);
  });

  it('a sleeper re-homed to a new y is re-shown sleeping, with its Zzz again', () => {
    const asleep = step(makeCoreState({ wakeAt: null }), { type: 'power', state: 'lock' }, 2_000).state;
    const result = step(asleep, worldEvent(makeWorld({ workArea: { width: 1920, height: 1000 } })), 3_000);
    expect(result.state.behavior.kind).toBe('sleep');
    expect(result.effects).toEqual([
      {
        type: 'Show',
        anim: 'idle_a',
        facing: 'front',
        playback: 'fwd',
        motion: { kind: 'still', x: asleep.pos.x, y: 1_000 },
      },
      { type: 'Fx', mark: 'zzz', untilMs: null },
    ]);
  });

  it('narrows past the character → it is moved back inside and re-shown', () => {
    const result = step(
      makeCoreState({ wakeAt: null }),
      worldEvent(makeWorld({ workArea: { width: 1280, height: 1032 } })),
      2_000,
    );
    expect(result.state.pos.x).toBeLessThanOrEqual(1_280);
    expect(shows(result.effects)).toHaveLength(1);
  });

  it('narrows past a walker on the floor → it turns back inside the new area, not at its live x outside it', () => {
    const walk: Behavior = {
      kind: 'walk',
      dir: 'right',
      x0: 1_000,
      x1: 1_800,
      steps: 100,
      stepDip: 8,
      since: 2_000,
      until: 12_000,
    };
    const start = makeCoreState({
      pos: { surface: { kind: 'floor' }, x: 1_000, y: 1_032 },
      behavior: walk,
      wakeAt: 12_000,
    });
    const narrow = makeWorld({ workArea: { width: 1_280, height: 1_032 } });
    const result = step(start, worldEvent(narrow), 7_000);
    expect(result.state.behavior).toMatchObject({ kind: 'turn', then: { kind: 'front' } });
    expect(result.state.pos.x).toBeLessThanOrEqual(1_280);
    expect(shows(result.effects)).toEqual([
      {
        type: 'Show',
        anim: 'turn',
        facing: 'right',
        playback: 'rev',
        motion: { kind: 'still', x: result.state.pos.x, y: 1_032 },
      },
    ]);
  });

  it('shrinks during a turn toward a walk → the walk that follows stays inside the new area', () => {
    const start = makeCoreState({
      pos: { surface: { kind: 'floor' }, x: 1_000, y: 1_032 },
      behavior: { kind: 'turn', dir: 'right', then: { kind: 'walk', x1: 1_800 }, since: 2_000, until: 2_200 },
      wakeAt: 2_200,
    });
    const narrow = makeWorld({ workArea: { width: 1_280, height: 1_032 } });
    const shrunk = step(start, worldEvent(narrow), 2_100);
    const walked = drive(shrunk.state, [], 2_300);
    const walk = walked.log.map((entry) => entry.result.state.behavior).find((b) => b.kind === 'walk');
    if (walk?.kind !== 'walk') throw new Error('expected a walk');
    expect(walk.x1).toBeLessThanOrEqual(1_280);
    expect(walk.x1).toBeGreaterThan(1_000);
  });

  it('a sleeper whose window closed falls, lands and goes back to sleep', () => {
    const asleep = step(onTop(), { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS }, 2_000).state;
    const run = drive(asleep, [[3_000, gone]], 10_000);
    const kinds = run.log.map((entry) => entry.result.state.behavior.kind);
    expect(kinds).toContain('fall');
    expect(run.state.behavior.kind).toBe('sleep');
    expect(run.state.pos.surface).toEqual({ kind: 'floor' });
  });

  it('while hidden, a vanished window drops the character onto the floor silently; it shows there again', () => {
    const hidden = step(onTop(), { type: 'visibility', shown: false }, 2_000).state;
    const moved = step(hidden, gone, 3_000);
    expect(moved.effects).toEqual([]);
    expect(moved.state.pos).toMatchObject({ surface: { kind: 'floor' }, y: 1_032 });
    const shown = step(moved.state, { type: 'visibility', shown: true }, 4_000);
    expect(shows(shown.effects)[0]?.motion).toMatchObject({ kind: 'still', y: 1_032 });
  });
});

describe('after a wake, the pick waits for the first world snapshot', () => {
  const asleep = (): CoreState => step(onTop(), { type: 'power', state: 'lock' }, 2_000).state;

  it('woken by unlock: idle shown, no pick until the world arrives, then a pick', () => {
    const woken = step(asleep(), { type: 'power', state: 'unlock' }, 10_000);
    expect(woken.state.behavior.kind).toBe('idle');
    expect(woken.wakeAt).toBe(10_000 + WAKE_WORLD_WAIT_MS);
    expect(shownAnims(woken.effects)).toEqual(['idle_a']);
    const early = step(woken.state, TICK, 10_000 + WAKE_WORLD_WAIT_MS / 2);
    expect(early.state.behavior.kind).toBe('idle');
    const seen = step(woken.state, worldEvent(onWindow), 10_200);
    expect(seen.state.behavior.kind).not.toBe('idle');
    expect(seen.state.recent).toHaveLength(1);
  });

  it('the first snapshot after the wake decides the surface: the window is gone → it falls', () => {
    const woken = step(asleep(), { type: 'power', state: 'unlock' }, 10_000).state;
    const seen = step(woken, gone, 10_100);
    expect(seen.state.behavior.kind).toBe('fall');
  });

  it(`no snapshot within WAKE_WORLD_WAIT_MS → it picks anyway`, () => {
    const woken = step(asleep(), { type: 'power', state: 'unlock' }, 10_000);
    const late = step(woken.state, TICK, woken.wakeAt ?? 0);
    expect(late.state.behavior.kind).not.toBe('idle');
  });

  it('a reaction during the held rest: a snapshot arriving during it releases the hold, the end re-picks at once', () => {
    const woken = step(asleep(), { type: 'power', state: 'unlock' }, 10_000).state;
    const poked = step(woken, input({ kind: 'click' }), 10_100).state;
    expect(poked.behavior.kind).toBe('react');
    const seen = step(poked, worldEvent(onWindow), 10_150).state;
    expect(seen.behavior.kind).toBe('react');
    const after = step(seen, TICK, seen.behavior.until ?? 0);
    expect(after.state.behavior.kind).not.toBe('idle');
    expect(after.state.behavior.kind).not.toBe('react');
    expect(after.state.recent).toHaveLength(1);
  });

  it('a reaction that outlasts the wait with no snapshot: its end picks at once, no second hold', () => {
    const woken = step(asleep(), { type: 'power', state: 'unlock' }, 10_000).state;
    const poked = step(woken, input({ kind: 'click' }), 10_100).state;
    const end = poked.behavior.until ?? 0;
    expect(end).toBeGreaterThan(10_000 + WAKE_WORLD_WAIT_MS);
    const after = step(poked, TICK, end);
    expect(after.state.behavior.kind).not.toBe('idle');
    expect(after.state.recent).toHaveLength(1);
  });

  it('the hold ends when the rest is left for a drag: a later activity keeps its own deadline on a snapshot', () => {
    const woken = step(asleep(), { type: 'power', state: 'unlock' }, 10_000).state;
    const dragged = step(woken, input({ kind: 'drag-start' }), 10_100).state;
    // No snapshot during the drag; the release lands on the floor; the wait is over by then.
    const landed = drive(dragged, [[10_200, input({ kind: 'drag-end', x: 800, y: 1_032, vx: 0, vy: 0 })]], 12_500);
    expect(['activity', 'sit_edge', 'idle', 'turn', 'walk']).toContain(landed.state.behavior.kind);
    const { wakeAt } = landed;
    const seen = step(landed.state, worldEvent(makeWorld()), 12_600);
    expect(seen.wakeAt).toBe(wakeAt);
  });

  it('on the desktop-only layer (no desktop sensing, floor only) it picks at once', () => {
    const start = makeCoreState({ wakeAt: null, world: makeWorld({ layer: 'desktop' }) });
    const locked = step(start, { type: 'power', state: 'lock' }, 2_000).state;
    const woken = step(locked, { type: 'power', state: 'unlock' }, 10_000);
    expect(woken.state.behavior.kind).not.toBe('idle');
  });
});
