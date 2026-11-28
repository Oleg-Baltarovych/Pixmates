import { describe, expect, it } from 'vitest';
import {
  CURSOR_REACTIONS,
  PENDING_MAX_AGE_MS,
  POKE_BURST_SHOW,
  REACTION_COOLDOWN_MS,
} from '../../../src/content/behavior.ts';
import { CURSOR_TRAIL, DEFAULT_CURSOR_ANIMS, POKE } from '../../../src/content/cursor.ts';
import { MOOD_DRIFT, MOOD_GAIN } from '../../../src/content/mood.ts';
import { dequeueReady } from '../../../src/core/behavior/throttle.ts';
import { enterReaction, onPointer, onPointerLeave, onPoke, type CursorContext } from '../../../src/core/cursor.ts';
import { moodAt, raiseMood } from '../../../src/core/mood.ts';
import { startTravel, advanceTravel, travelX } from '../../../src/core/travel.ts';
import type { Behavior, CoreState, Effect, StepResult, Surface } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState, makeWorld } from '../../fixtures/core-state.ts';

// ×4 at 100 %: 4 DIP per art px, so the 48 × 56 frame is 192 × 224 DIP and every number below is exact.
const WORLD = makeWorld({ scale: 4, scaleFactor: 1 });
const FLOOR_Y = WORLD.workArea.height; // 1032
const X = 960;
/** Body centre: the foot pivot, half the frame height up (28 art px × 4). */
const CX = X;
const CY = FLOOR_Y - 112; // 920
/** STARTLE.nearArt 40 × 4 DIP. */
const NEAR = 160;
const NOW = 100_000;
const ANIMS = ['idle_a', 'idle_b', 'walk', 'turn', 'sit_edge', 'startle', 'petted', 'happy', 'wave', 'worried'];
const CTX: CursorContext = { anims: DEFAULT_CURSOR_ANIMS };

const idle = (since = NOW - 5_000): Behavior => ({ kind: 'idle', anim: 'idle_a', since, until: null });

const make = (overrides: Partial<CoreState> = {}): CoreState =>
  makeCoreState({
    world: WORLD,
    character: { ...makeCharacter(ANIMS), idle: 'idle_a' },
    pos: { surface: { kind: 'floor' }, x: X, y: FLOOR_Y },
    behavior: idle(),
    wakeAt: null,
    ...overrides,
  });

type Pt = readonly [x: number, y: number, at: number];

/** Feeds pointer samples in order; returns the final state and every effect emitted. */
function feed(state: CoreState, points: readonly Pt[], ctx: CursorContext = CTX): StepResult {
  let current = state;
  const effects: Effect[] = [];
  for (const [x, y, at] of points) {
    const result = onPointer(current, { x, y }, at, ctx);
    current = result.state;
    effects.push(...result.effects);
  }
  return { state: current, effects };
}

/** A horizontal pass at height `y`, from x0 to x1, over `ms`, as two samples. */
const pass = (y: number, x0: number, x1: number, ms: number, end = NOW): readonly Pt[] => [
  [x0, y, end - ms],
  [x1, y, end],
];

/** Samples on a circle around the body centre, every `dtMs`, `stepRad` apart (sign = direction). */
function circle(radius: number, steps: number, stepRad: number, dtMs: number, end = NOW): Pt[] {
  const t0 = end - steps * dtMs;
  return Array.from({ length: steps + 1 }, (_, i) => [
    CX + radius * Math.cos(i * stepRad),
    CY + radius * Math.sin(i * stepRad),
    t0 + i * dtMs,
  ]);
}

const reactionOf = (state: CoreState): string | null =>
  state.behavior.kind === 'react' ? state.behavior.reaction : null;

describe('startle: a sharp pass near the character', () => {
  it('a fast pass across the body starts `startle` with its anim, its mark and its cooldown', () => {
    const { state, effects } = feed(make(), pass(CY, 700, 1_200, 100)); // 5000 DIP/s
    expect(state.behavior).toEqual({
      kind: 'react',
      reaction: 'startle',
      anim: 'startle',
      resume: { kind: 'idle', anim: 'idle_a' },
      restUntil: null,
      since: NOW,
      until: NOW + CURSOR_REACTIONS.startle.holdMs,
    });
    expect(state.throttle.firedAt.startle).toBe(NOW);
    expect(state.wakeAt).toBe(NOW + CURSOR_REACTIONS.startle.holdMs);
    expect(effects).toEqual([
      { type: 'Show', anim: 'startle', facing: 'front', playback: 'fwd', motion: { kind: 'still', x: X, y: FLOOR_Y } },
      { type: 'Fx', mark: 'exclaim', untilMs: NOW + CURSOR_REACTIONS.startle.holdMs },
    ]);
  });

  it('the same path at an ordinary speed does not startle', () => {
    const slow: Pt[] = Array.from({ length: 11 }, (_, i) => [700 + i * 50, CY, NOW - 1_000 + i * 100]); // 500 DIP/s
    const { state, effects } = feed(make(), slow);
    expect(reactionOf(state)).toBeNull();
    expect(effects).toEqual([]);
    const flick: Pt[] = [...slow.slice(0, -1), [700, CY, NOW]]; // back across the body: 4500 DIP/s
    expect(reactionOf(feed(make(), flick).state)).toBe('startle');
  });

  it('the speed must exceed the threshold: exactly 1600 DIP/s does not, a hair more does', () => {
    expect(reactionOf(feed(make(), pass(CY, 900, 1_060, 100)).state)).toBeNull();
    expect(reactionOf(feed(make(), pass(CY, 900, 1_060.5, 100)).state)).toBe('startle');
  });

  it('the path must come within the near radius of the body centre (boundary inclusive)', () => {
    expect(reactionOf(feed(make(), pass(CY - NEAR, 700, 1_200, 100)).state)).toBe('startle');
    expect(reactionOf(feed(make(), pass(CY - NEAR - 0.5, 700, 1_200, 100)).state)).toBeNull();
  });

  it('a pass that jumps over the body between two samples still counts (segment distance, not endpoints)', () => {
    // Both endpoints are 240 DIP from the centre; the segment between them crosses it.
    expect(reactionOf(feed(make(), pass(CY, CX - 240, CX + 240, 100)).state)).toBe('startle');
  });

  it('the near radius scales with the sprite: the same pass misses a smaller sprite', () => {
    const small = make({ world: makeWorld({ scale: 2, scaleFactor: 1 }) }); // centre y 976, near 80
    expect(reactionOf(feed(small, pass(976 - 120, 700, 1_200, 100)).state)).toBeNull();
    expect(reactionOf(feed(make(), pass(CY - 120, 700, 1_200, 100)).state)).toBe('startle');
  });

  it('bunched samples (1 ms apart) never read as a flick; a 60 ms span does', () => {
    expect(reactionOf(feed(make(), pass(CY, 940, 990, 1)).state)).toBeNull();
    expect(reactionOf(feed(make(), pass(CY, 700, 1_200, 60)).state)).toBe('startle');
  });

  it('a pointer that rested longer than the span ceiling and then moved does not startle', () => {
    expect(reactionOf(feed(make(), pass(CY, 600, 1_200, 300)).state)).toBeNull(); // 2000 DIP/s, but 300 ms old
    expect(reactionOf(feed(make(), pass(CY, 700, 1_200, 200)).state)).toBe('startle'); // 2500 DIP/s, 200 ms
  });

  it('works on fractional timestamps', () => {
    const end = NOW + 0.5;
    expect(reactionOf(feed(make(), pass(CY, 900, 1_060, 100, end)).state)).toBeNull();
    expect(reactionOf(feed(make(), pass(CY, 700, 1_200, 100, end)).state)).toBe('startle');
  });

  it('a sample stamped in the future (clock stepped back) is no reference point', () => {
    const future: Pt[] = [
      [700, CY, NOW + 100],
      [1_200, CY, NOW],
    ];
    expect(reactionOf(feed(make(), future).state)).toBeNull();
    expect(
      reactionOf(
        feed(make(), [
          [700, CY, NOW - 100],
          [1_200, CY, NOW],
        ]).state,
      ),
    ).toBe('startle');
  });

  it('pointer-leave forgets the trail, so the next sample has nothing to measure against', () => {
    const [first, second] = pass(CY, 700, 1_200, 100);
    if (first === undefined || second === undefined) throw new Error('pass has two samples');
    const before = feed(make(), [first]).state;
    const left = onPointerLeave(before);
    expect(left.effects).toEqual([]);
    expect(left.state.cursor.trail).toEqual([]);
    expect(reactionOf(feed(left.state, [second]).state)).toBeNull();
    expect(reactionOf(feed(before, [second]).state)).toBe('startle');
  });

  it('one motion is one gesture: a startle uses up the trail, so the circle it also closed never fires `petted`', () => {
    // r 90, 25 slow steps (≈ 247°) at 50 ms, then a 120° jump in 50 ms: a fast pass (156 DIP / 50 ms) that also
    // closes the turn. Without the startle the same samples are a petting circle.
    const step = (2 * Math.PI) / 36.5;
    const slow: Pt[] = Array.from({ length: 26 }, (_, i) => [
      CX + 90 * Math.cos(i * step),
      CY + 90 * Math.sin(i * step),
      NOW - 1_300 + i * 50,
    ]);
    const jump = 25 * step + (2 * Math.PI) / 3;
    const last: Pt = [CX + 90 * Math.cos(jump), CY + 90 * Math.sin(jump), NOW];
    const { state } = feed(make(), [...slow, last]);
    expect(reactionOf(state)).toBe('startle');
    expect(state.cursor.trail).toEqual([]);
    const next = jump + step;
    const after = feed(state, [[CX + 90 * Math.cos(next), CY + 90 * Math.sin(next), NOW + 50]]).state;
    expect(after.throttle.pending).toEqual({});
    // Positive control: the same jump taken slowly (350 ms, past the span ceiling) is no startle, and closes the circle.
    const [lx, ly] = last;
    expect(reactionOf(feed(make(), [...slow, [lx, ly, NOW + 300]]).state)).toBe('petted');
  });

  it('the trail stays bounded by CURSOR_TRAIL.samples, oldest dropped', () => {
    const many: Pt[] = Array.from({ length: CURSOR_TRAIL.samples + 10 }, (_, i) => [100, 100, NOW + i * 33]);
    const { trail } = feed(make(), many).state.cursor;
    expect(trail).toHaveLength(CURSOR_TRAIL.samples);
    expect(trail[0]?.at).toBe(NOW + 10 * 33);
  });
});

describe('cursor reactions and cooldowns', () => {
  const fast = pass(CY, 700, 1_200, 100);
  const firedAt = (at: number): CoreState['throttle'] => ({ firedAt: { startle: at }, lastLineAt: null, pending: {} });

  it('a petted still cooling down is dropped; its 6 s cooldown ends exactly at last fire + cooldownMs', () => {
    const cd = CURSOR_REACTIONS.petted.cooldownMs;
    expect(cd).toBe(6_000);
    const circleAt = circle(50, 37, (2 * Math.PI) / 36.5, 33);
    const at = (t: number): CoreState => make({ throttle: { firedAt: { petted: t }, lastLineAt: null, pending: {} } });
    const cooling = feed(at(NOW - cd + 0.5), circleAt).state;
    expect(reactionOf(cooling)).toBeNull();
    expect(cooling.throttle.pending).toEqual({});
    expect(reactionOf(feed(at(NOW - cd), circleAt).state)).toBe('petted');
  });

  it('a startle still cooling down is dropped, not queued', () => {
    const { state, effects } = feed(make({ throttle: firedAt(NOW - 5_000) }), fast);
    expect(reactionOf(state)).toBeNull();
    expect(state.throttle.pending).toEqual({});
    expect(effects).toEqual([]);
  });

  it('the cooldown ends exactly at last fire + cooldownMs', () => {
    const cd = REACTION_COOLDOWN_MS.startle;
    expect(reactionOf(feed(make({ throttle: firedAt(NOW - cd + 0.5) }), fast).state)).toBeNull();
    expect(reactionOf(feed(make({ throttle: firedAt(NOW - cd) }), fast).state)).toBe('startle');
  });

  it('a last fire stamped after now (clock stepped back) does not block', () => {
    expect(reactionOf(feed(make({ throttle: firedAt(NOW + 60_000) }), fast).state)).toBe('startle');
  });

  it.each(['sleep', 'hidden'] as const)('in `%s` cursor reactions are dropped (waking: core/sleep.ts)', (kind) => {
    const resting: Behavior = { kind, since: NOW - 1_000, until: null };
    const { state, effects } = feed(make({ behavior: resting }), fast);
    expect(state.behavior).toEqual(resting);
    expect(state.throttle).toEqual(make().throttle);
    expect(effects).toEqual([]);
    expect(reactionOf(feed(make(), fast).state)).toBe('startle');
  });

  it('while the menu is open a reaction waits in the dedup queue', () => {
    const menu: Behavior = { kind: 'menu', since: NOW - 1_000, until: null };
    const { state, effects } = feed(make({ behavior: menu }), fast);
    expect(state.behavior).toEqual(menu);
    expect(state.throttle.pending).toEqual({ startle: NOW });
    expect(state.throttle.firedAt).toEqual({});
    expect(effects).toEqual([]);
  });

  it('during another cursor reaction it waits too (equal priority), even while its own kind cools down', () => {
    const poked = onPoke(make(), NOW - 500, CTX).state;
    expect(reactionOf(poked)).toBe('poked');
    const again = onPoke(poked, NOW, CTX).state;
    expect(again.behavior).toEqual(poked.behavior);
    expect(again.throttle.pending).toEqual({ poked: NOW });
  });

  it('while dragged the pointer is the hand: no gesture, no sample kept', () => {
    const drag: Behavior = { kind: 'drag', since: NOW - 1_000, until: null };
    const before = make({ behavior: drag });
    const { state, effects } = feed(before, fast);
    expect(state).toEqual(before);
    expect(effects).toEqual([]);
    expect(reactionOf(feed(make(), fast).state)).toBe('startle');
  });

  it('interrupting a walk stops at the live stride x and resumes front idle (a walk is re-planned, not resumed)', () => {
    const turned = startTravel(make(), 400, NOW - 3_000).state;
    const walking = advanceTravel(turned, NOW - 3_000 + 200).state;
    expect(walking.behavior.kind).toBe('walk');
    const liveX = travelX(walking, NOW);
    expect(liveX).not.toBe(walking.pos.x);
    // The pass is aimed at the live body, which has walked away from X.
    const { state, effects } = feed(walking, pass(CY, liveX - 250, liveX + 250, 100));
    expect(state.behavior).toMatchObject({
      kind: 'react',
      reaction: 'startle',
      resume: { kind: 'idle', anim: 'idle_a' },
    });
    expect(state.pos.x).toBe(liveX);
    expect(effects[0]).toMatchObject({ type: 'Show', motion: { kind: 'still', x: liveX, y: FLOOR_Y } });
  });

  it.each<[string, Behavior, unknown]>([
    ['sit_edge', { kind: 'sit_edge', since: NOW - 1_000, until: NOW + 9_000 }, { kind: 'sit_edge' }],
    [
      'activity',
      { kind: 'activity', id: 'think', anim: 'think', since: NOW - 1_000, until: NOW + 9_000 },
      { kind: 'activity', id: 'think', anim: 'think' },
    ],
  ])('a resting `%s` is what the reaction resumes (times stamped on resume)', (_, behavior, resume) => {
    const surface: Surface = { kind: 'window_top', id: 'w1', left: 500, right: 1_500, y: 600 };
    const state = make({ behavior, pos: { surface, x: X, y: 600 } });
    expect(onPoke(state, NOW, CTX).state.behavior).toMatchObject({ kind: 'react', resume });
  });

  it.each<[string, Behavior]>([
    ['sit_edge', { kind: 'sit_edge', since: NOW - 1_000, until: null }],
    ['activity', { kind: 'activity', id: 'think', anim: 'think', since: NOW - 1_000, until: null }],
  ])('an interrupted `%s` keeps its rest deadline, and a chained reaction carries it on', (_, behavior) => {
    const rest = NOW + 9_000;
    const poked = onPoke(make({ behavior, wakeAt: rest }), NOW, CTX).state;
    expect(poked.behavior).toMatchObject({ kind: 'react', restUntil: rest });
    expect(poked.wakeAt).toBe(NOW + CURSOR_REACTIONS.poked.holdMs);
    const petted = enterReaction(poked, 'petted', NOW + 1_000, CTX).state;
    expect(petted.behavior).toMatchObject({ kind: 'react', reaction: 'petted', restUntil: rest });
  });

  it('a reaction from idle or a walk has no rest deadline (the engine re-picks when it ends)', () => {
    expect(onPoke(make({ wakeAt: NOW + 9_000 }), NOW, CTX).state.behavior).toMatchObject({ restUntil: null });
    const walking = startTravel(make(), 400, NOW - 1_000).state;
    expect(onPoke(walking, NOW, CTX).state.behavior).toMatchObject({ restUntil: null });
  });

  it('a reaction entered from another reaction resumes what the first one would have', () => {
    const sit = make({ behavior: { kind: 'sit_edge', since: NOW - 1_000, until: null } });
    const poked = onPoke(sit, NOW - 2_000, CTX).state;
    const petted = enterReaction(poked, 'petted', NOW, CTX).state;
    expect(petted.behavior).toMatchObject({ kind: 'react', reaction: 'petted', resume: { kind: 'sit_edge' } });
  });
});

describe('petting: circling over the sprite', () => {
  // ≈ 9.9° per sample at 30 Hz: 36 steps = 0.986 turn, 37 steps = 1.014 turn, so a 37-step circle completes on its
  // last sample (no FP tie at exactly one turn).
  const STEP = (2 * Math.PI) / 36.5;

  it('one full turn over the body starts `petted` with a heart, and the circle is used up', () => {
    const { state, effects } = feed(make(), circle(50, 37, STEP, 33));
    expect(state.behavior).toMatchObject({ kind: 'react', reaction: 'petted', anim: 'petted', since: NOW });
    expect(effects).toContainEqual({ type: 'Fx', mark: 'heart', untilMs: NOW + CURSOR_REACTIONS.petted.holdMs });
    expect(state.cursor.trail).toEqual([]);
    expect(state.throttle.firedAt.petted).toBe(NOW);
  });

  it('counter-clockwise counts the same', () => {
    expect(reactionOf(feed(make(), circle(50, 37, -STEP, 33)).state)).toBe('petted');
  });

  it('just under a full turn does not', () => {
    expect(reactionOf(feed(make(), circle(50, 36, STEP, 33)).state)).toBeNull();
    expect(reactionOf(feed(make(), circle(50, 37, STEP, 33)).state)).toBe('petted');
  });

  it('strokes straight through the centre (0° ↔ 180°) are no circle, though the wrap could sum them as one', () => {
    const through: Pt[] = Array.from({ length: 50 }, (_, i) => [
      CX + (i % 2 === 0 ? 50 : -50),
      CY,
      NOW - 50 * 33 + i * 33,
    ]);
    expect(reactionOf(feed(make(), through).state)).toBeNull();
    // A pass through the centre also breaks a run: a turn before it is not added to a turn after it.
    // Two 20-step arcs (≈ 197° each) joined by a 0.95π hop across the centre: summed they would be 1.5 turns.
    const step = (2 * Math.PI) / 36.5;
    const angleAt = (i: number): number => (i <= 20 ? i * step : 20 * step + 0.95 * Math.PI + (i - 21) * step);
    const arcs: Pt[] = Array.from({ length: 42 }, (_, i) => [
      CX + 50 * Math.cos(angleAt(i)),
      CY + 50 * Math.sin(angleAt(i)),
      NOW - 41 * 40 + i * 40,
    ]);
    expect(reactionOf(feed(make(), arcs).state)).toBeNull();
    // Positive control: the same samples without the hop are a circle.
    const round: Pt[] = arcs.map(([, , at], i): Pt => [CX + 50 * Math.cos(i * step), CY + 50 * Math.sin(i * step), at]);
    expect(reactionOf(feed(make(), round).state)).toBe('petted');
  });

  it('back-and-forth strokes cancel out', () => {
    const wiggle: Pt[] = Array.from({ length: 50 }, (_, i) => {
      const angle = (i % 2 === 0 ? 1 : -1) * (Math.PI / 3); // ±60°: 120° strokes, never the ambiguous 180°
      return [CX + 50 * Math.cos(angle), CY + 50 * Math.sin(angle), NOW - 50 * 33 + i * 33];
    });
    expect(reactionOf(feed(make(), wiggle).state)).toBeNull();
    const steady = wiggle.map(([, , at], i): Pt => [
      CX + 50 * Math.cos(i * (Math.PI / 3)),
      CY + 50 * Math.sin(i * (Math.PI / 3)),
      at,
    ]);
    expect(reactionOf(feed(make(), steady).state)).toBe('petted');
  });

  it('a circle that leaves the sprite frame does not count', () => {
    // Radius 110 reaches x = 850, left of the frame (864…1056); the same turn count at radius 50 does.
    expect(reactionOf(feed(make(), circle(110, 40, STEP, 33)).state)).toBeNull();
    expect(reactionOf(feed(make(), circle(50, 40, STEP, 33)).state)).toBe('petted');
  });

  it('a turn spread over more than the petting window does not count', () => {
    expect(reactionOf(feed(make(), circle(50, 37, STEP, 70)).state)).toBeNull(); // 2.59 s
    expect(reactionOf(feed(make(), circle(50, 37, STEP, 50)).state)).toBe('petted'); // 1.85 s
  });

  it('jitter at the very centre is skipped, not counted as turns', () => {
    const jitter: Pt[] = Array.from({ length: 50 }, (_, i) => [
      CX + 3 * Math.cos(i * 2),
      CY + 3 * Math.sin(i * 2),
      NOW - 50 * 33 + i * 33,
    ]);
    expect(reactionOf(feed(make(), jitter).state)).toBeNull();
    const wider = jitter.map(([x, y, at]): Pt => [CX + (x - CX) * 10, CY + (y - CY) * 10, at]); // radius 30
    expect(reactionOf(feed(make(), wider).state)).toBe('petted');
  });

  it('the body is where the walker is at each sample, not where it started', () => {
    const turned = startTravel(make(), 400, NOW - 5_000).state;
    const walking = advanceTravel(turned, NOW - 5_000 + 200).state;
    expect(travelX(walking, NOW) - X).toBeLessThan(-200);
    // The circle follows the walking body; the same circle where the walk started is off the sprite.
    const following: Pt[] = circle(50, 37, STEP, 33).map(([x, y, at]) => [x + travelX(walking, at) - X, y, at]);
    expect(reactionOf(feed(walking, following).state)).toBe('petted');
    expect(reactionOf(feed(walking, circle(50, 37, STEP, 33)).state)).toBeNull();
  });
});

describe('poke: a click on the character', () => {
  it('plays the persona poke anim with no mark, for its hold', () => {
    const { state, effects } = onPoke(make(), NOW, CTX);
    expect(state.behavior).toMatchObject({
      kind: 'react',
      reaction: 'poked',
      anim: 'happy',
      since: NOW,
      until: NOW + CURSOR_REACTIONS.poked.holdMs,
    });
    expect(effects).toEqual([
      { type: 'Show', anim: 'happy', facing: 'front', playback: 'fwd', motion: { kind: 'still', x: X, y: FLOOR_Y } },
    ]);
    expect(state.cursor.pokes).toEqual([NOW]);
  });

  it('the persona chooses the poke anim; a pack without it shows its base idle', () => {
    const wave: CursorContext = { anims: { ...DEFAULT_CURSOR_ANIMS, poked: 'wave' } };
    expect(onPoke(make(), NOW, wave).state.behavior).toMatchObject({ anim: 'wave' });
    const bare = make({ character: { ...makeCharacter(['idle_b', 'walk']), idle: 'idle_b' } });
    expect(onPoke(bare, NOW, CTX).state.behavior).toMatchObject({ anim: 'idle_b' });
  });

  it('an override the pack lacks falls back to the default anim, then to the base idle', () => {
    const cloak: CursorContext = { anims: { ...DEFAULT_CURSOR_ANIMS, startle: 'cloak_hide' } };
    const fast = pass(CY, 700, 1_200, 100);
    expect(feed(make(), fast, cloak).state.behavior).toMatchObject({ reaction: 'startle', anim: 'startle' });
    const caped = make({ character: { ...makeCharacter([...ANIMS, 'cloak_hide']), idle: 'idle_a' } });
    expect(feed(caped, fast, cloak).state.behavior).toMatchObject({ anim: 'cloak_hide' });
    const bare = make({ character: { ...makeCharacter(['idle_b', 'walk']), idle: 'idle_b' } });
    expect(feed(bare, fast, cloak).state.behavior).toMatchObject({ anim: 'idle_b' });
  });

  it('fast clicking: the pokes queued during the first come out, cooled down, as `worried` with sweat', () => {
    const first = onPoke(make(), NOW, CTX).state;
    const queued = onPoke(onPoke(first, NOW + 400, CTX).state, NOW + 800, CTX).state;
    expect(queued.throttle.pending).toEqual({ poked: NOW + 800 });
    // What the engine (M1-14) does when the first poke ends: take the queue, re-check the cooldown, enter.
    const end = NOW + CURSOR_REACTIONS.poked.holdMs;
    const taken = dequeueReady(queued.throttle, end, {
      maxAgeMs: PENDING_MAX_AGE_MS,
      cooldownMs: REACTION_COOLDOWN_MS,
    });
    expect(taken.next).toEqual({ reaction: 'poked', queuedAt: NOW + 800 });
    const { state, effects } = enterReaction({ ...queued, throttle: taken.throttle }, 'poked', end, CTX);
    expect(state.behavior).toMatchObject({ reaction: 'poked', anim: 'worried', until: end + POKE_BURST_SHOW.holdMs });
    expect(effects).toContainEqual({ type: 'Fx', mark: 'sweat', untilMs: end + POKE_BURST_SHOW.holdMs });
  });

  it('the burst counts only pokes inside the window (a poke exactly windowMs old is out); fractional times', () => {
    const t0 = NOW + 0.25;
    const resting = (s: CoreState): CoreState => ({ ...s, behavior: idle(), throttle: make().throttle });
    const twoIn = resting(onPoke(resting(onPoke(make(), t0, CTX).state), t0 + 1_600, CTX).state);
    expect(onPoke(twoIn, t0 + POKE.windowMs, CTX).state.behavior).toMatchObject({ anim: 'happy' });
    expect(onPoke(twoIn, t0 + POKE.windowMs - 0.5, CTX).state.behavior).toMatchObject({ anim: 'worried' });
  });

  it('the burst uses up its pokes: the next `worried` needs POKE.burst new ones', () => {
    const resting = (s: CoreState): CoreState => ({ ...s, behavior: idle(), throttle: make().throttle });
    let state = make();
    const anims: unknown[] = [];
    for (let i = 0; i < 6; i += 1) {
      state = onPoke(resting(state), NOW + i * 400, CTX).state;
      anims.push(state.behavior.kind === 'react' ? state.behavior.anim : null);
    }
    expect(anims).toEqual(['happy', 'happy', 'worried', 'happy', 'happy', 'worried']);
    expect(state.cursor.pokes).toEqual([]);
  });

  it('content: a poke holds at least its cooldown, so pokes queued during one come out cooled', () => {
    expect(CURSOR_REACTIONS.poked.holdMs).toBeGreaterThanOrEqual(CURSOR_REACTIONS.poked.cooldownMs);
  });

  it('keeps at most POKE.burst pokes and ignores pokes stamped in the future (clock stepped back)', () => {
    let state = make();
    for (let i = 0; i < POKE.burst + 3; i += 1) state = onPoke(state, NOW + i * 10, CTX).state;
    expect(state.cursor.pokes).toHaveLength(POKE.burst);
    const back = { ...make({ cursor: { trail: [], pokes: [NOW + 50_000, NOW + 50_100] } }) };
    expect(onPoke(back, NOW, CTX).state.behavior).toMatchObject({ anim: 'happy' });
    expect(onPoke(back, NOW, CTX).state.cursor.pokes).toEqual([NOW]);
  });

  it.each(['sleep', 'hidden'] as const)(
    'a poke in `%s` does nothing here, not even count (wake: core/sleep.ts onClick)',
    (kind) => {
      const resting: Behavior = { kind, since: NOW - 1_000, until: null };
      const before = make({ behavior: resting, cursor: { trail: [], pokes: [NOW - 500] } });
      const { state, effects } = onPoke(before, NOW, CTX);
      expect(state).toEqual(before);
      expect(effects).toEqual([]);
      expect(reactionOf(onPoke(make(), NOW, CTX).state)).toBe('poked');
    },
  );
});

describe('petting raises mood (SPEC §4.5, M1-12)', () => {
  const STEP = (2 * Math.PI) / 36.5;
  const pet = circle(50, 37, STEP, 33);
  const stored = { mood: 60, affinity: 10, updatedAt: NOW - MOOD_DRIFT.halfLifeMs };
  const persisted = (effects: readonly Effect[]) => effects.filter((e) => e.type === 'PersistMood');

  it('a completed circle adds the petting gain to the drifted mood and persists the full mood', () => {
    const { state, effects } = feed(make({ mood: stored }), pet);
    const expected = raiseMood(stored, MOOD_GAIN.petted, NOW);
    expect(state.mood).toEqual(expected);
    expect(expected.mood).toBeGreaterThan(moodAt(stored, NOW));
    expect(persisted(effects)).toEqual([{ type: 'PersistMood', id: 'pixmates.maid', mood: expected }]);
  });

  it('a queued petting raises mood when it is entered (fractional now)', () => {
    const at = NOW + 0.25;
    const { state, effects } = enterReaction(make({ mood: stored }), 'petted', at, CTX);
    expect(state.mood).toEqual(raiseMood(stored, MOOD_GAIN.petted, at));
    expect(persisted(effects)).toHaveLength(1);
  });

  it('a petting dropped while cooling down leaves mood as it was and persists nothing', () => {
    const cooling = make({ mood: stored, throttle: { firedAt: { petted: NOW - 1 }, lastLineAt: null, pending: {} } });
    const { state, effects } = feed(cooling, pet);
    expect(reactionOf(state)).toBeNull();
    expect(state.mood).toBe(stored);
    expect(persisted(effects)).toEqual([]);
  });

  it('a petting dropped in sleep leaves mood as it was', () => {
    const { state, effects } = feed(
      make({ mood: stored, behavior: { kind: 'sleep', since: NOW - 9_000, until: null } }),
      pet,
    );
    expect(state.mood).toBe(stored);
    expect(persisted(effects)).toEqual([]);
  });

  it('startle and poke react without touching mood', () => {
    const startled = feed(make({ mood: stored }), pass(CY, 700, 1_200, 100));
    expect(reactionOf(startled.state)).toBe('startle');
    expect(startled.state.mood).toBe(stored);
    expect(persisted(startled.effects)).toEqual([]);
    const poked = onPoke(make({ mood: stored }), NOW, CTX);
    expect(reactionOf(poked.state)).toBe('poked');
    expect(poked.state.mood).toBe(stored);
    expect(persisted(poked.effects)).toEqual([]);
  });
});
