// The git / CI service (ADR 019, plan M4-14) over a fake runner and a fake one-timer schedule: exact argv per call
// (the real builders), the watcher driven only by `ciStep` (baseline silence, red once per run with one failure read,
// green after red, poll delays, nothing while off / without a repo / away), detached HEAD and unsupported git as
// states, gh JSON refused outside its schema, the probes, the repo pick (happy path and every refusal), the quit, and
// the log text pipeline (ANSI / OSC / control strip, tail on a line boundary, cap). No real git or gh runs here.
import { describe, expect, it } from 'vitest';
import {
  CI_ACTIVE_WINDOW_MS,
  CI_LOG_TAIL_MAX,
  CI_NAME_MAX,
  CI_POLL_ACTIVE_MS,
  CI_POLL_IDLE_MS,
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
import { ciLogTail, createGitCi, failedNames, type GitCi, tailOnLine } from '../../../src/main/companion/git-ci.ts';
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
  branch: [...HARDENED, 'rev-parse', '--abbrev-ref', 'HEAD'],
  dirty: [...HARDENED, 'status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=all'],
  origin: [...HARDENED, 'remote', 'get-url', 'origin'],
  list: (branch = 'main', slug = SLUG) => [
    'run',
    'list',
    `--repo=${slug}`,
    `--branch=${branch}`,
    '--limit',
    '1',
    '--json',
    RUN_LIST_FIELDS,
  ],
  jobs: (id: number) => ['run', 'view', String(id), `--repo=${SLUG}`, '--json', 'jobs'],
  log: (id: number) => ['run', 'view', String(id), `--repo=${SLUG}`, '--log-failed'],
  auth: ['auth', 'status', '--hostname', 'github.com'],
  repoView: (slug: string) => ['repo', 'view', slug, '--json', 'nameWithOwner'],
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
  let closed = 0;
  const runner: ExecRunner = {
    installed: (tool) => installed[tool],
    run<K extends OutputMode['kind']>(cmd: ExecCommand<K>): Promise<ExecResult<OutputOf<K>>> {
      calls.push({ name: cmd.name, tool: cmd.tool, argv: cmd.argv, output: cmd.output.kind });
      const reply = replies.get(cmd.name) ?? fail('failed');
      // The fake answers by command name with the value kind that command's output mode yields (set per test).
      return Promise.resolve(reply as ExecResult<OutputOf<K>>);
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
  };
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
  const timers = fakeSchedule();
  let clock = 1_000_000;
  const signals: DevSignal[] = [];
  const logs: string[] = [];
  const ci: GitCi = createGitCi({
    runner: fake.runner,
    settings,
    now: () => clock,
    signal: (signal) => signals.push(signal),
    log: (line) => logs.push(line),
    schedule: timers.schedule,
  });
  /** Moves the clock to the live timer's due time, fires it and lets the poll finish. */
  const poll = async (): Promise<void> => {
    clock += timers.delay() ?? 0;
    timers.fire();
    await settle();
  };
  return {
    ci,
    fake,
    timers,
    signals,
    logs,
    settings,
    poll,
    advance: (ms: number) => {
      clock += ms;
    },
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
      r.ci.presence(true);
      r.ci.presence(false);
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

describe('watcher: signals (driven by ciStep)', () => {
  it('the first look at a branch is a silent baseline, even for a red run (no failure read)', async () => {
    const r = rig(WATCHING);
    r.fake.replies.set('gh-run-list', list(row(10, 'failure')));
    r.ci.sync();
    await r.poll();
    expect(r.signals).toEqual([]);
    expect(r.fake.names()).toEqual(['git-branch', 'gh-run-list']);
    expect(r.ci.hasFailure()).toBe(false);
  });

  it('a new red run: jobs read, the red signal, the log read — once per run id', async () => {
    const r = await watching();
    r.fake.replies.set('gh-run-list', list(row(11, 'failure')));
    await r.poll();
    expect(r.signals).toEqual([{ source: 'ci', kind: 'red', runId: 11 }]);
    expect(r.fake.calls.slice(2)).toEqual([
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
    expect(r.fake.names()).toEqual(['git-branch', 'gh-run-list', 'git-branch', 'gh-run-list']);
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

  it('away (asleep / locked / suspended) clears the timer; back re-arms it from the last poll', async () => {
    const r = await watching();
    r.ci.presence(true);
    expect(r.timers.delay()).toBeNull();
    r.ci.agent();
    expect(r.timers.delay()).toBeNull();
    r.advance(CI_POLL_IDLE_MS * 2);
    r.ci.presence(false);
    expect(r.timers.delay()).toBe(0);
  });

  it('enabled while away: no poll until back', async () => {
    const r = rig(WATCHING);
    r.ci.presence(true);
    r.ci.sync();
    expect(r.timers.delay()).toBeNull();
    r.ci.presence(false);
    expect(r.timers.delay()).toBe(0);
    await r.poll();
    expect(r.fake.names()).toEqual(['git-branch', 'gh-run-list']);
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

describe('watcher: repo states', () => {
  it('detached HEAD: no gh call, issue no-branch, idle back-off', async () => {
    const r = rig(WATCHING);
    r.fake.replies.set('git-branch', ok('HEAD\n'));
    r.ci.sync();
    await r.poll();
    expect(r.fake.names()).toEqual(['git-branch']);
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
    ['no repo / no origin', 'git-origin', fail('not-found'), 'no-origin'],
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

describe('quit', () => {
  it('clears the timer, closes the runner once, and later calls do nothing', async () => {
    const r = await watching();
    r.ci.close();
    r.ci.close();
    expect(r.timers.delay()).toBeNull();
    expect(r.fake.closed()).toBe(1);
    r.ci.sync();
    r.ci.agent();
    r.ci.presence(true);
    r.ci.presence(false);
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

describe('log text pipeline (ADR 019 §4)', () => {
  const bytes = (text: string): Buffer => Buffer.from(text, 'utf8');

  it('strips ANSI CSI / OSC / other escapes and every control but LF and tab', () => {
    const raw =
      '\u001b]0;title\u0007\u001b]8;;https://x.test\u001b\\link\u001b]8;;\u001b\\ ok\r\n' +
      '\u001b[1;31mred\u001b[0m\tcol\u009b2Kgone\u001b(B\u0000\u0008\u007f\r\n' +
      'bidi\u202e\u2066 end\rcr\n';
    expect(ciLogTail(bytes(raw))).toBe('link ok\nred\tcolgone\nbidi end\ncr');
  });

  it('decodes invalid UTF-8 lossily (a tail may start inside a character)', () => {
    expect(ciLogTail(Buffer.concat([Buffer.from([0x98, 0x83]), bytes('ok\n')]))).toBe('\ufffd\ufffdok');
  });

  it('keeps the last CI_LOG_TAIL_MAX characters, starting on a line boundary', () => {
    const lines = Array.from({ length: 400 }, (_, i) => `line ${String(i).padStart(3, '0')} ${'x'.repeat(20)}`);
    const tail = ciLogTail(bytes(lines.join('\n')));
    expect(tail.length).toBeLessThanOrEqual(CI_LOG_TAIL_MAX);
    expect(tail.length).toBeGreaterThan(CI_LOG_TAIL_MAX - 40);
    expect(tail.endsWith(lines.at(-1) ?? '')).toBe(true);
    expect(lines).toContain(tail.split('\n')[0]);
  });

  it('a last line longer than the cap keeps its own last characters, never half a surrogate pair', () => {
    expect(tailOnLine('ab\ncdefgh', 4)).toBe('efgh');
    expect(tailOnLine('x😀yz', 3)).toBe('yz');
    expect(tailOnLine('short', 10)).toBe('short');
  });

  it('stays linear on an endless unterminated escape', () => {
    const raw = `${'\u001b]'.repeat(50_000)}${'\u001b['.repeat(50_000)}${'1;'.repeat(100_000)}done`;
    const started = performance.now();
    // The last `ESC [` opens a CSI whose parameters run to the `d` of `done`.
    expect(ciLogTail(bytes(raw))).toBe('one');
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
