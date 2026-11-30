// Engine timed-state transitions (plan M1-14): a timed state's end settles presence and a waiting switch first, then
// runs the dedup queue, then resumes or re-picks; picks only from resting states, in the current mood band; a clock
// stepped back or a fractional `now` never stalls a state.
import { describe, expect, it } from 'vitest';
import { PENDING_MAX_AGE_MS, USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import { MOOD_BANDS } from '../../../src/content/mood.ts';
import { rebase, step } from '../../../src/core/behavior/engine.ts';
import type { Behavior, CoreEvent, CoreState } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState } from '../../fixtures/core-state.ts';
import { drive, findWalk, input, shownAnims, shows, TICK } from '../../fixtures/engine.ts';

const poke = input({ kind: 'click' });
const MOOD = { mood: 50, affinity: 0, updatedAt: 0 };
const calm = (overrides: Partial<CoreState> = {}): CoreState => makeCoreState({ wakeAt: null, ...overrides });

/** Resting in `fidget` (idle_b) from 1 000 until `until`. */
const fidgeting = (until: number): CoreState =>
  makeCoreState({ behavior: { kind: 'activity', id: 'fidget', anim: 'idle_b', since: 1_000, until }, wakeAt: until });

const pokedAt = (state: CoreState, now: number): CoreState => {
  const result = step(state, poke, now);
  expect(result.state.behavior.kind).toBe('react');
  return result.state;
};

const ended = (state: CoreState): number => {
  const { behavior } = state;
  if (behavior.kind !== 'react') throw new Error(`expected react, got ${behavior.kind}`);
  return behavior.until;
};

describe('a reaction ends: settle, then the queue, then resume or re-pick', () => {
  it('idle → stroll → poke → the walk stops at its stride, the reaction plays, then a fresh pick', () => {
    const { state: walker, behavior: walk } = findWalk(makeCoreState());
    const at = walk.since + (walk.until - walk.since) / 2;
    const poked = pokedAt(walker, at);
    expect(poked.pos.x).not.toBe(walker.pos.x);
    expect(poked.behavior).toMatchObject({ resume: { kind: 'idle' }, restUntil: null });
    const after = step(poked, TICK, ended(poked));
    // Walk is never resumed: the next pick starts from where it stopped.
    expect(after.state.behavior.kind).not.toBe('react');
    expect(after.state.behavior.since).toBe(ended(poked));
    expect(after.wakeAt).toBeGreaterThan(ended(poked));
    expect(after.state.recent.length).toBeGreaterThan(walker.recent.length - 1);
  });

  it('a poke during an activity resumes it until its own end (restUntil)', () => {
    const poked = pokedAt(fidgeting(9_000), 2_000);
    const end = ended(poked);
    const after = step(poked, TICK, end);
    expect(after.state.behavior).toEqual({ kind: 'activity', id: 'fidget', anim: 'idle_b', since: end, until: null });
    expect(after.wakeAt).toBe(9_000);
    expect(shownAnims(after.effects)).toEqual(['idle_b']);
  });

  it('when the interrupted rest is already over, the reaction end re-picks instead', () => {
    const poked = pokedAt(fidgeting(2_500), 2_000);
    const after = step(poked, TICK, ended(poked));
    expect(after.state.behavior.kind).not.toBe('react');
    expect(after.state.behavior).not.toMatchObject({
      kind: 'activity',
      id: 'fidget',
      since: ended(poked),
      until: null,
    });
    expect(after.wakeAt).toBeGreaterThan(ended(poked));
    expect(shows(after.effects)).toHaveLength(1);
  });

  it('settle comes before the queue: user idle reported during a reaction → sleep, not the queued poke', () => {
    const poked = pokedAt(calm(), 2_000);
    const queued = step(poked, poke, 2_100).state;
    expect(queued.throttle.pending.poked).toBe(2_100);
    const idle = step(queued, { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS }, 2_200).state;
    expect(idle.behavior.kind).toBe('react');
    const after = step(idle, TICK, ended(poked));
    expect(after.state.behavior.kind).toBe('sleep');
    expect(after.wakeAt).toBeNull();
  });

  it('a queued poke runs when the reaction ends and keeps the interrupted rest deadline', () => {
    const poked = pokedAt(fidgeting(20_000), 2_000);
    const queued = step(poked, poke, 2_100).state;
    const next = step(queued, TICK, ended(poked));
    expect(next.state.behavior).toMatchObject({
      kind: 'react',
      reaction: 'poked',
      since: ended(poked),
      resume: { kind: 'activity', id: 'fidget' },
      restUntil: 20_000,
    });
    expect(next.state.throttle.pending).toEqual({});
  });

  it(`a reaction that waited longer than PENDING_MAX_AGE_MS is dropped`, () => {
    const inMenu = step(calm(), input({ kind: 'context-menu', x: 5, y: 5 }), 2_000).state;
    const queued = step(inMenu, poke, 2_100).state;
    const closed = step(queued, { type: 'menu-closed' }, 2_100 + PENDING_MAX_AGE_MS + 1);
    expect(closed.state.behavior.kind).not.toBe('react');
    expect(closed.state.throttle.pending).toEqual({});
  });
});

describe('deferred non-reactions are re-derived when the timed state ends', () => {
  const dragged = (state: CoreState, at: number): CoreState => step(state, input({ kind: 'drag-start' }), at).state;
  const drop: CoreEvent = input({ kind: 'drag-end', x: 600, y: 200, vx: 0, vy: 0 });

  it('hidden requested during a drag → hidden after the landing', () => {
    const hiddenAsked = step(dragged(calm(), 2_000), { type: 'visibility', shown: false }, 2_100).state;
    expect(hiddenAsked.behavior.kind).toBe('drag');
    const run = drive(hiddenAsked, [[2_200, drop]], 6_000);
    const kinds = run.log.map((entry) => entry.result.state.behavior.kind);
    expect(kinds).toContain('fall');
    expect(kinds).toContain('land');
    expect(run.state.behavior.kind).toBe('hidden');
    expect(run.wakeAt).toBeNull();
  });

  it('hidden requested during a fall → hidden after the landing', () => {
    const falling = step(dragged(calm(), 2_000), drop, 2_100).state;
    expect(falling.behavior.kind).toBe('fall');
    const run = drive(falling, [[2_150, { type: 'visibility', shown: false }]], 6_000);
    expect(run.state.behavior.kind).toBe('hidden');
  });

  it('a dragged sleeper lands awake and stays awake until the next idle report', () => {
    const asleep = step(calm(), { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS }, 2_000).state;
    expect(asleep.behavior.kind).toBe('sleep');
    const landed = drive(dragged(asleep, 3_000), [[3_100, drop]], 60_000);
    const kinds = new Set(landed.log.map((entry) => entry.result.state.behavior.kind));
    expect(kinds.has('sleep')).toBe(false);
    expect(landed.state.presence.idleMs).toBe(0);
    const reported = step(landed.state, { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS }, 60_001);
    // Asleep at once, or as soon as the current timed state ends.
    const settled = drive(reported.state, [], 80_000);
    expect(settled.state.behavior.kind).toBe('sleep');
  });
});

describe('activity picks', () => {
  it('starts an activity only from a resting state: a stale deadline in drag / menu / sleep is dropped', () => {
    const opens: readonly Behavior[] = [
      { kind: 'drag', since: 1_000, until: null },
      { kind: 'menu', since: 1_000, until: null },
      { kind: 'sleep', since: 1_000, until: null },
    ];
    for (const behavior of opens) {
      const result = step(makeCoreState({ behavior, wakeAt: 1_000 }), TICK, 2_000);
      expect(result.state.behavior).toBe(behavior);
      expect(result.state.recent).toEqual([]);
      expect(result.wakeAt).toBeNull();
    }
  });

  it('picks in the mood band of the moment: a petting that lifts mood into `high` changes later picks', () => {
    // Just under `high`: a petting (+5) crosses it, a poke does not. Same times, same RNG: only the band differs.
    const mood = { mood: MOOD_BANDS.highFrom - 1, affinity: 0, updatedAt: 1_000 };
    const picksAfter = (reaction: 'petted' | 'poked', seed: number): string => {
      const start: CoreState = { ...calm({ mood }), rng: seed };
      const raised =
        reaction === 'petted'
          ? { ...start, mood: { ...mood, mood: MOOD_BANDS.highFrom + 4, updatedAt: 1_000 } }
          : start;
      const run = drive({ ...raised, wakeAt: 1_000 }, [], 1_000 + 10 * 60_000);
      return JSON.stringify(run.state.recent.map((entry) => entry.id));
    };
    const differs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].some(
      (seed) => picksAfter('petted', seed) !== picksAfter('poked', seed),
    );
    expect(differs).toBe(true);
  });

  it('an entered petting raises mood and the next pick reads the raised band', () => {
    const mood = { mood: MOOD_BANDS.highFrom - 1, affinity: 0, updatedAt: 1_000 };
    const start = calm({ mood });
    // A full circle around the body centre, inside the frame.
    const { x, y } = start.pos;
    const cy = y - 90;
    const circle = Array.from({ length: 13 }, (_, i) => {
      const a = (i / 12) * 2 * Math.PI;
      return [2_000 + i * 40, input({ kind: 'pointer', x: x + 40 * Math.cos(a), y: cy + 40 * Math.sin(a) })] as const;
    });
    const run = drive(start, circle);
    expect(run.state.behavior).toMatchObject({ kind: 'react', reaction: 'petted' });
    expect(run.state.mood.mood).toBeGreaterThanOrEqual(MOOD_BANDS.highFrom);
    expect(run.effects.some((effect) => effect.type === 'PersistMood')).toBe(true);
    const after = step(run.state, TICK, ended(run.state));
    expect(after.state.behavior.kind).not.toBe('react');
    expect(after.wakeAt).toBeGreaterThan(ended(run.state));
  });
});

describe('clock', () => {
  it('a clock stepped back past a walk ends it now instead of holding it until the clock catches up', () => {
    const { state: walker, behavior: walk } = findWalk(makeCoreState());
    const back = walk.since - 60_000;
    const result = step(walker, TICK, back);
    expect(result.state.behavior.kind).not.toBe('walk');
    expect(result.wakeAt).not.toBeNull();
    expect(result.wakeAt ?? 0).toBeLessThan(walk.until);
    expect(result.wakeAt ?? 0).toBeGreaterThanOrEqual(back);
  });

  it('a clock stepped back past a reaction ends it now', () => {
    const poked = pokedAt(calm(), 50_000);
    const result = step(poked, TICK, 10_000);
    expect(result.state.behavior.kind).not.toBe('react');
    expect(result.wakeAt ?? 0).toBeGreaterThanOrEqual(10_000);
    expect(result.wakeAt ?? 0).toBeLessThan(50_000);
  });

  // Every timed or resting state that started after the clock's new `now` ends at once: its deadline is re-based to
  // `now`, so the successor is stamped at `now` (a resumed rest keeps the rest of its time).
  const BACK = 10_000;
  const goth = { character: { id: 'pixmates.goth', anims: makeCharacter().anims, idle: 'idle_a' }, mood: MOOD };
  const flung = (): CoreState => {
    const dragged = step(calm(), input({ kind: 'drag-start' }), 40_000).state;
    return step(dragged, input({ kind: 'drag-end', x: 600, y: 100, vx: 0, vy: 0 }), 40_000).state;
  };
  it.each<[string, () => CoreState]>([
    [
      'a rest with its own deadline',
      () =>
        makeCoreState({
          behavior: { kind: 'activity', id: 'fidget', anim: 'idle_b', since: 40_000, until: null },
          wakeAt: 50_000,
        }),
    ],
    ['a fall', flung],
    ['a landing', () => makeCoreState({ behavior: { kind: 'land', since: 40_000, until: 40_500 }, wakeAt: 40_500 })],
    [
      'a switch_in',
      () =>
        makeCoreState({ behavior: { kind: 'switch_in', mode: 'poof', since: 40_000, until: 40_300 }, wakeAt: 40_300 }),
    ],
    [
      'a switch_out',
      () =>
        makeCoreState({
          behavior: { kind: 'switch_out', mode: 'poof', to: goth, since: 40_000, until: 40_300, coverUntil: 40_400 },
          wakeAt: 40_300,
        }),
    ],
  ])('a clock stepped back past %s ends it now', (_name, make) => {
    const start = make();
    const result = step(start, TICK, BACK);
    expect(result.state.behavior).not.toEqual(start.behavior);
    expect(result.state.behavior.since).toBe(BACK);
    expect(result.wakeAt ?? 0).toBeGreaterThan(BACK);
  });

  it('rebase shifts the cover end of a poof switch_out with its deadline, keeping the cloud length', () => {
    const start = makeCoreState({
      behavior: { kind: 'switch_out', mode: 'poof', to: goth, since: 40_000, until: 40_125, coverUntil: 40_417 },
      wakeAt: 40_125,
    });
    expect(rebase(start, BACK)).toMatchObject({
      behavior: { kind: 'switch_out', mode: 'poof', since: BACK - 125, until: BACK, coverUntil: BACK + 292 },
      wakeAt: BACK,
    });
  });

  it('rebase leaves a state that started before now alone', () => {
    const start = makeCoreState({
      behavior: { kind: 'switch_out', mode: 'poof', to: goth, since: 40_000, until: 40_125, coverUntil: 40_417 },
      wakeAt: 40_125,
    });
    expect(rebase(start, 40_050)).toBe(start);
  });

  it('a clock stepped back past a reaction with a rest deadline resumes the rest for the time it had left', () => {
    const start = makeCoreState({
      behavior: {
        kind: 'react',
        reaction: 'poked',
        anim: 'happy',
        resume: { kind: 'activity', id: 'fidget', anim: 'idle_b' },
        restUntil: 60_000,
        since: 40_000,
        until: 41_500,
      },
      wakeAt: 41_500,
    });
    const result = step(start, TICK, BACK);
    expect(result.state.behavior).toEqual({ kind: 'activity', id: 'fidget', anim: 'idle_b', since: BACK, until: null });
    expect(result.wakeAt).toBe(BACK + (60_000 - 41_500));
  });

  it('fractional times keep every deadline ahead and every position finite', () => {
    const script = Array.from({ length: 40 }, (_, i) => [1_000.37 + i * 1_733.13, poke] as const);
    const run = drive(makeCoreState(), script, 120_000.5, (entry) => {
      const { wakeAt, state } = entry.result;
      if (wakeAt !== null) expect(wakeAt).toBeGreaterThan(entry.now - 1e-9);
      expect(Number.isFinite(state.pos.x) && Number.isFinite(state.pos.y)).toBe(true);
    });
    expect(run.log.length).toBeGreaterThan(40);
  });
});
