// The first-run welcome (plan M-DIST Design → First-run experience (a), (b), (h); MD-06, criterion 7 core part): an
// `app{op: 'first-run'}` event arms it; the first time the character is on stage and settled (not hidden / asleep /
// dragged / falling) for `WELCOME.delayMs`, the core emits `Notice{kind: 'welcome'}` with the `wave` body, once. It
// waits while unsettled (the delay starts again after the landing), and an open chat drops it (chat already found).
// Replayed with explicit seeds and `now` through the public `step`.
import { describe, expect, it } from 'vitest';
import { USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import { WELCOME } from '../../../src/content/stage.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import type { CoreEvent, CoreState, Effect } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState } from '../../fixtures/core-state.ts';
import { drive, driveFrom, effectsOf, findWalk, input, shows, type Run, type Script } from '../../fixtures/engine.ts';

const ANIMS = ['idle_a', 'idle_b', 'walk', 'turn', 'drag', 'happy', 'wave', 'think', 'talk'];
const FIRST_RUN: CoreEvent = { type: 'app', op: 'first-run' };
const DELAY = WELCOME.delayMs;
const LONG = 30 * 60_000;

/** A rested state (nothing due of its own), so only the welcome schedules anything. */
const calm = (overrides: Partial<CoreState> = {}, anims: readonly string[] = ANIMS, seed = 7): CoreState =>
  makeCoreState({ wakeAt: null, ...overrides }, { seed, character: makeCharacter(anims) });

const isWelcome = (effect: Effect): boolean => effect.type === 'Notice' && effect.notice.kind === 'welcome';
/** The `now` of every step that told the welcome. */
const welcomedAt = (run: Run): number[] =>
  run.log.filter((entry) => entry.result.effects.some(isWelcome)).map((entry) => entry.now);

describe('first-run welcome: when it shows', () => {
  it('no first-run event → no welcome, however long it runs', () => {
    const run = drive(makeCoreState({}, { character: makeCharacter(ANIMS) }), [], LONG);
    expect(welcomedAt(run)).toEqual([]);
  });

  it('settled at the event: the notice and the wave body come once, WELCOME.delayMs later, then it rests again', () => {
    const run = drive(calm(), [[2_000, FIRST_RUN]], LONG);
    expect(welcomedAt(run)).toEqual([2_000 + DELAY]);
    const entry = run.log.find((e) => e.result.effects.some(isWelcome));
    const effects = entry?.result.effects ?? [];
    expect(effectsOf(effects, 'Notice').map((e) => e.notice)).toEqual([{ kind: 'welcome' }]);
    expect(shows(effects).map((s) => `${s.anim}/${s.facing}`)).toEqual(['wave/front']);
    // The wave holds for `WELCOME.holdMs`: still waving just before, out of it by its end (no wave stuck on stage).
    const end = 2_000 + DELAY + WELCOME.holdMs;
    const stateAt = (now: number) => run.log.filter((e) => e.now <= now).at(-1)?.result.state.behavior;
    expect(stateAt(end - 1)).toMatchObject({ kind: 'activity', id: WELCOME.activity, until: end });
    const next = run.log.find((e) => e.now >= end);
    expect(next?.now).toBe(end);
    expect(next?.result.state.behavior).not.toMatchObject({ kind: 'activity', id: WELCOME.activity });
    expect(shows(next?.result.effects ?? []).length).toBeGreaterThan(0);
  });

  it('nothing before the delay is up', () => {
    const run = drive(calm(), [[2_000, FIRST_RUN]], 2_000 + DELAY - 1);
    expect(welcomedAt(run)).toEqual([]);
  });

  it('an idle activity running when it is due is cut short by the wave (activities are the «nothing» row)', () => {
    const start = calm({
      behavior: { kind: 'activity', id: 'think', anim: 'think', since: 0, until: LONG },
      wakeAt: LONG,
    });
    const run = drive(start, [[2_000, FIRST_RUN]], 2_000 + DELAY);
    expect(welcomedAt(run)).toEqual([2_000 + DELAY]);
    expect(run.log.at(-1)?.result.state.behavior).toMatchObject({ kind: 'activity', id: WELCOME.activity });
  });

  it('a cursor reaction in progress when it is due: the welcome waits for the reaction to end', () => {
    const due = 2_000 + DELAY;
    const run = drive(
      calm(),
      [
        [2_000, FIRST_RUN],
        [due - 50, input({ kind: 'click' })],
      ],
      LONG,
    );
    const poke = run.log.find((e) => e.now === due - 50)?.result.state.behavior;
    expect(poke?.kind).toBe('react');
    const at = welcomedAt(run);
    expect(at).toHaveLength(1);
    expect(at[0]).toBeGreaterThanOrEqual(poke?.until ?? Number.NaN);
  });

  it('also with the activity picker running (the delay ends inside a rest or at the next one, never mid-walk)', () => {
    const run = drive(makeCoreState({}, { character: makeCharacter(ANIMS) }), [[1_500, FIRST_RUN]], LONG);
    const at = welcomedAt(run);
    expect(at).toHaveLength(1);
    expect(at[0]).toBeGreaterThanOrEqual(1_500 + DELAY);
    const entry = run.log.find((e) => e.result.effects.some(isWelcome));
    expect(entry?.result.state.behavior).toMatchObject({ kind: 'activity', anim: 'wave' });
  });

  it('a walk in progress when the delay is up: the welcome waits for the walk to end', () => {
    const { state, behavior } = findWalk(makeCoreState({}, { character: makeCharacter(ANIMS) }));
    const now = behavior.since;
    const run = driveFrom({ state, wakeAt: state.wakeAt, clock: now }, [[now, FIRST_RUN]], now + LONG);
    const at = welcomedAt(run);
    expect(at).toHaveLength(1);
    expect(at[0]).toBeGreaterThanOrEqual(Math.max(now + DELAY, behavior.until));
  });

  it('a pack without `wave` waves with its base idle (an imported pack never breaks)', () => {
    const run = drive(calm({}, ['idle_a', 'walk', 'turn', 'drag']), [[2_000, FIRST_RUN]], 2_000 + DELAY);
    const entry = run.log.find((e) => e.result.effects.some(isWelcome));
    expect(shows(entry?.result.effects ?? []).map((s) => s.anim)).toEqual(['idle_a']);
  });
});

describe('first-run welcome: pending until settled', () => {
  it('hidden at the event: nothing while hidden; shown again → the delay starts from then', () => {
    const script: Script = [
      [1_000, { type: 'visibility', shown: false }],
      [2_000, FIRST_RUN],
      [60_000, { type: 'visibility', shown: true }],
    ];
    const run = drive(calm(), script, LONG);
    const at = welcomedAt(run);
    expect(at).toHaveLength(1);
    expect(at[0]).toBeGreaterThanOrEqual(60_000 + DELAY);
  });

  it('hidden during the delay: it starts again once shown', () => {
    const script: Script = [
      [2_000, FIRST_RUN],
      [2_000 + DELAY / 2, { type: 'visibility', shown: false }],
      [40_000, { type: 'visibility', shown: true }],
    ];
    const at = welcomedAt(drive(calm(), script, LONG));
    expect(at).toHaveLength(1);
    expect(at[0]).toBeGreaterThanOrEqual(40_000 + DELAY);
  });

  it('asleep (user idle): nothing while asleep; a wake click → the delay starts from then', () => {
    const script: Script = [
      [1_000, { type: 'user-idle', idleMs: USER_IDLE_SLEEP_MS }],
      [2_000, FIRST_RUN],
      [100_000, input({ kind: 'click' })],
    ];
    const run = drive(calm(), script, LONG);
    expect(run.log.filter((e) => e.now < 100_000).some((e) => e.result.effects.some(isWelcome))).toBe(false);
    const at = welcomedAt(run);
    expect(at).toHaveLength(1);
    expect(at[0]).toBeGreaterThanOrEqual(100_000 + DELAY);
  });

  it('locked: nothing while away; unlocked → after the delay', () => {
    const script: Script = [
      [2_000, FIRST_RUN],
      [3_000, { type: 'power', state: 'lock' }],
      [50_000, { type: 'power', state: 'unlock' }],
    ];
    const at = welcomedAt(drive(calm(), script, LONG));
    expect(at).toHaveLength(1);
    expect(at[0]).toBeGreaterThanOrEqual(50_000 + DELAY);
  });

  it('dragged and flung: nothing while dragged or falling; the delay counts from the landing', () => {
    const script: Script = [
      [2_000, FIRST_RUN],
      [3_000, input({ kind: 'drag-start' })],
      [30_000, input({ kind: 'drag-end', x: 400, y: 300, vx: 0, vy: 0 })],
    ];
    const run = drive(calm(), script, LONG);
    const landed = run.log.find(
      (e) => e.now >= 30_000 && ['idle', 'activity', 'sit_edge'].includes(e.result.state.behavior.kind),
    );
    expect(landed).toBeDefined();
    const at = welcomedAt(run);
    expect(at).toEqual([(landed?.now ?? Number.NaN) + DELAY]);
    for (const entry of run.log.filter((e) => e.result.effects.some(isWelcome))) {
      expect(['drag', 'fall', 'land']).not.toContain(entry.result.state.behavior.kind);
    }
  });
});

describe('first-run welcome: dropped or once', () => {
  it('chat open at the event: dropped, never shown after the chat closes', () => {
    const script: Script = [
      [1_000, { type: 'chat', op: 'open', side: 'left' }],
      [2_000, FIRST_RUN],
      [5_000, { type: 'chat', op: 'close' }],
    ];
    expect(welcomedAt(drive(calm(), script, LONG))).toEqual([]);
  });

  it('chat opened while it waits: dropped', () => {
    const script: Script = [
      [2_000, FIRST_RUN],
      [2_000 + DELAY / 2, { type: 'chat', op: 'open', side: 'right' }],
      [2_000 + DELAY * 2, { type: 'chat', op: 'close' }],
    ];
    expect(welcomedAt(drive(calm(), script, LONG))).toEqual([]);
  });

  it('a second first-run event while waiting or after the welcome changes nothing: at most once', () => {
    const script: Script = [
      [2_000, FIRST_RUN],
      [2_500, FIRST_RUN],
      [2_000 + DELAY + 10_000, FIRST_RUN],
    ];
    expect(welcomedAt(drive(calm(), script, LONG))).toEqual([2_000 + DELAY]);
  });

  it('the clock stepped back during the delay: the count restarts at the new time, never held until it catches up', () => {
    const script: Script = [
      [100_000, FIRST_RUN],
      [50_000, { type: 'tick' }],
    ];
    expect(welcomedAt(drive(calm(), script, LONG))).toEqual([50_000 + DELAY]);
  });

  it('a first-run event is never rejected', () => {
    const result = step(calm(), FIRST_RUN, 2_000);
    expect(effectsOf(result.effects, 'Rejected')).toEqual([]);
    expect(result.wakeAt).toBe(2_000 + DELAY);
  });
});

describe('first-run welcome: main persists it from one effect', () => {
  const persisted = (run: Run): number[] =>
    run.log.filter((e) => effectsOf(e.result.effects, 'PersistWelcomed').length > 0).map((e) => e.now);

  it('told: `PersistWelcomed` comes once, in the same step as the notice', () => {
    const run = drive(calm(), [[2_000, FIRST_RUN]], LONG);
    expect(persisted(run)).toEqual([2_000 + DELAY]);
    expect(
      effectsOf(run.log.find((e) => e.now === 2_000 + DELAY)?.result.effects ?? [], 'PersistWelcomed'),
    ).toHaveLength(1);
  });

  it('dropped by an open chat: `PersistWelcomed` once, at the step that drops it, and no notice', () => {
    const script: Script = [
      [2_000, FIRST_RUN],
      [3_000, { type: 'chat', op: 'open', side: 'left' }],
      [9_000, { type: 'chat', op: 'close' }],
    ];
    const run = drive(calm(), script, LONG);
    expect(persisted(run)).toEqual([3_000]);
    expect(welcomedAt(run)).toEqual([]);
  });

  it('chat already open at the event: persisted at the event', () => {
    const script: Script = [
      [1_000, { type: 'chat', op: 'open', side: 'left' }],
      [2_000, FIRST_RUN],
    ];
    expect(persisted(drive(calm(), script, LONG))).toEqual([2_000]);
  });

  it('never asked (no first-run event): never persisted, chat or not', () => {
    const script: Script = [
      [1_000, { type: 'chat', op: 'open', side: 'left' }],
      [5_000, { type: 'chat', op: 'close' }],
    ];
    expect(persisted(drive(calm(), script, LONG))).toEqual([]);
  });
});

describe('determinism', () => {
  it('the same first-run script replays to a byte-identical log', () => {
    const script: Script = [
      [1_000, FIRST_RUN],
      [1_500, input({ kind: 'drag-start' })],
      [4_000, input({ kind: 'drag-end', x: 600, y: 200, vx: 300, vy: -100 })],
      [9_000, input({ kind: 'click' })],
      [30_000, { type: 'chat', op: 'open', side: 'left' }],
    ];
    const start = makeCoreState({}, { seed: 11, character: makeCharacter(ANIMS) });
    const a = drive(start, script, 120_000);
    const b = drive(start, script, 120_000);
    expect(JSON.stringify(a.log)).toBe(JSON.stringify(b.log));
    expect(welcomedAt(a)).toHaveLength(1);
  });
});
