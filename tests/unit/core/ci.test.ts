// CI tracker (ADR 019 §3, plan M4 Design → Core, M4-05): `ciStep(state, input, now)` turns the watcher's parsed
// `gh run list --limit 1` results and its context (a Claude Code event, away / back, CI on / off) into the next tracker
// state, at most one `ci` signal and the next poll delay. Red once per run id, green only after a red on the same
// branch, running on entering progress; the first look at a branch is a silent baseline; a branch change forgets the
// red. Cadence: active while a run is in progress or within `CI_ACTIVE_WINDOW_MS` of a Claude Code event, else idle;
// a failed poll backs off to idle; nothing while away or off. Replayed with explicit `now` through the public API.
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  CI_ACTIVE_WINDOW_MS,
  CI_POLL_ACTIVE_MS,
  CI_POLL_IDLE_MS,
  CI_RUN_CLOCK_SKEW_MS,
  CI_TOLD_REDS_MAX,
} from '../../../src/content/dev.ts';
import {
  CI_OFF,
  ciPresenceOf,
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

/** A run created long before any look (its age at the poll): a baseline keeps it silent. */
const OLD = 24 * 60 * CI_POLL_ACTIVE_MS;
const done = (id: number, conclusion: CiRunConclusion, branch = MAIN, ageMs = OLD): CiRunRow => ({
  id,
  branch,
  status: 'completed',
  conclusion,
  ageMs,
});
const going = (id: number, branch = MAIN): CiRunRow => ({
  id,
  branch,
  status: 'in_progress',
  conclusion: null,
  ageMs: OLD,
});
const run = (row: CiRunRow, branch = MAIN): CiInput => ({ kind: 'run', branch, row });
const none = (branch = MAIN): CiInput => ({ kind: 'none', branch });
const failed: CiInput = { kind: 'error', reason: 'failed' };
const away: CiInput = { kind: 'presence', presence: 'away' };
const asleep: CiInput = { kind: 'presence', presence: 'asleep' };
const back: CiInput = { kind: 'presence', presence: 'here' };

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
    ['a NaN age', { ...done(10, 'failure'), ageMs: Number.NaN }],
    ['a row from another branch', done(10, 'failure', 'other')],
    ['a completed run without a conclusion', { id: 10, branch: MAIN, status: 'completed', conclusion: null, ageMs: 0 }],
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
    const paused = ciStep(polled.state, away, T0 + 1_000);
    expect(paused.pollInMs).toBeNull();
    expect(ciStep(paused.state, { kind: 'agent' }, T0 + 2_000).pollInMs).toBeNull();
    expect(ciStep(paused.state, back, T0 + 10_000).pollInMs).toBe(CI_POLL_ACTIVE_MS - 10_000);
    expect(ciStep(paused.state, back, T0 + CI_POLL_IDLE_MS).pollInMs).toBe(0);
  });

  it('drops a poll result that lands while away, so the change is signalled after coming back', () => {
    const base = ciStep(ciStep(on(), none(), T0).state, run(going(10)), T0 + 1_000).state;
    const paused = ciStep(base, away, T0 + 2_000);
    const landed = ciStep(paused.state, run(done(10, 'failure')), T0 + 3_000);
    expect(landed.signal).toBeNull();
    expect(landed.pollInMs).toBeNull();
    const returned = ciStep(landed.state, back, T0 + 4_000);
    // The dropped poll still counts for the rate: the next one waits a full active period from it.
    expect(returned.pollInMs).toBe(CI_POLL_ACTIVE_MS - 1_000);
    expect(ciStep(returned.state, run(done(10, 'failure')), T0 + 3_000 + CI_POLL_ACTIVE_MS).signal).toEqual({
      source: 'ci',
      kind: 'red',
      runId: 10,
    });
  });

  it('a failed poll that lands while away is dropped too: the last good outcome and its cadence stay', () => {
    const polled = ciStep(on(), run(going(10)), T0);
    const paused = ciStep(polled.state, away, T0 + 1_000);
    const landed = ciStep(paused.state, failed, T0 + 2_000);
    // Not backed off: the in-progress run still polls actively, counted from the dropped poll.
    expect(ciStep(landed.state, back, T0 + 3_000).pollInMs).toBe(CI_POLL_ACTIVE_MS - 1_000);
  });

  it('a failed poll that lands while away before any poll counts as a good one: no back-off', () => {
    const agent = ciStep(on(), { kind: 'agent' }, T0);
    const paused = ciStep(agent.state, away, T0 + 500);
    const landed = ciStep(paused.state, failed, T0 + 1_000);
    // A recent Claude Code event keeps the active cadence; a back-off would make it idle.
    expect(ciStep(landed.state, back, T0 + 2_000).pollInMs).toBe(CI_POLL_ACTIVE_MS - 1_000);
  });

  it('a failed poll stays backed off across away and back', () => {
    const errored = ciStep(on(), failed, T0);
    const paused = ciStep(errored.state, away, T0 + 1_000);
    const landed = ciStep(paused.state, none(), T0 + 2_000);
    expect(ciStep(landed.state, back, T0 + 3_000).pollInMs).toBe(CI_POLL_IDLE_MS - 1_000);
  });

  it('off: no polling, every input but enable ignored', () => {
    const inputs: CiInput[] = [run(done(10, 'failure')), none(), failed, { kind: 'agent' }, back];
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
    expect(ciStep(polled.state, back, T0 + 1_000).state).toEqual(polled.state);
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

describe('ciStep asleep (D-59): the watcher keeps polling at the idle cadence, a red is told', () => {
  it('polls idle while asleep, even with a run in progress and a recent Claude Code event', () => {
    const polled = ciStep(on(), run(going(10)), T0);
    const agent = ciStep(polled.state, { kind: 'agent' }, T0 + 500);
    const sleeping = ciStep(agent.state, asleep, T0 + 1_000);
    expect(sleeping.pollInMs).toBe(CI_POLL_IDLE_MS - 1_000);
    expect(ciStep(sleeping.state, run(going(10)), T0 + CI_POLL_IDLE_MS).pollInMs).toBe(CI_POLL_IDLE_MS);
  });

  it('a red that lands while asleep is signalled (it wakes the character, `ci.red` wakes)', () => {
    const polled = ciStep(on(), run(going(10)), T0);
    const sleeping = ciStep(polled.state, asleep, T0 + 1_000);
    expect(ciStep(sleeping.state, run(done(10, 'failure')), T0 + CI_POLL_IDLE_MS).signal).toEqual({
      source: 'ci',
      kind: 'red',
      runId: 10,
    });
  });

  it('awake again: the cadence is the active one again, counted from the last poll', () => {
    const polled = ciStep(on(), run(going(10)), T0);
    const sleeping = ciStep(polled.state, asleep, T0 + 1_000);
    expect(ciStep(sleeping.state, back, T0 + 2_000).pollInMs).toBe(CI_POLL_ACTIVE_MS - 2_000);
  });

  it('locked while asleep: no poll; unlocked but still asleep: idle polling again', () => {
    const sleeping = ciStep(ciStep(on(), none(), T0).state, asleep, T0 + 1_000);
    const locked = ciStep(sleeping.state, away, T0 + 2_000);
    expect(locked.pollInMs).toBeNull();
    expect(ciStep(locked.state, asleep, T0 + 3_000).pollInMs).toBe(CI_POLL_IDLE_MS - 3_000);
  });
});

describe('ciStep new runs first seen settled (D-59): told when created after the last good look', () => {
  const FEAT = 'feat/x';
  /** Watching main (a good look at T0), then a poll on a new branch `at`, its run `ageMs` old by then. */
  const onNewBranch = (conclusion: CiRunConclusion, at: number, ageMs: number, state = on()): CiStep => {
    const watching = ciStep(state, run(done(10, 'success')), T0).state;
    return ciStep(watching, run(done(20, conclusion, FEAT, ageMs), FEAT), at);
  };

  it('a red on a branch created and pushed between two polls is told on the first look', () => {
    // The owner's M4-25 case: CI failed 8 s after the push, before the next poll.
    const at = T0 + CI_POLL_IDLE_MS;
    expect(onNewBranch('failure', at, CI_POLL_IDLE_MS - 10_000).signal).toEqual({
      source: 'ci',
      kind: 'red',
      runId: 20,
    });
  });

  it('a red created before the last look (an old branch checked out) stays a silent baseline', () => {
    const at = T0 + CI_POLL_IDLE_MS;
    expect(onNewBranch('failure', at, CI_POLL_IDLE_MS + CI_RUN_CLOCK_SKEW_MS + 1).signal).toBeNull();
  });

  it('tolerates clock skew: created up to `CI_RUN_CLOCK_SKEW_MS` before the last look is still new', () => {
    const at = T0 + CI_POLL_IDLE_MS;
    expect(onNewBranch('failure', at, CI_POLL_IDLE_MS + CI_RUN_CLOCK_SKEW_MS - 1).signal?.kind).toBe('red');
  });

  it('a green or neutral new run first seen settled says nothing (no red before it)', () => {
    const at = T0 + CI_POLL_IDLE_MS;
    expect(onNewBranch('success', at, 1_000).signal).toBeNull();
    expect(onNewBranch('cancelled', at, 1_000).signal).toBeNull();
  });

  it('at enable (launch, CI on, repo pick) an old red is not told; one created after the enable is', () => {
    const enabled = ciStep(CI_OFF, { kind: 'enable' }, T0).state;
    const first = T0 + 5_000;
    expect(ciStep(enabled, run(done(10, 'failure', MAIN, 5_000 + CI_RUN_CLOCK_SKEW_MS + 1)), first).signal).toBeNull();
    expect(ciStep(enabled, run(done(10, 'failure', MAIN, 4_000)), first).signal?.kind).toBe('red');
  });

  it('failed polls do not count as looks: a red created after the last good one is told', () => {
    const watching = ciStep(ciStep(CI_OFF, { kind: 'enable' }, T0).state, none(), T0).state;
    const errored = ciStep(watching, failed, T0 + CI_POLL_IDLE_MS).state;
    const at = T0 + 2 * CI_POLL_IDLE_MS;
    // Created between the good look and the failed poll.
    const row = done(20, 'failure', FEAT, CI_POLL_IDLE_MS + CI_POLL_IDLE_MS / 2);
    expect(ciStep(errored, run(row, FEAT), at).signal?.kind).toBe('red');
  });

  it('results dropped while away are not looks either', () => {
    const watching = ciStep(ciStep(CI_OFF, { kind: 'enable' }, T0).state, none(), T0).state;
    const locked = ciStep(watching, away, T0 + 1_000).state;
    const dropped = ciStep(locked, none(FEAT), T0 + 2_000).state;
    const unlocked = ciStep(dropped, back, T0 + 3_000).state;
    const at = T0 + CI_POLL_IDLE_MS;
    expect(ciStep(unlocked, run(done(20, 'failure', FEAT, at - T0 - 1_500), FEAT), at).signal?.kind).toBe('red');
  });

  it('a told red is not told again on its branch watched again even if the PC clock jumped back (it looks new)', () => {
    const at = T0 + CI_POLL_IDLE_MS;
    const told = onNewBranch('failure', at, 1_000);
    const onMain = ciStep(told.state, run(done(10, 'success')), at + CI_POLL_ACTIVE_MS);
    const again = ciStep(onMain.state, run(done(20, 'failure', FEAT, 0), FEAT), at + 2 * CI_POLL_ACTIVE_MS);
    expect(again.signal).toBeNull();
  });

  it('a told red is not told again when its branch is watched again, however soon', () => {
    const at = T0 + CI_POLL_IDLE_MS;
    const told = onNewBranch('failure', at, 1_000);
    expect(told.signal?.kind).toBe('red');
    const onMain = ciStep(told.state, run(done(10, 'success')), at + CI_POLL_ACTIVE_MS);
    // Same run back on feat/x: its age grew with the clock.
    const again = ciStep(
      onMain.state,
      run(done(20, 'failure', FEAT, 1_000 + 2 * CI_POLL_ACTIVE_MS), FEAT),
      at + 2 * CI_POLL_ACTIVE_MS,
    );
    expect(again.signal).toBeNull();
    const later = ciStep(again.state, run(done(10, 'success')), at + CI_POLL_IDLE_MS);
    expect(
      ciStep(later.state, run(done(20, 'failure', FEAT, 1_000 + 2 * CI_POLL_IDLE_MS), FEAT), at + 2 * CI_POLL_IDLE_MS)
        .signal,
    ).toBeNull();
  });

  // Quick switches (a restart or repo pick polls at once) keep a told red inside the skew window, so it looks new.
  const QUICK = CI_RUN_CLOCK_SKEW_MS / 4;
  const switchBack = (branches: readonly string[]): CiStep[] => {
    const enabled = ciStep(CI_OFF, { kind: 'enable' }, T0).state;
    const inputs: CiInput[] = [
      run(done(20, 'failure', FEAT, 0), FEAT),
      ...branches.map((b, i) => run(done(30 + i, 'failure', b, 0), b)),
      run(done(20, 'failure', FEAT, (branches.length + 1) * QUICK), FEAT),
    ];
    return replay(inputs, enabled, T0, QUICK);
  };

  it('A → B with its own red → A within the skew: A’s told red is not told again', () => {
    const steps = switchBack(['feat/b']);
    expect(signals(steps)).toEqual(['red:20', 'red:30']);
  });

  it('A → B → C, each with a red, → A within the skew: A’s told red is not told again', () => {
    const steps = switchBack(['feat/b', 'feat/c']);
    expect(signals(steps)).toEqual(['red:20', 'red:30', 'red:31']);
  });

  it('a baseline red on B does not push A’s told red out of memory', () => {
    const enabled = ciStep(CI_OFF, { kind: 'enable' }, T0).state;
    const steps = replay(
      [
        run(done(20, 'failure', FEAT, 0), FEAT),
        run(done(30, 'failure', 'feat/b'), 'feat/b'),
        run(done(20, 'failure', FEAT, 2 * QUICK), FEAT),
      ],
      enabled,
      T0,
      QUICK,
    );
    expect(signals(steps)).toEqual(['red:20']);
  });

  it(`remembers the last ${String(CI_TOLD_REDS_MAX)} reds across branches; older ones may be told again`, () => {
    const enabled = ciStep(CI_OFF, { kind: 'enable' }, T0).state;
    const reds = Array.from({ length: CI_TOLD_REDS_MAX }, (_, i) =>
      run(done(100 + i, 'failure', `b${String(i)}`, 0), `b${String(i)}`),
    );
    const steps = replay(
      [
        ...reds,
        run(done(100, 'failure', 'b0', 0), 'b0'),
        run(done(999, 'failure', 'z', 0), 'z'),
        run(done(100, 'failure', 'b0', 0), 'b0'),
      ],
      enabled,
      T0,
      QUICK,
    );
    // Still in memory → silent; one more red evicts the oldest → told again.
    expect(signals(steps).slice(CI_TOLD_REDS_MAX)).toEqual(['red:999', 'red:100']);
  });

  // Known limit (D-59): the old-red guard trusts the PC clock to agree with GitHub within `CI_RUN_CLOCK_SKEW_MS`.
  it('limit: with the PC clock 10 min behind GitHub, a red created up to 10 min before launch is told as new', () => {
    const BEHIND = 10 * 60_000;
    const enabled = ciStep(CI_OFF, { kind: 'enable' }, T0).state;
    // Created 5 min before launch on GitHub's clock: its age on the PC's clock is negative.
    const recent = done(10, 'failure', MAIN, 5 * 60_000 - BEHIND);
    expect(ciStep(enabled, run(recent), T0).signal?.kind).toBe('red');
    // Created more than the lag (plus the skew) before launch: still a silent baseline.
    const older = done(10, 'failure', MAIN, 11 * 60_000 + CI_RUN_CLOCK_SKEW_MS - BEHIND);
    expect(ciStep(enabled, run(older), T0).signal).toBeNull();
  });
});

describe('ciPresenceOf: what the watcher feeds the tracker (D-59)', () => {
  const idleNow = makeCoreState();
  it('is here for a present user with the character awake, and while only hidden', () => {
    expect(ciPresenceOf(idleNow)).toBe('here');
    expect(ciPresenceOf({ ...idleNow, behavior: { kind: 'hidden', since: 0, until: null } })).toBe('here');
  });
  it('is asleep while the character sleeps', () => {
    expect(ciPresenceOf({ ...idleNow, behavior: { kind: 'sleep', since: 0, until: null } })).toBe('asleep');
  });
  it('is away while locked or suspended, asleep or not', () => {
    expect(ciPresenceOf({ ...idleNow, presence: { ...idleNow.presence, away: 'lock' } })).toBe('away');
    expect(ciPresenceOf({ ...idleNow, presence: { ...idleNow.presence, away: 'suspend' } })).toBe('away');
    const sleeping = { ...idleNow, behavior: { kind: 'sleep', since: 0, until: null } } as const;
    expect(ciPresenceOf({ ...sleeping, presence: { ...idleNow.presence, away: 'lock' } })).toBe('away');
  });
});
