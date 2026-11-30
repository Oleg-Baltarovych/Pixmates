import { describe, expect, it } from 'vitest';
import { CURSOR_REACTIONS, PENDING_MAX_AGE_MS, SLEEP_SHOW, USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import { DEFAULT_CURSOR_ANIMS } from '../../../src/content/cursor.ts';
import type { CursorContext } from '../../../src/core/cursor.ts';
import { sensingOf } from '../../../src/core/sensing.ts';
import { markPresent, onClick, onPower, onUserIdle, onVisibility, settle } from '../../../src/core/sleep.ts';
import { startTravel, travelX } from '../../../src/core/travel.ts';
import type { Behavior, CoreState, Effect, Presence, Surface } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState, makeWorld } from '../../fixtures/core-state.ts';

const WORLD = makeWorld({ scale: 4, scaleFactor: 1 });
const FLOOR_Y = WORLD.workArea.height;
const X = 960;
/** Fractional on purpose: main stamps events with sub-ms clocks. */
const NOW = 100_000.5;
const ANIMS = ['idle_a', 'idle_b', 'walk', 'turn', 'sit_edge', 'startle', 'happy', 'sleep'];
const CTX: CursorContext = { anims: DEFAULT_CURSOR_ANIMS };
const PRESENT: Presence = { idleMs: 0, away: null, shown: true };
const TOP: Surface = { kind: 'window_top', id: 'w1', left: 400, right: 1400, y: 500 };

const idle = (since = NOW - 5_000): Behavior => ({ kind: 'idle', anim: 'idle_a', since, until: null });
const asleep = (since = NOW - 60_000): Behavior => ({ kind: 'sleep', since, until: null });
const hidden = (since = NOW - 60_000): Behavior => ({ kind: 'hidden', since, until: null });
const reacting = (until = NOW + 1_000): Behavior => ({
  kind: 'react',
  reaction: 'petted',
  anim: 'idle_a',
  resume: { kind: 'idle', anim: 'idle_a' },
  restUntil: null,
  since: NOW - 1_000,
  until,
});

const falling = (until = NOW + 400): Behavior => ({ kind: 'fall', path: [], since: NOW - 100, until });
const landing = (until = NOW + 200): Behavior => ({ kind: 'land', since: NOW - 50, until });
const menu = (): Behavior => ({ kind: 'menu', since: NOW - 100, until: null });
const GOTH_MOOD = { mood: 72.25, affinity: 3.125, updatedAt: NOW - 3_600_000 };
const GOTH = { id: 'pixmates.goth', anims: ['idle_a', 'walk'], idle: 'idle_a' };
const switchOut = (): Behavior => ({
  kind: 'switch_out',
  mode: 'poof',
  to: { character: GOTH, mood: GOTH_MOOD },
  since: NOW - 100,
  until: NOW + 500,
  coverUntil: NOW + 600,
});

/** A walk leg 1 s in, from X towards X − 400. */
const walkLeg = (): Behavior => ({
  kind: 'walk',
  dir: 'left',
  x0: X,
  x1: X - 400,
  steps: 25,
  stepDip: 16,
  since: NOW - 1_000,
  until: NOW + 1_500,
});

const make = (overrides: Partial<CoreState> = {}, anims: readonly string[] = ANIMS): CoreState =>
  makeCoreState({
    world: WORLD,
    character: { ...makeCharacter(anims), idle: 'idle_a' },
    pos: { surface: { kind: 'floor' }, x: X, y: FLOOR_Y },
    behavior: idle(),
    presence: PRESENT,
    wakeAt: null,
    ...overrides,
  });

const still = (anim: string, x = X, y = FLOOR_Y): Effect => ({
  type: 'Show',
  anim,
  facing: 'front',
  playback: 'fwd',
  motion: { kind: 'still', x, y },
});

const SLEEP_SENSING: Effect = { type: 'SetSensing', desktop: 'off', idle: 'fast' };
const HIDDEN_SENSING: Effect = { type: 'SetSensing', desktop: 'off', idle: 'slow' };
const FLOOR_SENSING: Effect = { type: 'SetSensing', desktop: 'slow', idle: 'slow' };

describe('sleep on user idle (SPEC §4.1 row 40)', () => {
  it('stays awake one ms under the threshold and falls asleep exactly at it', () => {
    const under = onUserIdle(make(), USER_IDLE_SLEEP_MS - 1, NOW);
    expect(under.effects).toEqual([]);
    expect(under.state.behavior).toEqual(idle());
    expect(under.state.presence.idleMs).toBe(USER_IDLE_SLEEP_MS - 1);

    const at = onUserIdle(make(), USER_IDLE_SLEEP_MS, NOW);
    expect(at.state.behavior).toEqual({ kind: 'sleep', since: NOW, until: null });
    expect(at.state.wakeAt).toBeNull();
    expect(at.effects).toEqual([
      still(SLEEP_SHOW.anim),
      { type: 'Fx', mark: SLEEP_SHOW.fx, untilMs: null },
      SLEEP_SENSING,
    ]);
  });

  it('a walker falls asleep at its live stride x', () => {
    // A real walk from the travel planner, then its walk leg 1 s in.
    const walking = startTravel(make({ behavior: idle(NOW - 10_000) }), X - 400, NOW - 10_000).state;
    expect(walking.behavior).toMatchObject({ kind: 'turn', then: { kind: 'walk' } });
    const walk: CoreState = {
      ...walking,
      behavior: {
        kind: 'walk',
        dir: 'left',
        x0: X,
        x1: X - 400,
        steps: 25,
        stepDip: 16,
        since: NOW - 1_000,
        until: NOW + 1_500,
      },
    };
    const liveX = travelX(walk, NOW);
    expect(liveX).toBeLessThan(X);
    const { state, effects } = onUserIdle(walk, USER_IDLE_SLEEP_MS, NOW);
    expect(state.behavior.kind).toBe('sleep');
    expect(state.pos.x).toBe(liveX);
    expect(effects[0]).toEqual(still(SLEEP_SHOW.anim, liveX));
  });

  it('a pack without a sleep animation sleeps in its base idle, still with the Zzz', () => {
    const { effects } = onUserIdle(make({}, ['idle_a', 'walk']), USER_IDLE_SLEEP_MS, NOW);
    expect(effects).toEqual([still('idle_a'), { type: 'Fx', mark: 'zzz', untilMs: null }, SLEEP_SENSING]);
  });

  it.each([
    ['react', reacting()],
    ['drag', { kind: 'drag', since: NOW - 100, until: null } as const],
    ['menu', { kind: 'menu', since: NOW - 100, until: null } as const],
    ['switch_out', switchOut()],
  ] satisfies [string, Behavior][])('waits behind %s, remembering the idle for later', (_kind, behavior) => {
    const before = make({ behavior });
    const { state, effects } = onUserIdle(before, USER_IDLE_SLEEP_MS, NOW);
    expect(effects).toEqual([]);
    expect(state.behavior).toBe(behavior);
    expect(state.presence.idleMs).toBe(USER_IDLE_SLEEP_MS);
  });

  it('a deferred sleep is entered by `settle` once the reaction is over (positive control: present user stays awake)', () => {
    const during = onUserIdle(make({ behavior: reacting(NOW + 1_000) }), USER_IDLE_SLEEP_MS, NOW).state;
    // The engine resumes the rest when the reaction ends, then settles.
    const after = settle({ ...during, behavior: idle(NOW + 1_000) }, NOW + 1_000);
    expect(after.state.behavior).toEqual({ kind: 'sleep', since: NOW + 1_000, until: null });

    const present = settle(make({ behavior: idle(NOW + 1_000) }), NOW + 1_000);
    expect(present.effects).toEqual([]);
    expect(present.state.behavior).toEqual(idle(NOW + 1_000));
  });

  it.each([
    ['fall', falling()],
    ['land', landing()],
  ] satisfies [string, Behavior][])('waits behind %s and is entered by `settle` after it', (_kind, behavior) => {
    const during = onUserIdle(make({ behavior }), USER_IDLE_SLEEP_MS, NOW);
    expect(during.effects).toEqual([]);
    expect(during.state.behavior).toBe(behavior);
    const after = settle({ ...during.state, behavior: idle(NOW + 500) }, NOW + 500);
    expect(after.state.behavior).toEqual({ kind: 'sleep', since: NOW + 500, until: null });
  });

  it('a sleep deferred behind the menu is entered on `settle` once the menu is closed', () => {
    const during = onUserIdle(make({ behavior: menu() }), USER_IDLE_SLEEP_MS, NOW).state;
    expect(during.behavior.kind).toBe('menu');
    const after = settle({ ...during, behavior: idle(NOW + 2_000) }, NOW + 2_000);
    expect(after.state.behavior).toEqual({ kind: 'sleep', since: NOW + 2_000, until: null });
    expect(after.effects).toContainEqual(SLEEP_SENSING);
  });

  it('sleeps where it sits on a window top, mood and rng untouched', () => {
    const before = make({
      pos: { surface: TOP, x: 800, y: TOP.y },
      behavior: { kind: 'sit_edge', since: NOW - 10, until: null },
    });
    const { state } = onUserIdle(before, USER_IDLE_SLEEP_MS, NOW);
    expect(state.behavior.kind).toBe('sleep');
    expect(state.pos).toEqual(before.pos);
    expect(state.pos.surface).toBe(TOP);
    expect(state.mood).toBe(before.mood);
    expect(state.rng).toBe(before.rng);
    expect(state.hitThrough).toBe(before.hitThrough);
  });
});

describe('wake (SPEC §4.1: activity, unlock, click)', () => {
  const sleeping = (presence: Partial<Presence> = {}, overrides: Partial<CoreState> = {}): CoreState =>
    make({
      behavior: asleep(),
      presence: { ...PRESENT, idleMs: USER_IDLE_SLEEP_MS + 5_000, ...presence },
      ...overrides,
    });

  it('wakes into the base idle when the idle report drops under the threshold, due at once for a pick', () => {
    const { state, effects } = onUserIdle(sleeping(), 0, NOW);
    expect(state.behavior).toEqual({ kind: 'idle', anim: 'idle_a', since: NOW, until: null });
    expect(state.wakeAt).toBe(NOW);
    expect(effects).toEqual([still('idle_a'), FLOOR_SENSING]);
  });

  it('keeps sleeping while the idle report stays at or over the threshold', () => {
    const before = sleeping();
    const { state, effects } = onUserIdle(before, USER_IDLE_SLEEP_MS, NOW);
    expect(effects).toEqual([]);
    expect(state.behavior).toBe(before.behavior);
  });

  it('wakes on a window top with fast desktop sensing', () => {
    const { effects } = onUserIdle(sleeping({}, { pos: { surface: TOP, x: 800, y: TOP.y } }), 0, NOW);
    expect(effects).toContainEqual({ type: 'SetSensing', desktop: 'fast', idle: 'slow' });
  });

  it('a click wakes with a startle, even while startle cools down, and does not count as a poke', () => {
    const before = sleeping(
      { away: 'suspend' },
      { throttle: { firedAt: { startle: NOW - 1 }, lastLineAt: null, pending: {} } },
    );
    const { state, effects } = onClick(before, NOW, CTX);
    expect(state.behavior).toEqual({
      kind: 'react',
      reaction: 'startle',
      anim: 'startle',
      resume: { kind: 'idle', anim: 'idle_a' },
      restUntil: null,
      since: NOW,
      until: NOW + CURSOR_REACTIONS.startle.holdMs,
    });
    expect(state.wakeAt).toBe(NOW + CURSOR_REACTIONS.startle.holdMs);
    expect(state.cursor.pokes).toEqual([]);
    expect(state.presence).toEqual(PRESENT);
    expect(effects).toEqual([
      still('startle'),
      { type: 'Fx', mark: CURSOR_REACTIONS.startle.fx, untilMs: NOW + CURSOR_REACTIONS.startle.holdMs },
      FLOOR_SENSING,
    ]);
    // Once awake, the next click is an ordinary poke (positive control).
    const poke = onClick(
      { ...state, behavior: idle(NOW + 2_000), throttle: { ...state.throttle, firedAt: {} } },
      NOW + 2_000,
      CTX,
    );
    expect(poke.state.behavior).toMatchObject({ kind: 'react', reaction: 'poked' });
    expect(poke.state.cursor.pokes).toEqual([NOW + 2_000]);
  });

  it('a click while hidden does nothing', () => {
    const before = make({ behavior: hidden(), presence: { ...PRESENT, shown: false } });
    expect(onClick(before, NOW, CTX)).toEqual({ state: before, effects: [] });
  });
});

describe('lock and suspend', () => {
  it('lock sleeps a present user; unlock wakes even after a long idle report', () => {
    const idleLong = onUserIdle(make({ behavior: reacting() }), USER_IDLE_SLEEP_MS * 2, NOW).state;
    const locked = onPower({ ...idleLong, behavior: idle() }, 'lock', NOW);
    expect(locked.state.behavior.kind).toBe('sleep');
    expect(locked.state.presence.away).toBe('lock');
    const unlocked = onPower(locked.state, 'unlock', NOW + 60_000);
    expect(unlocked.state.behavior).toEqual({ kind: 'idle', anim: 'idle_a', since: NOW + 60_000, until: null });
    expect(unlocked.state.presence).toEqual(PRESENT);
  });

  it('lock sleeps even with a zero idle report', () => {
    const { state, effects } = onPower(make(), 'lock', NOW);
    expect(state.behavior).toEqual({ kind: 'sleep', since: NOW, until: null });
    expect(effects).toContainEqual(SLEEP_SENSING);
  });

  it('input while locked does not wake; unlock does (positive control)', () => {
    const locked = onPower(make(), 'lock', NOW).state;
    const touched = onUserIdle(locked, 0, NOW + 1_000);
    expect(touched.effects).toEqual([]);
    expect(touched.state.behavior.kind).toBe('sleep');
    expect(onPower(touched.state, 'unlock', NOW + 2_000).state.behavior.kind).toBe('idle');
  });

  it('suspend sleeps and resume wakes a present user', () => {
    const suspended = onPower(make(), 'suspend', NOW).state;
    expect(suspended.behavior.kind).toBe('sleep');
    expect(onPower(suspended, 'resume', NOW + 1_000).state.behavior.kind).toBe('idle');
  });

  it('resume keeps sleeping a user who was idle before the suspend', () => {
    const idleBefore = onUserIdle(make(), USER_IDLE_SLEEP_MS, NOW).state;
    const suspended = onPower(idleBefore, 'suspend', NOW + 1).state;
    const resumed = onPower(suspended, 'resume', NOW + 2);
    expect(resumed.effects).toEqual([]);
    expect(resumed.state.behavior.kind).toBe('sleep');
    expect(onUserIdle(resumed.state, 0, NOW + 3).state.behavior.kind).toBe('idle');
  });

  it('resuming a locked session keeps it asleep until unlock', () => {
    let state = onPower(make(), 'lock', NOW).state;
    state = onPower(state, 'suspend', NOW + 1).state;
    const resumed = onPower(state, 'resume', NOW + 2);
    expect(resumed.state.presence.away).toBe('lock');
    expect(resumed.state.behavior.kind).toBe('sleep');
    expect(onPower(resumed.state, 'unlock', NOW + 3).state.behavior.kind).toBe('idle');
  });

  it('resume and unlock while awake change nothing', () => {
    const before = make();
    expect(onPower(before, 'resume', NOW)).toEqual({ state: before, effects: [] });
    expect(onPower(before, 'unlock', NOW)).toEqual({ state: before, effects: [] });
  });
});

describe('hidden (SPEC §4.1 row 95)', () => {
  it('hides from idle: no reactions queued, nothing due, desktop sensing off', () => {
    const before = make({
      throttle: { firedAt: {}, lastLineAt: null, pending: { poked: NOW - 10 } },
      wakeAt: NOW + 5_000,
    });
    const { state, effects } = onVisibility(before, false, NOW);
    expect(state.behavior).toEqual({ kind: 'hidden', since: NOW, until: null });
    expect(state.throttle.pending).toEqual({});
    expect(state.wakeAt).toBeNull();
    expect(effects).toEqual([HIDDEN_SENSING]);
  });

  it('hides a sleeper, and a hidden character ignores idle reports and power events', () => {
    const sleeping = onUserIdle(make(), USER_IDLE_SLEEP_MS, NOW).state;
    const gone = onVisibility(sleeping, false, NOW + 1).state;
    expect(gone.behavior.kind).toBe('hidden');
    expect(onUserIdle(gone, 0, NOW + 2).effects).toEqual([]);
    expect(onPower(gone, 'lock', NOW + 3).state.behavior.kind).toBe('hidden');
  });

  it('a walker hides at its live stride x', () => {
    const walk = make({ behavior: walkLeg() });
    const liveX = travelX(walk, NOW);
    expect(liveX).toBeLessThan(X);
    const { state } = onVisibility(walk, false, NOW);
    expect(state.behavior.kind).toBe('hidden');
    expect(state.pos.x).toBe(liveX);
  });

  // Hidden (95) outranks a character switch (92) and the menu (60): main closes the menu window whenever the stage
  // hides (M1-25).
  it('preempts the menu', () => {
    const { state, effects } = onVisibility(make({ behavior: menu() }), false, NOW);
    expect(state.behavior).toEqual({ kind: 'hidden', since: NOW, until: null });
    expect(effects).toEqual([HIDDEN_SENSING]);
  });

  // An open switch commits before hiding (M1-13), the same path as a drag ending it (SPEC §4.4): shown again, the
  // stage holds the new character.
  it('preempts switch_out by committing it first: the new character, then hidden', () => {
    const before = make({ behavior: switchOut() });
    const { state, effects } = onVisibility(before, false, NOW);
    expect(effects).toEqual([
      { type: 'PersistMood', id: 'pixmates.maid', mood: before.mood },
      { type: 'CommitSwitch', id: 'pixmates.goth' },
      { type: 'PersistActive', id: 'pixmates.goth' },
      HIDDEN_SENSING,
    ]);
    expect(state.behavior).toEqual({ kind: 'hidden', since: NOW, until: null });
    expect(state.character).toEqual(GOTH);
    expect(state.mood).toBe(GOTH_MOOD);
    expect(state.pos.x).toBe(X);
  });

  it.each([
    ['fall', falling()],
    ['land', landing()],
  ] satisfies [string, Behavior][])('waits behind %s; settles into hidden after it', (_kind, behavior) => {
    const during = onVisibility(make({ behavior }), false, NOW);
    expect(during.effects).toEqual([]);
    expect(during.state.behavior).toBe(behavior);
    const after = settle({ ...during.state, behavior: idle(NOW + 500) }, NOW + 500);
    expect(after.state.behavior).toEqual({ kind: 'hidden', since: NOW + 500, until: null });
  });

  it('waits behind a drag; settles into hidden after it', () => {
    const drag: Behavior = { kind: 'drag', since: NOW - 100, until: null };
    const during = onVisibility(make({ behavior: drag }), false, NOW);
    expect(during.effects).toEqual([]);
    expect(during.state.behavior).toBe(drag);
    const after = settle({ ...during.state, behavior: idle(NOW + 500) }, NOW + 500);
    expect(after.state.behavior.kind).toBe('hidden');
  });

  it('shown again: awake into the base idle at its spot, due at once', () => {
    const gone = onVisibility(make(), false, NOW).state;
    const { state, effects } = onVisibility(gone, true, NOW + 10_000);
    expect(state.behavior).toEqual({ kind: 'idle', anim: 'idle_a', since: NOW + 10_000, until: null });
    expect(state.wakeAt).toBe(NOW + 10_000);
    expect(effects).toEqual([still('idle_a'), FLOOR_SENSING]);
  });

  it('shown again while the user is idle or locked: straight to sleep', () => {
    const idleGone = onUserIdle(onVisibility(make(), false, NOW).state, USER_IDLE_SLEEP_MS, NOW + 1).state;
    expect(onVisibility(idleGone, true, NOW + 2).state.behavior).toEqual({
      kind: 'sleep',
      since: NOW + 2,
      until: null,
    });
    const lockedGone = onPower(onVisibility(make(), false, NOW).state, 'lock', NOW + 1).state;
    expect(onVisibility(lockedGone, true, NOW + 2).state.behavior.kind).toBe('sleep');
  });

  it('a queued reaction stale by the time it is shown again is gone anyway (queue emptied on hide)', () => {
    const before = make({ throttle: { firedAt: {}, lastLineAt: null, pending: { startle: NOW } } });
    const shown = onVisibility(onVisibility(before, false, NOW).state, true, NOW + PENDING_MAX_AGE_MS / 2).state;
    expect(shown.throttle.pending).toEqual({});
  });
});

describe('settle and sensing', () => {
  it('settle is a no-op when the state already matches presence', () => {
    for (const before of [
      make(),
      make({ behavior: asleep(), presence: { ...PRESENT, away: 'lock' } }),
      make({ behavior: hidden(), presence: { ...PRESENT, shown: false } }),
    ]) {
      expect(settle(before, NOW)).toEqual({ state: before, effects: [] });
    }
  });

  it('desktop sensing: off on the desktop-only layer, fast while dragged, slow on the floor', () => {
    expect(sensingOf(make({ world: { ...WORLD, layer: 'desktop' } }))).toEqual({ desktop: 'off', idle: 'slow' });
    expect(sensingOf(make({ behavior: { kind: 'drag', since: NOW, until: null } }))).toEqual({
      desktop: 'fast',
      idle: 'slow',
    });
    expect(sensingOf(make())).toEqual({ desktop: 'slow', idle: 'slow' });
    expect(sensingOf(make({ behavior: asleep() }))).toEqual({ desktop: 'off', idle: 'fast' });
    expect(sensingOf(make({ behavior: hidden() }))).toEqual({ desktop: 'off', idle: 'slow' });
  });

  it('desktop sensing is fast while falling or landing and while idle on a window top', () => {
    expect(sensingOf(make({ behavior: falling() }))).toEqual({ desktop: 'fast', idle: 'slow' });
    expect(sensingOf(make({ behavior: landing() }))).toEqual({ desktop: 'fast', idle: 'slow' });
    expect(sensingOf(make({ pos: { surface: TOP, x: 800, y: TOP.y } }))).toEqual({ desktop: 'fast', idle: 'slow' });
  });
});

describe('markPresent', () => {
  it('clears the idle report and away, keeps `shown`, and does not settle', () => {
    const before = make({
      behavior: asleep(),
      presence: { idleMs: USER_IDLE_SLEEP_MS * 3, away: 'lock', shown: true },
    });
    const after = markPresent(before);
    expect(after.presence).toEqual(PRESENT);
    expect(after.behavior).toBe(before.behavior);
    expect(after.pos).toBe(before.pos);
    expect(after.wakeAt).toBe(before.wakeAt);

    const gone = markPresent(make({ behavior: hidden(), presence: { idleMs: 9_000, away: 'suspend', shown: false } }));
    expect(gone.presence).toEqual({ idleMs: 0, away: null, shown: false });
    expect(gone.behavior.kind).toBe('hidden');
  });

  it('a present user stays awake after a timed state even when the last idle report was long', () => {
    const stale = make({ behavior: landing(), presence: { ...PRESENT, idleMs: USER_IDLE_SLEEP_MS * 2 } });
    const after = settle({ ...markPresent(stale), behavior: idle(NOW + 500) }, NOW + 500);
    expect(after.effects).toEqual([]);
    expect(after.state.behavior.kind).toBe('idle');
    // Positive control: without markPresent the stale report sleeps it.
    expect(settle({ ...stale, behavior: idle(NOW + 500) }, NOW + 500).state.behavior.kind).toBe('sleep');
  });
});
