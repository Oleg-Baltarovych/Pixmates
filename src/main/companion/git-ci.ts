// The git / GitHub Actions service (ADR 019, plan M4-14) around the pure tracker `core/dev/ci.ts` and the runner
// `exec.ts` (the only spawn site):
// - Watcher: one timer at most, armed only from `ciStep`'s `pollInMs` (none while CI is off, no repo is picked, or the
//   user is away: the character asleep, the session locked, the PC suspended — `ciAwayOf`, fed after every stage
//   dispatch). A poll reads the branch (`rev-parse`; detached → no branch, no `gh` call), then `gh run list` for it,
//   parses the row with zod and steps the tracker; its `ci` signals go to the stage like hook signals
//   (`StageController.devEvent`). Claude Code hook signals reach the tracker as `agent` (active cadence). A restart
//   on the repo polled last (CI toggled off and on) waits until `CI_POLL_ACTIVE_MS` after that poll's start (M4-24:
//   no `gh` call per toggle); another repo is polled at once.
// - Failure reader: once per red run id, `gh run view --json jobs` (first failed job + step, `cleanName` ≤
//   `CI_NAME_MAX`), then the red signal (so the notice can name them), then `--log-failed` through `ciLogTail` (ADR 019
//   §4). Kept in memory for that run only; a green, a repo / setting change or quit forgets it.
// - Probes for the settings / `get_dev_status`: `gh auth status`, branch + dirty count. `unsupported-git` (git < 2.42,
//   refused by the runner) is a state here, never a crash.
// - Repo pick: folder → `repoPathSchema` → the repo guard → `remote get-url origin` → github.com slug → `gh repo view
//   <slug>` → the canonical slug, stored as `dev.repo` (only by the latest pick, and not after a `clearRepo`). The
//   settings IPC (M4-16, the folder dialog lives there) splits it: `resolveRepo` finds the slug and holds the pick,
//   the user sees the slug, and `confirmRepo` stores the held pick (M4-13/14 security review: never a slug the user
//   was not shown). A held pick lasts `DEV_REPO_CONFIRM_TTL_MS`; a later pick or a clear drops it.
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
  CI_LOG_TAIL_MAX,
  CI_NAME_MAX,
  CI_POLL_ACTIVE_MS,
  CI_RAW_TEXT_MAX,
  CI_LOG_OSC_MAX,
  CI_STEPS_MAX,
  DEV_REPO_CONFIRM_TTL_MS,
  GIT_BRANCH_MAX,
} from '../../content/dev.ts';
import {
  CI_OFF,
  CI_RUN_CONCLUSIONS,
  CI_RUN_STATUSES,
  type CiErrorReason,
  type CiInput,
  type CiSignal,
  type CiState,
  ciStep,
  type WatchedRunId,
} from '../../core/dev/ci.ts';
import type { DevSignal } from '../../core/dev/signals.ts';
import { cleanBlockText } from '../../shared/text.ts';
import { cleanName } from '../sensors/system.ts';
import type { SettingsStore } from '../storage/settings.ts';
import {
  type ExecFailure,
  type ExecRunner,
  type GitBranch,
  ghAuthStatus,
  ghRepoView,
  ghRunJobs,
  ghRunList,
  ghRunLogFailed,
  gitBranch,
  gitDirs,
  gitBranchOf,
  gitDirtyCount,
  gitOriginUrl,
  type RepoDir,
  repoDirOf,
  type RepoSlug,
  repoSlugOf,
  slugOfRemoteUrl,
} from './exec.ts';
import { checkRepo, gitDirsMatch, nodeRepoFs, type RepoFs } from './repo-guard.ts';
import { repoSlugSchema } from './repo-rules.ts';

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
    createdAt: rawText,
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

const repoViewSchema = z.object({ nameWithOwner: repoSlugSchema }).strict();

/** The parsed JSON of a bounded reply, or null (not UTF-8 JSON, or outside the schema). */
function parseReply<T>(schema: z.ZodType<T>, bytes: Uint8Array): T | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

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

/**
 * ANSI OSC, 7-bit (`ESC ]`) or C1 (U+009D), ended by BEL, `ESC \` or C1 ST (U+009C), or unterminated up to the next
 * ESC / BEL / ST / line break; the body is capped at `CI_LOG_OSC_MAX` so an unterminated one cannot hide the rest of
 * the log. Linear: the body excludes every terminator and is bounded.
 */
const ANSI_OSC = new RegExp(
  `(?:\u001b\\]|\u009d)[^\u0007\u001b\u009c\n]{0,${String(CI_LOG_OSC_MAX)}}(?:\u0007|\u001b\\\\|\u009c)?`,
  'gu',
);
/** ANSI CSI (`ESC [` params, intermediates, final) and its one-byte C1 form. Disjoint classes: linear. */
const ANSI_CSI = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/gu;
/** Any other escape (`ESC` intermediates final: charset selection, keypad modes, …). */
const ANSI_OTHER = /\u001b[ -/]*[0-~]/gu;
const LOW_SURROGATE_MIN = 0xdc00;
const LOW_SURROGATE_MAX = 0xdfff;

/**
 * The last `max` characters of `text` starting on a line boundary; a last line longer than `max` keeps its own last
 * `max` characters (never starting on the second half of a surrogate pair).
 */
export function tailOnLine(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(text.length - max);
  const newline = cut.indexOf('\n');
  if (newline !== -1 && newline < cut.length - 1) return cut.slice(newline + 1);
  const first = cut.charCodeAt(0);
  return first >= LOW_SURROGATE_MIN && first <= LOW_SURROGATE_MAX ? cut.slice(1) : cut;
}

/**
 * The `--log-failed` bytes as the text M4-15 attaches: UTF-8 decoded lossily (the kept tail may start inside a
 * character) → ANSI OSC / CSI / other escapes removed → `cleanBlockText` (NFC, CRLF → LF, every Cc / Cf / invisible
 * character but LF and tab removed, blank edge lines dropped) → the last `CI_LOG_TAIL_MAX` characters on a line
 * boundary. Linear in the input (≤ `CI_LOG_READ_MAX` bytes).
 */
export function ciLogTail(bytes: Uint8Array, max: number = CI_LOG_TAIL_MAX): string {
  const decoded = new TextDecoder('utf-8').decode(bytes);
  const plain = decoded.replace(ANSI_OSC, '').replace(ANSI_CSI, '').replace(ANSI_OTHER, '');
  return tailOnLine(cleanBlockText(plain), max);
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

/**
 * A git call on the picked repo that did not run or failed: a runner failure, or `unsupported-repo` (the repo guard
 * refused its `.git`: a git dir off the local drives, an include / alternates / attributes filter, …).
 */
export type RepoIssue = ExecFailure | 'unsupported-repo';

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

export type RepoPickCode =
  /** Not a canonical drive-absolute folder (`repoPathSchema`). */
  | 'invalid-path'
  /** No `.git` in the folder itself (a subfolder, or not a repo at all). */
  | 'not-repo'
  /** A git repo without an `origin` remote. */
  | 'no-origin'
  /** `origin` is not a github.com `owner/name` URL. */
  | 'not-github'
  /** `gh repo view` answered outside its schema. */
  | 'invalid'
  /** A later pick or a `clearRepo` came while this one ran: nothing stored. */
  | 'superseded'
  /**
   * From the runner or the repo guard (`unsupported-repo`); `not-found` from `gh repo view`: GitHub does not know the
   * repo (or the login cannot see it).
   */
  | RepoIssue;

export type RepoPick =
  | { readonly ok: true; readonly repo: { readonly path: string; readonly slug: string } }
  | { readonly ok: false; readonly code: RepoPickCode };

/** `confirmRepo` refusals: no held pick (none, expired, or dropped by a later pick or a clear), or a quit. */
export type RepoConfirm =
  | { readonly ok: true; readonly repo: { readonly path: string; readonly slug: string } }
  | { readonly ok: false; readonly code: 'no-pending' | 'superseded' };

/** One timer: `run` after `ms`; the returned function cancels it. */
export type CiSchedule = (run: () => void, ms: number) => () => void;

export interface GitCiOptions {
  readonly runner: ExecRunner;
  readonly settings: Pick<SettingsStore, 'get' | 'set'>;
  /** The core's clock (`ciStep` `now`). */
  readonly now: () => number;
  /** A tracker `ci` signal for the stage (`StageController.devEvent`). */
  readonly signal: (signal: DevSignal) => void;
  /** Fixed text and codes only. */
  readonly log: (line: string) => void;
  readonly schedule?: CiSchedule;
  /** The repo guard's file access (tests); Node's by default. */
  readonly repoFs?: RepoFs;
  /** After a poll or a `gh` check settled: `status()` may have changed (the settings' `dev:status`, M4-16). */
  readonly onChange?: () => void;
}

export interface GitCi {
  /** Starts, stops or restarts the watcher to match `dev.ci` + `dev.repo` now (a repo change starts a fresh tracker). */
  sync(): void;
  /** A Claude Code hook signal arrived: the active cadence for `CI_ACTIVE_WINDOW_MS`. */
  agent(): void;
  /** Away (asleep / locked / suspended, `ciAwayOf`) or back; only a change steps the tracker. */
  presence(away: boolean): void;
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
  /** Validates the folder, finds its GitHub slug, stores `dev.repo` and syncs the watcher (`resolveRepo` + `confirmRepo`). */
  pickRepo(path: string): Promise<RepoPick>;
  /** Validates the folder and finds its GitHub slug like `pickRepo`, but only holds the pick for `confirmRepo`. */
  resolveRepo(path: string): Promise<RepoPick>;
  /** Stores the held pick (the latest resolve, within `DEV_REPO_CONFIRM_TTL_MS`, no pick or clear since) and syncs. */
  confirmRepo(): RepoConfirm;
  /** Forgets `dev.repo` and stops the watcher. */
  clearRepo(): void;
  /** Quit: the timer cleared, the runner closed (children killed); later calls do nothing. */
  close(): void;
}

const defaultSchedule: CiSchedule = (run, ms) => {
  const timer = setTimeout(run, ms);
  return () => {
    clearTimeout(timer);
  };
};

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

interface HeldFailure {
  readonly runId: WatchedRunId;
  /** The branch the red run was on: a poll on another branch forgets the failure. */
  readonly branch: string;
  /** The names, once the jobs were read (before the red signal goes out); null until then. */
  readonly names: () => CiFailureNames | null;
  readonly done: Promise<CiFailure>;
}

/** The repo guard's verdict: git may run in the folder, or why not (`not-repo`: no `.git` in it). */
type RepoGuard = { readonly ok: true } | { readonly ok: false; readonly code: RepoIssue | 'not-repo' };

const text = (bytes: Uint8Array): string => new TextDecoder('utf-8').decode(bytes).trim();

export function createGitCi({
  runner,
  settings,
  now,
  signal,
  log,
  schedule = defaultSchedule,
  repoFs = nodeRepoFs,
  onChange = () => undefined,
}: GitCiOptions): GitCi {
  let state: CiState = CI_OFF;
  let cancel: (() => void) | null = null;
  let watched: Watched | null = null;
  /** Bumped on every watcher restart: a poll or read that started before it is dropped. */
  let epoch = 0;
  let polling = false;
  /** The repo and clock of the last poll's start: a restart on the same repo keeps the shortest cadence after it. */
  let lastPollStart: { readonly repo: Watched; readonly at: number } | null = null;
  let away = false;
  let closed = false;
  let gh: GhState = 'unknown';
  let issue: WatchIssue = null;
  /** The newest row's run id, branch and cleaned workflow name (for the failure of that run). */
  let lastRun: { readonly id: number; readonly branch: string; readonly workflow: string | null } | null = null;
  let held: HeldFailure | null = null;
  /** Bumped by every `pickRepo` and `clearRepo`: only the latest pick, with no clear after it, stores its repo. */
  let repoTicket = 0;
  /** The resolved pick waiting for the user's confirmation (its ticket must still be the latest). */
  let pending: { readonly ticket: number; readonly at: number; readonly repo: Watched } | null = null;
  let probing: { readonly path: RepoDir; readonly done: Promise<GitProbe> } | null = null;
  let checkingGh: Promise<GhState> | null = null;
  // Read through functions after an `await`: TS keeps the narrowing from before it, the values may have changed.
  const isClosed = (): boolean => closed;
  const isOn = (): boolean => state.kind === 'on';

  const arm = (ms: number | null): void => {
    cancel?.();
    cancel = null;
    if (ms === null || closed) return;
    const last = lastPollStart;
    const same = last !== null && watched?.path === last.repo.path && watched.slug === last.repo.slug;
    const wait = same ? Math.max(ms, last.at + CI_POLL_ACTIVE_MS - now()) : ms;
    cancel = schedule(() => {
      cancel = null;
      void poll();
    }, wait);
  };

  const step = (input: CiInput): void => {
    const result = ciStep(state, input, now());
    state = result.state;
    arm(result.pollInMs);
    if (result.signal !== null) onSignal(result.signal);
  };

  const noteGh = (code: ExecFailure | null): void => {
    if (code === null) gh = 'ok';
    else if (code === 'not-installed' || code === 'not-authed') gh = code;
  };

  const failed = (code: RepoIssue): CiInput => {
    issue = code;
    return { kind: 'error', reason: REASON_OF[code] };
  };

  /** The repo guard, then git's own view of the dirs. Logs a fixed line when the repo is unsupported. */
  async function guardRepo(path: RepoDir): Promise<RepoGuard> {
    const checked = await checkRepo(path, repoFs);
    if (checked.kind === 'not-repo') return { ok: false, code: 'not-repo' };
    if (checked.kind === 'ok') {
      const dirs = await runner.run(gitDirs(path));
      if (!dirs.ok) return { ok: false, code: dirs.code };
      if (gitDirsMatch(text(dirs.value), checked)) return { ok: true };
    }
    log('[companion] repo unsupported');
    return { ok: false, code: 'unsupported-repo' };
  }

  async function pollOnce({ path, slug }: Watched): Promise<CiInput> {
    const guard = await guardRepo(path);
    if (!guard.ok) return failed(guard.code === 'not-repo' ? 'not-found' : guard.code);
    const head = await runner.run(gitBranch(path));
    if (!head.ok) return failed(head.code);
    const branch = gitBranchOf(text(head.value));
    if (branch === null) {
      // Detached HEAD: there is no branch to ask GitHub about.
      issue = 'no-branch';
      return { kind: 'error', reason: 'not-found' };
    }
    const list = await runner.run(ghRunList(slug, branch));
    if (!list.ok) {
      noteGh(list.code);
      return failed(list.code);
    }
    noteGh(null);
    const rows = parseReply(runListSchema, list.value);
    if (rows === null) {
      issue = 'invalid';
      log('[companion] ci run list invalid');
      return { kind: 'error', reason: 'invalid' };
    }
    issue = null;
    const row = rows[0];
    // `--event=push` asks for push runs only; any other row (a fork's pull request) is not the user's CI.
    if (row?.event !== 'push') return { kind: 'none', branch };
    lastRun = { id: row.databaseId, branch, workflow: nameOrNull(row.workflowName) };
    return {
      kind: 'run',
      branch,
      row: { id: row.databaseId, branch: row.headBranch, status: row.status, conclusion: row.conclusion },
    };
  }

  async function poll(): Promise<void> {
    const repo = watched;
    if (polling || closed || state.kind === 'off' || repo === null) return;
    polling = true;
    lastPollStart = { repo, at: now() };
    const at = epoch;
    let input: CiInput;
    try {
      input = await pollOnce(repo);
    } catch {
      input = { kind: 'error', reason: 'failed' };
    } finally {
      polling = false;
    }
    if (isClosed()) return;
    // A restart while this poll ran: its result belongs to the old tracker; the new one (whose first timer found this
    // poll still running) is re-armed as it stands (`enable` while on changes nothing).
    if (at !== epoch) {
      if (isOn()) step({ kind: 'enable' });
      return;
    }
    // The red run's failure belongs to its branch: a poll that reports another one forgets it.
    if ((input.kind === 'run' || input.kind === 'none') && held !== null && held.branch !== input.branch) held = null;
    step(input);
    onChange();
  }

  function onSignal(ci: CiSignal): void {
    if (ci.kind === 'green') held = null;
    if (ci.kind !== 'red') {
      signal(ci);
      return;
    }
    const repo = watched;
    if (repo === null || held?.runId === ci.runId) return;
    // A red signal comes from a polled row, which set `lastRun`; the tracker's branch otherwise.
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
    if (away) step({ kind: 'away' });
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
    return { kind: 'ok', branch: gitBranchOf(text(head.value)), dirty: dirty.value };
  }

  async function resolveRepo(folder: string): Promise<RepoPick> {
    repoTicket += 1;
    pending = null;
    const ticket = repoTicket;
    const path = repoDirOf(folder);
    if (path === null) return { ok: false, code: 'invalid-path' };
    if (closed) return { ok: false, code: 'failed' };
    const guard = await guardRepo(path);
    if (!guard.ok) return { ok: false, code: guard.code };
    const origin = await runner.run(gitOriginUrl(path));
    if (!origin.ok) return { ok: false, code: origin.code === 'not-found' ? 'no-origin' : origin.code };
    // The URL may carry a credential: parsed here, never logged or stored.
    const candidate = slugOfRemoteUrl(text(origin.value));
    if (candidate === null) return { ok: false, code: 'not-github' };
    const view = await runner.run(ghRepoView(candidate));
    if (!view.ok) {
      noteGh(view.code);
      return { ok: false, code: view.code };
    }
    noteGh(null);
    const canonical = parseReply(repoViewSchema, view.value);
    const slug = canonical === null ? null : repoSlugOf(canonical.nameWithOwner);
    if (slug === null) return { ok: false, code: 'invalid' };
    if (isClosed()) return { ok: false, code: 'failed' };
    if (ticket !== repoTicket) return { ok: false, code: 'superseded' };
    const repo = { path, slug };
    pending = { ticket, at: now(), repo };
    return { ok: true, repo };
  }

  function confirmRepo(): RepoConfirm {
    const held = pending;
    pending = null;
    if (closed) return { ok: false, code: 'superseded' };
    if (held === null) return { ok: false, code: 'no-pending' };
    const age = now() - held.at;
    if (held.ticket !== repoTicket || age < 0 || age > DEV_REPO_CONFIRM_TTL_MS)
      return { ok: false, code: 'no-pending' };
    settings.set({ dev: { ...settings.get().dev, repo: held.repo } });
    sync();
    return { ok: true, repo: held.repo };
  }

  async function pickRepo(folder: string): Promise<RepoPick> {
    const resolved = await resolveRepo(folder);
    if (!resolved.ok) return resolved;
    const confirmed = confirmRepo();
    return confirmed.ok ? confirmed : { ok: false, code: 'superseded' };
  }

  return {
    sync,
    agent() {
      if (!closed) step({ kind: 'agent' });
    },
    presence(next) {
      if (closed || next === away) return;
      away = next;
      step({ kind: next ? 'away' : 'back' });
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
    pickRepo,
    resolveRepo,
    confirmRepo,
    clearRepo() {
      if (closed) return;
      repoTicket += 1;
      pending = null;
      settings.set({ dev: { ...settings.get().dev, repo: null } });
      sync();
    },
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
export function startGitCi(make: () => GitCi, away: boolean | null): GitCi | undefined {
  let made: GitCi | undefined;
  try {
    made = make();
    made.sync();
    if (away !== null) made.presence(away);
    return made;
  } catch {
    made?.close();
    return undefined;
  }
}
