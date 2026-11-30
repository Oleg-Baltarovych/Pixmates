import { describe, expect, it } from 'vitest';
import {
  SWITCH_LOAD_TIMEOUT_MS,
  SWITCH_POOF,
  SWITCH_WALK_MAX_MS,
  USER_IDLE_SLEEP_MS,
} from '../../../src/content/behavior.ts';
import { SPRITE_FRAME_WIDTH_ART, WALK_TRAVEL } from '../../../src/content/stage.ts';
import { walkX } from '../../../src/shared/motion.ts';
import { onUserIdle, onVisibility, settle } from '../../../src/core/sleep.ts';
import {
  advanceSwitch,
  commitSwitchNow,
  onCharacterLoaded,
  onSwitch,
  switchDueAt,
  switchTarget,
  type LoadedEvent,
} from '../../../src/core/switch.ts';
import { advanceTravel, turnMs } from '../../../src/core/travel.ts';
import type { Behavior, CharacterRef, CoreState, Effect, MoodState, Surface } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState, makeWorld } from '../../fixtures/core-state.ts';

const WORLD = makeWorld({ scale: 4, scaleFactor: 1 });
const W = WORLD.workArea.width;
const FLOOR_Y = WORLD.workArea.height;
const X = 960;
/** Fractional on purpose: main stamps events with sub-ms clocks. */
const NOW = 100_000.5;
const ANIMS = ['idle_a', 'idle_b', 'walk', 'turn', 'happy', 'sleep'];
const GOTH_ID = 'pixmates.goth';
const GOTH_ANIMS = ['idle_a', 'walk', 'turn', 'drag'];
const GOTH: CharacterRef = { id: GOTH_ID, anims: GOTH_ANIMS, idle: 'idle_a' };
/** Stored values are unrounded (D-28): the switch passes them through as they are. */
const OLD_MOOD: MoodState = { mood: 61.75, affinity: 2.5, updatedAt: NOW - 7_200_000 };
const GOTH_MOOD: MoodState = { mood: 72.25, affinity: 3.125, updatedAt: NOW - 3_600_000 };

/** DIP per walk stride and half the frame width at scale 4, 100 %. */
const STEP = (WALK_TRAVEL.pxPerFrame * WORLD.scale) / WORLD.scaleFactor;
const HALF = (SPRITE_FRAME_WIDTH_ART / 2) * (WORLD.scale / WORLD.scaleFactor);
const MAX_STEPS = Math.floor((SWITCH_WALK_MAX_MS * WALK_TRAVEL.fps) / 1_000);
const stridesMs = (steps: number): number => (steps * 1_000) / WALK_TRAVEL.fps;
/** The farthest pivot from the left side that still walks off within the budget (whole frame past x = 0). */
const LEFT_EDGE_X = MAX_STEPS * STEP - HALF;
const RIGHT_EDGE_X = W + HALF - MAX_STEPS * STEP;

/** The behaviour's own deadline in the wakeAt tests (far ahead of any switch deadline). */
const OWN_WAKE = NOW + 60_000;

const TOP_LEFT: Surface = { kind: 'window_top', id: 'w1', left: 0, right: 800, y: 500 };
const TOP_RIGHT: Surface = { kind: 'window_top', id: 'w2', left: 1_200, right: W, y: 400 };
const TOP_INNER: Surface = { kind: 'window_top', id: 'w3', left: 20, right: 800, y: 500 };

const idle = (since = NOW - 5_000): Behavior => ({ kind: 'idle', anim: 'idle_a', since, until: null });

const make = (overrides: Partial<CoreState> = {}, anims: readonly string[] = ANIMS): CoreState =>
  makeCoreState({
    world: WORLD,
    character: { ...makeCharacter(anims), idle: 'idle_a' },
    pos: { surface: { kind: 'floor' }, x: X, y: FLOOR_Y },
    behavior: idle(),
    mood: OLD_MOOD,
    presence: { idleMs: 0, away: null, shown: true },
    wakeAt: null,
    ...overrides,
  });

const loadedEvent = (anims: readonly string[] = GOTH_ANIMS, id = GOTH_ID): LoadedEvent => ({
  type: 'character-loaded',
  id,
  ok: true,
  anims,
});

/** Asked at `NOW - 50`, loaded at `now`. */
const switched = (state: CoreState, now = NOW, anims: readonly string[] = GOTH_ANIMS) =>
  onCharacterLoaded(onSwitch(state, GOTH_ID, GOTH_MOOD, NOW - 50).state, loadedEvent(anims), now);

const still = (anim: string, x = X, y = FLOOR_Y): Effect => ({
  type: 'Show',
  anim,
  facing: 'front',
  playback: 'fwd',
  motion: { kind: 'still', x, y },
});

const COMMIT: readonly Effect[] = [
  { type: 'PersistMood', id: 'pixmates.maid', mood: OLD_MOOD },
  { type: 'CommitSwitch', id: GOTH_ID },
  { type: 'PersistActive', id: GOTH_ID },
];

describe('switch request (SPEC §4.4): load first, the current character carries on', () => {
  it('asks main to load the pack and remembers the request until its load timeout', () => {
    const before = make({ wakeAt: NOW + 60_000 });
    const { state, effects } = onSwitch(before, GOTH_ID, GOTH_MOOD, NOW);
    expect(effects).toEqual([{ type: 'LoadCharacter', id: GOTH_ID }]);
    expect(state.switching).toEqual({ kind: 'loading', id: GOTH_ID, mood: GOTH_MOOD, requestedAt: NOW });
    expect(state.behavior).toBe(before.behavior);
    expect(state.character).toBe(before.character);
    // The engine derives `wakeAt` = min(own, switchDueAt); the core leaves the behaviour's own deadline alone.
    expect(state.wakeAt).toBe(NOW + 60_000);
    expect(switchDueAt(state, NOW)).toBe(NOW + SWITCH_LOAD_TIMEOUT_MS);
  });

  it('switching to the active character or to the one already loading changes nothing', () => {
    const current = onSwitch(make(), 'pixmates.maid', GOTH_MOOD, NOW);
    expect(current.effects).toEqual([]);
    expect(current.state.switching).toBeNull();

    const loading = onSwitch(make(), GOTH_ID, GOTH_MOOD, NOW).state;
    const again = onSwitch(loading, GOTH_ID, GOTH_MOOD, NOW + 100);
    expect(again.effects).toEqual([]);
    expect(again.state).toBe(loading);
  });

  it('a newer request replaces a waiting one; the active character cancels it', () => {
    const loading = onSwitch(make(), GOTH_ID, GOTH_MOOD, NOW).state;
    const newer = onSwitch(loading, 'pixmates.witch', OLD_MOOD, NOW + 100);
    expect(newer.effects).toEqual([
      { type: 'AbortSwitch', id: GOTH_ID, reason: 'superseded' },
      { type: 'LoadCharacter', id: 'pixmates.witch' },
    ]);
    expect(newer.state.switching).toMatchObject({ kind: 'loading', id: 'pixmates.witch' });

    const back = onSwitch(loading, 'pixmates.maid', OLD_MOOD, NOW + 100);
    expect(back.effects).toEqual([{ type: 'AbortSwitch', id: GOTH_ID, reason: 'superseded' }]);
    expect(back.state.switching).toBeNull();
  });

  it('ignores a load result for another pack, or with nothing requested', () => {
    const loading = onSwitch(make(), GOTH_ID, GOTH_MOOD, NOW).state;
    const other = onCharacterLoaded(loading, loadedEvent(GOTH_ANIMS, 'pixmates.witch'), NOW);
    expect(other.state).toBe(loading);
    expect(other.effects).toEqual([]);
    const none = make();
    expect(onCharacterLoaded(none, loadedEvent(), NOW).state).toBe(none);
  });

  it('a failed load drops the request; the current character stays as it was', () => {
    const before = make({ wakeAt: OWN_WAKE });
    const loading = onSwitch(before, GOTH_ID, GOTH_MOOD, NOW).state;
    const { state, effects } = onCharacterLoaded(loading, { type: 'character-loaded', id: GOTH_ID, ok: false }, NOW);
    expect(effects).toEqual([]);
    expect(state.switching).toBeNull();
    expect(state.character).toBe(before.character);
    expect(state.behavior).toBe(before.behavior);
    expect(state.wakeAt).toBe(OWN_WAKE);
    expect(switchDueAt(state, NOW)).toBeNull();
  });

  it('a loaded pack the core refuses (no idle) drops the request; main is told to drop the pack', () => {
    const loading = onSwitch(make({ wakeAt: OWN_WAKE }), GOTH_ID, GOTH_MOOD, NOW).state;
    const { state, effects } = onCharacterLoaded(loading, loadedEvent(['walk', 'turn']), NOW + 10);
    expect(effects).toEqual([{ type: 'AbortSwitch', id: GOTH_ID, reason: 'refused' }]);
    expect(state.switching).toBeNull();
    expect(state.character.id).toBe('pixmates.maid');
    expect(state.wakeAt).toBe(OWN_WAKE);
  });

  it('a superseded request leaves no deadline of its own behind', () => {
    const loading = onSwitch(make({ wakeAt: OWN_WAKE }), GOTH_ID, GOTH_MOOD, NOW).state;
    const back = onSwitch(loading, 'pixmates.maid', OLD_MOOD, NOW + 100).state;
    expect(back.wakeAt).toBe(OWN_WAKE);
    expect(switchDueAt(back, NOW + 100)).toBeNull();
  });

  it('clock stepped back: a request stamped in the future counts as expired (timeout), never frozen', () => {
    const loading = onSwitch(make({ wakeAt: OWN_WAKE }), GOTH_ID, GOTH_MOOD, NOW).state;
    const earlier = NOW - 3_600_000;
    expect(switchDueAt(loading, earlier)).toBe(earlier);
    const tick = advanceSwitch(loading, earlier);
    expect(tick.effects).toEqual([{ type: 'AbortSwitch', id: GOTH_ID, reason: 'timeout' }]);
    expect(tick.state.switching).toBeNull();
    expect(tick.state.wakeAt).toBe(OWN_WAKE);
    const late = onCharacterLoaded(loading, loadedEvent(), earlier);
    expect(late.effects).toEqual([{ type: 'AbortSwitch', id: GOTH_ID, reason: 'timeout' }]);
    expect(late.state.behavior).toBe(loading.behavior);
  });

  it('times out exactly at loadBy: dropped, logged by main, the current character stays', () => {
    const loading = onSwitch(make({ wakeAt: OWN_WAKE }), GOTH_ID, GOTH_MOOD, NOW).state;
    const loadBy = NOW + SWITCH_LOAD_TIMEOUT_MS;
    const before = advanceSwitch(loading, loadBy - 0.5);
    expect(before.state).toBe(loading);
    expect(before.effects).toEqual([]);

    const at = advanceSwitch(loading, loadBy);
    expect(at.effects).toEqual([{ type: 'AbortSwitch', id: GOTH_ID, reason: 'timeout' }]);
    expect(at.state.switching).toBeNull();
    expect(at.state.behavior).toBe(loading.behavior);
    expect(at.state.wakeAt).toBe(OWN_WAKE);
    expect(switchDueAt(at.state, loadBy)).toBeNull();
    // A late result after the timeout is ignored.
    expect(onCharacterLoaded(at.state, loadedEvent(), loadBy + 10).effects).toEqual([]);
  });

  it('a result that arrives at loadBy (before the timeout tick) is too late as well', () => {
    const loading = onSwitch(make({ wakeAt: OWN_WAKE }), GOTH_ID, GOTH_MOOD, NOW).state;
    const loadBy = NOW + SWITCH_LOAD_TIMEOUT_MS;
    const late = onCharacterLoaded(loading, loadedEvent(), loadBy);
    expect(late.effects).toEqual([{ type: 'AbortSwitch', id: GOTH_ID, reason: 'timeout' }]);
    expect(late.state.switching).toBeNull();
    expect(late.state.wakeAt).toBe(OWN_WAKE);
    // Positive control: half a ms earlier it starts.
    expect(onCharacterLoaded(loading, loadedEvent(), loadBy - 0.5).state.behavior.kind).toBe('switch_out');
  });
});

describe('switch out: walk off vs poof (D-8)', () => {
  it('mid-floor: poofs where it stands, one cover cloud over the old idle until the cover ends (D-33)', () => {
    const { state, effects } = switched(make());
    expect(effects).toEqual([still('idle_a'), { type: 'Fx', mark: 'poof', untilMs: NOW + SWITCH_POOF.coverMs }]);
    expect(state.behavior).toEqual({
      kind: 'switch_out',
      mode: 'poof',
      to: { character: GOTH, mood: GOTH_MOOD },
      since: NOW,
      until: NOW + SWITCH_POOF.swapMs,
      coverUntil: NOW + SWITCH_POOF.coverMs,
    });
    expect(state.wakeAt).toBe(NOW + SWITCH_POOF.swapMs);
    expect(state.switching).toBeNull();
    expect(state.character.id).toBe('pixmates.maid');
  });

  it('near the side on a window top that runs to it: turns toward the side first', () => {
    const { state, effects } = switched(make({ pos: { surface: TOP_LEFT, x: LEFT_EDGE_X, y: TOP_LEFT.y } }));
    expect(effects).toEqual([
      {
        type: 'Show',
        anim: 'turn',
        facing: 'left',
        playback: 'fwd',
        motion: { kind: 'still', x: LEFT_EDGE_X, y: TOP_LEFT.y },
      },
    ]);
    expect(state.behavior).toEqual({
      kind: 'switch_out',
      mode: 'walk',
      leg: 'turn',
      dir: 'left',
      steps: MAX_STEPS,
      stepDip: STEP,
      to: { character: GOTH, mood: GOTH_MOOD },
      since: NOW,
      until: NOW + turnMs,
    });
    expect(state.facing).toBe('left');
    expect(state.wakeAt).toBe(NOW + turnMs);
  });

  it('walks off when the walk takes exactly the budget, poofs one stride further', () => {
    const at = switched(make({ pos: { surface: TOP_LEFT, x: LEFT_EDGE_X, y: TOP_LEFT.y } }));
    expect(at.state.behavior).toMatchObject({ mode: 'walk', steps: MAX_STEPS });
    expect(stridesMs(MAX_STEPS)).toBeLessThanOrEqual(SWITCH_WALK_MAX_MS);
    const past = switched(make({ pos: { surface: TOP_LEFT, x: LEFT_EDGE_X + 1, y: TOP_LEFT.y } }));
    expect(past.state.behavior).toMatchObject({ kind: 'switch_out', mode: 'poof' });
  });

  it('the right side mirrors it', () => {
    const { state } = switched(make({ pos: { surface: TOP_RIGHT, x: RIGHT_EDGE_X, y: TOP_RIGHT.y } }));
    expect(state.behavior).toMatchObject({ mode: 'walk', dir: 'right', steps: MAX_STEPS });
    const past = switched(make({ pos: { surface: TOP_RIGHT, x: RIGHT_EDGE_X - 1, y: TOP_RIGHT.y } }));
    expect(past.state.behavior).toMatchObject({ mode: 'poof' });
  });

  it('poofs when the window top stops short of the side (it would walk on air)', () => {
    const { state } = switched(make({ pos: { surface: TOP_INNER, x: LEFT_EDGE_X, y: TOP_INNER.y } }));
    expect(state.behavior).toMatchObject({ kind: 'switch_out', mode: 'poof' });
  });

  it('floor near the side (within the budget, D-29): walks off; mid-floor poofs', () => {
    const floor = (x: number) => make({ pos: { surface: { kind: 'floor' }, x, y: FLOOR_Y } });
    // The nearest a floor pivot gets to the side: half a frame in (`surfaceSpan`), a frame width of strides off.
    expect(switched(floor(HALF)).state.behavior).toMatchObject({
      mode: 'walk',
      dir: 'left',
      steps: Math.ceil((2 * HALF) / STEP),
    });
    expect(switched(floor(W - HALF)).state.behavior).toMatchObject({ mode: 'walk', dir: 'right' });
    expect(switched(floor(X)).state.behavior).toMatchObject({ kind: 'switch_out', mode: 'poof' });
  });

  it('floor: exactly the budget walks off, one stride more poofs', () => {
    const floor = (x: number) => make({ pos: { surface: { kind: 'floor' }, x, y: FLOOR_Y } });
    expect(LEFT_EDGE_X).toBeGreaterThan(HALF);
    expect(stridesMs(MAX_STEPS)).toBe(SWITCH_WALK_MAX_MS);
    expect(switched(floor(LEFT_EDGE_X)).state.behavior).toMatchObject({ mode: 'walk', steps: MAX_STEPS });
    expect(switched(floor(LEFT_EDGE_X + STEP)).state.behavior).toMatchObject({ mode: 'poof' });
    expect(switched(floor(RIGHT_EDGE_X)).state.behavior).toMatchObject({ mode: 'walk', dir: 'right' });
    expect(switched(floor(RIGHT_EDGE_X - STEP)).state.behavior).toMatchObject({ mode: 'poof' });
  });

  it('a pack without walk always poofs', () => {
    const { state } = switched(make({ pos: { surface: TOP_LEFT, x: LEFT_EDGE_X, y: TOP_LEFT.y } }, ['idle_a']));
    expect(state.behavior).toMatchObject({ mode: 'poof' });
  });

  it('a walker leaves from its live stride x', () => {
    const walk: Behavior = {
      kind: 'walk',
      dir: 'left',
      x0: X,
      x1: X - 400,
      steps: 50,
      stepDip: STEP,
      since: NOW - 1_000,
      until: NOW + 4_000,
    };
    const { state, effects } = switched(make({ behavior: walk }));
    const liveX = X - 10 * STEP;
    expect(state.pos.x).toBe(liveX);
    expect(effects[0]).toEqual(still('idle_a', liveX));
  });

  it('a sleeper is woken by the switch, and sensing comes back on', () => {
    const asleep = onUserIdle(make(), USER_IDLE_SLEEP_MS, NOW - 1_000).state;
    expect(asleep.behavior.kind).toBe('sleep');
    const { state, effects } = switched(asleep);
    expect(state.behavior).toMatchObject({ kind: 'switch_out', mode: 'poof' });
    expect(effects).toContainEqual({ type: 'SetSensing', desktop: 'slow', idle: 'slow' });
  });

  it.each([
    ['drag', { kind: 'drag', since: NOW - 100, until: null }],
    ['fall', { kind: 'fall', path: [], since: NOW - 100, until: NOW + 300 }],
    ['land', { kind: 'land', since: NOW - 50, until: NOW + 200 }],
  ] satisfies [string, Behavior][])('waits behind %s, ready; settle starts it once that ends', (_kind, behavior) => {
    const during = switched(make({ behavior }));
    expect(during.effects).toEqual([]);
    expect(during.state.behavior).toBe(behavior);
    expect(during.state.switching).toEqual({ kind: 'ready', character: GOTH, mood: GOTH_MOOD });
    expect(switchDueAt(during.state, NOW)).toBeNull();

    const after = settle({ ...during.state, behavior: idle(NOW + 500) }, NOW + 500);
    expect(after.state.behavior).toMatchObject({ kind: 'switch_out', mode: 'poof', since: NOW + 500 });
    expect(after.state.switching).toBeNull();
  });

  it('a switch outranks a demanded sleep when a timed state ends', () => {
    const land: Behavior = { kind: 'land', since: NOW - 50, until: NOW + 200 };
    const ready = switched(make({ behavior: land, presence: { idleMs: USER_IDLE_SLEEP_MS, away: null, shown: true } }));
    const after = settle({ ...ready.state, behavior: idle(NOW + 200) }, NOW + 200);
    expect(after.state.behavior.kind).toBe('switch_out');
  });
});

describe('switch out → commit → switch in', () => {
  it('nothing moves before the deadline', () => {
    const out = switched(make()).state;
    const early = advanceSwitch(out, NOW + SWITCH_POOF.swapMs - 0.5);
    expect(early.state).toBe(out);
    expect(early.effects).toEqual([]);
  });

  it('poof: the swap under the cloud — old mood persisted, the new idle shown with the same cover stamp (D-33)', () => {
    const out = switched(make()).state;
    const at = NOW + SWITCH_POOF.swapMs;
    const end = NOW + SWITCH_POOF.coverMs;
    const { state, effects } = advanceSwitch(out, at);
    // The same `untilMs` as the out half: the stage keeps the cloud's clock instead of restarting it.
    expect(effects).toEqual([...COMMIT, still('idle_a'), { type: 'Fx', mark: 'poof', untilMs: end }]);
    expect(state.character).toEqual(GOTH);
    expect(state.mood).toBe(GOTH_MOOD);
    expect(state.pos).toEqual(out.pos);
    expect(state.behavior).toEqual({ kind: 'switch_in', mode: 'poof', since: at, until: end });
    expect(state.wakeAt).toBe(end);

    const rest = advanceSwitch(state, end);
    expect(rest.state.behavior).toEqual({ kind: 'idle', anim: 'idle_a', since: end, until: null });
    expect(rest.state.wakeAt).toBe(end);
    expect(rest.effects).toEqual([still('idle_a')]);
  });

  it('the new character starts with fresh per-character memory', () => {
    const busy = make({
      cursor: { trail: [{ x: 1, y: 2, at: NOW - 10 }], pokes: [NOW - 20] },
      throttle: { firedAt: { petted: NOW - 1_000 }, lastLineAt: NOW - 5_000, pending: { poked: NOW - 30 } },
      recent: [{ id: 'fidget', at: NOW - 2_000 }],
    });
    const { state } = advanceSwitch(switched(busy).state, NOW + SWITCH_POOF.swapMs);
    expect(state.cursor).toEqual({ trail: [], pokes: [] });
    expect(state.throttle.pending).toEqual({});
    expect(state.recent).toEqual([]);
    // Anti-spam is about the user, not the character: cooldowns and the line gap carry over.
    expect(state.throttle.firedAt).toEqual({ petted: NOW - 1_000 });
    expect(state.throttle.lastLineAt).toBe(NOW - 5_000);
  });

  it('walk: turn → walk off past the side → commit → walk back in to the spot → turn to front', () => {
    const y = TOP_LEFT.y;
    const turning = switched(make({ pos: { surface: TOP_LEFT, x: LEFT_EDGE_X, y } })).state;

    const t1 = NOW + turnMs;
    const leaving = advanceSwitch(turning, t1);
    const walkMs = stridesMs(MAX_STEPS);
    expect(leaving.effects).toEqual([
      {
        type: 'Show',
        anim: 'walk',
        facing: 'left',
        playback: 'fwd',
        motion: { kind: 'walk', x0: LEFT_EDGE_X, y, dir: 'left', steps: MAX_STEPS, stepDip: STEP },
      },
    ]);
    expect(leaving.state.behavior).toMatchObject({ kind: 'switch_out', leg: 'walk', since: t1, until: t1 + walkMs });
    // The whole frame is past the side when the walk ends.
    expect(LEFT_EDGE_X - MAX_STEPS * STEP + HALF).toBeLessThanOrEqual(0);

    const t2 = t1 + walkMs;
    const offX = LEFT_EDGE_X - MAX_STEPS * STEP;
    const arriving = advanceSwitch(leaving.state, t2);
    expect(arriving.effects).toEqual([
      ...COMMIT,
      {
        type: 'Show',
        anim: 'walk',
        facing: 'right',
        playback: 'fwd',
        motion: { kind: 'walk', x0: offX, y, dir: 'right', steps: MAX_STEPS, stepDip: STEP },
      },
    ]);
    expect(arriving.state.behavior).toEqual({
      kind: 'switch_in',
      mode: 'walk',
      x0: offX,
      x1: LEFT_EDGE_X,
      dir: 'right',
      steps: MAX_STEPS,
      stepDip: STEP,
      since: t2,
      until: t2 + walkMs,
    });
    expect(arriving.state.facing).toBe('right');
    expect(arriving.state.pos.x).toBe(LEFT_EDGE_X);
    expect(offX + MAX_STEPS * STEP).toBe(LEFT_EDGE_X);

    const t3 = t2 + walkMs;
    const turned = advanceSwitch(arriving.state, t3);
    expect(turned.effects).toEqual([
      { type: 'Show', anim: 'turn', facing: 'right', playback: 'rev', motion: { kind: 'still', x: LEFT_EDGE_X, y } },
    ]);
    expect(turned.state.behavior).toEqual({
      kind: 'turn',
      dir: 'right',
      then: { kind: 'front' },
      since: t3,
      until: t3 + turnMs,
    });
    const front = advanceTravel(turned.state, t3 + turnMs);
    expect(front.state.behavior).toMatchObject({ kind: 'idle', anim: 'idle_a' });
  });

  it('a new pack without walk poofs in after a walk-off, under a fresh whole cloud', () => {
    const y = TOP_LEFT.y;
    const turning = switched(make({ pos: { surface: TOP_LEFT, x: LEFT_EDGE_X, y } }), NOW, ['idle_a']).state;
    const leaving = advanceSwitch(turning, NOW + turnMs).state;
    const at = NOW + turnMs + stridesMs(MAX_STEPS);
    const { state, effects } = advanceSwitch(leaving, at);
    expect(state.behavior).toEqual({ kind: 'switch_in', mode: 'poof', since: at, until: at + SWITCH_POOF.coverMs });
    expect(effects).toContainEqual({ type: 'Fx', mark: 'poof', untilMs: at + SWITCH_POOF.coverMs });
  });

  it('a late commit (the cloud already over) arrives at once: the in-half is due, no cloud restarts (D-33)', () => {
    const out = switched(make()).state;
    const late = NOW + SWITCH_POOF.coverMs + 40;
    const { state, effects } = advanceSwitch(out, late);
    expect(state.character).toEqual(GOTH);
    expect(state.behavior).toEqual({ kind: 'switch_in', mode: 'poof', since: late, until: NOW + SWITCH_POOF.coverMs });
    expect(state.wakeAt).toBe(late);
    expect(effects).toContainEqual({ type: 'Fx', mark: 'poof', untilMs: NOW + SWITCH_POOF.coverMs });
    const rest = advanceSwitch(state, late);
    expect(rest.state.behavior).toEqual({ kind: 'idle', anim: 'idle_a', since: late, until: null });
  });

  it('a request made during the transition waits for it, then starts', () => {
    const out = switched(make()).state;
    const asked = onSwitch(out, 'pixmates.witch', OLD_MOOD, NOW + 10).state;
    const loaded = onCharacterLoaded(asked, loadedEvent(['idle_a'], 'pixmates.witch'), NOW + 20);
    expect(loaded.effects).toEqual([]);
    expect(loaded.state.behavior).toBe(out.behavior);
    const arrived = advanceSwitch(advanceSwitch(loaded.state, NOW + SWITCH_POOF.swapMs).state, NOW + 1_000);
    expect(arrived.state.character.id).toBe(GOTH_ID);
    expect(settle(arrived.state, NOW + 1_000).state.behavior).toMatchObject({ kind: 'switch_out' });
  });
});

describe('walk-in lands exactly where the stage shows it', () => {
  it('at 125 % (stepDip 6.4) the sampled end of the walk-in is the final pos.x, bit for bit', () => {
    const world = makeWorld({ scale: 4, scaleFactor: 1.25 });
    const step = (WALK_TRAVEL.pxPerFrame * world.scale) / world.scaleFactor;
    expect(step).toBe(6.4);
    const half = (SPRITE_FRAME_WIDTH_ART / 2) * (world.scale / world.scaleFactor);
    const y = TOP_LEFT.y;
    // Device-grid spots (multiples of 0.8 DIP), 17–22 strides off; `x - n·6.4 + n·6.4 ≠ x` in FP for each.
    for (const x of [26.4, 33.6, 41.6, 49.6, 58.4, 62.4]) {
      const steps = Math.ceil((x + half) / step);
      const turning = switched(make({ world, pos: { surface: TOP_LEFT, x, y } })).state;
      expect(turning.behavior).toMatchObject({ mode: 'walk', steps });
      const t1 = NOW + turnMs;
      const t2 = t1 + stridesMs(steps);
      const leaving = advanceSwitch(turning, t1).state;
      const arriving = advanceSwitch(leaving, t2);
      const show = arriving.effects.find((e) => e.type === 'Show');
      if (show?.type !== 'Show' || show.motion.kind !== 'walk') throw new Error('expected a walk-in Show');
      const shownEnd = walkX(show.motion, stridesMs(steps), WALK_TRAVEL.fps);
      const end = advanceSwitch(arriving.state, t2 + stridesMs(steps));
      expect(end.state.pos.x).toBe(shownEnd);
      expect(end.effects[0]).toMatchObject({ motion: { kind: 'still', x: shownEnd } });
    }
  });
});

describe('in-flight target: requests during switch_out', () => {
  it('asking for the character already on its way in changes nothing (no second switch)', () => {
    const out = switched(make()).state;
    expect(out.behavior).toMatchObject({ kind: 'switch_out' });
    const again = onSwitch(out, GOTH_ID, GOTH_MOOD, NOW + 10);
    expect(again.effects).toEqual([]);
    expect(again.state).toBe(out);
  });

  it('asking for the in-flight target cancels a request waiting behind it', () => {
    const out = switched(make()).state;
    const asked = onSwitch(out, 'pixmates.witch', OLD_MOOD, NOW + 10).state;
    const back = onSwitch(asked, GOTH_ID, GOTH_MOOD, NOW + 20);
    expect(back.effects).toEqual([{ type: 'AbortSwitch', id: 'pixmates.witch', reason: 'superseded' }]);
    expect(back.state.switching).toBeNull();
  });

  it('asking for the old character during switch_out is a normal request back to it, after the commit', () => {
    const out = switched(make()).state;
    const asked = onSwitch(out, 'pixmates.maid', OLD_MOOD, NOW + 10);
    expect(asked.effects).toEqual([{ type: 'LoadCharacter', id: 'pixmates.maid' }]);
    expect(asked.state.behavior).toBe(out.behavior);
    const loaded = onCharacterLoaded(asked.state, loadedEvent(ANIMS, 'pixmates.maid'), NOW + 20).state;
    const arriving = advanceSwitch(loaded, NOW + SWITCH_POOF.swapMs).state;
    expect(arriving.character.id).toBe(GOTH_ID);
    const rest = advanceSwitch(arriving, NOW + SWITCH_POOF.coverMs).state;
    const back = settle(rest, NOW + 1_000);
    expect(back.state.behavior).toMatchObject({ kind: 'switch_out', to: { character: { id: 'pixmates.maid' } } });
  });

  it('a ready request for the active character is dropped, not switched to', () => {
    const self = make({
      switching: { kind: 'ready', character: { ...makeCharacter(ANIMS), idle: 'idle_a' }, mood: OLD_MOOD },
    });
    const after = settle(self, NOW + 200);
    expect(after.effects).toEqual([]);
    expect(after.state.switching).toBeNull();
    expect(after.state.behavior).toBe(self.behavior);
  });
});

describe('switch target: where "next" counts from (SPEC §4.4 hotkey, M1-23 review)', () => {
  it('is the active character while nothing is asked', () => {
    expect(switchTarget(make())).toBe('pixmates.maid');
  });

  it('is the pending target while it loads or waits ready, so a second "next" moves past it', () => {
    const loading = onSwitch(make(), GOTH_ID, GOTH_MOOD, NOW).state;
    expect(switchTarget(loading)).toBe(GOTH_ID);
    const ready = make({
      behavior: { kind: 'drag', since: NOW, until: null },
      switching: { kind: 'ready', character: GOTH, mood: GOTH_MOOD },
    });
    expect(switchTarget(ready)).toBe(GOTH_ID);
  });

  it('is the in-flight target during switch_out, and a request waiting behind it wins', () => {
    const out = switched(make()).state;
    expect(out.behavior).toMatchObject({ kind: 'switch_out' });
    expect(switchTarget(out)).toBe(GOTH_ID);
    expect(switchTarget(onSwitch(out, 'pixmates.witch', OLD_MOOD, NOW + 10).state)).toBe('pixmates.witch');
  });

  it('falls back to the one on stage once a load is dropped', () => {
    const loading = onSwitch(make(), GOTH_ID, GOTH_MOOD, NOW).state;
    const failed = onCharacterLoaded(loading, { type: 'character-loaded', id: GOTH_ID, ok: false }, NOW + 10).state;
    expect(switchTarget(failed)).toBe('pixmates.maid');
  });
});

describe('commit now: drag or hide during the transition (SPEC §4.4)', () => {
  it('switch_out plus a ready request: both commit, in order, ending on the newer one', () => {
    const out = switched(make()).state;
    const asked = onSwitch(out, 'pixmates.witch', OLD_MOOD, NOW + 10).state;
    const witchAnims = ['idle_a', 'walk'];
    const ready = onCharacterLoaded(asked, loadedEvent(witchAnims, 'pixmates.witch'), NOW + 20).state;
    const { state, effects } = commitSwitchNow(ready, NOW + 50);
    expect(effects).toEqual([
      ...COMMIT,
      { type: 'PersistMood', id: GOTH_ID, mood: GOTH_MOOD },
      { type: 'CommitSwitch', id: 'pixmates.witch' },
      { type: 'PersistActive', id: 'pixmates.witch' },
    ]);
    expect(state.character).toEqual({ id: 'pixmates.witch', anims: witchAnims, idle: 'idle_a' });
    expect(state.mood).toBe(OLD_MOOD);
    expect(state.switching).toBeNull();
    expect(state.behavior).toEqual({ kind: 'idle', anim: 'idle_a', since: NOW + 50, until: null });
  });

  it('a drag commits at once: the new character, at rest, ready to be picked up', () => {
    const y = TOP_LEFT.y;
    const turning = switched(make({ pos: { surface: TOP_LEFT, x: LEFT_EDGE_X, y } })).state;
    const leaving = advanceSwitch(turning, NOW + turnMs).state;
    const at = NOW + turnMs + 100;
    const { state, effects } = commitSwitchNow(leaving, at);
    expect(effects).toEqual(COMMIT);
    expect(state.character).toEqual(GOTH);
    expect(state.mood).toBe(GOTH_MOOD);
    expect(state.behavior).toEqual({ kind: 'idle', anim: 'idle_a', since: at, until: null });
    expect(state.pos.x).toBe(LEFT_EDGE_X);
    // Nothing is left to commit at the old deadline.
    expect(advanceSwitch(state, NOW + 60_000).effects).toEqual([]);
  });

  it('a newer request replaces a ready one waiting behind a landing', () => {
    const land: Behavior = { kind: 'land', since: NOW - 50, until: NOW + 200 };
    const ready = switched(make({ behavior: land })).state;
    const { state, effects } = onSwitch(ready, 'pixmates.witch', OLD_MOOD, NOW + 100);
    expect(effects).toEqual([
      { type: 'AbortSwitch', id: GOTH_ID, reason: 'superseded' },
      { type: 'LoadCharacter', id: 'pixmates.witch' },
    ]);
    expect(state.switching).toMatchObject({ kind: 'loading', id: 'pixmates.witch' });
    expect(switchDueAt(state, NOW + 100)).toBe(NOW + 100 + SWITCH_LOAD_TIMEOUT_MS);
  });

  it('a ready request still waiting behind a landing commits too', () => {
    const land: Behavior = { kind: 'land', since: NOW - 50, until: NOW + 200 };
    const ready = switched(make({ behavior: land })).state;
    const { state, effects } = commitSwitchNow(ready, NOW + 100);
    expect(effects).toEqual(COMMIT);
    expect(state.switching).toBeNull();
    expect(state.character.id).toBe(GOTH_ID);
  });

  it('nothing to commit: unchanged', () => {
    const plain = make();
    expect(commitSwitchNow(plain, NOW)).toEqual({ state: plain, effects: [] });
    const loading = onSwitch(plain, GOTH_ID, GOTH_MOOD, NOW).state;
    expect(commitSwitchNow(loading, NOW).state).toBe(loading);
  });

  it('a pack that loads while the stage is hidden commits there; the stage stays hidden', () => {
    const gone = onVisibility(make(), false, NOW - 1_000).state;
    const asked = onSwitch(gone, GOTH_ID, GOTH_MOOD, NOW - 500);
    expect(asked.state.behavior.kind).toBe('hidden');
    expect(switchDueAt(asked.state, NOW - 500)).toBe(NOW - 500 + SWITCH_LOAD_TIMEOUT_MS);
    const { state, effects } = onCharacterLoaded(asked.state, loadedEvent(), NOW);
    expect(effects).toEqual(COMMIT);
    expect(state.behavior.kind).toBe('hidden');
    expect(state.character).toEqual(GOTH);
    expect(state.switching).toBeNull();
    // Shown again: the new character, at the spot.
    expect(onVisibility(state, true, NOW + 10).effects[0]).toEqual(still('idle_a'));
  });

  it('hiding keeps a still-loading request due at its timeout', () => {
    const loading = onSwitch(make(), GOTH_ID, GOTH_MOOD, NOW).state;
    const gone = onVisibility(loading, false, NOW + 10).state;
    expect(gone.behavior.kind).toBe('hidden');
    // Hidden has no deadline of its own; the engine adds the switch's.
    expect(gone.wakeAt).toBeNull();
    expect(switchDueAt(gone, NOW + 10)).toBe(NOW + SWITCH_LOAD_TIMEOUT_MS);
    // Timed out while hidden: nothing stale left behind.
    const expired = advanceSwitch(gone, NOW + SWITCH_LOAD_TIMEOUT_MS);
    expect(expired.state.wakeAt).toBeNull();
    expect(switchDueAt(expired.state, NOW + SWITCH_LOAD_TIMEOUT_MS)).toBeNull();
  });
});
