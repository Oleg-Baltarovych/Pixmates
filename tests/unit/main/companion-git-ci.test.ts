// The git / CI service (ADR 019, plan M4-14) over a fake runner and a fake one-timer schedule: exact argv per call
// (the real builders), the watcher driven only by `ciStep` (baseline silence, red once per run with one failure read,
// green after red, poll delays, nothing while off / without a repo / away), detached HEAD and unsupported git as
// states, gh JSON refused outside its schema, the probes, the repo pick (happy path and every refusal), the quit (the
// log text pipeline: `companion-ci-log.test.ts`). No real git or gh runs here.
import { describe, expect, it } from 'vitest';
import {
  CI_ACTIVE_WINDOW_MS,
  CI_NAME_MAX,
  CI_POLL_ACTIVE_MS,
  CI_POLL_IDLE_MS,
  CI_POLL_STUCK_MS,
  DEV_REPO_CONFIRM_TTL_MS,
} from '../../../src/content/dev.ts';
import type { DevSignal } from '../../../src/core/dev/signals.ts';
import {
  type CommandName,
  EMPTY_TREE,
  type ExecCommand,
  type ExecFailure,
  type ExecResult,
  type ExecRunner,
  type ExecTool,
  type OutputMode,
  type OutputOf,
  RUN_LIST_FIELDS,
} from '../../../src/main/companion/exec.ts';
import { ciPollLine, createGitCi, failedNames, type GitCi, startGitCi } from '../../../src/main/companion/git-ci.ts';
import type { RepoFs } from '../../../src/main/companion/repo-guard.ts';
import { DEFAULT_SETTINGS, type Settings } from '../../../src/main/storage/settings.ts';

const REPO_PATH = 'C:\\work\\repo';
const SLUG = 'octo/app';
const HARDENED = [
  '-C',
  REPO_PATH,
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=NUL',
  '--no-optional-locks',
  `--attr-source=${EMPTY_TREE}`,
];
const ARGV = {
  dirs: [...HARDENED, 'rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir'],
  branch: [...HARDENED, 'rev-parse', '--abbrev-ref', 'HEAD'],
  dirty: [...HARDENED, 'status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=all'],
  origin: [...HARDENED, 'remote', 'get-url', 'origin'],
  list: (branch = 'main', slug = SLUG) => [
    'run',
    'list',
    `--repo=${slug}`,
    `--branch=${branch}`,
    '--event=push',
    '--limit',
    '1',
    '--json',
    RUN_LIST_FIELDS,
  ],
  jobs: (id: number) => ['run', 'view', String(id), `--repo=${SLUG}`, '--json', 'jobs'],
  log: (id: number) => ['run', 'view', String(id), `--repo=${SLUG}`, '--log-failed'],
  auth: ['auth', 'status', '--hostname', 'github.com'],
  repoView: (slug: string) => ['repo', 'view', '--json', 'nameWithOwner', '--', slug],
} as const;

type Reply = ExecResult<Buffer | number | null>;
const ok = (value: string | Buffer | number | null): Reply => ({
  ok: true,
  value: typeof value === 'string' ? Buffer.from(value, 'utf8') : value,
});
const fail = (code: ExecFailure): Reply => ({ ok: false, code });

interface Row {
  readonly databaseId: number;
  readonly status: string;
  readonly conclusion: string;
  readonly workflowName: string;
  readonly headBranch: string;
  readonly event: string;
  readonly createdAt: string;
  readonly url: string;
}
const WALL_START = '2026-12-07T12:00:00Z';
const row = (id: number, conclusion: string, overrides: Partial<Row> = {}): Row => ({
  databaseId: id,
  status: conclusion === '' ? 'in_progress' : 'completed',
  conclusion,
  workflowName: 'CI',
  headBranch: 'main',
  event: 'push',
  createdAt: '2026-12-07T10:00:00Z',
  url: `https://github.com/${SLUG}/actions/runs/${String(id)}`,
  ...overrides,
});
const list = (...rows: readonly object[]): Reply => ok(JSON.stringify(rows));
const JOBS = {
  jobs: [
    { name: 'lint', conclusion: 'success', steps: [{ name: 'eslint', conclusion: 'success' }] },
    {
      name: 'test',
      conclusion: 'failure',
      databaseId: 7,
      steps: [
        { name: 'checkout', conclusion: 'success', number: 1 },
        { name: 'pnpm test', conclusion: 'failure', number: 2 },
      ],
    },
  ],
};

interface Call {
  readonly name: CommandName;
  readonly tool: ExecTool;
  readonly argv: readonly string[];
  readonly output: OutputMode['kind'];
}

/** A fake runner: replies per command name (the last one set stays), every call recorded. */
function fakeRunner() {
  const replies = new Map<CommandName, Reply>([
    ['git-branch', ok('main\n')],
    ['git-dirty', ok(2)],
    ['git-origin', ok(`https://github.com/${SLUG}.git\n`)],
    ['gh-auth', ok(null)],
    ['gh-repo', ok(JSON.stringify({ nameWithOwner: SLUG }))],
    ['gh-run-list', list()],
    ['gh-run-jobs', ok(JSON.stringify(JOBS))],
    ['gh-run-log', ok('test\tpnpm test\t\u001b[31mFAIL\u001b[0m expected 1\r\n')],
  ]);
  const calls: Call[] = [];
  const installed: Record<ExecTool, boolean> = { git: true, gh: true };
  /** Calls of these commands wait until the test opens the gate. */
  const gates = new Map<CommandName, Promise<void>>();
  let closed = 0;
  const runner: ExecRunner = {
    installed: (tool) => installed[tool],
    async run<K extends OutputMode['kind']>(cmd: ExecCommand<K>): Promise<ExecResult<OutputOf<K>>> {
      calls.push({ name: cmd.name, tool: cmd.tool, argv: cmd.argv, output: cmd.output.kind });
      await gates.get(cmd.name);
      // `git-dirs` names the `.git` of the repo it was asked about (`-C <repo>`), as git prints it, unless a test set it.
      const dirs = `${(cmd.argv[1] ?? '').replaceAll('\\', '/')}/.git\n`;
      const fallback = cmd.name === 'git-dirs' ? ok(dirs + dirs) : fail('failed');
      const reply = replies.get(cmd.name) ?? fallback;
      // The fake answers by command name with the value kind that command's output mode yields (set per test).
      return reply as ExecResult<OutputOf<K>>;
    },
    close: () => {
      closed += 1;
    },
  };
  return {
    runner,
    calls,
    replies,
    installed,
    closed: () => closed,
    names: () => calls.map((call) => call.name),
    /** Holds every later call of `name` until the returned function is called. */
    gate(name: CommandName): () => void {
      let open = (): void => undefined;
      gates.set(
        name,
        new Promise<void>((resolve) => {
          open = () => {
            gates.delete(name);
            resolve();
          };
        }),
      );
      return () => {
        open();
      };
    },
  };
}

/**
 * The repo guard's file system: a plain repo (`<repo>\.git` a folder, no `commondir`, config or attributes files)
 * unless a test puts a file in `files` or marks an entry.
 */
function fakeRepoFs() {
  const files = new Map<string, string>();
  const entries = new Map<string, 'dir' | 'file' | 'other' | null>();
  const reals = new Map<string, string>();
  const kindOf = (path: string): 'dir' | 'file' | 'other' | null => {
    if (entries.has(path)) return entries.get(path) ?? null;
    if (files.has(path)) return 'file';
    // Any folder up to and including a `.git`; inside one, only the folders holding a planted file.
    if ([...files.keys()].some((other) => other.startsWith(`${path}\\`))) return 'dir';
    return path.includes('\\.git\\') ? null : 'dir';
  };
  const fs: RepoFs = {
    entry: (path) => Promise.resolve(kindOf(path)),
    // `refs/` and `objects/pack/` are empty here (the walk itself is covered in companion-repo-guard.test.ts).
    list: (path) => Promise.resolve(kindOf(path) === 'dir' ? { kind: 'ok', entries: [] } : { kind: 'missing' }),
    read: (path) => {
      const content = files.get(path);
      return Promise.resolve(
        content === undefined ? { kind: 'missing' } : { kind: 'ok', bytes: Buffer.from(content, 'utf8') },
      );
    },
    real: (path) => Promise.resolve(reals.get(path) ?? path),
  };
  return { fs, files, entries, reals };
}

/** The one-timer schedule: at most one live timer (the service cancels before it arms). */
function fakeSchedule() {
  const timers: { run: () => void; ms: number; live: boolean }[] = [];
  const live = () => timers.filter((timer) => timer.live);
  return {
    schedule: (run: () => void, ms: number) => {
      const timer = { run, ms, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    live,
    /** The live timer's delay, or null when none is armed (and never more than one). */
    delay(): number | null {
      const armed = live();
      expect(armed.length).toBeLessThanOrEqual(1);
      return armed[0]?.ms ?? null;
    },
    fire() {
      const armed = live();
      expect(armed).toHaveLength(1);
      const [timer] = armed;
      if (timer === undefined) throw new Error('no timer');
      timer.live = false;
      timer.run();
    },
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function rig(dev: Partial<Settings['dev']> = {}) {
  let stored: Settings = { ...DEFAULT_SETTINGS, dev: { ...DEFAULT_SETTINGS.dev, ...dev } };
  const settings = {
    get: () => stored,
    set: (change: Partial<Settings>) => {
      stored = { ...stored, ...change };
    },
  };
  const fake = fakeRunner();
  const repoFs = fakeRepoFs();
  const timers = fakeSchedule();
  let clock = 1_000_000;
  /** The PC's wall clock: rows default to two hours before it (an old run). */
  let wall = Date.parse(WALL_START);
  const signals: DevSignal[] = [];
  const logs: string[] = [];
  const devLogs: string[] = [];
  /** Runs inside the signal call (what the stage would do synchronously, e.g. the notice reading the names). */
  const during: { fn?: (signal: DevSignal) => void } = {};
  const ci: GitCi = createGitCi({
    runner: fake.runner,
    settings,
    now: () => clock,
    wallNow: () => wall,
    signal: (signal) => {
      signals.push(signal);
      during.fn?.(signal);
    },
    log: (line) => logs.push(line),
    devTrace: (trace) => devLogs.push(ciPollLine(trace)),
    schedule: timers.schedule,
    repoFs: repoFs.fs,
  });
  /** Moves the clock to the live timer's due time, fires it and lets the poll finish. */
  const poll = async (): Promise<void> => {
    const due = timers.delay() ?? 0;
    clock += due;
    wall += due;
    timers.fire();
    await settle();
  };
  return {
    ci,
    fake,
    repoFs,
    timers,
    signals,
    logs,
    devLogs,
    settings,
    poll,
    onSignal: (fn: (signal: DevSignal) => void) => {
      during.fn = fn;
    },
    advance: (ms: number) => {
      clock += ms;
      wall += ms;
    },
    /** gh's `createdAt` for a run created `ms` before the wall clock now. */
    createdAgo: (ms: number) => new Date(wall - ms).toISOString(),
  };
}

const WATCHING = { ci: true, repo: { path: REPO_PATH, slug: SLUG } } as const;

/** A watching rig after its first (baseline) poll with no run on the branch. */
async function watching() {
  const r = rig(WATCHING);
  r.ci.sync();
  await r.poll();
  r.fake.calls.length = 0;
  return r;
}

describe('watcher: on / off', () => {
  it('stays off by default and without a repo: no timer, no spawn', () => {
    for (const dev of [{}, { ci: true }, { repo: WATCHING.repo }]) {
      const r = rig(dev);
      r.ci.sync();
      r.ci.agent();
      r.ci.presence('away');
      r.ci.presence('here');
      expect(r.timers.delay()).toBeNull();
      expect(r.fake.calls).toEqual([]);
      expect(r.ci.status()).toEqual({ watching: false, gh: 'unknown', issue: null });
    }
  });

  it('polls at once when CI is on with a repo: the branch, then the newest run on it (exact argv)', async () => {
    const r = rig(WATCHING);
    r.ci.sync();
    expect(r.timers.delay()).toBe(0);
    await r.poll();
    expect(r.fake.calls).toEqual([
      { name: 'git-dirs', tool: 'git', argv: ARGV.dirs, output: 'bounded' },
      { name: 'git-branch', tool: 'git', argv: ARGV.branch, output: 'bounded' },
      { name: 'gh-run-list', tool: 'gh', argv: ARGV.list(), output: 'bounded' },
    ]);
    expect(r.ci.status()).toEqual({ watching: true, gh: 'ok', issue: null });
    expect(r.timers.delay()).toBe(CI_POLL_IDLE_MS);
  });

  it('a second sync with the same settings changes nothing; CI off stops the timer', async () => {
    const r = await watching();
    r.ci.sync();
    expect(r.timers.delay()).toBe(CI_POLL_IDLE_MS);
    r.settings.set({ dev: { ...r.settings.get().dev, ci: false } });
    r.ci.sync();
    expect(r.timers.delay()).toBeNull();
    expect(r.ci.status().watching).toBe(false);
  });
});

describe('watcher: CI toggled off and on (M4-24)', () => {
  it('re-enabling the same repo waits for CI_POLL_ACTIVE_MS since the last poll: no gh spawn per toggle', async () => {
    const r = await watching();
    const toggle = (ci: boolean): void => {
      r.settings.set({ dev: { ...r.settings.get().dev, ci } });
      r.ci.sync();
    };
    for (let i = 0; i < 5; i++) {
      toggle(false);
      toggle(true);
    }
    expect(r.timers.delay()).toBe(CI_POLL_ACTIVE_MS);
    await settle();
    expect(r.fake.calls).toEqual([]);
    r.advance(10_000);
    toggle(false);
    toggle(true);
    expect(r.timers.delay()).toBe(CI_POLL_ACTIVE_MS - 10_000);
    await r.poll();
    expect(r.fake.calls.map((c) => c.name)).toEqual(['git-dirs', 'git-branch', 'gh-run-list']);
  });

  it('the same repo spelled in another case is still throttled (M4-24 re-review)', async () => {
    const r = await watching();
    r.settings.set({
      dev: { ...r.settings.get().dev, ci: false, repo: { path: REPO_PATH.toUpperCase(), slug: SLUG.toUpperCase() } },
    });
    r.ci.sync();
    r.settings.set({ dev: { ...r.settings.get().dev, ci: true } });
    r.ci.sync();
    expect(r.timers.delay()).toBe(CI_POLL_ACTIVE_MS);
  });

  it('another repo is still polled at once', async () => {
    const r = await watching();
    r.settings.set({ dev: { ...r.settings.get().dev, repo: { path: 'C:\\work\\other', slug: 'octo/other' } } });
    r.ci.sync();
    expect(r.timers.delay()).toBe(0);
  });
});

describe('watcher: signals (driven by ciStep)', () => {
  it('the first look at a branch is a silent baseline, even for a red run (no failure read)', async () => {
    const r = rig(WATCHING);
    r.fake.replies.set('gh-run-list', list(row(10, 'failure')));
    r.ci.sync();
    await r.poll();
    expect(r.signals).toEqual([]);
    expect(r.fake.names()).toEqual(['git-dirs', 'git-branch', 'gh-run-list']);
    expect(r.ci.hasFailure()).toBe(false);
  });

  it('a new red run: jobs read, the red signal, the log read — once per run id', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-list', list(row(11, 'failure')));
    await r.poll();
    expect(r.signals).toEqual([{ source: 'ci', kind: 'red', runId: 11 }]);
    expect(r.fake.calls.slice(3)).toEqual([
      { name: 'gh-run-jobs', tool: 'gh', argv: ARGV.jobs(11), output: 'bounded' },
      { name: 'gh-run-log', tool: 'gh', argv: ARGV.log(11), output: 'tail' },
    ]);
    expect(r.ci.hasFailure()).toBe(true);
    await expect(r.ci.failure()).resolves.toEqual({
      runId: 11,
      workflow: 'CI',
      job: 'test',
      step: 'pnpm test',
      log: 'test\tpnpm test\tFAIL expected 1',
    });
    r.fake.calls.length = 0;
    await r.poll();
    await r.poll();
    expect(r.signals).toHaveLength(1);
    expect(r.fake.names()).toEqual(['git-dirs', 'git-branch', 'gh-run-list', 'git-dirs', 'git-branch', 'gh-run-list']);
  });

  it('failureNames (M4-17): the red run’s names are there when its signal goes out; another run or after green: null', async () => {
    const r = await watching();
    const atSignal: unknown[] = [];
    r.onSignal((signal) => {
      if (signal.source === 'ci') atSignal.push(r.ci.failureNames(signal.runId));
    });
    r.fake.replies.set('gh-run-list', list(row(11, 'failure')));
    await r.poll();
    expect(atSignal).toEqual([{ workflow: 'CI', job: 'test', step: 'pnpm test' }]);
    const red = r.signals[0];
    if (red?.source !== 'ci') throw new Error('no ci signal');
    expect(r.ci.failureNames(red.runId)).toEqual({ workflow: 'CI', job: 'test', step: 'pnpm test' });
    r.fake.replies.set('gh-run-list', list(row(12, 'success')));
    await r.poll();
    expect(r.ci.failureNames(red.runId)).toBeNull();
  });

  it('green after red plays once and forgets the failure; green without a red is silent', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-list', list(row(12, 'success')));
    await r.poll();
    expect(r.signals).toEqual([]);
    r.fake.replies.set('gh-run-list', list(row(13, 'failure')));
    await r.poll();
    r.fake.replies.set('gh-run-list', list(row(14, 'success')));
    await r.poll();
    expect(r.signals.map((signal) => signal.kind)).toEqual(['red', 'green']);
    expect(r.ci.hasFailure()).toBe(false);
    await expect(r.ci.failure()).resolves.toBeNull();
  });

  it('a run in progress plays running and keeps the active cadence', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-list', list(row(15, '')));
    await r.poll();
    expect(r.signals).toEqual([{ source: 'ci', kind: 'running', runId: 15 }]);
    expect(r.timers.delay()).toBe(CI_POLL_ACTIVE_MS);
  });

  it('a failed jobs or log read still plays red, without names or log, and is not retried', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-jobs', fail('rate-limited'));
    r.fake.replies.set('gh-run-log', fail('timeout'));
    r.fake.replies.set('gh-run-list', list(row(16, 'failure', { workflowName: '\u202eevil\u0007 flow' })));
    await r.poll();
    expect(r.signals).toEqual([{ source: 'ci', kind: 'red', runId: 16 }]);
    await expect(r.ci.failure()).resolves.toEqual({ runId: 16, workflow: 'evil flow', job: null, step: null, log: '' });
    await r.poll();
    expect(r.fake.names().filter((name) => name === 'gh-run-jobs')).toHaveLength(1);
  });

  it('jobs JSON outside its schema: red without names, logged by code only', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-jobs', ok(JSON.stringify({ jobs: [], extra: 1 })));
    r.fake.replies.set('gh-run-list', list(row(17, 'failure')));
    await r.poll();
    await expect(r.ci.failure()).resolves.toMatchObject({ job: null, step: null });
    expect(r.logs).toEqual(['[companion] ci jobs invalid']);
  });
});

describe('watcher: a poll or read that never ends (M4-25 live session, finding 2)', () => {
  it('a failure read that never ends never blocks polling: the next red is still told', async () => {
    const r = await watching();
    r.fake.gate('gh-run-log');
    r.fake.replies.set('gh-run-list', list(row(21, 'failure')));
    await r.poll();
    r.fake.replies.set('gh-run-list', list(row(22, 'failure')));
    await r.poll();
    expect(r.signals).toEqual([
      { source: 'ci', kind: 'red', runId: 21 },
      { source: 'ci', kind: 'red', runId: 22 },
    ]);
  });

  it('a timer that fires while a poll runs is not lost: the loop stays armed', async () => {
    const r = await watching();
    const open = r.fake.gate('gh-run-list');
    await r.poll();
    r.ci.agent();
    await r.poll();
    expect(r.timers.delay()).not.toBeNull();
    open();
    await settle();
    expect(r.timers.delay()).not.toBeNull();
  });

  it('a poll that never ends is abandoned after CI_POLL_STUCK_MS; its late result is dropped; polling goes on', async () => {
    const r = await watching();
    const open = r.fake.gate('gh-run-list');
    r.fake.replies.set('gh-run-list', list(row(23, 'failure')));
    await r.poll();
    // Nothing else (no hook event) arms a timer: the watchdog must.
    expect(r.timers.delay()).toBe(CI_POLL_STUCK_MS);
    await r.poll();
    expect(r.logs).toContain('[companion] ci poll stuck');
    expect(r.ci.status().issue).toBe('timeout');
    expect(r.timers.delay()).toBe(CI_POLL_IDLE_MS);
    open();
    await settle();
    expect(r.signals).toEqual([]);
    // The late result leaves no trace: the issue is still the abandoned poll's.
    expect(r.ci.status().issue).toBe('timeout');
    await r.poll();
    expect(r.signals).toEqual([{ source: 'ci', kind: 'red', runId: 23 }]);
    expect(r.ci.status().issue).toBeNull();
  });
});

describe('watcher: code review of the stuck-poll and away paths', () => {
  it('a poll stuck across a restart is abandoned without a timeout for the new tracker: it polls at once', async () => {
    const r = await watching();
    r.fake.gate('gh-run-list');
    await r.poll();
    r.settings.set({ dev: { ...r.settings.get().dev, repo: { path: 'C:\\work\\other', slug: 'octo/other' } } });
    r.ci.sync();
    // The new tracker's first timer finds the old poll running: it waits for the watchdog, then abandons it.
    await r.poll();
    expect(r.timers.delay()).toBeGreaterThan(0);
    await r.poll();
    expect(r.logs).toContain('[companion] ci poll stuck');
    expect(r.ci.status().issue).toBeNull();
    expect(r.timers.delay()).toBe(0);
  });

  it('a result dropped while away does not forget the held failure, though it names another branch', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-list', list(row(52, 'failure')));
    await r.poll();
    expect(r.ci.hasFailure()).toBe(true);
    r.fake.replies.set('git-branch', ok('feat/x\n'));
    r.fake.replies.set('gh-run-list', list());
    const open = r.fake.gate('gh-run-list');
    await r.poll();
    r.ci.presence('away');
    open();
    await settle();
    expect(r.ci.hasFailure()).toBe(true);
  });

  it('a result dropped while away leaves no issue behind', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-list', fail('rate-limited'));
    const open = r.fake.gate('gh-run-list');
    await r.poll();
    r.ci.presence('away');
    open();
    await settle();
    expect(r.ci.status().issue).toBeNull();
  });

  it('gh createdAt with a UTC offset is accepted, not an invalid reply', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-list', list(row(53, 'failure', { createdAt: '2026-12-07T12:00:00+02:00' })));
    await r.poll();
    expect(r.ci.status().issue).toBeNull();
    expect(r.signals).toEqual([{ source: 'ci', kind: 'red', runId: 53 }]);
  });
});

describe('watcher: dev diagnostic line', () => {
  it('one fixed line per poll: kind, run id, status / conclusion, next delay; no slug, path or branch', async () => {
    const r = rig(WATCHING);
    r.ci.sync();
    await r.poll();
    r.fake.replies.set('gh-run-list', list(row(24, 'failure', { headBranch: 'main' })));
    r.ci.agent();
    await r.poll();
    r.fake.replies.set('gh-run-list', fail('rate-limited'));
    await r.poll();
    expect(r.devLogs).toEqual([
      `[dev] ci poll none run=- -/- next=${String(CI_POLL_IDLE_MS)}`,
      `[dev] ci poll run run=24 completed/failure next=${String(CI_POLL_ACTIVE_MS)}`,
      `[dev] ci poll error run=- rate-limited/- next=${String(CI_POLL_IDLE_MS)}`,
    ]);
    for (const line of r.devLogs) {
      expect(line).not.toMatch(/octo|work|repo|main/iu);
    }
  });

  it('prints the next delay as whole ms (a float sum like 300000.00000000006 is rounded, M4-25)', () => {
    expect(ciPollLine({ input: { kind: 'none', branch: 'main' }, next: 300_000.000_000_000_06 })).toBe(
      '[dev] ci poll none run=- -/- next=300000',
    );
    expect(ciPollLine({ input: { kind: 'none', branch: 'main' }, next: null })).toBe(
      '[dev] ci poll none run=- -/- next=none',
    );
  });
});

describe('watcher: cadence and presence', () => {
  it('a hook signal (agent) switches to the active cadence for the active window', async () => {
    const r = await watching();
    r.ci.agent();
    expect(r.timers.delay()).toBe(CI_POLL_ACTIVE_MS);
    await r.poll();
    expect(r.timers.delay()).toBe(CI_POLL_ACTIVE_MS);
    r.advance(CI_ACTIVE_WINDOW_MS);
    await r.poll();
    expect(r.timers.delay()).toBe(CI_POLL_IDLE_MS);
  });

  it('away (locked / suspended) clears the timer; back re-arms it from the last poll', async () => {
    const r = await watching();
    r.ci.presence('away');
    expect(r.timers.delay()).toBeNull();
    r.ci.agent();
    expect(r.timers.delay()).toBeNull();
    r.advance(CI_POLL_IDLE_MS * 2);
    r.ci.presence('here');
    expect(r.timers.delay()).toBe(0);
  });

  it('asleep (D-59): keeps polling at the idle cadence, even with a hook signal; a red is told', async () => {
    const r = await watching();
    r.ci.agent();
    r.ci.presence('asleep');
    expect(r.timers.delay()).toBe(CI_POLL_IDLE_MS);
    r.fake.replies.set('gh-run-list', list(row(30, 'failure')));
    await r.poll();
    expect(r.fake.names()).toEqual(['git-dirs', 'git-branch', 'gh-run-list', 'gh-run-jobs', 'gh-run-log']);
    expect(r.signals).toEqual([{ source: 'ci', kind: 'red', runId: 30 }]);
    expect(r.timers.delay()).toBe(CI_POLL_IDLE_MS);
    r.ci.presence('here');
    expect(r.timers.delay()).toBe(CI_POLL_ACTIVE_MS);
  });

  it('enabled while away: no poll until back', async () => {
    const r = rig(WATCHING);
    r.ci.presence('away');
    r.ci.sync();
    expect(r.timers.delay()).toBeNull();
    r.ci.presence('here');
    expect(r.timers.delay()).toBe(0);
    await r.poll();
    expect(r.fake.names()).toEqual(['git-dirs', 'git-branch', 'gh-run-list']);
  });

  it('a failed poll backs off to the idle period', async () => {
    const r = await watching();
    r.ci.agent();
    r.fake.replies.set('gh-run-list', fail('rate-limited'));
    await r.poll();
    expect(r.timers.delay()).toBe(CI_POLL_IDLE_MS);
    expect(r.ci.status().issue).toBe('rate-limited');
  });
});

describe('watcher: a run first seen settled (D-59, gh createdAt)', () => {
  it('a red on a branch created, pushed and failed between two polls is told on the first look', async () => {
    const r = await watching();
    r.advance(CI_POLL_IDLE_MS - 10_000);
    r.fake.replies.set('git-branch', ok('feat/new\n'));
    // CI failed 8 s after the push, 10 s before the next poll.
    r.fake.replies.set(
      'gh-run-list',
      list(row(40, 'failure', { headBranch: 'feat/new', createdAt: r.createdAgo(10_000) })),
    );
    await r.poll();
    expect(r.signals).toEqual([{ source: 'ci', kind: 'red', runId: 40 }]);
  });

  it('an old red on a branch checked out later, or seen at the first poll, stays silent', async () => {
    const r = rig(WATCHING);
    r.fake.replies.set('gh-run-list', list(row(30, 'failure', { createdAt: r.createdAgo(CI_POLL_IDLE_MS) })));
    r.ci.sync();
    await r.poll();
    r.fake.replies.set('git-branch', ok('feat/old\n'));
    r.fake.replies.set('gh-run-list', list(row(20, 'failure', { headBranch: 'feat/old' })));
    await r.poll();
    expect(r.signals).toEqual([]);
  });
});

describe('watcher: repo states', () => {
  it('detached HEAD: no gh call, issue no-branch, idle back-off', async () => {
    const r = rig(WATCHING);
    r.fake.replies.set('git-branch', ok('HEAD\n'));
    r.ci.sync();
    await r.poll();
    expect(r.fake.names()).toEqual(['git-dirs', 'git-branch']);
    expect(r.ci.status().issue).toBe('no-branch');
    expect(r.timers.delay()).toBe(CI_POLL_IDLE_MS);
  });

  it('git < 2.42 (unsupported-git) is a state, not a crash; it keeps polling at the idle period', async () => {
    const r = rig(WATCHING);
    r.fake.replies.set('git-branch', fail('unsupported-git'));
    r.ci.sync();
    await r.poll();
    expect(r.ci.status()).toEqual({ watching: true, gh: 'unknown', issue: 'unsupported-git' });
    expect(r.timers.delay()).toBe(CI_POLL_IDLE_MS);
  });

  it.each([
    ['not-authed', 'not-authed'],
    ['not-installed', 'not-installed'],
  ] as const)('gh %s on a poll shows in the gh state', async (code, gh) => {
    const r = rig(WATCHING);
    r.fake.replies.set('gh-run-list', fail(code));
    r.ci.sync();
    await r.poll();
    expect(r.ci.status()).toMatchObject({ gh, issue: code });
  });

  it.each([
    ['two rows (over the --limit 1 cap)', list(row(1, 'success'), row(2, 'success'))],
    ['an extra field', list({ ...row(1, 'success'), extra: true })],
    ['an unknown status', list(row(1, 'success', { status: 'exploded' }))],
    ['an id that is not a positive safe integer', list(row(2 ** 53, 'success'))],
    ['an over-long name', list(row(1, 'success', { workflowName: 'x'.repeat(2_000) }))],
    ['a createdAt that is not an ISO time', list(row(1, 'success', { createdAt: 'yesterday' }))],
    ['a createdAt without a zone', list(row(1, 'success', { createdAt: '2026-12-07T10:00:00' }))],
    ['not JSON', ok('{')],
    ['not UTF-8', ok(Buffer.from([0x5b, 0xff, 0x5d]))],
  ])('a run list with %s is refused (invalid, no signal)', async (_, reply) => {
    const r = rig(WATCHING);
    r.fake.replies.set('gh-run-list', reply);
    r.ci.sync();
    await r.poll();
    expect(r.ci.status().issue).toBe('invalid');
    expect(r.signals).toEqual([]);
    expect(r.logs).toEqual(['[companion] ci run list invalid']);
  });

  it('a repo change during a poll drops its result and restarts with a fresh baseline', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-list', list(row(20, 'failure')));
    r.timers.fire();
    // The poll is in flight: the repo changes under it.
    r.settings.set({ dev: { ...r.settings.get().dev, repo: { path: 'C:\\work\\other', slug: 'octo/other' } } });
    r.ci.sync();
    await settle();
    expect(r.signals).toEqual([]);
    expect(r.timers.delay()).toBe(0);
    await r.poll();
    expect(r.fake.calls.at(-1)?.argv).toEqual(ARGV.list('main', 'octo/other'));
    expect(r.signals).toEqual([]);
  });
});

describe('probes', () => {
  it('gh: not installed without a spawn; not-authed; ok; unknown on any other failure', async () => {
    const r = rig();
    r.fake.installed.gh = false;
    await expect(r.ci.checkGh()).resolves.toBe('not-installed');
    expect(r.fake.calls).toEqual([]);
    r.fake.installed.gh = true;
    r.fake.replies.set('gh-auth', fail('not-authed'));
    await expect(r.ci.checkGh()).resolves.toBe('not-authed');
    expect(r.fake.calls).toEqual([{ name: 'gh-auth', tool: 'gh', argv: ARGV.auth, output: 'none' }]);
    r.fake.replies.set('gh-auth', fail('timeout'));
    await expect(r.ci.checkGh()).resolves.toBe('unknown');
    r.fake.replies.set('gh-auth', ok(null));
    await expect(r.ci.checkGh()).resolves.toBe('ok');
    expect(r.ci.status().gh).toBe('ok');
  });

  it('git: no repo → no-repo; branch + dirty count; detached → branch null; a failure → its code', async () => {
    await expect(rig().ci.probe()).resolves.toEqual({ kind: 'no-repo' });
    const r = rig({ repo: WATCHING.repo });
    await expect(r.ci.probe()).resolves.toEqual({ kind: 'ok', branch: 'main', dirty: 2 });
    expect(r.fake.calls.map(({ name, argv }) => [name, argv])).toEqual([
      ['git-dirs', ARGV.dirs],
      ['git-branch', ARGV.branch],
      ['git-dirty', ARGV.dirty],
    ]);
    r.fake.replies.set('git-branch', ok('HEAD\n'));
    await expect(r.ci.probe()).resolves.toEqual({ kind: 'ok', branch: null, dirty: 2 });
    r.fake.replies.set('git-branch', fail('unsupported-git'));
    await expect(r.ci.probe()).resolves.toEqual({ kind: 'error', code: 'unsupported-git' });
  });
});

describe('repo pick', () => {
  it('folder → origin → github slug → gh repo view → the canonical slug stored, watcher started', async () => {
    const r = rig({ ci: true });
    r.fake.replies.set('git-origin', ok('git@github.com:Octo/Old-Name.git\n'));
    r.fake.replies.set('gh-repo', ok(JSON.stringify({ nameWithOwner: 'octo/new-name' })));
    await expect(r.ci.pickRepo(REPO_PATH)).resolves.toEqual({
      ok: true,
      repo: { path: REPO_PATH, slug: 'octo/new-name' },
    });
    expect(r.fake.calls.map(({ name, argv }) => [name, argv])).toEqual([
      ['git-dirs', ARGV.dirs],
      ['git-origin', ARGV.origin],
      ['gh-repo', ARGV.repoView('Octo/Old-Name')],
    ]);
    expect(r.settings.get().dev.repo).toEqual({ path: REPO_PATH, slug: 'octo/new-name' });
    expect(r.timers.delay()).toBe(0);
    r.ci.clearRepo();
    expect(r.settings.get().dev.repo).toBeNull();
    expect(r.timers.delay()).toBeNull();
  });

  it.each(['repo', 'C:\\work\\repo\\', 'C:/work/repo', '\\\\host\\share\\repo', 'C:\\work\\..\\repo', 'C:\\nul'])(
    'refuses the path %j before any spawn',
    async (path) => {
      const r = rig();
      await expect(r.ci.pickRepo(path)).resolves.toEqual({ ok: false, code: 'invalid-path' });
      expect(r.fake.calls).toEqual([]);
    },
  );

  it.each([
    ['no origin remote', 'git-origin', fail('not-found'), 'no-origin'],
    ['git missing', 'git-origin', fail('not-installed'), 'not-installed'],
    ['git < 2.42', 'git-origin', fail('unsupported-git'), 'unsupported-git'],
    ['a gitlab origin', 'git-origin', ok('https://gitlab.com/octo/app.git'), 'not-github'],
    ['a deep path origin', 'git-origin', ok('https://github.com/octo/app/extra'), 'not-github'],
    ['gh not logged in', 'gh-repo', fail('not-authed'), 'not-authed'],
    ['gh missing', 'gh-repo', fail('not-installed'), 'not-installed'],
    ['an unknown repo', 'gh-repo', fail('not-found'), 'not-found'],
    ['gh rate-limited', 'gh-repo', fail('rate-limited'), 'rate-limited'],
    ['a reply with an extra field', 'gh-repo', ok('{"nameWithOwner":"octo/app","x":1}'), 'invalid'],
    ['a reply with a bad slug', 'gh-repo', ok('{"nameWithOwner":"-octo/app"}'), 'invalid'],
    ['a reply that is not JSON', 'gh-repo', ok('octo/app'), 'invalid'],
  ] as const)('refuses %s and stores nothing', async (_, name, reply, code) => {
    const r = rig({ ci: true });
    r.fake.replies.set(name, reply);
    await expect(r.ci.pickRepo(REPO_PATH)).resolves.toEqual({ ok: false, code });
    expect(r.settings.get().dev.repo).toBeNull();
    expect(r.timers.delay()).toBeNull();
  });
});

describe('repo pick: resolve, then confirm (M4-16, slug confirmation)', () => {
  it('resolve finds the slug and stores nothing; confirm stores exactly that pick and starts the watcher', async () => {
    const r = rig({ ci: true });
    await expect(r.ci.resolveRepo(REPO_PATH)).resolves.toEqual({ ok: true, repo: { path: REPO_PATH, slug: SLUG } });
    expect(r.settings.get().dev.repo).toBeNull();
    expect(r.timers.delay()).toBeNull();
    expect(r.ci.confirmRepo()).toEqual({ ok: true, repo: { path: REPO_PATH, slug: SLUG } });
    expect(r.settings.get().dev.repo).toEqual({ path: REPO_PATH, slug: SLUG });
    expect(r.timers.delay()).toBe(0);
    // The held pick is used once.
    expect(r.ci.confirmRepo()).toEqual({ ok: false, code: 'no-pending' });
  });

  it('confirm without a pick, after a failed pick, after a clear, or past the TTL stores nothing', async () => {
    const r = rig({ ci: true });
    expect(r.ci.confirmRepo()).toEqual({ ok: false, code: 'no-pending' });
    await r.ci.resolveRepo(REPO_PATH);
    r.ci.clearRepo();
    expect(r.ci.confirmRepo()).toEqual({ ok: false, code: 'no-pending' });
    await r.ci.resolveRepo(REPO_PATH);
    r.fake.replies.set('git-origin', ok('https://gitlab.com/octo/app.git'));
    await expect(r.ci.resolveRepo('C:\\work\\other')).resolves.toEqual({ ok: false, code: 'not-github' });
    expect(r.ci.confirmRepo()).toEqual({ ok: false, code: 'no-pending' });
    r.fake.replies.set('git-origin', ok(`https://github.com/${SLUG}.git`));
    await r.ci.resolveRepo(REPO_PATH);
    r.advance(DEV_REPO_CONFIRM_TTL_MS + 1);
    expect(r.ci.confirmRepo()).toEqual({ ok: false, code: 'no-pending' });
    expect(r.settings.get().dev.repo).toBeNull();
  });

  it('a later resolve replaces the held pick: confirm stores the latest only', async () => {
    const r = rig({ ci: true });
    await r.ci.resolveRepo('C:\\work\\first');
    await r.ci.resolveRepo(REPO_PATH);
    expect(r.ci.confirmRepo()).toEqual({ ok: true, repo: { path: REPO_PATH, slug: SLUG } });
  });

  it('a resolve still running does not let an older held pick be confirmed', async () => {
    const r = rig({ ci: true });
    await r.ci.resolveRepo('C:\\work\\first');
    const open = r.fake.gate('gh-repo');
    const second = r.ci.resolveRepo(REPO_PATH);
    await settle();
    expect(r.ci.confirmRepo()).toEqual({ ok: false, code: 'no-pending' });
    open();
    await second;
    expect(r.settings.get().dev.repo).toBeNull();
  });
});

describe('quit', () => {
  it('clears the timer, closes the runner once, and later calls do nothing', async () => {
    const r = await watching();
    r.ci.close();
    r.ci.close();
    expect(r.timers.delay()).toBeNull();
    expect(r.fake.closed()).toBe(1);
    r.ci.sync();
    r.ci.agent();
    r.ci.presence('away');
    r.ci.presence('here');
    expect(r.timers.delay()).toBeNull();
    expect(r.ci.status().watching).toBe(false);
    await expect(r.ci.pickRepo(REPO_PATH)).resolves.toEqual({ ok: false, code: 'failed' });
    expect(r.fake.calls).toEqual([]);
  });

  it('a red read that finishes after the quit plays no signal', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-list', list(row(30, 'failure')));
    r.timers.fire();
    // Poll and the jobs read are still in flight.
    r.ci.close();
    await settle();
    expect(r.signals).toEqual([]);
  });
});

describe('failure names', () => {
  it('first failed job and its first failed step, cleaned and capped', () => {
    const long = String.fromCodePoint(0x200b) + 'n'.repeat(CI_NAME_MAX + 50);
    expect(
      failedNames([
        { name: 'ok', conclusion: 'success', steps: [] },
        {
          name: long,
          conclusion: 'timed_out',
          steps: [
            { name: 'a', conclusion: 'skipped' },
            { name: 'b\u0000\u001b[31m', conclusion: 'failure' },
          ],
        },
        { name: 'later', conclusion: 'failure', steps: [] },
      ]),
    ).toEqual({ job: 'n'.repeat(CI_NAME_MAX), step: 'b[31m' });
    expect(failedNames([{ name: 'x', conclusion: 'success', steps: [] }])).toEqual({ job: null, step: null });
    expect(failedNames([{ name: '\u200b', conclusion: 'failure', steps: [] }])).toEqual({ job: null, step: null });
  });
});

// ---- M4-13/14 security review ----
describe('security review: only push runs are the user’s CI', () => {
  it('a row with another event (a fork’s pull request on a same-named branch) is dropped: no red, no failure read', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-list', list(row(40, 'failure', { event: 'pull_request' })));
    await r.poll();
    expect(r.signals).toEqual([]);
    expect(r.ci.hasFailure()).toBe(false);
    expect(r.fake.names()).toEqual(['git-dirs', 'git-branch', 'gh-run-list']);
    r.fake.replies.set('gh-run-list', list(row(41, 'failure')));
    await r.poll();
    expect(r.signals).toEqual([{ source: 'ci', kind: 'red', runId: 41 }]);
  });
});

describe('security review: the repo guard runs before any other git call', () => {
  const GIT_DIR = `${REPO_PATH}\\.git`;

  it('pick: a filter in info/attributes refuses the repo before git runs there', async () => {
    const r = rig({ ci: true });
    r.repoFs.files.set(`${GIT_DIR}\\info\\attributes`, '* filter=evil\n');
    await expect(r.ci.pickRepo(REPO_PATH)).resolves.toEqual({ ok: false, code: 'unsupported-repo' });
    expect(r.fake.calls).toEqual([]);
    expect(r.settings.get().dev.repo).toBeNull();
    expect(r.logs).toEqual(['[companion] repo unsupported']);
  });

  it.each([
    [
      'a .git file pointing at a share',
      (fs: ReturnType<typeof fakeRepoFs>) => {
        fs.entries.set(GIT_DIR, 'file');
        fs.files.set(GIT_DIR, 'gitdir: //attacker.example/share/x.git\n');
      },
    ],
    [
      'a repo on a mapped network drive',
      (fs: ReturnType<typeof fakeRepoFs>) => {
        fs.reals.set(REPO_PATH, '\\\\server\\share\\repo');
      },
    ],
    [
      'an include in the config',
      (fs: ReturnType<typeof fakeRepoFs>) => {
        fs.files.set(`${GIT_DIR}\\config`, '[include]\n\tpath = x\n');
      },
    ],
    [
      'alternates',
      (fs: ReturnType<typeof fakeRepoFs>) => {
        fs.files.set(`${GIT_DIR}\\objects\\info\\alternates`, 'C:/elsewhere/objects\n');
      },
    ],
  ])('pick: %s → unsupported-repo, nothing spawned', async (_, plant) => {
    const r = rig({ ci: true });
    plant(r.repoFs);
    await expect(r.ci.pickRepo(REPO_PATH)).resolves.toEqual({ ok: false, code: 'unsupported-repo' });
    expect(r.fake.calls).toEqual([]);
  });

  it('pick: no .git in the folder (a subfolder, not a repo) → not-repo, nothing spawned', async () => {
    const r = rig({ ci: true });
    r.repoFs.entries.set(GIT_DIR, null);
    await expect(r.ci.pickRepo(REPO_PATH)).resolves.toEqual({ ok: false, code: 'not-repo' });
    expect(r.fake.calls).toEqual([]);
  });

  it('poll / probe: a stored repo that lost its .git is not-found, nothing spawned', async () => {
    const r = await watching();
    r.repoFs.entries.set(GIT_DIR, null);
    await expect(r.ci.probe()).resolves.toEqual({ kind: 'error', code: 'not-found' });
    await r.poll();
    expect(r.fake.calls).toEqual([]);
  });

  it('pick: a link in a parent folder of the repo → unsupported-repo, nothing spawned', async () => {
    const r = rig({ ci: true });
    r.repoFs.entries.set('C:\\work', 'other');
    await expect(r.ci.pickRepo(REPO_PATH)).resolves.toEqual({ ok: false, code: 'unsupported-repo' });
    expect(r.fake.calls).toEqual([]);
  });

  it('pick: git naming other dirs than the guard read → unsupported-repo, no origin read', async () => {
    const r = rig({ ci: true });
    r.fake.replies.set('git-dirs', ok('C:/work/repo/.git\nC:/elsewhere/.git\n'));
    await expect(r.ci.pickRepo(REPO_PATH)).resolves.toEqual({ ok: false, code: 'unsupported-repo' });
    expect(r.fake.names()).toEqual(['git-dirs']);
  });

  it('a stored repo whose .git changed after the pick: the next poll refuses it before rev-parse / gh', async () => {
    const r = await watching();
    r.repoFs.files.set(`${GIT_DIR}\\config`, '[core]\n\tworktree = \\\\\\\\host\\\\share\n');
    await r.poll();
    expect(r.fake.calls).toEqual([]);
    expect(r.ci.status().issue).toBe('unsupported-repo');
    expect(r.timers.delay()).toBe(CI_POLL_IDLE_MS);
    r.repoFs.files.clear();
    await r.poll();
    expect(r.ci.status().issue).toBeNull();
  });

  it('a refused repo at sync: the first poll spawns nothing', async () => {
    const r = rig(WATCHING);
    r.repoFs.files.set(`${GIT_DIR}\\info\\attributes`, '[attr]x filter=evil\n');
    r.ci.sync();
    await r.poll();
    expect(r.fake.calls).toEqual([]);
    expect(r.ci.status()).toMatchObject({ watching: true, issue: 'unsupported-repo' });
  });

  it('probe: a refused repo is an error, without rev-parse or status', async () => {
    const r = rig({ repo: WATCHING.repo });
    r.repoFs.files.set(`${GIT_DIR}\\config`, '[core]\n\tattributesFile = .git/evil\n');
    await expect(r.ci.probe()).resolves.toEqual({ kind: 'error', code: 'unsupported-repo' });
    expect(r.fake.calls).toEqual([]);
  });
});

describe('security review: watcher races', () => {
  it('a failure held for one branch is forgotten when a poll reports another branch', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-list', list(row(50, 'failure')));
    await r.poll();
    expect(r.ci.hasFailure()).toBe(true);
    r.fake.replies.set('git-branch', ok('feat/x\n'));
    r.fake.replies.set('gh-run-list', list());
    await r.poll();
    expect(r.ci.hasFailure()).toBe(false);
    await expect(r.ci.failure()).resolves.toBeNull();
  });

  it('a failure stays held while polls report its own branch', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-list', list(row(51, 'failure')));
    await r.poll();
    r.fake.replies.set('gh-run-list', list());
    await r.poll();
    expect(r.ci.hasFailure()).toBe(true);
  });

  it('pick race: an older pick that finishes last stores nothing; the latest pick wins', async () => {
    const r = rig({ ci: true });
    const open = r.fake.gate('gh-repo');
    const first = r.ci.pickRepo('C:\\work\\first');
    const second = r.ci.pickRepo(REPO_PATH);
    await settle();
    open();
    await expect(first).resolves.toEqual({ ok: false, code: 'superseded' });
    await expect(second).resolves.toEqual({ ok: true, repo: { path: REPO_PATH, slug: SLUG } });
    expect(r.settings.get().dev.repo).toEqual({ path: REPO_PATH, slug: SLUG });
  });

  it('pick race: a clearRepo during a pick wins', async () => {
    const r = rig({ ci: true });
    const open = r.fake.gate('gh-repo');
    const pick = r.ci.pickRepo(REPO_PATH);
    await settle();
    r.ci.clearRepo();
    open();
    await expect(pick).resolves.toEqual({ ok: false, code: 'superseded' });
    expect(r.settings.get().dev.repo).toBeNull();
    expect(r.timers.delay()).toBeNull();
  });

  it('a red read whose jobs answer after a restart reads no log and plays no red', async () => {
    const r = await watching();
    const open = r.fake.gate('gh-run-jobs');
    r.fake.replies.set('gh-run-list', list(row(52, 'failure')));
    await r.poll();
    r.settings.set({ dev: { ...r.settings.get().dev, ci: false } });
    r.ci.sync();
    open();
    await settle();
    expect(r.fake.names()).not.toContain('gh-run-log');
    expect(r.signals).toEqual([]);
  });

  it('probe and checkGh: a call while one runs shares it (one spawn each)', async () => {
    const r = rig({ repo: WATCHING.repo });
    const openBranch = r.fake.gate('git-branch');
    const openAuth = r.fake.gate('gh-auth');
    const probes = [r.ci.probe(), r.ci.probe()];
    const checks = [r.ci.checkGh(), r.ci.checkGh()];
    await settle();
    openBranch();
    openAuth();
    await expect(Promise.all(probes)).resolves.toEqual([
      { kind: 'ok', branch: 'main', dirty: 2 },
      { kind: 'ok', branch: 'main', dirty: 2 },
    ]);
    await expect(Promise.all(checks)).resolves.toEqual(['ok', 'ok']);
    expect(r.fake.names().filter((name) => name === 'git-branch')).toHaveLength(1);
    expect(r.fake.names().filter((name) => name === 'gh-auth')).toHaveLength(1);
    await r.ci.probe();
    expect(r.fake.names().filter((name) => name === 'git-branch')).toHaveLength(2);
  });
});

describe('security review: start', () => {
  it('a watcher whose first sync throws is closed and not handed out', () => {
    const fake = fakeRunner();
    const broken = createGitCi({
      runner: fake.runner,
      settings: {
        get: () => {
          throw new Error('settings unreadable');
        },
        set: () => undefined,
      },
      now: () => 0,
      wallNow: () => 0,
      signal: () => undefined,
      log: () => undefined,
    });
    expect(startGitCi(() => broken, 'here')).toBeUndefined();
    // Closed: its runner too.
    expect(fake.closed()).toBe(1);
    expect(
      startGitCi(() => {
        throw new Error('no runner');
      }, null),
    ).toBeUndefined();
  });

  it('a watcher that starts is returned, synced and told the presence', async () => {
    const r = rig(WATCHING);
    expect(startGitCi(() => r.ci, 'away')).toBe(r.ci);
    expect(r.ci.status().watching).toBe(true);
    // Away: the first poll waits for «back».
    expect(r.timers.delay()).toBeNull();
    r.ci.presence('here');
    await r.poll();
    expect(r.fake.names()).toEqual(['git-dirs', 'git-branch', 'gh-run-list']);
  });
});
