// The git / GitHub Actions service (ADR 019, plan M4-14) around the pure tracker `core/dev/ci.ts` and the runner
// `exec.ts` (the only spawn site):
// - Watcher: one timer at most, armed only from `ciStep`'s `pollInMs` (none while CI is off, no repo is picked, or the
//   user is away: the character asleep, the session locked, the PC suspended — `ciAwayOf`, fed after every stage
//   dispatch). A poll reads the branch (`rev-parse`; detached → no branch, no `gh` call), then `gh run list` for it,
//   parses the row with zod and steps the tracker; its `ci` signals go to the stage like hook signals
//   (`StageController.devEvent`). Claude Code hook signals reach the tracker as `agent` (active cadence).
// - Failure reader: once per red run id, `gh run view --json jobs` (first failed job + step, `cleanName` ≤
//   `CI_NAME_MAX`), then the red signal (so the notice can name them), then `--log-failed` through `ciLogTail` (ADR 019
//   §4). Kept in memory for that run only; a green, a repo / setting change or quit forgets it.
// - Probes for the settings / `get_dev_status`: `gh auth status`, branch + dirty count. `unsupported-git` (git < 2.42,
//   refused by the runner) is a state here, never a crash.
// - Repo pick: folder → `repoPathSchema` → `remote get-url origin` → github.com slug → `gh repo view <slug>` → the
//   canonical slug, stored as `dev.repo`. M4-16 calls it from the settings IPC (the folder dialog lives there).
// Nothing from git or gh output is logged; names and the log tail are untrusted text for M4-15's `dataBlock('ci-log')`.
import { z } from 'zod';
import {
  CI_JOBS_MAX,
  CI_LOG_TAIL_MAX,
  CI_NAME_MAX,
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
  gitBranchOf,
  gitDirtyCount,
  gitOriginUrl,
  type RepoDir,
  repoDirOf,
  type RepoSlug,
  repoSlugOf,
  slugOfRemoteUrl,
} from './exec.ts';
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

/** ANSI OSC (`ESC ] … BEL` / `ESC ] … ESC \`, or unterminated up to the next ESC / BEL). Linear: the body excludes ESC. */
const ANSI_OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/gu;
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
  | { readonly kind: 'error'; readonly code: ExecFailure };

/** What the last poll ran into (null = fine or not polled yet); `unsupported-git` = git < 2.42. */
export type WatchIssue = ExecFailure | 'no-branch' | 'invalid' | null;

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

export type RepoPickCode =
  /** Not a canonical drive-absolute folder (`repoPathSchema`). */
  | 'invalid-path'
  /** Not a git repo, or no `origin` remote. */
  | 'no-origin'
  /** `origin` is not a github.com `owner/name` URL. */
  | 'not-github'
  /** `gh repo view` answered outside its schema. */
  | 'invalid'
  /** From the runner; `not-found` from `gh repo view`: GitHub does not know the repo (or the login cannot see it). */
  | ExecFailure;

export type RepoPick =
  | { readonly ok: true; readonly repo: { readonly path: string; readonly slug: string } }
  | { readonly ok: false; readonly code: RepoPickCode };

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
  /** Validates the folder, finds its GitHub slug, stores `dev.repo` and syncs the watcher. */
  pickRepo(path: string): Promise<RepoPick>;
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

/** The tracker's error reason for a runner failure. */
const REASON_OF: Readonly<Record<ExecFailure, CiErrorReason>> = {
  'not-installed': 'failed',
  'unsupported-git': 'failed',
  'not-authed': 'not-authed',
  'not-found': 'not-found',
  'rate-limited': 'rate-limited',
  failed: 'failed',
  timeout: 'timeout',
  'too-large': 'invalid',
};

interface Watched {
  readonly path: RepoDir;
  readonly slug: RepoSlug;
}

interface HeldFailure {
  readonly runId: WatchedRunId;
  readonly done: Promise<CiFailure>;
}

const text = (bytes: Uint8Array): string => new TextDecoder('utf-8').decode(bytes).trim();

export function createGitCi({ runner, settings, now, signal, log, schedule = defaultSchedule }: GitCiOptions): GitCi {
  let state: CiState = CI_OFF;
  let cancel: (() => void) | null = null;
  let watched: Watched | null = null;
  /** Bumped on every watcher restart: a poll or read that started before it is dropped. */
  let epoch = 0;
  let polling = false;
  let away = false;
  let closed = false;
  let gh: GhState = 'unknown';
  let issue: WatchIssue = null;
  /** The newest row's run id and cleaned workflow name (for the failure of that run). */
  let lastRun: { readonly id: number; readonly workflow: string | null } | null = null;
  let held: HeldFailure | null = null;
  // Read through functions after an `await`: TS keeps the narrowing from before it, the values may have changed.
  const isClosed = (): boolean => closed;
  const isOn = (): boolean => state.kind === 'on';

  const arm = (ms: number | null): void => {
    cancel?.();
    cancel = null;
    if (ms === null || closed) return;
    cancel = schedule(() => {
      cancel = null;
      void poll();
    }, ms);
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

  const failed = (code: ExecFailure): CiInput => {
    issue = code;
    return { kind: 'error', reason: REASON_OF[code] };
  };

  async function pollOnce({ path, slug }: Watched): Promise<CiInput> {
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
    if (row === undefined) return { kind: 'none', branch };
    lastRun = { id: row.databaseId, workflow: nameOrNull(row.workflowName) };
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
    step(input);
  }

  function onSignal(ci: CiSignal): void {
    if (ci.kind === 'green') held = null;
    if (ci.kind !== 'red') {
      signal(ci);
      return;
    }
    const repo = watched;
    if (repo === null || held?.runId === ci.runId) return;
    const workflow = lastRun?.id === ci.runId ? lastRun.workflow : null;
    const unread: CiFailure = { runId: ci.runId, workflow, job: null, step: null, log: '' };
    // The runner resolves every failure as a result; a throw would be a bug here, kept from becoming an unhandled
    // rejection (the failure then has no names and no log).
    held = { runId: ci.runId, done: readFailure(repo, ci, workflow, epoch).catch(() => unread) };
  }

  /** Jobs → the red signal → the log; each read at most once for this run id. */
  async function readFailure(
    { slug }: Watched,
    red: CiSignal,
    workflow: string | null,
    at: number,
  ): Promise<CiFailure> {
    const jobs = await runner.run(ghRunJobs(slug, red.runId));
    const parsed = jobs.ok ? parseReply(jobsSchema, jobs.value) : null;
    if (jobs.ok && parsed === null) log('[companion] ci jobs invalid');
    const names = parsed === null ? { job: null, step: null } : failedNames(parsed.jobs);
    if (!closed && at === epoch) signal(red);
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

  async function checkGh(): Promise<GhState> {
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

  async function probe(): Promise<GitProbe> {
    const { repo } = settings.get().dev;
    const path = repo === null ? null : repoDirOf(repo.path);
    if (path === null || closed) return { kind: 'no-repo' };
    const head = await runner.run(gitBranch(path));
    if (!head.ok) return { kind: 'error', code: head.code };
    const dirty = await runner.run(gitDirtyCount(path));
    if (!dirty.ok) return { kind: 'error', code: dirty.code };
    return { kind: 'ok', branch: gitBranchOf(text(head.value)), dirty: dirty.value };
  }

  async function pickRepo(folder: string): Promise<RepoPick> {
    const path = repoDirOf(folder);
    if (path === null) return { ok: false, code: 'invalid-path' };
    if (closed) return { ok: false, code: 'failed' };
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
    const repo = { path, slug };
    settings.set({ dev: { ...settings.get().dev, repo } });
    sync();
    return { ok: true, repo };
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
    pickRepo,
    clearRepo() {
      if (closed) return;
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
