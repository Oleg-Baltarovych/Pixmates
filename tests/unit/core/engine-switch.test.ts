// Engine switch and presence flows (plan M1-14, SPEC §4.4): a whole switch through `step`, a switch that waits for a
// landing, a drag or hide that commits it at once, a window vanishing under a leaving character, a load timeout in
// any state, and a pack without walk/turn that must never freeze the stage.
import { describe, expect, it } from 'vitest';
import { SWITCH_LOAD_TIMEOUT_MS, USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import type { CoreEvent, CoreState, MoodState } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState, makeWindow, makeWorld } from '../../fixtures/core-state.ts';
import { drive, effectsOf, input, shownAnims, TICK } from '../../fixtures/engine.ts';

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
    expect(effectsOf(run.effects, 'Fx').some((fx) => fx.mark === 'smoke')).toBe(true);
    expect(run.state.character.id).toBe(GOTH);
  });
});
