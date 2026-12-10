// CI tracker (ADR 019 §3, plan M4 Design → Core, M4-05). Main's watcher (M4-14) polls `gh run list --branch=<b>
// --limit 1`, parses the row with zod and feeds it here together with its context; `ciStep` returns the next state, at
// most one `ci` signal for the engine's `dev` event and when to poll next. Pure: time is `now`, main owns the timer.
// - Signals: `running` when a run enters progress (a re-run too), `red` once per run id, `green` only after a red on
//   the same branch. The only source of `ci` signals: the engine does not re-gate green (its `CiMemory` never saw a
//   baseline red) and keeps red once per run as a backstop. The first poll on a branch is a baseline: a settled run
//   there is remembered, not told (no old red announced on every launch or branch switch), unless it was created after
//   the last good look (on any branch; the enable time before the first), give or take `CI_RUN_CLOCK_SKEW_MS` (D-59:
//   a branch created, pushed and failed between two polls); a run in progress is told. Known limit (D-59): the guard
//   trusts the PC clock to agree with GitHub within the skew; a PC clock behind GitHub makes reds created up to that
//   lag before the enable look new, so they are told at launch, enable or repo pick. A branch change forgets the red
//   (memory is per branch), but the last `CI_TOLD_REDS_MAX` red run ids (told or baseline, any branch) are kept, so
//   switching between branches never re-tells one. A row older than the one seen is stale (a newer run was deleted)
//   and ignored.
// - Cadence: `CI_POLL_ACTIVE_MS` while the seen run is in progress or a Claude Code event came within
//   `CI_ACTIVE_WINDOW_MS`, else `CI_POLL_IDLE_MS`; always counted from the last poll, so polls stay ≥ the active
//   period apart. A failed or invalid poll keeps the memory and backs off to idle until a good poll. Asleep: always
//   `CI_POLL_IDLE_MS`, results kept (a red wakes the character, D-59). Away (locked, suspended) or off: no poll; a
//   result that lands while away is dropped (it still counts for the rate, not as a look).
// - `WatchedRunId` is minted only here, from a row whose id is a positive safe integer (real ids ≈ 4.7e10, above
//   int32). It is the only run id `gh run view` accepts (ADR 019 §2); no tool argument or IPC field carries one.
import {
  CI_ACTIVE_WINDOW_MS,
  CI_POLL_ACTIVE_MS,
  CI_POLL_IDLE_MS,
  CI_RUN_CLOCK_SKEW_MS,
  CI_TOLD_REDS_MAX,
} from '../../content/dev.ts';
import type { CoreState } from '../types.ts';
import type { DevSignal } from './signals.ts';

declare const watched: unique symbol;
/** A GitHub Actions run id the tracker read from a parsed `run list` row (positive safe integer). */
export type WatchedRunId = number & { readonly [watched]: true };

/** `gh run list --json status` values. */
export const CI_RUN_STATUSES = ['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending'] as const;
export type CiRunStatus = (typeof CI_RUN_STATUSES)[number];

/** `gh run list --json conclusion` values (gh's empty string → null in main). */
export const CI_RUN_CONCLUSIONS = [
  'success',
  'failure',
  'neutral',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
] as const;
export type CiRunConclusion = (typeof CI_RUN_CONCLUSIONS)[number];

/** Exec / parse failure classes (ADR 019 §2 + timeout, and a reply that failed the zod parse). */
export type CiErrorReason = 'not-authed' | 'not-found' | 'rate-limited' | 'failed' | 'timeout' | 'invalid';

/** The fields of a parsed `run list` row the tracker uses (main keeps workflow name and url). */
export interface CiRunRow {
  readonly id: number;
  readonly branch: string;
  readonly status: CiRunStatus;
  readonly conclusion: CiRunConclusion | null;
  /**
   * How long before the poll the run was created (main: its wall clock minus gh's `createdAt`; on the tracker's clock
   * the run was created at `now - ageMs`). Only compared, never trusted further; negative when the clocks disagree.
   */
  readonly ageMs: number;
}

/** The user as the watcher sees them: asleep keeps polling (idle cadence), away (locked / suspended) pauses it. */
export type CiPresence = 'here' | 'asleep' | 'away';

/** What the watcher tells the tracker: a poll result for `branch`, or a change in its context. */
export type CiInput =
  | { readonly kind: 'run'; readonly branch: string; readonly row: CiRunRow }
  | { readonly kind: 'none'; readonly branch: string }
  | { readonly kind: 'error'; readonly reason: CiErrorReason }
  | { readonly kind: 'agent' }
  | { readonly kind: 'presence'; readonly presence: CiPresence }
  | { readonly kind: 'enable' }
  | { readonly kind: 'disable' };

type Verdict = 'red' | 'green' | 'neutral';

const VERDICT: Readonly<Record<CiRunConclusion, Verdict>> = {
  success: 'green',
  failure: 'red',
  timed_out: 'red',
  startup_failure: 'red',
  neutral: 'neutral',
  cancelled: 'neutral',
  skipped: 'neutral',
  action_required: 'neutral',
  stale: 'neutral',
};

/** The latest run seen on the branch. */
type SeenRun =
  | { readonly id: WatchedRunId; readonly phase: 'in-progress' }
  | { readonly id: WatchedRunId; readonly phase: 'settled'; readonly verdict: Verdict };

/** Red memory on one branch: a red outstanding (its green is told), or quiet. */
export type CiRedMemory = { readonly kind: 'quiet' } | { readonly kind: 'red'; readonly runId: WatchedRunId };

export interface CiBranch {
  readonly name: string;
  /** null until the first run on the branch is seen (that look is the baseline). */
  readonly seen: SeenRun | null;
  readonly red: CiRedMemory;
}

export interface CiLastPoll {
  readonly at: number;
  readonly outcome: 'ok' | 'error';
}

export type CiState =
  | { readonly kind: 'off' }
  | {
      readonly kind: 'on';
      readonly presence: CiPresence;
      readonly lastPoll: CiLastPoll | null;
      /** The last good look (a valid row or none, not dropped), or the enable time before the first. */
      readonly lookedAt: number;
      readonly lastAgentAt: number | null;
      readonly branch: CiBranch | null;
      /** Red run ids already told or seen at a baseline, on any branch; oldest first, ≤ `CI_TOLD_REDS_MAX`. */
      readonly reds: readonly WatchedRunId[];
    };

export type CiSignal = Extract<DevSignal, { source: 'ci' }>;

export interface CiStep {
  readonly state: CiState;
  readonly signal: CiSignal | null;
  /** ms until the next poll; null = do not poll (off or away). */
  readonly pollInMs: number | null;
}

export const CI_OFF: CiState = { kind: 'off' };

type OnState = Extract<CiState, { kind: 'on' }>;

const onFresh = (now: number): OnState => ({
  kind: 'on',
  presence: 'here',
  lastPoll: null,
  lookedAt: now,
  lastAgentAt: null,
  branch: null,
  reds: [],
});

function cadenceOf(state: OnState, now: number): number {
  if (state.lastPoll?.outcome === 'error' || state.presence === 'asleep') return CI_POLL_IDLE_MS;
  const running = state.branch?.seen?.phase === 'in-progress';
  const agentRecent = state.lastAgentAt !== null && now - state.lastAgentAt < CI_ACTIVE_WINDOW_MS;
  return running || agentRecent ? CI_POLL_ACTIVE_MS : CI_POLL_IDLE_MS;
}

function settle(state: CiState, now: number, signal: CiSignal | null = null): CiStep {
  if (state.kind === 'off' || state.presence === 'away') return { state, signal, pollInMs: null };
  if (state.lastPoll === null) return { state, signal, pollInMs: 0 };
  return { state, signal, pollInMs: Math.max(0, state.lastPoll.at + cadenceOf(state, now) - now) };
}

/** The row's id as a `WatchedRunId`, or null when it is not a positive safe integer. */
function mint(id: number): WatchedRunId | null {
  // The only place a run id becomes a `WatchedRunId`: checked right here (ADR 019 §2).
  return Number.isSafeInteger(id) && id >= 1 ? (id as WatchedRunId) : null;
}

/** A valid row as the run it shows; null when invalid (bad id, other branch, completed without a conclusion). */
function seenOf(row: CiRunRow, branch: string): SeenRun | null {
  // The age is only compared; a NaN one would compare false either way, so it is refused here instead.
  if (Number.isNaN(row.ageMs)) return null;
  const id = mint(row.id);
  if (id === null || row.branch !== branch) return null;
  if (row.status !== 'completed') return { id, phase: 'in-progress' };
  return row.conclusion === null ? null : { id, phase: 'settled', verdict: VERDICT[row.conclusion] };
}

/** `reds` with `id` added (once; the oldest dropped past `CI_TOLD_REDS_MAX`). */
const remember = (reds: readonly WatchedRunId[], id: WatchedRunId): readonly WatchedRunId[] =>
  reds.includes(id) ? reds : [...reds, id].slice(-CI_TOLD_REDS_MAX);

/**
 * The red memory after `run` and the signal it earns. `baseline` = the first poll on the branch with a settled run
 * created before the last good look: remembered, not told (a run in progress is live, so it is). `reds` = red ids
 * already told or remembered.
 */
function observe(
  branch: CiBranch,
  run: SeenRun,
  baseline: boolean,
  reds: readonly WatchedRunId[],
): { readonly red: CiRedMemory; readonly signal: CiSignal | null } {
  const { seen, red } = branch;
  switch (run.phase === 'in-progress' ? run.phase : run.verdict) {
    case 'in-progress': {
      const entered = seen?.id !== run.id || seen.phase !== 'in-progress';
      return { red, signal: entered ? { source: 'ci', kind: 'running', runId: run.id } : null };
    }
    case 'red': {
      const told = baseline || reds.includes(run.id);
      return {
        red: { kind: 'red', runId: run.id },
        signal: told ? null : { source: 'ci', kind: 'red', runId: run.id },
      };
    }
    case 'green':
      return red.kind === 'red'
        ? { red: { kind: 'quiet' }, signal: { source: 'ci', kind: 'green', runId: run.id } }
        : { red, signal: null };
    case 'neutral':
      return { red, signal: null };
  }
}

function polled(state: OnState, input: Extract<CiInput, { kind: 'run' | 'none' | 'error' }>, now: number): CiStep {
  // A result that lands while away is dropped; it still counts for the rate.
  if (state.presence === 'away') {
    return settle({ ...state, lastPoll: { at: now, outcome: state.lastPoll?.outcome ?? 'ok' } }, now);
  }
  const failed = (): CiStep => settle({ ...state, lastPoll: { at: now, outcome: 'error' } }, now);
  const ok = (branch: CiBranch, signal: CiSignal | null = null, reds = state.reds): CiStep =>
    settle({ ...state, lastPoll: { at: now, outcome: 'ok' }, lookedAt: now, branch, reds }, now, signal);
  if (input.kind === 'error') return failed();
  const switched = state.branch?.name !== input.branch;
  // A new branch starts quiet; the told reds stay with the tracker (run ids are unique across branches).
  const branch: CiBranch =
    state.branch !== null && !switched ? state.branch : { name: input.branch, seen: null, red: { kind: 'quiet' } };
  if (input.kind === 'none') return ok(branch);
  const run = seenOf(input.row, input.branch);
  if (run === null) return failed();
  if (branch.seen !== null && run.id < branch.seen.id) return ok(branch);
  const createdAt = now - input.row.ageMs;
  const baseline = switched && createdAt < state.lookedAt - CI_RUN_CLOCK_SKEW_MS;
  const { red, signal } = observe(branch, run, baseline, state.reds);
  const reds = red.kind === 'red' ? remember(state.reds, red.runId) : state.reds;
  return ok({ ...branch, seen: run, red }, signal, reds);
}

/** One tracker step: the next state, at most one `ci` signal, and when to poll next. */
export function ciStep(state: CiState, input: CiInput, now: number): CiStep {
  if (state.kind === 'off') return settle(input.kind === 'enable' ? onFresh(now) : state, now);
  switch (input.kind) {
    case 'run':
    case 'none':
    case 'error':
      return polled(state, input, now);
    case 'agent':
      return settle({ ...state, lastAgentAt: now }, now);
    case 'presence':
      return settle({ ...state, presence: input.presence }, now);
    case 'enable':
      return settle(state, now);
    case 'disable':
      return settle(CI_OFF, now);
  }
}

/**
 * The presence the watcher feeds (ADR 019 §3, D-59): `away` while the session is locked or the PC suspended (no poll),
 * `asleep` while the character sleeps (idle polling: a red wakes it), else `here`. Hidden is here: the core drops the
 * reaction itself, and the tracker's memory stays current.
 */
export const ciPresenceOf = ({ behavior, presence }: CoreState): CiPresence =>
  presence.away !== null ? 'away' : behavior.kind === 'sleep' ? 'asleep' : 'here';
