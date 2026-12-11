// The one `child_process` user in the app (ADR 019 §2, plan M4-13; `.claude/rules/security.md` «Processes»): the
// read-only `git` / `gh` calls of the git/CI watcher. Nothing else can be spawned:
// - executables: `git.exe` / `gh.exe` resolved once, on first use, to absolute paths from the absolute (drive-letter)
//   `PATH` entries only; never the current folder, a relative or a UNC entry; missing → `not-installed`;
// - argv: only from the named builders below (a command is minted here and checked by identity in `run`); their
//   inputs are branded values validated here (`RepoDir`, `RepoSlug`, `GitBranch`) or a core `WatchedRunId`, and each
//   builder checks them again at runtime (a cast cannot smuggle an option in);
// - `spawn(abs, argv, {shell: false, windowsHide: true, cwd: <app's own dir>, env: <allow-list>})`, a per-call
//   timeout that kills the child, stdout bounded (refused over the cap, or the last N bytes for the log, or only a
//   line count for `status`), stderr read only to classify a failure. Neither stream is ever logged;
// - a call settles on the child's `close`, or once its pipes have been silent `EXEC_EXIT_DRAIN_MS` after its `exit`
//   (a grandchild that inherited them: on Linux `close` waits for it, on Windows it does not; every chunk read after
//   `exit` restarts the wait), then both pipes are destroyed. Same result on every platform; the per-call timeout
//   still bounds it all.
// Git hardening (M4-08 results, beyond ADR 019 §2): every repo call carries `-c core.fsmonitor=false -c
// core.hooksPath=NUL --no-optional-locks --attr-source=<empty tree>` (`status` also `--ignore-submodules=all`), so
// a repo's `.git/config` fsmonitor, a `post-index-change` hook, an in-tree `.gitattributes` filter and submodule
// configs run nothing. `--attr-source` needs git ≥ 2.42: older git is refused (`unsupported-git`), never run without
// it. A `.git` that arrived with the folder (a zip or a copy, not a clone) is checked before any git call by
// `repo-guard.ts` (local git dirs, no `include` / `attributesFile` / UNC value in its config, no `filter=` in
// `info/attributes`, no alternates), then `gitDirs` confirms git uses the dirs it checked (M4-13/14 security review).
// The repo slug at pick time (ADR 019 §1 deviation): the runner's cwd is never the repo, so `gh repo view` cannot
// infer it. `gitOriginUrl` reads `remote get-url origin` (hardened), `slugOfRemoteUrl` keeps only a github.com slug,
// and `ghRepoView(slug)` asks GitHub for the canonical `nameWithOwner` (a renamed / transferred repo).
import { spawn as nodeSpawn } from 'node:child_process'; // security-ok: the ADR 019 runner, the app's only spawn site
import { statSync } from 'node:fs';
import { win32 } from 'node:path';
import {
  CI_LOG_READ_MAX,
  CI_LOG_TIMEOUT_MS,
  EXEC_EXIT_DRAIN_MS,
  EXEC_JSON_MAX,
  EXEC_STDERR_SCAN_MAX,
  EXEC_TIMEOUT_MS,
  GIT_BRANCH_MAX,
} from '../../content/dev.ts';
import type { z } from 'zod';
import type { WatchedRunId } from '../../core/dev/ci.ts';
import { repoPathSchema, repoSlugSchema } from './repo-rules.ts';

// ---- Validated inputs ----
declare const brand: unique symbol;
/** A canonical drive-absolute repo folder (`repoPathSchema`, the settings rule). */
export type RepoDir = string & { readonly [brand]: 'RepoDir' };
/** `owner/name` (`repoSlugSchema`): never starts with `-`. */
export type RepoSlug = string & { readonly [brand]: 'RepoSlug' };
/** A branch name by `git check-ref-format --branch`-style rules, never starting with `-`, never `HEAD`. */
export type GitBranch = string & { readonly [brand]: 'GitBranch' };

export const repoDirOf = (value: string): RepoDir | null =>
  repoPathSchema.safeParse(value).success ? (value as RepoDir) : null;

export const repoSlugOf = (value: string): RepoSlug | null =>
  repoSlugSchema.safeParse(value).success ? (value as RepoSlug) : null;

/** Characters git refuses in a ref (`check-ref-format`): controls, space, DEL, `~ ^ : ? * [ \`. */
const REF_FORBIDDEN = /[\u0000-\u0020\u007f~^:?*[\\]/u;

/**
 * A branch name as `git check-ref-format --branch` accepts it, plus: never a leading `-` (an option), never `HEAD`
 * (detached: no branch to ask about) and at most `GIT_BRANCH_MAX` characters. Null otherwise.
 */
export function gitBranchOf(value: string): GitBranch | null {
  if (value.length === 0 || value.length > GIT_BRANCH_MAX) return null;
  if (value.startsWith('-') || value === 'HEAD' || value === '@') return null;
  if (REF_FORBIDDEN.test(value) || value.includes('..') || value.includes('@{')) return null;
  if (value.endsWith('.')) return null;
  const parts = value.split('/');
  const badPart = parts.some((part) => part === '' || part.startsWith('.') || part.endsWith('.lock'));
  return badPart ? null : (value as GitBranch);
}

/** Owner and name of a github.com remote: `https://github.com/o/n(.git)`, `ssh://git@github.com/o/n`, `git@github.com:o/n`. */
const SCP_REMOTE = /^git@github\.com:(?<path>[^/]+\/[^/]+)$/iu;
const GITHUB_HOST = 'github.com';
const URL_REMOTE_PROTOCOLS: readonly string[] = ['https:', 'ssh:'];
const GIT_SUFFIX = /(?:\.git)?\/?$/u;

/**
 * The `owner/name` slug of an `origin` URL that points at github.com (any other host, port, path depth or a slug that
 * fails `repoSlugSchema` → null). Credentials in the URL are ignored, never kept. The result is only a candidate:
 * `ghRepoView` confirms it.
 */
export function slugOfRemoteUrl(url: string): RepoSlug | null {
  const text = url.trim();
  const scp = SCP_REMOTE.exec(text)?.groups?.['path'];
  if (scp !== undefined) return repoSlugOf(scp.replace(GIT_SUFFIX, ''));
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (!URL_REMOTE_PROTOCOLS.includes(parsed.protocol) || parsed.hostname !== GITHUB_HOST || parsed.port !== '') {
    return null;
  }
  return repoSlugOf(parsed.pathname.slice(1).replace(GIT_SUFFIX, ''));
}

// ---- Commands ----
export type ExecTool = 'git' | 'gh';
export type CommandName =
  | 'git-version'
  | 'git-dirs'
  | 'git-branch'
  | 'git-dirty'
  | 'git-origin'
  | 'gh-auth'
  | 'gh-repo'
  | 'gh-run-list'
  | 'gh-run-jobs'
  | 'gh-run-log';

/** What is kept of stdout: nothing (exit code only), a line count, the whole output under a cap, or the last bytes. */
export type OutputMode =
  | { readonly kind: 'none' }
  | { readonly kind: 'lines' }
  | { readonly kind: 'bounded'; readonly max: number }
  | { readonly kind: 'tail'; readonly max: number };
type ModeKind = OutputMode['kind'];

/** What `run` returns for each output mode. */
export type OutputOf<K extends ModeKind> = K extends 'none' ? null : K extends 'lines' ? number : Buffer;

declare const minted: unique symbol;
export interface ExecCommand<K extends ModeKind> {
  readonly [minted]: true;
  readonly name: CommandName;
  readonly tool: ExecTool;
  readonly argv: readonly string[];
  readonly output: Extract<OutputMode, { kind: K }>;
  readonly timeoutMs: number;
  /** A non-zero exit means `not-authed` (`gh auth status`), or is classified from stderr. */
  readonly nonZero: 'classify' | 'not-authed';
}

/** Commands built here: `run` refuses anything else, even a structurally identical object. */
const MINTED = new WeakSet<object>();

function command<K extends ModeKind>(
  name: CommandName,
  tool: ExecTool,
  argv: readonly string[],
  output: Extract<OutputMode, { kind: K }>,
  options: { readonly timeoutMs?: number; readonly nonZero?: 'classify' | 'not-authed' } = {},
): ExecCommand<K> {
  const built = Object.freeze({
    name,
    tool,
    argv: Object.freeze([...argv]),
    output: Object.freeze(output),
    timeoutMs: options.timeoutMs ?? EXEC_TIMEOUT_MS,
    nonZero: options.nonZero ?? 'classify',
  });
  MINTED.add(built);
  // The brand symbol is type-only; `MINTED` is the runtime proof that this module built the object.
  return built as ExecCommand<K>;
}

/** git's well-known empty tree: attributes are read from it, so an in-tree `.gitattributes` names no filter. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
/** First git with `--attr-source` (2.42). Older git is refused, never run without the flag. */
export const GIT_ATTR_SOURCE_MIN = { major: 2, minor: 42 } as const;

const bounded = { kind: 'bounded', max: EXEC_JSON_MAX } as const;

/** A branded input again at runtime (a cast elsewhere is not proof): the builders throw rather than spawn. */
function repoArg(repo: RepoDir): string {
  if (repoDirOf(repo) === null) throw new TypeError('not a repo dir');
  return repo;
}
function slugArg(slug: RepoSlug): string {
  if (repoSlugOf(slug) === null) throw new TypeError('not a repo slug');
  return slug;
}
function branchArg(branch: GitBranch): string {
  if (gitBranchOf(branch) === null) throw new TypeError('not a branch');
  return branch;
}

/** Every repo call: `-C <repo>` and the hardening of the M4-08 results. */
const gitIn = (repo: RepoDir): readonly string[] => [
  '-C',
  repoArg(repo),
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=NUL',
  '--no-optional-locks',
  `--attr-source=${EMPTY_TREE}`,
];

/** `git --version`: no repo; the runner checks it once before the first repo call. */
export const gitVersion = (): ExecCommand<'bounded'> => command('git-version', 'git', ['--version'], bounded);

/**
 * The git dir and the common dir, absolute (`--path-format=absolute`, git ≥ 2.31): runs no filter or hook. Checked
 * against `repo-guard.ts`'s own reading of the `.git` before any other repo call.
 */
export const gitDirs = (repo: RepoDir): ExecCommand<'bounded'> =>
  command(
    'git-dirs',
    'git',
    [...gitIn(repo), 'rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir'],
    bounded,
  );

/** The current branch (`HEAD` when detached). */
export const gitBranch = (repo: RepoDir): ExecCommand<'bounded'> =>
  command('git-branch', 'git', [...gitIn(repo), 'rev-parse', '--abbrev-ref', 'HEAD'], bounded);

/** Tracked files with changes: only the line count is kept. */
export const gitDirtyCount = (repo: RepoDir): ExecCommand<'lines'> =>
  command(
    'git-dirty',
    'git',
    [...gitIn(repo), 'status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=all'],
    { kind: 'lines' },
  );

/** The `origin` URL at repo pick (parsed by `slugOfRemoteUrl`, never logged: it may hold a credential). */
export const gitOriginUrl = (repo: RepoDir): ExecCommand<'bounded'> =>
  command('git-origin', 'git', [...gitIn(repo), 'remote', 'get-url', 'origin'], bounded);

/** Logged in to github.com: exit code only. */
export const ghAuthStatus = (): ExecCommand<'none'> =>
  command('gh-auth', 'gh', ['auth', 'status', '--hostname', 'github.com'], { kind: 'none' }, { nonZero: 'not-authed' });

/**
 * The canonical slug at repo pick: `slug` comes from `slugOfRemoteUrl`. Positional after `--` (gh's flag parser,
 * spf13/pflag, ends flags there; `repo view` takes at most one argument), though a slug never starts with `-` anyway.
 */
export const ghRepoView = (slug: RepoSlug): ExecCommand<'bounded'> =>
  command('gh-repo', 'gh', ['repo', 'view', '--json', 'nameWithOwner', '--', slugArg(slug)], bounded);

/** Fields of `gh run list --json` the tracker reads (M4-00 checked them on gh 2.92). */
export const RUN_LIST_FIELDS = 'databaseId,status,conclusion,workflowName,headBranch,event,createdAt,url';

/**
 * The newest **push** run on the branch: `--branch` alone also matches a fork's pull request from a branch of the same
 * name (someone else's code, M4-13/14 security review). Runs only a pull request triggers are not watched.
 */
export const ghRunList = (slug: RepoSlug, branch: GitBranch): ExecCommand<'bounded'> =>
  command(
    'gh-run-list',
    'gh',
    [
      'run',
      'list',
      `--repo=${slugArg(slug)}`,
      `--branch=${branchArg(branch)}`,
      '--event=push',
      '--limit',
      '1',
      '--json',
      RUN_LIST_FIELDS,
    ],
    bounded,
  );

/** A run id only from the core tracker (`WatchedRunId`); rechecked here as defence in depth. */
function runIdArg(id: WatchedRunId): string {
  if (!Number.isSafeInteger(id) || id < 1) throw new RangeError('not a watched run id');
  return String(id);
}

/** The red run's jobs and steps. */
export const ghRunJobs = (slug: RepoSlug, id: WatchedRunId): ExecCommand<'bounded'> =>
  command('gh-run-jobs', 'gh', ['run', 'view', runIdArg(id), `--repo=${slugArg(slug)}`, '--json', 'jobs'], bounded);

/** The red run's failed-step log: the last `CI_LOG_READ_MAX` bytes are kept. */
export const ghRunLogFailed = (slug: RepoSlug, id: WatchedRunId): ExecCommand<'tail'> =>
  command(
    'gh-run-log',
    'gh',
    ['run', 'view', runIdArg(id), `--repo=${slugArg(slug)}`, '--log-failed'],
    { kind: 'tail', max: CI_LOG_READ_MAX },
    { timeoutMs: CI_LOG_TIMEOUT_MS },
  );

// ---- Executables and environment ----
const EXE: Readonly<Record<ExecTool, string>> = { git: 'git.exe', gh: 'gh.exe' };
/** A drive-letter absolute folder (`C:\…`): no UNC share, device path, drive-relative or relative entry. */
const DRIVE_ABSOLUTE = /^[A-Za-z]:\\/u;

export type Executables = Readonly<Record<ExecTool, string | null>>;

/**
 * `git.exe` / `gh.exe` from the absolute `PATH` entries, first hit wins. An entry is used only when it is drive-absolute
 * after one pair of surrounding quotes is removed and holds no `%` (an unexpanded variable); `.`, relative, drive-
 * relative (`C:tools`) and UNC entries are skipped, and the current folder is never searched.
 */
export function resolveExecutables(pathValue: string | undefined, isFile: (file: string) => boolean): Executables {
  const dirs = (pathValue ?? '')
    .split(';')
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, '$1'))
    .filter((entry) => DRIVE_ABSOLUTE.test(entry) && !entry.includes('%'))
    .map((entry) => win32.normalize(entry));
  const find = (exe: string): string | null => {
    for (const dir of dirs) {
      const file = win32.join(dir, exe);
      if (DRIVE_ABSOLUTE.test(file) && isFile(file)) return file;
    }
    return null;
  };
  return { git: find(EXE.git), gh: find(EXE.gh) };
}

/** Variables passed through from main's env (ADR 019 §2), looked up in any case, written with these names. */
export const EXEC_ENV_PASS = [
  'SystemRoot',
  'PATH',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'TEMP',
  'TMP',
  'HOMEDRIVE',
  'HOMEPATH',
] as const;

/** Always set: no prompts, no update checks, no colour, no optional locks. */
export const EXEC_ENV_FIXED = {
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
  NO_COLOR: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
} as const;

/** The child's whole environment: the allow-list plus the fixed values; nothing else (no keys, `ELECTRON_*`, `NODE_*`). */
export function execEnv(source: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const byLower = new Map(Object.keys(source).map((name) => [name.toLowerCase(), name]));
  const env: Record<string, string> = {};
  for (const name of EXEC_ENV_PASS) {
    const key = byLower.get(name.toLowerCase());
    const value = key === undefined ? undefined : source[key];
    if (value !== undefined && !value.includes('\0')) env[name] = value;
  }
  return { ...env, ...EXEC_ENV_FIXED };
}

// ---- Runner ----
export type ExecFailure =
  | 'not-installed'
  | 'unsupported-git'
  | 'not-authed'
  | 'not-found'
  | 'rate-limited'
  | 'failed'
  | 'timeout'
  | 'too-large';

export type ExecResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: ExecFailure };

/** A child's stdout / stderr as the runner uses it (Node's `Readable` fits). */
export interface ExecStream {
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  destroy(): unknown;
}

/** The part of a spawned child the runner uses (Node's `ChildProcess` fits). */
export interface ExecChild {
  readonly stdout: ExecStream | null;
  readonly stderr: ExecStream | null;
  on(event: 'error', listener: (error: Error) => void): unknown;
  /** `exit`: the child itself ended (a grandchild may still hold its pipes); `close`: it ended and its pipes closed. */
  on(event: 'exit' | 'close', listener: (code: number | null) => void): unknown;
  kill(): boolean;
}

export interface ExecSpawnOptions {
  readonly shell: false;
  readonly windowsHide: true;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly stdio: readonly ['ignore', 'pipe', 'pipe'];
}

export type ExecSpawn = (file: string, args: readonly string[], options: ExecSpawnOptions) => ExecChild;

export interface ExecRunnerOptions {
  /** Main's environment (`process.env`): read once for `PATH` and the allow-list. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The app's own folder (never the repo): the child's cwd. */
  readonly cwd: string;
  /** Fixed text, command name and failure code only. */
  readonly log: (line: string) => void;
  readonly spawn?: ExecSpawn;
  readonly isFile?: (file: string) => boolean;
}

export interface ExecRunner {
  /** Resolved on first use (`installed` or `run`), once: `false` → the feature state `not-installed`. */
  installed(tool: ExecTool): boolean;
  run<K extends ModeKind>(cmd: ExecCommand<K>): Promise<ExecResult<OutputOf<K>>>;
  /** Quit: kills running children; later calls fail. */
  close(): void;
}

/** stderr → failure class (first match). Rate limits first: GitHub answers some with 403. */
const STDERR_CLASSES: readonly (readonly [ExecFailure, RegExp])[] = [
  ['rate-limited', /rate limit|HTTP 429/iu],
  ['not-authed', /HTTP 401|gh auth login|not logged in|authentication required|bad credentials/iu],
  [
    'not-found',
    /HTTP 404|not found|could not resolve to a repository|not a git repository|no such remote|could not find any workflow run/iu,
  ],
];
/** gh's exit code for «authentication required». */
const GH_EXIT_AUTH = 4;

/** A non-zero exit's class: from the exit code and stderr text, which goes no further than this function. */
export function classifyExit(tool: ExecTool, exitCode: number | null, stderr: string): ExecFailure {
  if (tool === 'gh' && exitCode === GH_EXIT_AUTH) return 'not-authed';
  return STDERR_CLASSES.find(([, pattern]) => pattern.test(stderr))?.[0] ?? 'failed';
}

const GIT_VERSION = /^git version (?<major>\d+)\.(?<minor>\d+)/u;

/** True when `git --version` output names git ≥ `GIT_ATTR_SOURCE_MIN`; unparsable → false. */
export function gitSupportsAttrSource(output: string): boolean {
  const groups = GIT_VERSION.exec(output.trim())?.groups;
  if (groups === undefined) return false;
  const major = Number(groups['major']);
  const minor = Number(groups['minor']);
  return (
    major > GIT_ATTR_SOURCE_MIN.major || (major === GIT_ATTR_SOURCE_MIN.major && minor >= GIT_ATTR_SOURCE_MIN.minor)
  );
}

// ---- Reading a reply ----
/** A reply's bytes as UTF-8 text (lossy), trimmed. */
export const decodeTrim = (bytes: Uint8Array): string => new TextDecoder('utf-8').decode(bytes).trim();

/** The parsed JSON of a bounded reply, or null (not UTF-8 JSON, or outside the schema). */
export function parseReply<T>(schema: z.ZodType<T>, bytes: Uint8Array): T | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const defaultIsFile = (file: string): boolean => statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

const defaultSpawn: ExecSpawn = (file, args, options) =>
  nodeSpawn(file, args, { ...options, stdio: [...options.stdio] });

const NEWLINE = 0x0a;

/** Keeps stdout as the mode says; `push` returns false when a bounded output passed its cap. */
function stdoutSink(mode: OutputMode): { push(chunk: Buffer): boolean; value(): Buffer | number | null } {
  switch (mode.kind) {
    case 'none':
      return { push: () => true, value: () => null };
    case 'lines': {
      let lines = 0;
      return {
        push(chunk) {
          for (const byte of chunk) if (byte === NEWLINE) lines += 1;
          return true;
        },
        value: () => lines,
      };
    }
    case 'bounded': {
      const chunks: Buffer[] = [];
      let size = 0;
      return {
        push(chunk) {
          size += chunk.length;
          if (size > mode.max) return false;
          chunks.push(chunk);
          return true;
        },
        value: () => Buffer.concat(chunks),
      };
    }
    case 'tail': {
      // A ring of chunks: the oldest are dropped once the rest still covers `max`, so memory stays ≈ max + one chunk.
      const chunks: Buffer[] = [];
      let size = 0;
      return {
        push(chunk) {
          chunks.push(chunk);
          size += chunk.length;
          for (let first = chunks[0]; first !== undefined && size - first.length >= mode.max; first = chunks[0]) {
            chunks.shift();
            size -= first.length;
          }
          return true;
        },
        value: () => {
          const all = Buffer.concat(chunks);
          return all.subarray(Math.max(0, all.length - mode.max));
        },
      };
    }
  }
}

export function createExecRunner({
  env,
  cwd,
  log,
  spawn = defaultSpawn,
  isFile = defaultIsFile,
}: ExecRunnerOptions): ExecRunner {
  if (!DRIVE_ABSOLUTE.test(cwd)) throw new Error('exec cwd must be a drive-absolute folder');
  const pathKey = Object.keys(env).find((name) => name.toLowerCase() === 'path');
  const pathValue = pathKey === undefined ? undefined : env[pathKey];
  /** Scanned on first use, once: the runner exists at every launch, and an idle one with dev off checks no file. */
  let scanned: Executables | null = null;
  const executables = (): Executables => (scanned ??= resolveExecutables(pathValue, isFile));
  const childEnv = execEnv(env);
  /** Running calls: each entry kills its child and settles its call as `failed` (quit). */
  const live = new Set<() => void>();
  let closed = false;
  /** git ≥ 2.42, checked once; a failed check is not cached (the next call asks again). */
  let gitChecked: boolean | null = null;

  const fail = <T>(name: CommandName, code: ExecFailure): ExecResult<T> => {
    log(`[companion] exec ${name} ${code}`);
    return { ok: false, code };
  };

  function spawnOnce<K extends ModeKind>(cmd: ExecCommand<K>, file: string): Promise<ExecResult<OutputOf<K>>> {
    return new Promise((resolve) => {
      const sink = stdoutSink(cmd.output);
      const stderr: Buffer[] = [];
      let stderrSize = 0;
      let settled = false;
      let child: ExecChild;
      let drain: ReturnType<typeof setTimeout> | undefined;
      /** The child's exit code once `exit` came; the drain waits for its pipes to go quiet. */
      let exited: { readonly code: number | null } | null = null;
      const settle = (result: ExecResult<OutputOf<K>>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(drain);
        live.delete(abort);
        // A grandchild may still hold the pipes: nothing more is read from them.
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve(result);
      };
      const stop = (code: ExecFailure): void => {
        if (settled) return;
        child.kill();
        settle(fail(cmd.name, code));
      };
      const abort = (): void => {
        stop('failed');
      };
      const timer = setTimeout(() => {
        stop('timeout');
      }, cmd.timeoutMs);
      try {
        child = spawn(file, cmd.argv, {
          shell: false,
          windowsHide: true,
          cwd,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        clearTimeout(timer);
        resolve(fail(cmd.name, 'failed'));
        return;
      }
      live.add(abort);
      /** After `exit`: (re)starts the quiet wait, so a pipe buffer read late (a stalled loop) is never cut off. */
      const armDrain = (): void => {
        if (settled || exited === null) return;
        const { code } = exited;
        clearTimeout(drain);
        drain = setTimeout(() => {
          finish(code);
        }, EXEC_EXIT_DRAIN_MS);
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return;
        if (!sink.push(chunk)) {
          stop('too-large');
          return;
        }
        armDrain();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (settled) return;
        armDrain();
        if (stderrSize >= EXEC_STDERR_SCAN_MAX) return;
        const kept = chunk.subarray(0, EXEC_STDERR_SCAN_MAX - stderrSize);
        stderr.push(kept);
        stderrSize += kept.length;
      });
      child.on('error', (error: Error) => {
        const missing = 'code' in error && error.code === 'ENOENT';
        settle(fail(cmd.name, missing ? 'not-installed' : 'failed'));
      });
      const finish = (exitCode: number | null): void => {
        if (settled) return;
        if (exitCode === 0) {
          // `OutputOf<K>` is the sink's value for `cmd.output.kind` (`stdoutSink` switches on the same kind).
          settle({ ok: true, value: sink.value() as OutputOf<K> });
          return;
        }
        const code =
          cmd.nonZero === 'not-authed'
            ? 'not-authed'
            : classifyExit(cmd.tool, exitCode, Buffer.concat(stderr).toString('utf8'));
        settle(fail(cmd.name, code));
      };
      child.on('exit', (exitCode: number | null) => {
        if (exited !== null) return;
        exited = { code: exitCode };
        armDrain();
      });
      child.on('close', finish);
    });
  }

  async function gitReady(file: string): Promise<ExecFailure | null> {
    if (gitChecked === null) {
      const version = await spawnOnce(gitVersion(), file);
      if (!version.ok) return version.code;
      gitChecked = gitSupportsAttrSource(version.value.toString('utf8'));
    }
    return gitChecked ? null : 'unsupported-git';
  }

  return {
    installed: (tool) => executables()[tool] !== null,
    async run(cmd) {
      if (!MINTED.has(cmd)) throw new TypeError('exec: not a command from a named builder');
      if (closed) return fail(cmd.name, 'failed');
      const file = executables()[cmd.tool];
      if (file === null) return fail(cmd.name, 'not-installed');
      if (cmd.tool === 'git' && cmd.name !== 'git-version') {
        const refused = await gitReady(file);
        if (refused !== null) return fail(cmd.name, refused);
      }
      return spawnOnce(cmd, file);
    },
    close() {
      closed = true;
      for (const abort of [...live]) abort();
      live.clear();
    },
  };
}
