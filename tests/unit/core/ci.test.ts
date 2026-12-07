// CI tracker (ADR 019 §3, plan M4 Design → Core, M4-05): `ciStep(state, input, now)` turns the watcher's parsed
// `gh run list --limit 1` results and its context (a Claude Code event, away / back, CI on / off) into the next tracker
// state, at most one `ci` signal and the next poll delay. Red once per run id, green only after a red on the same
// branch, running on entering progress; the first look at a branch is a silent baseline; a branch change forgets the
// red. Cadence: active while a run is in progress or within `CI_ACTIVE_WINDOW_MS` of a Claude Code event, else idle;
// a failed poll backs off to idle; nothing while away or off. Replayed with explicit `now` through the public API.
import { describe, expect, expectTypeOf, it } from 'vitest';
import { CI_ACTIVE_WINDOW_MS, CI_POLL_ACTIVE_MS, CI_POLL_IDLE_MS } from '../../../src/content/dev.ts';
import {
  CI_OFF,
  ciAwayOf,
  ciStep,
  type CiInput,
  type CiRunConclusion,
  type CiRunRow,
  type CiState,
  type CiStep,
  type WatchedRunId,
} from '../../../src/core/dev/ci.ts';
import type { DevSignal, RunId } from '../../../src/core/dev/signals.ts';
import { makeCoreState } from '../../fixtures/core-state.ts';

const MAIN = 'main';
const T0 = 1_000_000;

const done = (id: number, conclusion: CiRunConclusion, branch = MAIN): CiRunRow => ({
  id,
  branch,
  status: 'completed',
  conclusion,
});
const going = (id: number, branch = MAIN): CiRunRow => ({ id, branch, status: 'in_progress', conclusion: null });
const run = (row: CiRunRow, branch = MAIN): CiInput => ({ kind: 'run', branch, row });
const none = (branch = MAIN): CiInput => ({ kind: 'none', branch });
const failed: CiInput = { kind: 'error', reason: 'failed' };

/** Steps `inputs` from `state`, each `gap` ms after the previous one; returns every step's result. */
function replay(inputs: readonly CiInput[], state: CiState = on(), from = T0, gap = CI_POLL_ACTIVE_MS): CiStep[] {
  const out: CiStep[] = [];
  let current = state;
  inputs.forEach((input, i) => {
    const result = ciStep(current, input, from + i * gap);
    out.push(result);
    current = result.state;
  });
  return out;
}
const on = (): CiState => ciStep(CI_OFF, { kind: 'enable' }, 0).state;
const last = (steps: readonly CiStep[]): CiStep => {
  const result = steps.at(-1);
  if (result === undefined) throw new Error('empty replay');
  return result;
};
/** The signals of a replay as `kind:runId`, nulls dropped. */
const signals = (steps: readonly CiStep[]): string[] =>
  steps.flatMap((s) => (s.signal === null ? [] : [`${s.signal.kind}:${String(s.signal.runId)}`]));

describe('ciStep signals', () => {
  it('stays silent on the first look at a settled run (baseline), then reacts to the next one', () => {
    const steps = replay([run(done(10, 'failure')), run(done(11, 'failure'))]);
    expect(signals(steps)).toEqual(['red:11']);
  });

  it('signals running on the first look at a run in progress and on each run that enters progress', () => {
    const steps = replay([run(going(10)), run(going(10)), run(done(10, 'success')), run(going(11))]);
    expect(signals(steps)).toEqual(['running:10', 'running:11']);
  });

  it('signals red once per run id, however often the red run is polled', () => {
    const steps = replay([run(going(10)), run(done(10, 'failure')), run(done(10, 'failure')), none()]);
    expect(signals(steps)).toEqual(['running:10', 'red:10']);
  });

  it('counts failure, timed_out and startup_failure as red; cancelled and skipped as neither', () => {
    for (const conclusion of ['failure', 'timed_out', 'startup_failure'] as const) {
      expect(signals(replay([none(), run(done(10, conclusion))]))).toEqual(['red:10']);
    }
    for (const conclusion of ['cancelled', 'skipped', 'neutral', 'stale', 'action_required'] as const) {
      expect(signals(replay([none(), run(done(10, 'failure')), run(done(11, conclusion))]))).toEqual(['red:10']);
    }
  });

  it('a neutral run between keeps the red: the next green still clears it', () => {
    const steps = replay([none(), run(done(10, 'failure')), run(done(11, 'cancelled')), run(done(12, 'success'))]);
    expect(signals(steps)).toEqual(['red:10', 'green:12']);
  });

  it('signals green only after a red, once', () => {
    const steps = replay([
      none(),
      run(done(9, 'success')),
      run(done(10, 'failure')),
      run(done(11, 'success')),
      run(done(12, 'success')),
    ]);
    expect(signals(steps)).toEqual(['red:10', 'green:11']);
  });

  it('a red seen at the baseline is remembered: its green fires', () => {
    expect(signals(replay([run(done(10, 'failure')), run(done(11, 'success'))]))).toEqual(['green:11']);
  });

  it('a re-run of a red run: running again, green when it passes, no second red when it fails again', () => {
    const passes = replay([none(), run(done(10, 'failure')), run(going(10)), run(done(10, 'success'))]);
    expect(signals(passes)).toEqual(['red:10', 'running:10', 'green:10']);
    const failsAgain = replay([none(), run(done(10, 'failure')), run(going(10)), run(done(10, 'failure'))]);
    expect(signals(failsAgain)).toEqual(['red:10', 'running:10']);
    const afterGreen = replay([
      none(),
      run(done(10, 'failure')),
      run(done(10, 'success')),
      run(going(10)),
      run(done(10, 'failure')),
    ]);
    expect(signals(afterGreen)).toEqual(['red:10', 'green:10', 'running:10']);
  });

  it('ignores an older run than the one already seen (a newer run deleted)', () => {
    const steps = replay([none(), run(done(11, 'success')), run(done(10, 'failure'))]);
    expect(signals(steps)).toEqual([]);
  });

  it('a branch change forgets the red: green on the new branch needs a red there', () => {
    const steps = replay([
      none(),
      run(done(10, 'failure')),
      run(done(20, 'success', 'feat/x'), 'feat/x'),
      run(done(21, 'failure', 'feat/x'), 'feat/x'),
      run(done(22, 'success', 'feat/x'), 'feat/x'),
    ]);
    expect(signals(steps)).toEqual(['red:10', 'red:21', 'green:22']);
  });

  it('a branch is a fresh baseline each time it is watched again: its old red is not told again, its green is', () => {
    const steps = replay([
      none(),
      run(done(10, 'failure')),
      run(done(20, 'failure', 'feat/x'), 'feat/x'),
      run(done(10, 'failure')),
      run(done(11, 'success')),
    ]);
    expect(signals(steps)).toEqual(['red:10', 'green:11']);
  });

  it('carries the run id on the dev signal (real ids are above int32)', () => {
    const result = last(replay([none(), run(done(47_000_000_123, 'failure'))]));
    expect(result.signal).toEqual({ source: 'ci', kind: 'red', runId: 47_000_000_123 });
  });
});

describe('ciStep invalid rows', () => {
  it.each([
    ['a zero id', { ...done(10, 'failure'), id: 0 }],
    ['a fractional id', { ...done(10, 'failure'), id: 1.5 }],
    ['an unsafe id', { ...done(10, 'failure'), id: Number.MAX_SAFE_INTEGER + 1 }],
    ['a NaN id', { ...done(10, 'failure'), id: Number.NaN }],
    ['a row from another branch', done(10, 'failure', 'other')],
    ['a completed run without a conclusion', { id: 10, branch: MAIN, status: 'completed', conclusion: null }],
  ] satisfies [string, CiRunRow][])('treats %s as a failed poll: no signal, memory kept, idle cadence', (_, row) => {
    const before = replay([none(), run(done(9, 'failure'))]);
    const base = last(before).state;
    const result = ciStep(base, run(row), T0 + 10 * CI_POLL_ACTIVE_MS);
    expect(result.signal).toBeNull();
    expect(result.pollInMs).toBe(CI_POLL_IDLE_MS);
    // The red of run 9 is still held: its green fires.
    expect(ciStep(result.state, run(done(11, 'success')), T0 + 20 * CI_POLL_ACTIVE_MS).signal?.kind).toBe('green');
  });

  it('an invalid row for another branch does not switch the branch: the old one keeps its red, no new baseline', () => {
    const base = last(replay([none(), run(done(9, 'failure'))])).state;
    const result = ciStep(
      base,
      run({ ...done(20, 'failure', 'feat/x'), id: 0 }, 'feat/x'),
      T0 + 10 * CI_POLL_ACTIVE_MS,
    );
    expect(result.signal).toBeNull();
    expect(result.state.kind === 'on' ? result.state.branch?.name : null).toBe(MAIN);
    expect(ciStep(result.state, run(done(11, 'success')), T0 + 20 * CI_POLL_ACTIVE_MS).signal?.kind).toBe('green');
  });
});

describe('ciStep cadence', () => {
  it('polls at once when switched on', () => {
    expect(ciStep(CI_OFF, { kind: 'enable' }, T0).pollInMs).toBe(0);
  });

  it('polls on the active cadence while a run is in progress, idle once it settles', () => {
    const [running, settled] = replay([run(going(10)), run(done(10, 'success'))]);
    expect(running?.pollInMs).toBe(CI_POLL_ACTIVE_MS);
    expect(settled?.pollInMs).toBe(CI_POLL_IDLE_MS);
  });

  it('polls idle with no run on the branch', () => {
    expect(last(replay([none()])).pollInMs).toBe(CI_POLL_IDLE_MS);
  });

  it('a Claude Code event keeps the active cadence for `CI_ACTIVE_WINDOW_MS`, counted from the last poll', () => {
    const polled = ciStep(on(), none(), T0);
    const agent = ciStep(polled.state, { kind: 'agent' }, T0 + 1_000);
    // Re-planned from the last poll: due sooner.
    expect(agent.pollInMs).toBe(CI_POLL_ACTIVE_MS - 1_000);
    const inside = ciStep(agent.state, none(), T0 + 1_000 + CI_ACTIVE_WINDOW_MS - 1);
    expect(inside.pollInMs).toBe(CI_POLL_ACTIVE_MS);
    const outside = ciStep(inside.state, none(), T0 + 1_000 + CI_ACTIVE_WINDOW_MS);
    expect(outside.pollInMs).toBe(CI_POLL_IDLE_MS);
  });

  it('an overdue poll after a Claude Code event is due now, never negative', () => {
    const polled = ciStep(on(), none(), T0);
    expect(ciStep(polled.state, { kind: 'agent' }, T0 + CI_POLL_IDLE_MS - 1).pollInMs).toBe(0);
  });
});

describe('ciStep errors', () => {
  it('a failed poll keeps the memory, sends no signal and backs off to idle even while active', () => {
    const [, , error, green] = replay([run(going(10)), run(done(10, 'failure')), failed, run(done(11, 'success'))]);
    expect(error?.signal).toBeNull();
    expect(error?.pollInMs).toBe(CI_POLL_IDLE_MS);
    expect(green?.signal?.kind).toBe('green');
  });

  it('after a failed poll a Claude Code event does not speed it up; the next good poll does', () => {
    const errored = ciStep(on(), failed, T0);
    expect(ciStep(errored.state, { kind: 'agent' }, T0 + 1_000).pollInMs).toBe(CI_POLL_IDLE_MS - 1_000);
    const agent = ciStep(errored.state, { kind: 'agent' }, T0 + 1_000);
    expect(ciStep(agent.state, none(), T0 + 2_000).pollInMs).toBe(CI_POLL_ACTIVE_MS);
  });

  it.each(['not-authed', 'not-found', 'rate-limited', 'failed', 'timeout', 'invalid'] as const)(
    'backs off on %s',
    (reason) => {
      expect(ciStep(on(), { kind: 'error', reason }, T0).pollInMs).toBe(CI_POLL_IDLE_MS);
    },
  );
});

describe('ciStep away and off', () => {
  it('does not poll while away; back, it polls when the cadence is due (at once if overdue)', () => {
    const polled = ciStep(on(), run(going(10)), T0);
    const away = ciStep(polled.state, { kind: 'away' }, T0 + 1_000);
    expect(away.pollInMs).toBeNull();
    expect(ciStep(away.state, { kind: 'agent' }, T0 + 2_000).pollInMs).toBeNull();
    expect(ciStep(away.state, { kind: 'back' }, T0 + 10_000).pollInMs).toBe(CI_POLL_ACTIVE_MS - 10_000);
    expect(ciStep(away.state, { kind: 'back' }, T0 + CI_POLL_IDLE_MS).pollInMs).toBe(0);
  });

  it('drops a poll result that lands while away, so the change is signalled after coming back', () => {
    const base = ciStep(ciStep(on(), none(), T0).state, run(going(10)), T0 + 1_000).state;
    const away = ciStep(base, { kind: 'away' }, T0 + 2_000);
    const landed = ciStep(away.state, run(done(10, 'failure')), T0 + 3_000);
    expect(landed.signal).toBeNull();
    expect(landed.pollInMs).toBeNull();
    const back = ciStep(landed.state, { kind: 'back' }, T0 + 4_000);
    // The dropped poll still counts for the rate: the next one waits a full active period from it.
    expect(back.pollInMs).toBe(CI_POLL_ACTIVE_MS - 1_000);
    expect(ciStep(back.state, run(done(10, 'failure')), T0 + 3_000 + CI_POLL_ACTIVE_MS).signal).toEqual({
      source: 'ci',
      kind: 'red',
      runId: 10,
    });
  });

  it('a failed poll that lands while away is dropped too: the last good outcome and its cadence stay', () => {
    const polled = ciStep(on(), run(going(10)), T0);
    const away = ciStep(polled.state, { kind: 'away' }, T0 + 1_000);
    const landed = ciStep(away.state, failed, T0 + 2_000);
    // Not backed off: the in-progress run still polls actively, counted from the dropped poll.
    expect(ciStep(landed.state, { kind: 'back' }, T0 + 3_000).pollInMs).toBe(CI_POLL_ACTIVE_MS - 1_000);
  });

  it('a failed poll that lands while away before any poll counts as a good one: no back-off', () => {
    const agent = ciStep(on(), { kind: 'agent' }, T0);
    const away = ciStep(agent.state, { kind: 'away' }, T0 + 500);
    const landed = ciStep(away.state, failed, T0 + 1_000);
    // A recent Claude Code event keeps the active cadence; a back-off would make it idle.
    expect(ciStep(landed.state, { kind: 'back' }, T0 + 2_000).pollInMs).toBe(CI_POLL_ACTIVE_MS - 1_000);
  });

  it('a failed poll stays backed off across away and back', () => {
    const errored = ciStep(on(), failed, T0);
    const away = ciStep(errored.state, { kind: 'away' }, T0 + 1_000);
    const landed = ciStep(away.state, none(), T0 + 2_000);
    expect(ciStep(landed.state, { kind: 'back' }, T0 + 3_000).pollInMs).toBe(CI_POLL_IDLE_MS - 1_000);
  });

  it('off: no polling, every input but enable ignored', () => {
    const inputs: CiInput[] = [run(done(10, 'failure')), none(), failed, { kind: 'agent' }, { kind: 'back' }];
    for (const input of inputs) {
      expect(ciStep(CI_OFF, input, T0)).toEqual({ state: CI_OFF, signal: null, pollInMs: null });
    }
  });

  it('disable forgets everything: enabled again, the first look is a baseline', () => {
    const red = last(replay([none(), run(done(10, 'failure'))])).state;
    const off = ciStep(red, { kind: 'disable' }, T0);
    expect(off).toEqual({ state: CI_OFF, signal: null, pollInMs: null });
    const again = ciStep(off.state, { kind: 'enable' }, T0);
    expect(signals(replay([run(done(11, 'failure'))], again.state))).toEqual([]);
  });

  it('enable while on and back while here change nothing', () => {
    const polled = ciStep(on(), run(going(10)), T0);
    const enable = ciStep(polled.state, { kind: 'enable' }, T0 + 1_000);
    expect(enable.state).toEqual(polled.state);
    expect(enable.pollInMs).toBe(CI_POLL_ACTIVE_MS - 1_000);
    expect(ciStep(polled.state, { kind: 'back' }, T0 + 1_000).state).toEqual(polled.state);
  });
});

describe('WatchedRunId', () => {
  it('is a branded number: a plain number is not one, and the dev signal run id is one', () => {
    expectTypeOf<number>().not.toExtend<WatchedRunId>();
    expectTypeOf<WatchedRunId>().toExtend<number>();
    expectTypeOf<RunId>().toEqualTypeOf<WatchedRunId>();
    expectTypeOf<Extract<DevSignal, { source: 'ci' }>['runId']>().toEqualTypeOf<WatchedRunId>();
  });
});

describe('ciAwayOf: the watcher pauses while the character sleeps or the user is away (M4-14)', () => {
  const idleNow = makeCoreState();
  it('is false for a present user with the character awake', () => {
    expect(ciAwayOf(idleNow)).toBe(false);
  });
  it('is true while asleep, locked or suspended', () => {
    expect(ciAwayOf({ ...idleNow, behavior: { kind: 'sleep', since: 0, until: null } })).toBe(true);
    expect(ciAwayOf({ ...idleNow, presence: { ...idleNow.presence, away: 'lock' } })).toBe(true);
    expect(ciAwayOf({ ...idleNow, presence: { ...idleNow.presence, away: 'suspend' } })).toBe(true);
  });
  it('is false while only hidden (the core drops the reaction; the watcher keeps its memory current)', () => {
    expect(ciAwayOf({ ...idleNow, behavior: { kind: 'hidden', since: 0, until: null } })).toBe(false);
  });
});
