// The git / GitHub Actions service (ADR 019, plan M4-14) around the pure tracker `core/dev/ci.ts` and the runner
// `exec.ts` (the only spawn site):
// - Watcher: one timer at most, armed only from `ciStep`'s `pollInMs` (none while CI is off, no repo is picked, or the
//   user is away: the session locked, the PC suspended — `ciPresenceOf`, fed after every stage dispatch; the character
//   asleep keeps the idle cadence, D-59). A poll reads the branch (`rev-parse`; detached → no branch, no `gh` call), then `gh run list` for it,
//   parses the row with zod (gh's `createdAt` becomes the run's age by the wall clock, for the tracker's first look at
//   a branch) and steps the tracker; its `ci` signals go to the stage like hook signals
//   (`StageController.devEvent`). Claude Code hook signals reach the tracker as `agent` (active cadence). A restart
//   on the repo polled last (CI toggled off and on) waits until `CI_POLL_ACTIVE_MS` after that poll's start (M4-24:
//   no `gh` call per toggle); another repo is polled at once. While a poll runs the loop still holds a timer (M4-25
//   live session): a watchdog armed at the poll's start, or a timer that fired meanwhile re-armed; a poll still running
//   `CI_POLL_STUCK_MS` after its start is abandoned as an error `timeout` and its late result dropped.
// - Failure reader: once per red run id, `gh run view --json jobs` (first failed job + step, `cleanName` ≤
//   `CI_NAME_MAX`), then the red signal (so the notice can name them), then `--log-failed` through `ci-log-tail.ts` `ciLogTail`
//   (ADR 019 §4). Kept in memory for that run only; a green, a repo / setting change or quit forgets it.
// - Probes for the settings / `get_dev_status`: `gh auth status`, branch + dirty count. `unsupported-git` (git < 2.42,
//   refused by the runner) is a state here, never a crash.
// - Repo pick: `repo-pick.ts` (resolve → confirm), over this service's repo guard, `gh` state and `sync`.
// - Repo guard (M4-13/14 security review): before the first git call of every pick, poll and probe (a stored repo's
//   `.git` can change after the pick), `repo-guard.ts` `checkRepo` reads the `.git` itself, then `gitDirs` must name
//   the same dirs; otherwise `unsupported-repo` (or no `.git` in the folder: `not-repo` for a pick, `not-found` for a
//   poll / probe) and no other git call.
// - Only `push` runs are watched (`--event=push`, and a row with another event is dropped): a fork's pull request from
//   a branch of the same name is not the user's CI.
// Nothing from git or gh output is logged; names and the log tail are untrusted text for M4-15's `dataBlock('ci-log')`.
import { z } from 'zod';
import {
  CI_JOBS_MAX,
  CI_NAME_MAX,
  CI_POLL_ACTIVE_MS,
  CI_POLL_STUCK_MS,
  CI_RAW_TEXT_MAX,
  CI_STEPS_MAX,
  GIT_BRANCH_MAX,
} from '../../content/dev.ts';
import {
  CI_OFF,
  CI_RUN_CONCLUSIONS,
  CI_RUN_STATUSES,
  type CiErrorReason,
  type CiInput,
  type CiPresence,
  type CiSignal,
  type CiState,
  ciStep,
  type WatchedRunId,
} from '../../core/dev/ci.ts';
import type { DevSignal } from '../../core/dev/signals.ts';
import { cleanName } from '../sensors/system.ts';
import type { SettingsStore } from '../storage/settings.ts';
import { ciLogTail } from './ci-log-tail.ts';
import {
  decodeTrim,
  type ExecFailure,
  type ExecRunner,
  type GitBranch,
  ghAuthStatus,
  ghRunJobs,
  ghRunList,
  ghRunLogFailed,
  gitBranch,
  gitDirs,
  gitBranchOf,
  gitDirtyCount,
  parseReply,
  type RepoDir,
  repoDirOf,
  type RepoSlug,
  repoSlugOf,
} from './exec.ts';
import { checkRepo, gitDirsMatch, nodeRepoFs, type RepoFs } from './repo-guard.ts';
import { createRepoPicker, type RepoGuard, type RepoIssue, type RepoPicker } from './repo-pick.ts';
import { type Schedule, timerSchedule } from './schedule.ts';

// ---- gh JSON (strict bounds; anything else refuses the reply) ----
const rawText = z.string().max(CI_RAW_TEXT_MAX);

/** One `gh run list --json <RUN_LIST_FIELDS>` row: exactly the asked fields. */
const runRowSchema = z
  .object({
    databaseId: z.int().min(1),
    status: z.enum(CI_RUN_STATUSES),
    // gh prints '' while a run has no conclusion yet.
    conclusion: z
      .union([z.enum(CI_RUN_CONCLUSIONS), z.literal('')])
      .transform((value) => (value === '' ? null : value)),
    workflowName: rawText,
    headBranch: z.string().max(GIT_BRANCH_MAX),
    event: rawText,
    // ISO 8601 (gh prints UTC `…Z`; an offset is accepted too), as ms; only compared with the wall clock (D-59).
    createdAt: z.iso
      .datetime({ offset: true })
      .transform((value) => Date.parse(value))
      .pipe(z.number()),
    url: rawText,
  })
  .strict();
const runListSchema = z.array(runRowSchema).max(1);

/** `gh run view --json jobs`: gh prints more job / step fields than these; only these are kept. */
const jobsSchema = z
  .object({
    jobs: z
      .array(
        z.object({
          name: rawText,
          conclusion: rawText,
          steps: z.array(z.object({ name: rawText, conclusion: rawText })).max(CI_STEPS_MAX),
        }),
      )
      .max(CI_JOBS_MAX),
  })
  .strict();

// ---- Failure names and the log tail (ADR 019 §4) ----
/** Job / step conclusions that make a run red (the tracker's red verdicts). */
const RED_CONCLUSIONS: ReadonlySet<string> = new Set(['failure', 'timed_out', 'startup_failure']);

const nameOrNull = (value: string): string | null => {
  const name = cleanName(value, CI_NAME_MAX);
  return name === '' ? null : name;
};

/** The first failed job and its first failed step (cleaned names; null when none or nothing visible is left). */
export function failedNames(jobs: z.infer<typeof jobsSchema>['jobs']): {
  readonly job: string | null;
  readonly step: string | null;
} {
  const job = jobs.find((item) => RED_CONCLUSIONS.has(item.conclusion));
  if (job === undefined) return { job: null, step: null };
  const step = job.steps.find((item) => RED_CONCLUSIONS.has(item.conclusion));
  return { job: nameOrNull(job.name), step: step === undefined ? null : nameOrNull(step.name) };
}

// ---- Public shapes ----
/** `gh` as the settings show it (`dev:get`). */
export type GhState = 'not-installed' | 'not-authed' | 'ok' | 'unknown';

/** The picked repo's working tree now (`get_dev_status`, `dev:get`). */
export type GitProbe =
  | { readonly kind: 'no-repo' }
  /** `branch` null: detached HEAD (or a name outside the ref rules). `dirty`: tracked files with changes. */
  | { readonly kind: 'ok'; readonly branch: GitBranch | null; readonly dirty: number }
  | { readonly kind: 'error'; readonly code: RepoIssue };

/** What the last poll ran into (null = fine or not polled yet); `unsupported-git` = git < 2.42. */
export type WatchIssue = RepoIssue | 'no-branch' | 'invalid' | null;

export interface GitCiStatus {
  /** CI on, a repo picked, the service open (the tracker is on; it may be paused while away). */
  readonly watching: boolean;
  readonly gh: GhState;
  readonly issue: WatchIssue;
}

/** The red run's failure (untrusted text: names cleaned and capped, `log` per `ciLogTail`; '' when the read failed). */
export interface CiFailure {
  readonly runId: WatchedRunId;
  readonly workflow: string | null;
  readonly job: string | null;
  readonly step: string | null;
  readonly log: string;
}

/** The red run's names alone (the CI notice names them, M4-17). */
export type CiFailureNames = Pick<CiFailure, 'workflow' | 'job' | 'step'>;

export interface GitCiOptions {
  readonly runner: ExecRunner;
  readonly settings: Pick<SettingsStore, 'get' | 'set'>;
  /** The core's clock (`ciStep` `now`). */
  readonly now: () => number;
  /** Wall-clock ms: a run's age from gh's `createdAt`. */
  readonly wallNow: () => number;
  /** A tracker `ci` signal for the stage (`StageController.devEvent`). */
  readonly signal: (signal: DevSignal) => void;
  /** Fixed text and codes only. */
  readonly log: (line: string) => void;
  readonly schedule?: Schedule;
  /** The repo guard's file access (tests); Node's by default. */
  readonly repoFs?: RepoFs;
  /** After a poll or a `gh` check settled: `status()` may have changed (the settings' `dev:status`, M4-16). */
  readonly onChange?: () => void;
  /** Each poll's outcome (dev build only: `wire.ts` passes it behind `import.meta.env.DEV`, logged as `ciPollLine`). */
  readonly devTrace?: (trace: CiPollTrace) => void;
}

/** A poll's outcome for the dev diagnostic: no slug, path or branch. */
export interface CiPollTrace {
  readonly input: CiInput;
  /** The timer's wait after it; null = none armed (off or away). */
  readonly next: number | null;
}

/**
 * The dev diagnostic line, `[dev] ci poll <kind> run=<id> <status>/<conclusion> next=<ms>` (an error's reason in the
 * status slot). Used only inside `wire.ts`'s `import.meta.env.DEV` branch, so a production bundle drops it
 * (`DEV_MARKERS`).
 */
export function ciPollLine({ input, next }: CiPollTrace): string {
  const run = input.kind === 'run' ? String(input.row.id) : '-';
  const status = input.kind === 'run' ? input.row.status : input.kind === 'error' ? input.reason : '-';
  const conclusion = input.kind === 'run' ? (input.row.conclusion ?? '-') : '-';
  return `[dev] ci poll ${input.kind} run=${run} ${status}/${conclusion} next=${next === null ? 'none' : String(Math.round(next))}`;
}

export interface GitCi extends RepoPicker {
  /** Starts, stops or restarts the watcher to match `dev.ci` + `dev.repo` now (a repo change starts a fresh tracker). */
  sync(): void;
  /** A Claude Code hook signal arrived: the active cadence for `CI_ACTIVE_WINDOW_MS`. */
  agent(): void;
  /** Here, asleep (idle polling) or away (locked / suspended: no poll), `ciPresenceOf`; only a change steps it. */
  presence(next: CiPresence): void;
  status(): GitCiStatus;
  /** `gh auth status` now (also refreshed by every poll's outcome). */
  checkGh(): Promise<GhState>;
  /** Branch and dirty count of the picked repo now. */
  probe(): Promise<GitProbe>;
  /** A red run's failure is held (read or being read): `planTurn` `dev.ciFailure`. */
  hasFailure(): boolean;
  /** The held failure once its reads finished; null when none (or it was forgotten meanwhile). */
  failure(): Promise<CiFailure | null>;
  /**
   * The held failure's names for `runId`, at once (M4-17: the CI notice of the red signal; the jobs are read before
   * that signal, the log after it); null when another run or none is held.
   */
  failureNames(runId: WatchedRunId): CiFailureNames | null;
  /** Quit: the timer cleared, the runner closed (children killed); later calls do nothing. */
  close(): void;
}

/** The tracker's error reason for a runner failure or a repo the guard refused. */
const REASON_OF: Readonly<Record<RepoIssue, CiErrorReason>> = {
  'not-installed': 'failed',
  'unsupported-git': 'failed',
  'not-authed': 'not-authed',
  'not-found': 'not-found',
  'rate-limited': 'rate-limited',
  failed: 'failed',
  timeout: 'timeout',
  'too-large': 'invalid',
  'unsupported-repo': 'failed',
};

interface Watched {
  readonly path: RepoDir;
  readonly slug: RepoSlug;
}

interface LastRun {
  readonly id: number;
  readonly branch: string;
  readonly workflow: string | null;
}

/** One poll's result as the tracker input, the issue it found and the push row it read (applied only if accepted). */
interface Polled {
  readonly input: CiInput;
  readonly issue: WatchIssue;
  readonly run?: LastRun;
}

interface HeldFailure {
  readonly runId: WatchedRunId;
  /** The branch the red run was on: a poll on another branch forgets the failure. */
  readonly branch: string;
  /** The names, once the jobs were read (before the red signal goes out); null until then. */
  readonly names: () => CiFailureNames | null;
  readonly done: Promise<CiFailure>;
}

export function createGitCi({
  runner,
  settings,
  now,
  wallNow,
  signal,
  log,
  schedule = timerSchedule,
  repoFs = nodeRepoFs,
  onChange = () => undefined,
  devTrace,
}: GitCiOptions): GitCi {
  let state: CiState = CI_OFF;
  let cancel: (() => void) | null = null;
  let watched: Watched | null = null;
  /** Bumped on every watcher restart: a poll or read that started before it is dropped. */
  let epoch = 0;
  let polling = false;
  /** Bumped by every poll start and by abandoning a stuck poll: a poll whose number is stale drops its result. */
  let pollSeq = 0;
  /**
   * The repo, clock and epoch of the last poll's start: a restart on the same repo keeps the shortest cadence after
   * it; a stuck poll from before a restart is abandoned without a step.
   */
  let lastPollStart: { readonly repo: Watched; readonly at: number; readonly epoch: number } | null = null;
  let presence: CiPresence = 'here';
  let closed = false;
  let gh: GhState = 'unknown';
  let issue: WatchIssue = null;
  /** The newest row's run id, branch and cleaned workflow name (for the failure of that run). */
  let lastRun: LastRun | null = null;
  let held: HeldFailure | null = null;
  let probing: { readonly path: RepoDir; readonly done: Promise<GitProbe> } | null = null;
  let checkingGh: Promise<GhState> | null = null;
  // Read through functions after an `await`: TS keeps the narrowing from before it, the values may have changed.
  const isClosed = (): boolean => closed;
  const isOn = (): boolean => state.kind === 'on';

  /** The one timer, at `ms` (stretched to `CI_POLL_ACTIVE_MS` after the last poll start on the same repo); the wait. */
  const arm = (ms: number | null): number | null => {
    cancel?.();
    cancel = null;
    if (ms === null || closed) return null;
    const last = lastPollStart;
    // Case-folded: Windows paths and GitHub slugs are case-insensitive, a re-spelled repo is the same repo (M4-24).
    const same =
      last !== null &&
      watched?.path.toLowerCase() === last.repo.path.toLowerCase() &&
      watched.slug.toLowerCase() === last.repo.slug.toLowerCase();
    const wait = same ? Math.max(ms, last.at + CI_POLL_ACTIVE_MS - now()) : ms;
    cancel = schedule(() => {
      cancel = null;
      void poll();
    }, wait);
    return wait;
  };

  /** Steps the tracker; the timer's wait (null: none armed). */
  const step = (input: CiInput): number | null => {
    const result = ciStep(state, input, now());
    state = result.state;
    const next = arm(result.pollInMs);
    if (result.signal !== null) onSignal(result.signal);
    return next;
  };

  const trace = (input: CiInput, next: number | null): void => {
    devTrace?.({ input, next });
  };

  const noteGh = (code: ExecFailure | null): void => {
    if (code === null) gh = 'ok';
    else if (code === 'not-installed' || code === 'not-authed') gh = code;
  };

  const failed = (code: RepoIssue): Polled => ({ input: { kind: 'error', reason: REASON_OF[code] }, issue: code });

  /** The repo guard, then git's own view of the dirs. Logs a fixed line when the repo is unsupported. */
  async function guardRepo(path: RepoDir): Promise<RepoGuard> {
    const checked = await checkRepo(path, repoFs);
    if (checked.kind === 'not-repo') return { ok: false, code: 'not-repo' };
    if (checked.kind === 'ok') {
      const dirs = await runner.run(gitDirs(path));
      if (!dirs.ok) return { ok: false, code: dirs.code };
      if (gitDirsMatch(decodeTrim(dirs.value), checked)) return { ok: true };
    }
    log('[companion] repo unsupported');
    return { ok: false, code: 'unsupported-repo' };
  }

  /** One poll's result; nothing in the watcher changes until `accept` takes it. */
  async function pollOnce({ path, slug }: Watched): Promise<Polled> {
    const guard = await guardRepo(path);
    if (!guard.ok) return failed(guard.code === 'not-repo' ? 'not-found' : guard.code);
    const head = await runner.run(gitBranch(path));
    if (!head.ok) return failed(head.code);
    const branch = gitBranchOf(decodeTrim(head.value));
    if (branch === null) {
      // Detached HEAD: there is no branch to ask GitHub about.
      return { input: { kind: 'error', reason: 'not-found' }, issue: 'no-branch' };
    }
    const list = await runner.run(ghRunList(slug, branch));
    if (!list.ok) {
      noteGh(list.code);
      return failed(list.code);
    }
    noteGh(null);
    const rows = parseReply(runListSchema, list.value);
    if (rows === null) {
      log('[companion] ci run list invalid');
      return { input: { kind: 'error', reason: 'invalid' }, issue: 'invalid' };
    }
    const row = rows[0];
    // `--event=push` asks for push runs only; any other row (a fork's pull request) is not the user's CI.
    if (row?.event !== 'push') return { input: { kind: 'none', branch }, issue: null };
    return {
      input: {
        kind: 'run',
        branch,
        row: {
          id: row.databaseId,
          branch: row.headBranch,
          status: row.status,
          conclusion: row.conclusion,
          ageMs: wallNow() - row.createdAt,
        },
      },
      issue: null,
      run: { id: row.databaseId, branch, workflow: nameOrNull(row.workflowName) },
    };
  }

  /**
   * Steps the tracker with a current poll's result. One the tracker drops (it landed while away) leaves no trace:
   * the issue, the last run and the held failure stay as they were.
   */
  function accept({ input, issue: found, run }: Polled): void {
    if (state.kind === 'on' && state.presence !== 'away') {
      issue = found;
      if (run !== undefined) lastRun = run;
      // The red run's failure belongs to its branch: a poll that reports another one forgets it.
      if ((input.kind === 'run' || input.kind === 'none') && held !== null && held.branch !== input.branch) held = null;
    }
    trace(input, step(input));
    onChange();
  }

  async function poll(): Promise<void> {
    const repo = watched;
    if (closed || state.kind === 'off' || repo === null) return;
    if (polling) {
      busy();
      return;
    }
    polling = true;
    pollSeq += 1;
    const seq = pollSeq;
    const startedAt = now();
    const at = epoch;
    lastPollStart = { repo, at: startedAt, epoch: at };
    // The watchdog: a poll that never ends still leaves the loop a timer; its result re-arms as usual.
    arm(CI_POLL_STUCK_MS);
    let result: Polled;
    try {
      result = await pollOnce(repo);
    } catch {
      result = failed('failed');
    }
    // Abandoned as stuck (`busy`): the tracker already took a `timeout` for it.
    if (seq !== pollSeq) return;
    polling = false;
    if (isClosed()) return;
    // A restart while this poll ran: its result belongs to the old tracker; the new one (whose first timer may have
    // found this poll still running) is re-armed as it stands (`enable` while on changes nothing).
    if (at !== epoch) {
      if (isOn()) step({ kind: 'enable' });
      return;
    }
    accept(result);
  }

  /**
   * The timer fired while a poll runs: wait for it until `CI_POLL_STUCK_MS` after its start, then abandon it (an
   * error `timeout`; its late result is dropped) so the loop goes on.
   */
  function busy(): void {
    const start = lastPollStart;
    const left = (start?.at ?? now()) + CI_POLL_STUCK_MS - now();
    if (left > 0) {
      arm(left);
      return;
    }
    pollSeq += 1;
    polling = false;
    log('[companion] ci poll stuck');
    // A poll from before a restart: the new tracker never ran it, so it only re-arms (`enable` while on changes
    // nothing) instead of taking the timeout and backing off.
    if (start !== null && start.epoch !== epoch) {
      if (isOn()) step({ kind: 'enable' });
      return;
    }
    accept(failed('timeout'));
  }

  function onSignal(ci: CiSignal): void {
    if (ci.kind === 'green') held = null;
    if (ci.kind !== 'red') {
      signal(ci);
      return;
    }
    const repo = watched;
    if (repo === null || held?.runId === ci.runId) return;
    // A red signal comes only from the row this poll just read (`lastRun`); the tracker's branch is a fallback.
    const run = lastRun?.id === ci.runId ? lastRun : null;
    const workflow = run?.workflow ?? null;
    const branch = run?.branch ?? (state.kind === 'on' ? (state.branch?.name ?? '') : '');
    const unread: CiFailure = { runId: ci.runId, workflow, job: null, step: null, log: '' };
    // The runner resolves every failure as a result; a throw would be a bug here, kept from becoming an unhandled
    // rejection (the failure then has no names and no log).
    let names: CiFailureNames | null = null;
    const done = readFailure(repo, ci, workflow, epoch, (read) => {
      names = read;
    }).catch(() => unread);
    held = { runId: ci.runId, branch, names: () => names, done };
  }

  /** Jobs → the red signal → the log; each read at most once for this run id. */
  async function readFailure(
    { slug }: Watched,
    red: CiSignal,
    workflow: string | null,
    at: number,
    named: (names: CiFailureNames) => void,
  ): Promise<CiFailure> {
    const jobs = await runner.run(ghRunJobs(slug, red.runId));
    const parsed = jobs.ok ? parseReply(jobsSchema, jobs.value) : null;
    if (jobs.ok && parsed === null) log('[companion] ci jobs invalid');
    const names = parsed === null ? { job: null, step: null } : failedNames(parsed.jobs);
    // A quit or a restart while the jobs were read: the run is no longer watched, its log is not read.
    if (isClosed() || at !== epoch) return { runId: red.runId, workflow, ...names, log: '' };
    named({ workflow, ...names });
    signal(red);
    const tail = await runner.run(ghRunLogFailed(slug, red.runId));
    return { runId: red.runId, workflow, ...names, log: tail.ok ? ciLogTail(tail.value) : '' };
  }

  function restart(next: Watched | null): void {
    epoch += 1;
    watched = next;
    held = null;
    lastRun = null;
    issue = null;
    step({ kind: 'disable' });
    if (next === null) return;
    step({ kind: 'enable' });
    if (presence !== 'here') step({ kind: 'presence', presence });
  }

  function sync(): void {
    if (closed) return;
    const { ci, repo } = settings.get().dev;
    const path = repo === null ? null : repoDirOf(repo.path);
    const slug = repo === null ? null : repoSlugOf(repo.slug);
    const next = ci && path !== null && slug !== null ? { path, slug } : null;
    if (next?.path === watched?.path && next?.slug === watched?.slug) return;
    restart(next);
  }

  /** One `gh auth status` at a time: a call while one runs gets its answer. */
  function checkGh(): Promise<GhState> {
    if (checkingGh !== null) return checkingGh;
    const done = askGh().finally(() => {
      checkingGh = null;
      if (!closed) onChange();
    });
    checkingGh = done;
    return done;
  }

  async function askGh(): Promise<GhState> {
    if (closed) return gh;
    if (!runner.installed('gh')) {
      gh = 'not-installed';
      return gh;
    }
    const result = await runner.run(ghAuthStatus());
    if (result.ok) gh = 'ok';
    else gh = result.code === 'not-authed' || result.code === 'not-installed' ? result.code : 'unknown';
    return gh;
  }

  /** One probe of a repo at a time: a call while one runs on the same repo gets its answer. */
  function probe(): Promise<GitProbe> {
    const { repo } = settings.get().dev;
    const path = repo === null ? null : repoDirOf(repo.path);
    if (path === null || closed) return Promise.resolve({ kind: 'no-repo' });
    if (probing?.path === path) return probing.done;
    const done = probeRepo(path).finally(() => {
      if (probing?.done === done) probing = null;
    });
    probing = { path, done };
    return done;
  }

  async function probeRepo(path: RepoDir): Promise<GitProbe> {
    const guard = await guardRepo(path);
    if (!guard.ok) return { kind: 'error', code: guard.code === 'not-repo' ? 'not-found' : guard.code };
    const head = await runner.run(gitBranch(path));
    if (!head.ok) return { kind: 'error', code: head.code };
    const dirty = await runner.run(gitDirtyCount(path));
    if (!dirty.ok) return { kind: 'error', code: dirty.code };
    return { kind: 'ok', branch: gitBranchOf(decodeTrim(head.value)), dirty: dirty.value };
  }

  const picker = createRepoPicker({
    runner,
    settings,
    now,
    guard: guardRepo,
    noteGh,
    closed: isClosed,
    sync,
  });

  return {
    sync,
    agent() {
      if (!closed) step({ kind: 'agent' });
    },
    presence(next) {
      if (closed || next === presence) return;
      presence = next;
      step({ kind: 'presence', presence: next });
    },
    status: () => ({ watching: !closed && state.kind === 'on', gh, issue }),
    checkGh,
    probe,
    hasFailure: () => held !== null,
    async failure() {
      const current = held;
      if (current === null) return null;
      const value = await current.done;
      // Forgotten while the reads ran (green, restart, quit): no longer the current failure.
      return held === current ? value : null;
    },
    failureNames(runId) {
      return held?.runId === runId ? held.names() : null;
    },
    ...picker,
    close() {
      if (closed) return;
      closed = true;
      epoch += 1;
      arm(null);
      held = null;
      state = CI_OFF;
      runner.close();
    },
  };
}

/**
 * Builds the watcher and brings it in line with the settings and presence now. Any throw (the runner cannot be built:
 * a non drive-absolute install path; a settings read) closes what was built and gives undefined, so main never holds a
 * half-started watcher (M4-13/14 security review).
 */
export function startGitCi(make: () => GitCi, presence: CiPresence | null): GitCi | undefined {
  let made: GitCi | undefined;
  try {
    made = make();
    made.sync();
    if (presence !== null) made.presence(presence);
    return made;
  } catch {
    made?.close();
    return undefined;
  }
}
