// CI tracker (ADR 019 §3, plan M4 Design → Core, M4-05). Main's watcher (M4-14) polls `gh run list --branch=<b>
// --limit 1`, parses the row with zod and feeds it here together with its context; `ciStep` returns the next state, at
// most one `ci` signal for the engine's `dev` event and when to poll next. Pure: time is `now`, main owns the timer.
// - Signals: `running` when a run enters progress (a re-run too), `red` once per run id, `green` only after a red on
//   the same branch. The only source of `ci` signals: the engine does not re-gate green (its `CiMemory` never saw a
//   baseline red) and keeps red once per run as a backstop. The first poll on a branch is a baseline: a settled run
//   there is remembered, not told (no old red announced on every launch or branch switch); a run in progress is. A
//   branch change forgets the red (memory is per branch). A row older than the one seen is stale (a newer run was
//   deleted) and ignored.
// - Cadence: `CI_POLL_ACTIVE_MS` while the seen run is in progress or a Claude Code event came within
//   `CI_ACTIVE_WINDOW_MS`, else `CI_POLL_IDLE_MS`; always counted from the last poll, so polls stay ≥ the active
//   period apart. A failed or invalid poll keeps the memory and backs off to idle until a good poll. Away (asleep,
//   locked, suspended) or off: no poll; a result that lands while away is dropped (it still counts for the rate).
// - `WatchedRunId` is minted only here, from a row whose id is a positive safe integer (real ids ≈ 4.7e10, above
//   int32). It is the only run id `gh run view` accepts (ADR 019 §2); no tool argument or IPC field carries one.
import { CI_ACTIVE_WINDOW_MS, CI_POLL_ACTIVE_MS, CI_POLL_IDLE_MS } from '../../content/dev.ts';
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
}

/** What the watcher tells the tracker: a poll result for `branch`, or a change in its context. */
export type CiInput =
  | { readonly kind: 'run'; readonly branch: string; readonly row: CiRunRow }
  | { readonly kind: 'none'; readonly branch: string }
  | { readonly kind: 'error'; readonly reason: CiErrorReason }
  | { readonly kind: 'agent' }
  | { readonly kind: 'away' }
  | { readonly kind: 'back' }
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

/** Red memory on one branch: a red outstanding, or quiet with the last red already told (once per run id). */
export type CiRedMemory =
  | { readonly kind: 'quiet'; readonly lastRedRun: WatchedRunId | null }
  | { readonly kind: 'red'; readonly runId: WatchedRunId };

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
      readonly presence: 'here' | 'away';
      readonly lastPoll: CiLastPoll | null;
      readonly lastAgentAt: number | null;
      readonly branch: CiBranch | null;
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

const ON_FRESH: OnState = { kind: 'on', presence: 'here', lastPoll: null, lastAgentAt: null, branch: null };

function cadenceOf(state: OnState, now: number): number {
  if (state.lastPoll?.outcome === 'error') return CI_POLL_IDLE_MS;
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
  const id = mint(row.id);
  if (id === null || row.branch !== branch) return null;
  if (row.status !== 'completed') return { id, phase: 'in-progress' };
  return row.conclusion === null ? null : { id, phase: 'settled', verdict: VERDICT[row.conclusion] };
}

const lastRedOf = (red: CiRedMemory): WatchedRunId | null => (red.kind === 'red' ? red.runId : red.lastRedRun);

/**
 * The red memory after `run` and the signal it earns. `baseline` = the first poll on the branch: a settled run there
 * is remembered, not told (a run in progress is live, so it is).
 */
function observe(
  branch: CiBranch,
  run: SeenRun,
  baseline: boolean,
): { readonly red: CiRedMemory; readonly signal: CiSignal | null } {
  const { seen, red } = branch;
  switch (run.phase === 'in-progress' ? run.phase : run.verdict) {
    case 'in-progress': {
      const entered = seen?.id !== run.id || seen.phase !== 'in-progress';
      return { red, signal: entered ? { source: 'ci', kind: 'running', runId: run.id } : null };
    }
    case 'red': {
      const told = baseline || lastRedOf(red) === run.id;
      return {
        red: { kind: 'red', runId: run.id },
        signal: told ? null : { source: 'ci', kind: 'red', runId: run.id },
      };
    }
    case 'green':
      return red.kind === 'red'
        ? { red: { kind: 'quiet', lastRedRun: red.runId }, signal: { source: 'ci', kind: 'green', runId: run.id } }
        : { red, signal: null };
    case 'neutral':
      return { red, signal: null };
  }
}

const QUIET: CiRedMemory = { kind: 'quiet', lastRedRun: null };

function polled(state: OnState, input: Extract<CiInput, { kind: 'run' | 'none' | 'error' }>, now: number): CiStep {
  // A result that lands while away is dropped; it still counts for the rate.
  if (state.presence === 'away') {
    return settle({ ...state, lastPoll: { at: now, outcome: state.lastPoll?.outcome ?? 'ok' } }, now);
  }
  const failed = (): CiStep => settle({ ...state, lastPoll: { at: now, outcome: 'error' } }, now);
  const ok = (branch: CiBranch, signal: CiSignal | null = null): CiStep =>
    settle({ ...state, lastPoll: { at: now, outcome: 'ok' }, branch }, now, signal);
  if (input.kind === 'error') return failed();
  const baseline = state.branch?.name !== input.branch;
  const branch: CiBranch =
    state.branch !== null && !baseline ? state.branch : { name: input.branch, seen: null, red: QUIET };
  if (input.kind === 'none') return ok(branch);
  const run = seenOf(input.row, input.branch);
  if (run === null) return failed();
  if (branch.seen !== null && run.id < branch.seen.id) return ok(branch);
  const { red, signal } = observe(branch, run, baseline);
  return ok({ ...branch, seen: run, red }, signal);
}

/** One tracker step: the next state, at most one `ci` signal, and when to poll next. */
export function ciStep(state: CiState, input: CiInput, now: number): CiStep {
  if (state.kind === 'off') return settle(input.kind === 'enable' ? ON_FRESH : state, now);
  switch (input.kind) {
    case 'run':
    case 'none':
    case 'error':
      return polled(state, input, now);
    case 'agent':
      return settle({ ...state, lastAgentAt: now }, now);
    case 'away':
    case 'back':
      return settle({ ...state, presence: input.kind === 'away' ? 'away' : 'here' }, now);
    case 'enable':
      return settle(state, now);
    case 'disable':
      return settle(CI_OFF, now);
  }
}

/**
 * Whether the watcher feeds `away` (no poll): the character asleep, the session locked or the PC suspended (ADR 019
 * §3). Hidden is not away: the core drops the reaction itself, and the tracker's memory stays current.
 */
export const ciAwayOf = ({ behavior, presence }: CoreState): boolean =>
  behavior.kind === 'sleep' || presence.away !== null;
