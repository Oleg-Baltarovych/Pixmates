import { describe, expect, it } from 'vitest';
import { ACTIVITY_PICK, SHARED_ACTIVITIES } from '../../../src/content/activities.ts';
import { pickActivity, remember, startActivity, type PickContext } from '../../../src/core/activities.ts';
import { seedRng } from '../../../src/core/rng.ts';
import { advanceTravel, startTravel, stepDipOf, surfaceSpan } from '../../../src/core/travel.ts';
import type { ActivityDef, ActivityId, CoreState, MoodBand, Surface } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState, makeWorld } from '../../fixtures/core-state.ts';

const NOW = 100_000;
const WORLD = makeWorld({ scale: 4, scaleFactor: 1.25 });
/** DIP per art px at ×4 / 125 %. */
const ART_DIP = 3.2;
const FLOOR_Y = WORLD.workArea.height;
const TOP: Surface = { kind: 'window_top', id: 'w1', left: 400, right: 1400, y: 500 };
const MS_PER_MIN = 60_000;
const DAY = 24 * 60 * MS_PER_MIN;

/** The animations every built-in pack has (the M1 shared set uses idle_a/b, walk, turn, sit_edge, think, wave). */
const BUILTIN_ANIMS = [
  'idle_a',
  'idle_b',
  'walk',
  'turn',
  'sit_edge',
  'sleep',
  'drag',
  'fall',
  'land',
  'think',
  'wave',
];
const FULL = { ...makeCharacter(BUILTIN_ANIMS), idle: 'idle_a' };

const onFloor = (overrides: Partial<CoreState> = {}): CoreState =>
  makeCoreState({
    world: WORLD,
    character: FULL,
    pos: { surface: { kind: 'floor' }, x: 960, y: FLOOR_Y },
    ...overrides,
  });
const onTop = (overrides: Partial<CoreState> = {}): CoreState =>
  makeCoreState({ world: WORLD, character: FULL, pos: { surface: TOP, x: 900, y: TOP.y }, ...overrides });

// Ad-hoc ids ('a', 'owl') exercise the picker apart from the shipped set; it treats ids as opaque keys, so the cast to
// the shipped union is safe in these tests.
const id = (name: string): ActivityId => name as ActivityId;

/** A shipped activity by id. */
function shared(name: ActivityId): ActivityDef {
  const def = SHARED_ACTIVITIES.find((a) => a.id === name);
  if (def === undefined) throw new Error(`no shared activity ${name}`);
  return def;
}

const play = (name: string, extra: Partial<ActivityDef> = {}): ActivityDef => ({
  id: id(name),
  does: { kind: 'play', anim: 'idle_b', durationMs: { min: 1_000, max: 2_000 } },
  weight: 1,
  where: ['floor', 'window_top'],
  cooldownMs: 0,
  ...extra,
});

const ctxOf = (catalogue: readonly ActivityDef[], band: MoodBand = 'mid'): PickContext => ({ band, catalogue });
const SHARED = ctxOf(SHARED_ACTIVITIES);

/** How often each activity is picked from `state` over many seeds (one pick each). */
function shareOver(state: CoreState, now: number, ctx: PickContext, seeds = 2_000): Map<string | null, number> {
  const counts = new Map<string | null, number>();
  for (let seed = 1; seed <= seeds; seed++) {
    const id = pickActivity({ ...state, rng: seedRng(seed) }, now, ctx).pick?.id ?? null;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return new Map([...counts].map(([id, n]) => [id, n / seeds]));
}

describe('weighted pick', () => {
  it('picks in proportion to the weights when nothing is recent', () => {
    const share = shareOver(onFloor(), NOW, ctxOf([play('a', { weight: 3 }), play('b', { weight: 1 })]), 4_000);
    expect(share.get('a')).toBeGreaterThan(0.72);
    expect(share.get('a')).toBeLessThan(0.78);
    expect(share.get('b')).toBeGreaterThan(0.22);
  });

  it('is deterministic: the same seed and state give the same pick and the same next rng', () => {
    const state = onFloor({ rng: seedRng(42) });
    expect(pickActivity(state, NOW, SHARED)).toEqual(pickActivity(state, NOW, SHARED));
    expect(pickActivity(state, NOW, SHARED).rng).not.toBe(state.rng);
  });
});

describe('mood band bias (SPEC §4.5: bands bias weights, never forbid)', () => {
  const catalogue = [play('a'), play('b', { moodWeight: { high: 3 } })];

  it('an activity weighted up in a band is picked more often in that band only', () => {
    const high = shareOver(onFloor(), NOW, ctxOf(catalogue, 'high'), 4_000);
    expect(high.get('b')).toBeGreaterThan(0.7);
    expect(high.get('b')).toBeLessThan(0.8);
    // Control: outside its band it keeps its plain weight.
    for (const band of ['mid', 'low'] as const) {
      const share = shareOver(onFloor(), NOW, ctxOf(catalogue, band), 4_000);
      expect(share.get('b'), band).toBeGreaterThan(0.45);
      expect(share.get('b'), band).toBeLessThan(0.55);
    }
  });

  it('the band bias multiplies with the recency penalty', () => {
    const state = onFloor({ recent: [{ id: id('b'), at: 0 }] });
    // b: 1 × 3 × ¼ = 0.75 vs a: 1 → b ≈ 43 %.
    const share = shareOver(state, NOW, ctxOf(catalogue, 'high'), 4_000);
    expect(share.get('b')).toBeGreaterThan(0.38);
    expect(share.get('b')).toBeLessThan(0.48);
  });
});

describe('recency', () => {
  const ab = ctxOf([play('a'), play('b')]);

  it('the last activity counts at the first recent penalty', () => {
    const [last] = ACTIVITY_PICK.recentPenalty;
    const share = shareOver(onFloor({ recent: [{ id: id('a'), at: NOW - 5_000 }] }), NOW, ab, 4_000);
    const expected = last / (last + 1);
    expect(share.get('a')).toBeGreaterThan(expected - 0.03);
    expect(share.get('a')).toBeLessThan(expected + 0.03);
  });

  it('the one before the last counts at the second penalty', () => {
    const [last, second] = ACTIVITY_PICK.recentPenalty;
    const recent = [
      { id: id('b'), at: NOW - 2_000 },
      { id: id('a'), at: NOW - 5_000 },
    ];
    const share = shareOver(onFloor({ recent }), NOW, ab, 4_000);
    const expected = second / (second + last);
    expect(share.get('a')).toBeGreaterThan(expected - 0.03);
    expect(share.get('a')).toBeLessThan(expected + 0.03);
  });

  it('remember keeps the newest start first and one entry per activity', () => {
    const recent = remember(remember(remember([], id('a'), 1), id('b'), 2), id('a'), 3.5);
    expect(recent).toEqual([
      { id: id('a'), at: 3.5 },
      { id: id('b'), at: 2 },
    ]);
  });
});

describe('conditions', () => {
  it('sits only on a window top, never on the floor', () => {
    expect(shareOver(onFloor(), NOW, SHARED).has('sit')).toBe(false);
    expect(shareOver(onTop(), NOW, SHARED).get('sit')).toBeGreaterThan(0);
  });

  it('a mood-gated activity starts only in its bands', () => {
    expect(shareOver(onFloor(), NOW, ctxOf(SHARED_ACTIVITIES, 'low')).has('wave')).toBe(false);
    expect(shareOver(onFloor(), NOW, ctxOf(SHARED_ACTIVITIES, 'mid')).get('wave')).toBeGreaterThan(0);
  });

  it('a time-of-day activity starts only inside its local window, over midnight too', () => {
    const night = ctxOf([play('owl', { hours: { fromMin: 22 * 60, toMin: 6 * 60 } }), play('any')]);
    // Local = UTC + tzOffsetMin; this is local hh:mm (plus half a ms, to keep `now` fractional).
    const localAt = (h: number, m: number) => 10 * DAY + (h * 60 + m - WORLD.tzOffsetMin) * MS_PER_MIN + 0.5;
    expect(shareOver(onFloor(), localAt(23, 0), night).get('owl')).toBeGreaterThan(0);
    expect(shareOver(onFloor(), localAt(5, 59), night).get('owl')).toBeGreaterThan(0);
    expect(shareOver(onFloor(), localAt(12, 0), night).has('owl')).toBe(false);
    expect(shareOver(onFloor(), localAt(6, 0), night).has('owl')).toBe(false);
  });

  it('an activity whose animation the pack lacks never starts', () => {
    const noThink = onFloor({ character: { ...makeCharacter(), idle: 'idle_a' } });
    expect(noThink.character.anims).not.toContain('think');
    expect(shareOver(noThink, NOW, SHARED).has('think')).toBe(false);
    expect(shareOver(onFloor(), NOW, SHARED).get('think')).toBeGreaterThan(0);
  });

  it('a stroll needs a walk and room for its shortest distance', () => {
    const stroll = ctxOf([shared('stroll')]);
    const noWalk = onFloor({ character: { id: 'pixmates.maid', anims: ['idle_a', 'turn'], idle: 'idle_a' } });
    expect(pickActivity(onFloor(), NOW, stroll).pick?.id).toBe('stroll');
    expect(pickActivity(noWalk, NOW, stroll).pick).toBeNull();
    // A ledge just wider than the foot insets: no room for 24 art px either way.
    const ledge: Surface = { kind: 'window_top', id: 'w2', left: 500, right: 500 + 30 * ART_DIP, y: 500 };
    const narrow = makeCoreState({ world: WORLD, pos: { surface: ledge, x: 500 + 15 * ART_DIP, y: 500 } });
    expect(pickActivity(narrow, NOW, stroll).pick).toBeNull();
  });

  it('cools down from its last start, exactly at the stored value (fractional now)', () => {
    const only = ctxOf([play('a', { cooldownMs: 10_000 })]);
    const state = onFloor({ recent: [{ id: id('a'), at: 1_000.5 }] });
    expect(pickActivity(state, 11_000.25, only).pick).toBeNull();
    expect(pickActivity(state, 11_000.5, only).pick?.id).toBe('a');
  });

  it('a last start stamped after now (the clock stepped back) counts as cooled down', () => {
    const only = ctxOf([play('a', { cooldownMs: 10_000 })]);
    expect(pickActivity(onFloor({ recent: [{ id: id('a'), at: NOW + 1 }] }), NOW, only).pick?.id).toBe('a');
    expect(pickActivity(onFloor({ recent: [{ id: id('a'), at: NOW + DAY }] }), NOW, only).pick?.id).toBe('a');
  });

  it('a single candidate is picked on every roll (the last candidate catches the top of the roll range)', () => {
    const one = ctxOf([play('a', { weight: 0.3 })]);
    for (let seed = 1; seed <= 500; seed++) {
      expect(pickActivity(onFloor({ rng: seedRng(seed) }), NOW, one).pick?.id).toBe('a');
    }
  });

  it('nothing eligible → no pick and the rng is not advanced', () => {
    const state = onFloor();
    const result = pickActivity(state, NOW, ctxOf([play('perch', { where: ['window_top'] })]));
    expect(result).toEqual({ pick: null, rng: state.rng });
  });
});

describe('picked details', () => {
  it('durations stay inside the activity range', () => {
    const ctx = ctxOf([play('a', { does: { kind: 'play', anim: 'idle_b', durationMs: { min: 1_000, max: 1_500 } } })]);
    for (let seed = 1; seed <= 500; seed++) {
      const { pick } = pickActivity(onFloor({ rng: seedRng(seed) }), NOW, ctx);
      if (pick?.action.kind !== 'play') throw new Error('expected a play pick');
      expect(pick.action.durationMs).toBeGreaterThanOrEqual(1_000);
      expect(pick.action.durationMs).toBeLessThanOrEqual(1_500);
    }
  });

  it('a stroll target is inside the walkable span, within the distance range, toward a side with room', () => {
    const ctx = ctxOf(SHARED_ACTIVITIES.filter((a) => a.id === 'stroll'));
    // Near the right end of the floor: room only on the left for the full range.
    const span = surfaceSpan({ kind: 'floor' }, WORLD);
    const x = span.right - 10;
    for (let seed = 1; seed <= 500; seed++) {
      const state = onFloor({ rng: seedRng(seed), pos: { surface: { kind: 'floor' }, x, y: FLOOR_Y } });
      const { pick } = pickActivity(state, NOW, ctx);
      if (pick?.action.kind !== 'stroll') throw new Error('expected a stroll pick');
      const { target } = pick.action;
      expect(target).toBeLessThan(x);
      expect(target).toBeGreaterThanOrEqual(span.left);
      expect(x - target).toBeGreaterThanOrEqual(24 * ART_DIP - 1e-9);
      expect(x - target).toBeLessThanOrEqual(160 * ART_DIP + 1e-9);
    }
  });
});

describe('stroll sides', () => {
  const stroll = ctxOf(SHARED_ACTIVITIES.filter((a) => a.id === 'stroll'));

  it('with room on both sides, strolls go both ways across seeds', () => {
    const sides = new Set<string>();
    for (let seed = 1; seed <= 200; seed++) {
      const { pick } = pickActivity(onFloor({ rng: seedRng(seed) }), NOW, stroll);
      if (pick?.action.kind !== 'stroll') throw new Error('expected a stroll pick');
      sides.add(pick.action.target < 960 ? 'left' : 'right');
    }
    expect([...sides].sort()).toEqual(['left', 'right']);
  });

  it('the travel started for a picked target arrives within half a stride (plus the device-px snap) of it', () => {
    const stride = stepDipOf(WORLD);
    const snap = 0.5 / WORLD.scaleFactor;
    for (let seed = 1; seed <= 300; seed++) {
      const state = onFloor({ rng: seedRng(seed) });
      const { pick } = pickActivity(state, NOW, stroll);
      if (pick?.action.kind !== 'stroll') throw new Error('expected a stroll pick');
      const { behavior } = startTravel(state, pick.action.target, NOW).state;
      if (behavior.kind !== 'turn' || behavior.then.kind !== 'walk') throw new Error('expected turn → walk');
      expect(Math.abs(behavior.then.x1 - pick.action.target)).toBeLessThanOrEqual(stride / 2 + snap + 1e-9);
    }
  });
});

/**
 * Consecutive starts as the engine (M1-14) would make them: `startActivity` at each wake, a stroll driven through
 * `advanceTravel` (turn → walk → turn back) to its real arrival, so its time is the travel's own timing, not an
 * estimate. Returns each activity's share of the picks and of the idle time.
 */
function simulate(
  start: CoreState,
  picks: number,
  ctx: PickContext = SHARED,
): { pickShare: Map<string, number>; timeShare: Map<string, number> } {
  const count = new Map<string, number>();
  const time = new Map<string, number>();
  let state = start;
  let now = NOW;
  for (let i = 0; i < picks; i++) {
    const began = now;
    state = startActivity(state, now, ctx).state;
    const started = state.recent[0];
    if (started?.at !== began) throw new Error(`nothing started at pick ${String(i)}`);
    for (;;) {
      if (state.wakeAt === null) throw new Error(`no wake after ${started.id}`);
      now = state.wakeAt;
      if (state.behavior.kind !== 'turn' && state.behavior.kind !== 'walk') break;
      state = advanceTravel(state, now).state;
    }
    count.set(started.id, (count.get(started.id) ?? 0) + 1);
    time.set(started.id, (time.get(started.id) ?? 0) + (now - began));
  }
  const total = now - NOW;
  return {
    pickShare: new Map([...count].map(([name, n]) => [name, n / picks])),
    timeShare: new Map([...time].map(([name, ms]) => [name, ms / total])),
  };
}

/** Seeds for the variety runs: several, so the 30 % rule does not hold by one seed's luck. */
const VARIETY_SEEDS = [2026, 7, 42, 1_234, 99_991];
const MAX_SHARE = 0.3;

describe('variety (content rule: no activity > 30 %)', () => {
  const BANDS = ['low', 'mid', 'high'] as const satisfies readonly MoodBand[];
  const without = (ids: readonly string[], band: MoodBand) =>
    ids.filter((name) => shared(id(name)).moods?.includes(band) ?? true);
  describe.each(
    BANDS.flatMap(
      (band) =>
        [
          [`floor, ${band} mood`, onFloor, band, without(['stand', 'fidget', 'stroll', 'think', 'wave'], band)],
          [
            `window top, ${band} mood`,
            onTop,
            band,
            without(['stand', 'fidget', 'stroll', 'sit', 'think', 'wave'], band),
          ],
        ] as const,
    ),
  )('%s', (_, at, band, ids) => {
    it.each(VARIETY_SEEDS)('seed %i: over 10 k picks every activity appears, none > 30 %% of picks or time', (seed) => {
      const { pickShare, timeShare } = simulate(at({ rng: seedRng(seed) }), 10_000, ctxOf(SHARED_ACTIVITIES, band));
      expect([...pickShare.keys()].sort()).toEqual([...ids].sort());
      for (const [name, share] of pickShare) expect(share, `${name} pick share`).toBeLessThanOrEqual(MAX_SHARE);
      for (const [name, share] of timeShare) expect(share, `${name} time share`).toBeLessThanOrEqual(MAX_SHARE);
    });
  });
});

describe('startActivity', () => {
  const only = (def: ActivityDef) => ctxOf([def]);
  const NOW_F = NOW + 0.25;

  it('play: shows the animation front-facing in place until its end, and remembers the start', () => {
    const state = onFloor();
    const { state: next, effects } = startActivity(state, NOW_F, only(play('fidget')));
    const { behavior } = next;
    if (behavior.kind !== 'activity') throw new Error(`expected activity, got ${behavior.kind}`);
    expect(behavior).toMatchObject({ id: 'fidget', anim: 'idle_b', since: NOW_F });
    expect(behavior.until).not.toBeNull();
    expect(next.wakeAt).toBe(behavior.until);
    expect(next.recent[0]).toEqual({ id: 'fidget', at: NOW_F });
    expect(next.rng).not.toBe(state.rng);
    expect(effects).toEqual([
      { type: 'Show', anim: 'idle_b', facing: 'front', playback: 'fwd', motion: { kind: 'still', x: 960, y: FLOOR_Y } },
    ]);
  });

  it('idle: holds the pack base idle', () => {
    const def: ActivityDef = { ...play('stand'), does: { kind: 'idle', durationMs: { min: 4_000, max: 4_000 } } };
    const { state: next, effects } = startActivity(onFloor(), NOW_F, only(def));
    expect(next.behavior).toEqual({
      kind: 'activity',
      id: 'stand',
      anim: 'idle_a',
      since: NOW_F,
      until: NOW_F + 4_000,
    });
    expect(next.wakeAt).toBe(NOW_F + 4_000);
    expect(effects).toMatchObject([{ type: 'Show', anim: 'idle_a', facing: 'front' }]);
  });

  it('sit: sits on the edge until its end', () => {
    const def = shared('sit');
    const { state: next, effects } = startActivity(onTop(), NOW_F, only(def));
    if (next.behavior.kind !== 'sit_edge') throw new Error(`expected sit_edge, got ${next.behavior.kind}`);
    expect(next.behavior.since).toBe(NOW_F);
    expect(next.wakeAt).toBe(next.behavior.until);
    expect(effects).toEqual([
      { type: 'Show', anim: 'sit_edge', facing: 'front', playback: 'fwd', motion: { kind: 'still', x: 900, y: TOP.y } },
    ]);
  });

  it('stroll: starts the travel (turn toward the target) and remembers it', () => {
    const def = shared('stroll');
    const { state: next, effects } = startActivity(onFloor({ rng: seedRng(3) }), NOW_F, only(def));
    expect(next.behavior.kind).toBe('turn');
    if (next.behavior.kind !== 'turn' || next.behavior.then.kind !== 'walk') throw new Error('expected turn → walk');
    expect(next.facing).toBe(next.behavior.dir);
    expect(next.recent[0]).toEqual({ id: 'stroll', at: NOW_F });
    expect(effects).toMatchObject([{ type: 'Show', anim: 'turn', playback: 'fwd' }]);
  });

  it('nothing eligible: holds the base idle for the fallback time, remembering nothing', () => {
    const state = onFloor();
    const { state: next, effects } = startActivity(state, NOW_F, only(play('perch', { where: ['window_top'] })));
    const until = NOW_F + ACTIVITY_PICK.fallbackIdleMs;
    expect(next.behavior).toEqual({ kind: 'idle', anim: 'idle_a', since: NOW_F, until });
    expect(next.wakeAt).toBe(until);
    expect(next.recent).toEqual([]);
    expect(next.rng).toBe(state.rng);
    expect(effects).toMatchObject([{ type: 'Show', anim: 'idle_a', facing: 'front' }]);
  });

  it('a stroll shorter than half a stride rests in the base idle instead, without remembering it', () => {
    // 0.5 art px = a quarter of a 2-art-px stride: the travel rounds to zero strides.
    const tiny: ActivityDef = { ...play('shuffle'), does: { kind: 'stroll', distanceArt: { min: 0.5, max: 0.5 } } };
    const state = onFloor();
    const { state: next, effects } = startActivity(state, NOW_F, only(tiny));
    expect(next.behavior).toEqual({
      kind: 'idle',
      anim: 'idle_a',
      since: NOW_F,
      until: NOW_F + ACTIVITY_PICK.fallbackIdleMs,
    });
    expect(next.recent).toEqual([]);
    expect(next.rng).not.toBe(state.rng);
    expect(effects).toMatchObject([{ type: 'Show', anim: 'idle_a', facing: 'front' }]);
  });
});

describe('content: shared set', () => {
  it('ids are unique, weights positive, ranges ordered, every entry has a surface', () => {
    const ids = SHARED_ACTIVITIES.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const a of SHARED_ACTIVITIES) {
      expect(a.weight, a.id).toBeGreaterThan(0);
      expect(a.where.length, a.id).toBeGreaterThan(0);
      const range = a.does.kind === 'stroll' ? a.does.distanceArt : a.does.durationMs;
      expect(range.min, a.id).toBeLessThanOrEqual(range.max);
      expect(range.min, a.id).toBeGreaterThan(0);
    }
  });

  it('mood biases are positive multipliers and at least one band biases the set (M1-12)', () => {
    const catalogue: readonly ActivityDef[] = SHARED_ACTIVITIES;
    const biased = catalogue.filter((a) => a.moodWeight !== undefined);
    expect(biased.length).toBeGreaterThan(0);
    for (const a of biased) {
      for (const w of Object.values(a.moodWeight ?? {})) expect(w, a.id).toBeGreaterThan(0);
    }
  });

  it('every moodWeight band is one the activity can run in (not excluded by `moods`)', () => {
    const catalogue: readonly ActivityDef[] = SHARED_ACTIVITIES;
    for (const a of catalogue) {
      for (const band of ['low', 'mid', 'high'] as const satisfies readonly MoodBand[]) {
        if (a.moodWeight?.[band] === undefined) continue;
        expect(a.moods?.includes(band) ?? true, `${a.id}: moodWeight.${band} excluded by moods`).toBe(true);
      }
    }
  });

  it('duration bounds are whole ms (the picker draws integer durations between them)', () => {
    for (const a of SHARED_ACTIVITIES) {
      if (a.does.kind === 'stroll') continue;
      expect(Number.isInteger(a.does.durationMs.min), `${a.id} min`).toBe(true);
      expect(Number.isInteger(a.does.durationMs.max), `${a.id} max`).toBe(true);
    }
  });
});
