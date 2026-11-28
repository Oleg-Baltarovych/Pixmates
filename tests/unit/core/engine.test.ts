// Engine routing (plan M1-14): every event reaches its core module through `step`, input checks first, and the
// engine-derived `wakeAt`. Timed transitions, world handling and switch/sleep flows have their own files.
import { describe, expect, it } from 'vitest';
import { INPUT_LIMITS, SWITCH_LOAD_TIMEOUT_MS } from '../../../src/content/behavior.ts';
import { DEFAULT_CURSOR_ANIMS } from '../../../src/content/cursor.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import type { CoreEvent, CoreState, MoodState } from '../../../src/core/types.ts';
import { PACK_LIMITS } from '../../../src/shared/limits.ts';
import { makeCoreState, makeWindow, makeWorld, readyState } from '../../fixtures/core-state.ts';
import { drive, effectsOf, input, shownAnims, shows, type Script } from '../../fixtures/engine.ts';

const release = (overrides: Partial<{ x: number; y: number; vx: number; vy: number }> = {}): CoreEvent =>
  input({ kind: 'drag-end', x: 300, y: 400, vx: 0, vy: 0, ...overrides });

/** A state resting with nothing due, so a single step shows only the event's own effect. */
const calm = (overrides: Partial<CoreState> = {}): CoreState => makeCoreState({ wakeAt: null, ...overrides });

const MOOD: MoodState = { mood: 50, affinity: 0, updatedAt: 0 };

const SCRIPT: Script = [
  [1_000, input({ kind: 'hover', overOpaque: true })],
  [1_500, input({ kind: 'click' })],
  [4_000, input({ kind: 'pointer', x: 1_800, y: 900 })],
  [6_000, input({ kind: 'drag-start' })],
  [6_200, input({ kind: 'hover', overOpaque: false })],
  [6_400, release({ vx: 400, vy: -600 })],
  [9_000, { type: 'user-idle', idleMs: 400_000 }],
  [12_000, input({ kind: 'click' })],
  [20_000, input({ kind: 'context-menu', x: 900, y: 500 })],
  [25_000, { type: 'menu-closed' }],
];

describe('step determinism', () => {
  it('same seed and the same events give a byte-identical log', () => {
    const a = drive(makeCoreState({}, { seed: 7 }), SCRIPT, 60_000);
    expect(a.effects.length).toBeGreaterThan(10);
    expect(JSON.stringify(a.log)).toBe(JSON.stringify(drive(makeCoreState({}, { seed: 7 }), SCRIPT, 60_000).log));
  });

  it('another seed picks other activities', () => {
    const runs = [1, 2, 3, 4].map((seed) => JSON.stringify(drive(makeCoreState({}, { seed }), [], 120_000).effects));
    expect(new Set(runs).size).toBeGreaterThan(1);
  });

  it('does not mutate the input state', () => {
    const state = makeCoreState();
    const before = structuredClone(state);
    drive(state, SCRIPT, 60_000);
    expect(state).toEqual(before);
  });
});

describe('wakeAt', () => {
  it('a fresh state is due at once: the first tick picks an activity and schedules its end', () => {
    const start = makeCoreState();
    const result = step(start, { type: 'tick' }, 1_000);
    expect(result.state.behavior.kind).not.toBe('idle');
    expect(shows(result.effects)).toHaveLength(1);
    expect(result.wakeAt).toBe(result.state.wakeAt);
    expect(result.wakeAt).toBeGreaterThan(1_000);
  });

  it('a loading switch is due at its timeout even while nothing else is (sleep keeps wakeAt null)', () => {
    const asleep = drive(calm(), [[2_000, { type: 'power', state: 'lock' }]]).state;
    expect(asleep.behavior.kind).toBe('sleep');
    const asked = step(asleep, { type: 'switch', to: 'pixmates.goth', mood: MOOD }, 3_000);
    expect(asked.state.wakeAt).toBeNull();
    expect(asked.wakeAt).toBe(3_000 + SWITCH_LOAD_TIMEOUT_MS);
    const timedOut = step(asked.state, { type: 'tick' }, 3_000 + SWITCH_LOAD_TIMEOUT_MS);
    expect(timedOut.effects).toEqual([{ type: 'AbortSwitch', id: 'pixmates.goth', reason: 'timeout' }]);
    expect(timedOut.wakeAt).toBeNull();
  });

  it('nothing fires after a loading request was dropped (a failed load leaves no deadline)', () => {
    const asked = step(calm(), { type: 'switch', to: 'pixmates.goth', mood: MOOD }, 2_000);
    expect(asked.wakeAt).toBe(2_000 + SWITCH_LOAD_TIMEOUT_MS);
    const failed = step(asked.state, { type: 'character-loaded', id: 'pixmates.goth', ok: false }, 2_100);
    expect(failed.wakeAt).toBeNull();
    expect(failed.effects).toEqual([]);
  });
});

describe('click-through (SetHitThrough)', () => {
  it('starts click-through and captures the mouse only over opaque pixels', () => {
    const start = readyState();
    expect(start.hitThrough).toBe(true);
    const over = step(calm(), input({ kind: 'hover', overOpaque: true }), 1_010);
    expect(over.effects).toEqual([{ type: 'SetHitThrough', ignore: false }]);
    const away = step(over.state, input({ kind: 'hover', overOpaque: false }), 1_020);
    expect(away.effects).toEqual([{ type: 'SetHitThrough', ignore: true }]);
  });

  it('emits nothing when the hover result does not change', () => {
    const state = calm({ hitThrough: false });
    expect(step(state, input({ kind: 'hover', overOpaque: true }), 1_000)).toEqual({
      state,
      effects: [],
      wakeAt: null,
    });
  });

  it('keeps the mouse captured during a drag even if the cursor outruns the sprite', () => {
    const dragging = step(calm({ hitThrough: false }), input({ kind: 'drag-start' }), 1_000).state;
    expect(step(dragging, input({ kind: 'hover', overOpaque: false }), 1_016).effects).toEqual([]);
  });
});

describe('drag', () => {
  it('drag-start enters drag, captures the mouse, shows the drag pose and marks the user present', () => {
    const start = calm({ presence: { idleMs: 200_000, away: null, shown: true } });
    const result = step(start, input({ kind: 'drag-start' }), 1_500);
    expect(result.state.behavior).toEqual({ kind: 'drag', since: 1_500, until: null });
    expect(result.state.presence.idleMs).toBe(0);
    expect(result.wakeAt).toBeNull();
    expect(result.effects).toEqual([
      { type: 'SetHitThrough', ignore: false },
      {
        type: 'Show',
        anim: 'drag',
        facing: 'front',
        playback: 'fwd',
        motion: { kind: 'still', x: start.pos.x, y: start.pos.y },
      },
      { type: 'SetSensing', desktop: 'fast', idle: 'slow' },
    ]);
  });

  it('a duplicate drag-start while dragging is a no-op', () => {
    const dragging = step(calm(), input({ kind: 'drag-start' }), 1_000).state;
    const again = step(dragging, input({ kind: 'drag-start' }), 1_200);
    expect(again.state).toBe(dragging);
    expect(again.effects).toEqual([]);
  });

  it('drag-start on a walker stops it at its live stride x', () => {
    const walking = drive(makeCoreState(), [], 1_000).state;
    const walker = findWalk(walking);
    const mid = Math.floor((walker.behavior.since + walker.behavior.until) / 2);
    const grabbed = step(walker.state, input({ kind: 'drag-start' }), mid);
    const [shown] = shows(grabbed.effects);
    expect(shown?.motion).toMatchObject({ kind: 'still' });
    expect(grabbed.state.pos.x).not.toBe(walker.state.pos.x);
    expect(Math.abs(grabbed.state.pos.x - walker.state.pos.x)).toBeLessThan(
      Math.abs(walker.behavior.x1 - walker.behavior.x0),
    );
  });

  it('a release flies the character: fall along a path, land, then it picks what comes next', () => {
    const dragging = step(calm(), input({ kind: 'drag-start' }), 1_000).state;
    const run = drive(dragging, [[1_200, release({ x: 600, y: 300, vx: 300, vy: -200 })]], 4_000);
    expect(shownAnims(run.effects).slice(0, 2)).toEqual(['fall', 'land']);
    expect(run.state.pos.surface).toEqual({ kind: 'floor' });
    expect(['idle', 'activity', 'turn', 'walk', 'sit_edge']).toContain(run.state.behavior.kind);
    expect(run.wakeAt).not.toBeNull();
  });

  it('ignores clicks while dragging and a release without a drag', () => {
    const dragging = step(calm(), input({ kind: 'drag-start' }), 1_000).state;
    expect(step(dragging, input({ kind: 'click' }), 1_010).effects).toEqual([]);
    const idle = calm();
    expect(step(idle, release(), 1_010)).toEqual({ state: idle, effects: [], wakeAt: null });
  });
});

describe('click', () => {
  it('a click on an awake character pokes it (the default poke anim) and marks the user present', () => {
    const start = calm({ presence: { idleMs: 200_000, away: null, shown: true } });
    const result = step(start, input({ kind: 'click' }), 1_500);
    expect(result.state.behavior).toMatchObject({ kind: 'react', reaction: 'poked', anim: DEFAULT_CURSOR_ANIMS.poked });
    expect(result.state.presence.idleMs).toBe(0);
    expect(result.wakeAt).toBe(result.state.behavior.until);
  });

  it('a click on a sleeper wakes it with a startle and counts no poke', () => {
    const asleep = drive(calm(), [[2_000, { type: 'user-idle', idleMs: 400_000 }]]).state;
    expect(asleep.behavior.kind).toBe('sleep');
    const woken = step(asleep, input({ kind: 'click' }), 3_000);
    expect(woken.state.behavior).toMatchObject({ kind: 'react', reaction: 'startle' });
    expect(woken.state.cursor.pokes).toEqual([]);
    expect(woken.state.presence.idleMs).toBe(0);
  });
});

describe('radial menu', () => {
  const open = input({ kind: 'context-menu', x: 900, y: 500 });

  it('a right-click opens the menu: attending front-facing where it stands, OpenMenu at the cursor', () => {
    const start = calm({ presence: { idleMs: 100_000, away: null, shown: true } });
    const result = step(start, open, 1_500);
    expect(result.state.behavior).toEqual({ kind: 'menu', since: 1_500, until: null });
    expect(result.state.presence.idleMs).toBe(0);
    expect(result.wakeAt).toBeNull();
    expect(result.effects).toEqual([
      {
        type: 'Show',
        anim: 'idle_a',
        facing: 'front',
        playback: 'fwd',
        motion: { kind: 'still', x: start.pos.x, y: start.pos.y },
      },
      { type: 'OpenMenu', x: 900, y: 500 },
    ]);
  });

  it('cursor reactions wait while the menu is open and run once it closes', () => {
    const inMenu = step(calm(), open, 1_500).state;
    const poked = step(inMenu, input({ kind: 'click' }), 1_600);
    expect(poked.state.behavior.kind).toBe('menu');
    const closed = step(poked.state, { type: 'menu-closed' }, 2_000);
    expect(closed.state.behavior).toMatchObject({ kind: 'react', reaction: 'poked' });
  });

  it('menu-closed outside the menu is a no-op; closing it picks an activity', () => {
    const idle = calm();
    expect(step(idle, { type: 'menu-closed' }, 1_100)).toEqual({ state: idle, effects: [], wakeAt: null });
    const closed = step(step(idle, open, 1_500).state, { type: 'menu-closed' }, 3_000);
    expect(closed.state.behavior.kind).not.toBe('menu');
    expect(closed.state.behavior.kind).not.toBe('idle');
    expect(closed.wakeAt).toBeGreaterThan(3_000);
  });

  it('a right-click during a drag opens nothing', () => {
    const dragging = step(calm(), input({ kind: 'drag-start' }), 1_000).state;
    const result = step(dragging, open, 1_100);
    expect(result.state.behavior.kind).toBe('drag');
    expect(effectsOf(result.effects, 'OpenMenu')).toEqual([]);
  });

  it('a right-click on a sleeper opens the menu (menu 60 > sleep 40)', () => {
    const asleep = drive(calm(), [[2_000, { type: 'power', state: 'lock' }]]).state;
    const result = step(asleep, open, 3_000);
    expect(result.state.behavior.kind).toBe('menu');
    expect(result.state.presence.away).toBeNull();
  });
});

describe('hidden stage', () => {
  it('takes no pointer input while hidden', () => {
    const hidden = step(calm(), { type: 'visibility', shown: false }, 1_100).state;
    expect(hidden.behavior.kind).toBe('hidden');
    for (const kind of ['click', 'drag-start'] as const) {
      expect(step(hidden, input({ kind }), 1_200).state).toBe(hidden);
    }
    expect(step(hidden, input({ kind: 'context-menu', x: 1, y: 1 }), 1_200).state).toBe(hidden);
  });
});

describe('illegal input → unchanged state + Rejected', () => {
  const tooMany = Array.from({ length: INPUT_LIMITS.windows + 1 }, (_, i) => makeWindow(`w${String(i)}`, 0, 0, 9, 9));
  it.each<[string, CoreEvent, string]>([
    [
      'world with a NaN work area',
      { type: 'world', world: makeWorld({ workArea: { width: NaN, height: 9 } }) },
      'non-finite',
    ],
    ['world with too many windows', { type: 'world', world: makeWorld({ windows: tooMany }) }, 'too-many'],
    ['world with a fractional scale', { type: 'world', world: makeWorld({ scale: 0.5 }) }, 'out-of-range'],
    ['pointer far off the overlay', input({ kind: 'pointer', x: INPUT_LIMITS.coordDip + 1, y: 0 }), 'out-of-range'],
    ['pointer with NaN', input({ kind: 'pointer', x: 0, y: NaN }), 'non-finite'],
    ['release with an infinite speed', release({ vx: Infinity }), 'non-finite'],
    ['release past the coordinate limit', release({ y: -INPUT_LIMITS.coordDip - 1 }), 'out-of-range'],
    ['context menu at a NaN point', input({ kind: 'context-menu', x: NaN, y: 0 }), 'non-finite'],
    [
      'world with two windows sharing an id',
      { type: 'world', world: makeWorld({ windows: [makeWindow('w', 0, 0, 9, 9), makeWindow('w', 9, 9, 9, 9)] }) },
      'duplicate',
    ],
    ['negative user idle', { type: 'user-idle', idleMs: -1 }, 'out-of-range'],
    ['NaN user idle', { type: 'user-idle', idleMs: NaN }, 'non-finite'],
    [
      'switch with a NaN mood date',
      { type: 'switch', to: 'pixmates.goth', mood: { mood: 50, affinity: 0, updatedAt: NaN } },
      'non-finite',
    ],
    [
      'switch to an id past the id limit',
      { type: 'switch', to: 'p'.repeat(PACK_LIMITS.idMax + 1), mood: MOOD },
      'out-of-range',
    ],
    ['failed load with an empty id', { type: 'character-loaded', id: '', ok: false }, 'out-of-range'],
    [
      'loaded pack without an idle',
      { type: 'character-loaded', id: 'pixmates.goth', ok: true, anims: ['walk'] },
      'no-idle',
    ],
  ])('%s', (_name, event, reason) => {
    const state = makeCoreState();
    const result = step(state, event, 10);
    expect(result.state).toBe(state);
    expect(result.effects).toEqual([{ type: 'Rejected', event: event.type, reason }]);
  });

  it('a non-finite now is rejected for any event', () => {
    const state = calm();
    expect(step(state, { type: 'tick' }, NaN)).toEqual({
      state,
      effects: [{ type: 'Rejected', event: 'tick', reason: 'non-finite' }],
      wakeAt: null,
    });
  });

  it.each<[string, CoreEvent]>([
    ['world at the window limit', { type: 'world', world: makeWorld({ windows: tooMany.slice(1) }) }],
    ['fast release (clamped by physics, not rejected)', release({ vx: 1e7, vy: -1e7 })],
    ['zero user idle', { type: 'user-idle', idleMs: 0 }],
    ['a failed load', { type: 'character-loaded', id: 'pixmates.goth', ok: false }],
    ['lock', { type: 'power', state: 'lock' }],
    ['a context menu on the overlay', input({ kind: 'context-menu', x: 10, y: 20 })],
  ])('accepts %s', (_name, event) => {
    expect(effectsOf(step(makeCoreState(), event, 1_000).effects, 'Rejected')).toEqual([]);
  });
});

type Walking = Extract<CoreState['behavior'], { kind: 'walk' }>;

/** Drives a fresh state (seed 7) until it walks; returns the walking state. */
function findWalk(start: CoreState): { state: CoreState; behavior: Walking } {
  for (const seed of [7, 1, 2, 3, 4, 5, 6, 8, 9, 10]) {
    const run = drive({ ...start, rng: seed }, [], 120_000);
    for (const entry of run.log) {
      const { behavior } = entry.result.state;
      if (behavior.kind === 'walk') return { state: entry.result.state, behavior };
    }
  }
  throw new Error('no walk in 10 seeds');
}
