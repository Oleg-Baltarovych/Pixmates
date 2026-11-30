// Engine switch and presence flows (plan M1-14, SPEC §4.4): a whole switch through `step`, a switch that waits for a
// landing, a drag or hide that commits it at once, a window vanishing under a leaving character, a load timeout in
// any state, and a pack without walk/turn that must never freeze the stage.
import { describe, expect, it } from 'vitest';
import { SWITCH_LOAD_TIMEOUT_MS, SWITCH_POOF, USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import type { CoreEvent, CoreState, Effect, MoodState } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState, makeWindow, makeWorld } from '../../fixtures/core-state.ts';
import { drive, effectsOf, input, shownAnims, shows, TICK } from '../../fixtures/engine.ts';

const GOTH = 'pixmates.goth';
const GOTH_MOOD: MoodState = { mood: 70, affinity: 12, updatedAt: 500 };
const ask: CoreEvent = { type: 'switch', to: GOTH, mood: GOTH_MOOD };
const loaded: CoreEvent = { type: 'character-loaded', id: GOTH, ok: true, anims: makeCharacter().anims };
const calm = (overrides: Partial<CoreState> = {}): CoreState => makeCoreState({ wakeAt: null, ...overrides });
const kindsOf = (run: { log: readonly { result: { state: CoreState } }[] }): string[] =>
  run.log.map((entry) => entry.result.state.behavior.kind);

/** The ids and order of the switch bookkeeping effects. */
const bookkeeping = (effects: readonly { type: string }[]): string[] =>
  effects.flatMap((effect) =>
    ['LoadCharacter', 'PersistMood', 'CommitSwitch', 'PersistActive', 'AbortSwitch'].includes(effect.type)
      ? [effect.type]
      : [],
  );

describe('a switch through step', () => {
  it('load → walk off → persist old mood → commit → persist active → walk in at the same spot → picks', () => {
    const start = calm();
    const run = drive(
      start,
      [
        [2_000, ask],
        [2_300, loaded],
      ],
      20_000,
    );
    expect(bookkeeping(run.effects)).toEqual(['LoadCharacter', 'PersistMood', 'CommitSwitch', 'PersistActive']);
    expect(effectsOf(run.effects, 'PersistMood')[0]).toEqual({
      type: 'PersistMood',
      id: 'pixmates.maid',
      mood: start.mood,
    });
    expect(kindsOf(run)).toEqual(expect.arrayContaining(['switch_out', 'switch_in']));
    expect(run.state.character.id).toBe(GOTH);
    expect(run.state.mood).toEqual(GOTH_MOOD);
    expect(run.state.recent.length).toBeGreaterThan(0);
    // Arrived where the old one left from (the walk-in's sampled end).
    const arrival = run.log.find((entry) => entry.result.state.behavior.kind === 'turn')?.result.state.pos.x;
    expect(arrival).toBeCloseTo(start.pos.x, 6);
  });

  it('a switch requested during a landing starts once the landing ends', () => {
    const dragged = step(calm(), input({ kind: 'drag-start' }), 1_500).state;
    const landing = step(dragged, input({ kind: 'drag-end', x: 900, y: 1_032, vx: 0, vy: 0 }), 1_600).state;
    expect(landing.behavior.kind).toBe('land');
    const ready = drive(landing, [
      [1_650, ask],
      [1_700, loaded],
    ]).state;
    expect(ready.behavior.kind).toBe('land');
    expect(ready.switching?.kind).toBe('ready');
    const after = step(ready, TICK, ready.wakeAt ?? 0);
    expect(after.state.behavior.kind).toBe('switch_out');
  });

  it('a switch requested during a fall waits through the landing', () => {
    const dragged = step(calm(), input({ kind: 'drag-start' }), 1_500).state;
    const falling = step(dragged, input({ kind: 'drag-end', x: 900, y: 200, vx: 0, vy: 0 }), 1_600).state;
    expect(falling.behavior.kind).toBe('fall');
    const run = drive(
      falling,
      [
        [1_610, ask],
        [1_620, loaded],
      ],
      15_000,
    );
    const kinds = kindsOf(run);
    expect(kinds.indexOf('switch_out')).toBeGreaterThan(kinds.indexOf('land'));
    expect(run.state.character.id).toBe(GOTH);
  });

  it('a drag during the transition commits at once: the new character is in the hand', () => {
    const leaving = drive(calm(), [
      [2_000, ask],
      [2_100, loaded],
    ]).state;
    expect(leaving.behavior.kind).toBe('switch_out');
    const grabbed = step(leaving, input({ kind: 'drag-start' }), 2_150);
    expect(grabbed.state.character.id).toBe(GOTH);
    expect(grabbed.state.behavior.kind).toBe('drag');
    expect(bookkeeping(grabbed.effects)).toEqual(['PersistMood', 'CommitSwitch', 'PersistActive']);
    expect(shownAnims(grabbed.effects)).toEqual(['drag']);
  });

  it('a drag during the walk-off picks the newcomer up where the walker is shown, not where it started', () => {
    const turning = drive(calm({ pos: { surface: { kind: 'floor' }, x: 100, y: 1_032 } }), [
      [2_000, ask],
      [2_100, loaded],
    ]).state;
    expect(turning.behavior).toMatchObject({ kind: 'switch_out', mode: 'walk', leg: 'turn' });
    const walking = step(turning, TICK, turning.wakeAt ?? 0).state;
    if (walking.behavior.kind !== 'switch_out') throw new Error('expected the walk-off');
    expect(walking.behavior).toMatchObject({ mode: 'walk', leg: 'walk' });
    const mid = (walking.behavior.since + walking.behavior.until) / 2;
    const grabbed = step(walking, input({ kind: 'drag-start' }), mid);
    expect(grabbed.state.character.id).toBe(GOTH);
    const [shown] = shows(grabbed.effects);
    if (shown?.motion.kind !== 'still') throw new Error('expected a still drag pose');
    expect(shown.motion.x).toBeLessThan(walking.pos.x);
    expect(shown.motion.x).toBeGreaterThanOrEqual(0);
    expect(grabbed.state.pos.x).toBe(shown.motion.x);
  });

  it('hidden during the transition commits it; shown again, the new character is on stage', () => {
    const leaving = drive(calm(), [
      [2_000, ask],
      [2_100, loaded],
    ]).state;
    const hidden = step(leaving, { type: 'visibility', shown: false }, 2_200);
    expect(hidden.state.behavior.kind).toBe('hidden');
    expect(hidden.state.character.id).toBe(GOTH);
    expect(hidden.wakeAt).toBeNull();
    const shown = step(hidden.state, { type: 'visibility', shown: true }, 3_000);
    expect(shown.state.character.id).toBe(GOTH);
    expect(shownAnims(shown.effects)).toEqual(['idle_a']);
  });

  it('the window under a leaving character vanishes: the switch commits and the newcomer falls', () => {
    const world = makeWorld({ windows: [makeWindow('w1', 400, 500, 800, 400)] });
    const start = calm({
      world,
      pos: { surface: { kind: 'window_top', id: 'w1', left: 400, right: 1_200, y: 500 }, x: 800, y: 500 },
    });
    const leaving = drive(start, [
      [2_000, ask],
      [2_100, loaded],
    ]).state;
    expect(leaving.behavior).toMatchObject({ kind: 'switch_out', mode: 'poof' });
    const fell = step(leaving, { type: 'world', world: makeWorld() }, 2_200);
    expect(fell.state.character.id).toBe(GOTH);
    expect(fell.state.behavior.kind).toBe('fall');
    expect(bookkeeping(fell.effects)).toEqual(['PersistMood', 'CommitSwitch', 'PersistActive']);
  });

  describe('a window vanishing under a transition with another request ready', () => {
    const WITCH = 'pixmates.witch';
    const askWitch: CoreEvent = { type: 'switch', to: WITCH, mood: GOTH_MOOD };
    const witchLoaded: CoreEvent = { type: 'character-loaded', id: WITCH, ok: true, anims: makeCharacter().anims };
    const world = makeWorld({ windows: [makeWindow('w1', 400, 500, 800, 400)] });
    const onTop = (): CoreState =>
      calm({
        world,
        pos: { surface: { kind: 'window_top', id: 'w1', left: 400, right: 1_200, y: 500 }, x: 800, y: 500 },
      });
    const gone: CoreEvent = { type: 'world', world: makeWorld() };

    it('switch_out: only its own target commits; the ready request waits for the landing', () => {
      const leaving = drive(onTop(), [
        [2_000, ask],
        [2_100, loaded],
        [2_150, askWitch],
        [2_200, witchLoaded],
      ]).state;
      expect(leaving.behavior.kind).toBe('switch_out');
      expect(leaving.switching?.kind).toBe('ready');
      const fell = step(leaving, gone, 2_250);
      expect(fell.state.character.id).toBe(GOTH);
      expect(fell.state.behavior.kind).toBe('fall');
      expect(effectsOf(fell.effects, 'CommitSwitch')).toEqual([{ type: 'CommitSwitch', id: GOTH }]);
      expect(fell.state.switching).toMatchObject({ kind: 'ready', character: { id: WITCH } });
      const after = drive(fell.state, [], 30_000);
      expect(kindsOf(after)).toContain('switch_out');
      expect(after.state.character.id).toBe(WITCH);
    });

    it('switch_in: nothing commits; the newcomer falls and the ready request waits for the landing', () => {
      const leaving = drive(onTop(), [
        [2_000, ask],
        [2_100, loaded],
      ]).state;
      // The poof out ends: the switch commits and the newcomer poofs in.
      const arriving = step(leaving, TICK, leaving.wakeAt ?? 0).state;
      expect(arriving.behavior.kind).toBe('switch_in');
      const at = arriving.behavior.since + 1;
      const ready = drive(arriving, [
        [at, askWitch],
        [at + 1, witchLoaded],
      ]).state;
      expect(ready.behavior.kind).toBe('switch_in');
      expect(ready.switching?.kind).toBe('ready');
      const fell = step(ready, gone, at + 2);
      expect(fell.state.character.id).toBe(GOTH);
      expect(fell.state.behavior.kind).toBe('fall');
      expect(bookkeeping(fell.effects)).toEqual([]);
      expect(fell.state.switching).toMatchObject({ kind: 'ready', character: { id: WITCH } });
    });
  });

  it('a loading request times out while hidden; nothing fires after it', () => {
    const hidden = step(calm(), { type: 'visibility', shown: false }, 1_100).state;
    const asked = step(hidden, ask, 2_000);
    expect(asked.wakeAt).toBe(2_000 + SWITCH_LOAD_TIMEOUT_MS);
    // Main's timer fires at the returned wakeAt (the behaviour itself has no deadline while hidden).
    const run = drive(asked.state, [[asked.wakeAt ?? 0, TICK]], 60_000);
    expect(bookkeeping(run.effects)).toEqual(['AbortSwitch']);
    expect(run.wakeAt).toBeNull();
    expect(run.state.character.id).toBe('pixmates.maid');
  });

  it('a sleeper switches, and the newcomer goes back to sleep', () => {
    const asleep = step(calm(), { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS }, 1_500).state;
    const run = drive(
      asleep,
      [
        [2_000, ask],
        [2_100, loaded],
      ],
      20_000,
    );
    expect(run.state.character.id).toBe(GOTH);
    expect(run.state.behavior.kind).toBe('sleep');
  });
});

describe('a pack without walk and turn never freezes the stage', () => {
  const bare = (): CoreState => makeCoreState({}, { character: { id: 'pixmates.bare', anims: ['idle_a'] } });

  it('keeps picking for an hour, never walking, always with a deadline while awake', () => {
    const run = drive(bare(), [], 60 * 60_000, (entry) => {
      expect(entry.result.wakeAt).not.toBeNull();
      expect(entry.result.wakeAt ?? 0).toBeGreaterThan(entry.now);
    });
    expect(kindsOf(run)).not.toContain('walk');
    expect(run.log.length).toBeGreaterThan(500);
  });

  it('switches away by poof', () => {
    const run = drive(
      bare(),
      [
        [2_000, ask],
        [2_100, loaded],
      ],
      10_000,
    );
    expect(run.log.some((entry) => entry.result.state.behavior.kind === 'switch_out')).toBe(true);
    expect(effectsOf(run.effects, 'Fx').some((fx) => fx.mark === 'poof')).toBe(true);
    expect(run.state.character.id).toBe(GOTH);
  });
});

describe('the switch cover ends with the poof it hides (D-33)', () => {
  /** Mid-floor at 2_100: poofs; the cloud lasts until 2_100 + coverMs. */
  const poofing = (): CoreState =>
    drive(calm({ pos: { surface: { kind: 'floor' }, x: 960, y: 1_032 } }), [
      [2_000, ask],
      [2_100, loaded],
    ]).state;
  const coverEnd = 2_100 + SWITCH_POOF.coverMs;
  const poofFx = (effects: readonly Effect[]) => effectsOf(effects, 'Fx').filter((fx) => fx.mark === 'poof');

  it('the swap at swapMs shows the new idle with the same cover stamp; the cloud is never cut short', () => {
    const start = poofing();
    expect(start.behavior).toMatchObject({ kind: 'switch_out', mode: 'poof' });
    const run = drive(start, [], 10_000);
    expect(run.state.character.id).toBe(GOTH);
    expect(poofFx(run.effects)).toEqual([{ type: 'Fx', mark: 'poof', untilMs: coverEnd }]);
    const swap = run.log.find((entry) => entry.result.state.behavior.kind === 'switch_in');
    expect(swap?.now).toBe(2_100 + SWITCH_POOF.swapMs);
  });

  it('a drag during the out half commits at once and ends the cloud now', () => {
    const picked = step(poofing(), input({ kind: 'drag-start' }), 2_150);
    expect(picked.state.behavior.kind).toBe('drag');
    expect(picked.state.character.id).toBe(GOTH);
    expect(poofFx(picked.effects)).toEqual([{ type: 'Fx', mark: 'poof', untilMs: 2_150 }]);
  });

  it('a drag during the in half ends the cloud now', () => {
    const arriving = step(poofing(), TICK, 2_100 + SWITCH_POOF.swapMs).state;
    expect(arriving.behavior).toMatchObject({ kind: 'switch_in', mode: 'poof' });
    const picked = step(arriving, input({ kind: 'drag-start' }), 2_300);
    expect(picked.state.behavior.kind).toBe('drag');
    expect(poofFx(picked.effects)).toEqual([{ type: 'Fx', mark: 'poof', untilMs: 2_300 }]);
  });

  it('a hide during the poof ends the cloud now', () => {
    const hidden = step(poofing(), { type: 'visibility', shown: false }, 2_160);
    expect(hidden.state.behavior.kind).toBe('hidden');
    expect(poofFx(hidden.effects)).toEqual([{ type: 'Fx', mark: 'poof', untilMs: 2_160 }]);
  });

  it('the window going away under the poof: the newcomer falls and the cloud ends now', () => {
    const world = makeWorld({ windows: [makeWindow('w1', 400, 500, 800, 400)] });
    const start = calm({
      world,
      pos: { surface: { kind: 'window_top', id: 'w1', left: 400, right: 1_200, y: 500 }, x: 800, y: 500 },
    });
    const leaving = drive(start, [
      [2_000, ask],
      [2_100, loaded],
    ]).state;
    const fell = step(leaving, { type: 'world', world: makeWorld() }, 2_200);
    expect(fell.state.behavior.kind).toBe('fall');
    expect(poofFx(fell.effects)).toEqual([{ type: 'Fx', mark: 'poof', untilMs: 2_200 }]);
  });

  it('a clock stepped back mid-poof: the newcomer arrives under a cloud that ends within coverMs', () => {
    const back = 1_000;
    const result = step(poofing(), TICK, back);
    expect(result.state.character.id).toBe(GOTH);
    expect(result.state.behavior).toMatchObject({ kind: 'switch_in', mode: 'poof' });
    const fx = poofFx(result.effects);
    expect(fx.length).toBeGreaterThan(0);
    for (const effect of fx) expect(effect.untilMs).toBeLessThanOrEqual(back + SWITCH_POOF.coverMs);
    expect(result.wakeAt).not.toBeNull();
    expect(result.wakeAt).toBeLessThanOrEqual(back + SWITCH_POOF.coverMs);
    const done = drive(result.state, [], back + SWITCH_POOF.coverMs + 1);
    expect(done.state.behavior.kind).not.toMatch(/^switch_/);
  });

  it('leaving after the cloud has ended sends nothing more', () => {
    const late = step(poofing(), TICK, coverEnd + 50);
    expect(late.state.behavior.kind).not.toMatch(/^switch_/);
    const picked = step(late.state, input({ kind: 'drag-start' }), coverEnd + 60);
    expect(poofFx(picked.effects)).toEqual([]);
  });
});
