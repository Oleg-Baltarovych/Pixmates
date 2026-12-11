// The git/gh runner (ADR 019 §2, plan M4-13 criterion 6, M4-08 git hardening): exact argv per named builder, input
// validation, executables only from absolute PATH entries, the allow-listed env, spawn options, the git version gate,
// timeouts that kill, bounded / tail / line-count stdout, stderr classification, and nothing from either stream in the
// logs. The last block spawns the real git.exe (skipped where none is on PATH, e.g. Linux CI) against a temp repo.
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CI_LOG_READ_MAX,
  CI_LOG_TIMEOUT_MS,
  EXEC_EXIT_DRAIN_MS,
  EXEC_JSON_MAX,
  EXEC_STDERR_SCAN_MAX,
  EXEC_TIMEOUT_MS,
  GIT_BRANCH_MAX,
} from '../../../src/content/dev.ts';
import {
  classifyExit,
  createExecRunner,
  EMPTY_TREE,
  type ExecChild,
  type ExecRunner,
  type ExecSpawnOptions,
  execEnv,
  ghAuthStatus,
  ghRepoView,
  ghRunJobs,
  ghRunList,
  ghRunLogFailed,
  gitBranch,
  gitBranchOf,
  gitDirs,
  gitDirtyCount,
  gitOriginUrl,
  gitSupportsAttrSource,
  gitVersion,
  type GitBranch,
  type RepoDir,
  repoDirOf,
  type RepoSlug,
  repoSlugOf,
  resolveExecutables,
  slugOfRemoteUrl,
} from '../../../src/main/companion/exec.ts';
import { runId } from '../../fixtures/run-id.ts';

const must = <T>(value: T | null): T => {
  if (value === null) throw new Error('fixture rejected');
  return value;
};
const REPO: RepoDir = must(repoDirOf('C:\\work\\my repo'));
const SLUG: RepoSlug = must(repoSlugOf('octo-org/my.repo_1'));
const BRANCH: GitBranch = must(gitBranchOf('feat/m4'));
const HARDENED = [
  '-C',
  'C:\\work\\my repo',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=NUL',
  '--no-optional-locks',
  '--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904',
];

describe('builders: exact argv (ADR 019 §2 + M4-08 hardening)', () => {
  it.each([
    ['git-version', gitVersion(), 'git', ['--version'], 'bounded', EXEC_TIMEOUT_MS],
    [
      'git-branch',
      gitBranch(REPO),
      'git',
      [...HARDENED, 'rev-parse', '--abbrev-ref', 'HEAD'],
      'bounded',
      EXEC_TIMEOUT_MS,
    ],
    [
      'git-dirty',
      gitDirtyCount(REPO),
      'git',
      [...HARDENED, 'status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=all'],
      'lines',
      EXEC_TIMEOUT_MS,
    ],
    [
      'git-dirs',
      gitDirs(REPO),
      'git',
      [...HARDENED, 'rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir'],
      'bounded',
      EXEC_TIMEOUT_MS,
    ],
    ['git-origin', gitOriginUrl(REPO), 'git', [...HARDENED, 'remote', 'get-url', 'origin'], 'bounded', EXEC_TIMEOUT_MS],
    ['gh-auth', ghAuthStatus(), 'gh', ['auth', 'status', '--hostname', 'github.com'], 'none', EXEC_TIMEOUT_MS],
    [
      'gh-repo',
      ghRepoView(SLUG),
      'gh',
      ['repo', 'view', '--json', 'nameWithOwner', '--', 'octo-org/my.repo_1'],
      'bounded',
      EXEC_TIMEOUT_MS,
    ],
    [
      'gh-run-list',
      ghRunList(SLUG, BRANCH),
      'gh',
      [
        'run',
        'list',
        '--repo=octo-org/my.repo_1',
        '--branch=feat/m4',
        '--event=push',
        '--limit',
        '1',
        '--json',
        'databaseId,status,conclusion,workflowName,headBranch,event,createdAt,url',
      ],
      'bounded',
      EXEC_TIMEOUT_MS,
    ],
    [
      'gh-run-jobs',
      ghRunJobs(SLUG, runId(47_000_000_123)),
      'gh',
      ['run', 'view', '47000000123', '--repo=octo-org/my.repo_1', '--json', 'jobs'],
      'bounded',
      EXEC_TIMEOUT_MS,
    ],
    [
      'gh-run-log',
      ghRunLogFailed(SLUG, runId(47_000_000_123)),
      'gh',
      ['run', 'view', '47000000123', '--repo=octo-org/my.repo_1', '--log-failed'],
      'tail',
      CI_LOG_TIMEOUT_MS,
    ],
  ] as const)('%s', (name, cmd, tool, argv, output, timeoutMs) => {
    expect(cmd.name).toBe(name);
    expect(cmd.tool).toBe(tool);
    expect(cmd.argv).toEqual(argv);
    expect(cmd.output.kind).toBe(output);
    expect(cmd.timeoutMs).toBe(timeoutMs);
    expect(Object.isFrozen(cmd) && Object.isFrozen(cmd.argv)).toBe(true);
  });

  it('caps: JSON calls at EXEC_JSON_MAX, the log at CI_LOG_READ_MAX; the empty tree is git’s', () => {
    expect(ghRunList(SLUG, BRANCH).output).toEqual({ kind: 'bounded', max: EXEC_JSON_MAX });
    expect(ghRunLogFailed(SLUG, runId(1)).output).toEqual({ kind: 'tail', max: CI_LOG_READ_MAX });
    expect(EMPTY_TREE).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
  });

  it('a run id is a WatchedRunId only (type), and a bad one throws at runtime', () => {
    // @ts-expect-error a plain number is not a WatchedRunId: only the core tracker mints one.
    expect(() => ghRunJobs(SLUG, 42)).not.toThrow();
    // @ts-expect-error same for the log call.
    expect(() => ghRunLogFailed(SLUG, 42)).not.toThrow();
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      expect(() => ghRunJobs(SLUG, runId(bad))).toThrow(RangeError);
      expect(() => ghRunLogFailed(SLUG, runId(bad))).toThrow(RangeError);
    }
  });

  // M4-13 security review: a cast is not proof; every builder checks its branded inputs again and throws.
  it('a builder refuses a forged repo, slug or branch at runtime', () => {
    const repos = ['repo', '-C', '\\\\host\\share', 'C:\\a\\..\\b'].map((value) => value as RepoDir);
    for (const repo of repos) {
      for (const build of [gitDirs, gitBranch, gitDirtyCount, gitOriginUrl])
        expect(() => build(repo)).toThrow(TypeError);
    }
    for (const slug of ['--help/x', 'a', '-R/x'].map((value) => value as RepoSlug)) {
      expect(() => ghRepoView(slug)).toThrow(TypeError);
      expect(() => ghRunList(slug, BRANCH)).toThrow(TypeError);
      expect(() => ghRunJobs(slug, runId(1))).toThrow(TypeError);
      expect(() => ghRunLogFailed(slug, runId(1))).toThrow(TypeError);
    }
    for (const branch of ['--event=pull_request', 'HEAD', 'a..b', 'a b'].map((value) => value as GitBranch)) {
      expect(() => ghRunList(SLUG, branch)).toThrow(TypeError);
    }
  });

  it('a forged command (not from a builder) is refused by the runner', async () => {
    const { runner, calls } = harness();
    await expect(runner.run({ ...ghAuthStatus() })).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });
});

describe('inputs', () => {
  it.each(['main', 'feat/m4', 'release-1.2', 'user/x_y', 'a.b', 'фіча', 'x'.repeat(GIT_BRANCH_MAX)])(
    'branch %s is accepted',
    (name) => {
      expect(gitBranchOf(name)).toBe(name);
    },
  );

  it.each([
    '',
    '-x',
    '--upload-pack=evil',
    'HEAD',
    '@',
    'a..b',
    'a b',
    'a\tb',
    'a~1',
    'a^',
    'a:b',
    'a?',
    'a*',
    'a[b',
    'a\\b',
    'a@{1}',
    'a.',
    'a/',
    '/a',
    'a//b',
    '.a',
    'a/.b',
    'a.lock',
    'a/b.lock/c',
    'a\u0000b',
    'a\u007f',
    'x'.repeat(GIT_BRANCH_MAX + 1),
  ])('branch %j is rejected', (name) => {
    expect(gitBranchOf(name)).toBeNull();
  });

  it.each(['-x/y', 'x/-y', 'a/b/c', 'a', '../b', 'a/..', 'a b/c', 'a/b;c', '', `${'a'.repeat(40)}/b`])(
    'slug %j is rejected',
    (slug) => {
      expect(repoSlugOf(slug)).toBeNull();
    },
  );

  it.each(['C:\\repo\\..\\x', 'repo', '\\\\server\\share\\repo', 'C:\\repo\\', 'C:/repo', 'C:\\nul', 'C:\\a:b', '-C'])(
    'repo dir %j is rejected',
    (dir) => {
      expect(repoDirOf(dir)).toBeNull();
    },
  );

  it.each([
    ['https://github.com/octo/demo.git', 'octo/demo'],
    ['https://github.com/octo/demo', 'octo/demo'],
    ['https://user:secret@github.com/octo/demo.git/', 'octo/demo'],
    ['ssh://git@github.com/octo/demo.git', 'octo/demo'],
    ['git@github.com:octo/demo.git', 'octo/demo'],
    ['  git@github.com:octo/demo\n', 'octo/demo'],
  ])('origin %j → %s', (url, slug) => {
    expect(slugOfRemoteUrl(url)).toBe(slug);
  });

  it.each([
    'https://gitlab.com/octo/demo.git',
    'https://github.com.evil.test/octo/demo',
    'https://github.com:8443/octo/demo',
    'http://github.com/octo/demo',
    'file:///C:/repo',
    'https://github.com/octo/demo/extra',
    'https://github.com/-octo/demo',
    'git@github.com:octo/demo/extra.git',
    'git@evil.test:octo/demo.git',
    'C:\\repo',
    'not a url',
  ])('origin %j → null', (url) => {
    expect(slugOfRemoteUrl(url)).toBeNull();
  });
});

describe('executables and environment', () => {
  it('only absolute PATH entries are searched; never the cwd, relative, drive-relative, UNC or unexpanded ones', () => {
    const asked: string[] = [];
    const files = new Set(['C:\\Program Files\\Git\\cmd\\git.exe', 'D:\\tools\\gh.exe']);
    const isFile = (file: string): boolean => {
      asked.push(file);
      return files.has(file);
    };
    const path = [
      '.',
      'bin',
      'C:tools',
      '\\\\server\\share',
      '%LOCALAPPDATA%\\x',
      '',
      '"C:\\Program Files\\Git\\cmd"',
      'D:\\tools\\',
    ].join(';');
    expect(resolveExecutables(path, isFile)).toEqual({
      git: 'C:\\Program Files\\Git\\cmd\\git.exe',
      gh: 'D:\\tools\\gh.exe',
    });
    expect(asked.length).toBeGreaterThan(0);
    for (const file of asked) expect(file).toMatch(/^[CD]:\\(?:Program Files\\Git\\cmd|tools)\\g(?:it|h)\.exe$/u);
  });

  it('a planted git.exe in a relative entry or the cwd is never found', () => {
    const isFile = (file: string): boolean => !/^[A-Za-z]:\\/u.test(file) || file === 'C:\\x\\git.exe';
    expect(resolveExecutables('.;bin;..\\bin', isFile)).toEqual({ git: null, gh: null });
    expect(resolveExecutables(undefined, isFile)).toEqual({ git: null, gh: null });
  });

  it('env = the allow-list (any case in, fixed names out) + the fixed values, nothing else', () => {
    const source = {
      systemroot: 'C:\\Windows',
      Path: 'C:\\bin',
      USERPROFILE: 'C:\\Users\\u',
      APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
      LocalAppData: 'C:\\Users\\u\\AppData\\Local',
      PROGRAMDATA: 'C:\\ProgramData',
      TEMP: 'C:\\t',
      TMP: 'C:\\t',
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\Users\\u',
      ELECTRON_RUN_AS_NODE: '1',
      ELECTRON_ENABLE_LOGGING: '1',
      NODE_OPTIONS: '--require evil',
      NODE_ENV: 'production',
      ANTHROPIC_API_KEY: 'sk-ant',
      OPENAI_API_KEY: 'sk',
      GH_TOKEN: 'ghp',
      GITHUB_TOKEN: 'ghp',
      GIT_CONFIG_PARAMETERS: "'core.fsmonitor=evil'",
      GIT_DIR: 'C:\\evil',
      HTTPS_PROXY: 'http://proxy',
      GH_DEBUG: 'api',
      PIXMATES_EVAL_ANTHROPIC_KEY: 'k',
      GIT_OPTIONAL_LOCKS: '1',
      NO_COLOR: undefined,
    };
    expect(execEnv(source)).toEqual({
      SystemRoot: 'C:\\Windows',
      PATH: 'C:\\bin',
      USERPROFILE: 'C:\\Users\\u',
      APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
      ProgramData: 'C:\\ProgramData',
      TEMP: 'C:\\t',
      TMP: 'C:\\t',
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\Users\\u',
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      NO_COLOR: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
    });
  });
});

// ---- A fake child_process ----
interface Call {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: ExecSpawnOptions;
  readonly child: FakeChild;
}

class FakeStream extends EventEmitter {
  destroyed = false;
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

class FakeChild extends EventEmitter implements ExecChild {
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  kills = 0;
  kill(): boolean {
    this.kills += 1;
    return true;
  }
  /** Emits after the runner has attached its listeners; returns the child so a reply is one expression. */
  finish(out: { readonly stdout?: readonly Buffer[]; readonly stderr?: string; readonly code: number | null }): this {
    queueMicrotask(() => {
      for (const chunk of out.stdout ?? []) this.stdout.emit('data', chunk);
      if (out.stderr !== undefined) this.stderr.emit('data', Buffer.from(out.stderr));
      this.emit('close', out.code);
    });
    return this;
  }
  /** Linux with a grandchild holding the pipes: `exit` comes, `close` never does. */
  exitOnly(out: { readonly stdout?: readonly Buffer[]; readonly stderr?: string; readonly code: number | null }): this {
    queueMicrotask(() => {
      for (const chunk of out.stdout ?? []) this.stdout.emit('data', chunk);
      if (out.stderr !== undefined) this.stderr.emit('data', Buffer.from(out.stderr));
      this.emit('exit', out.code, null);
    });
    return this;
  }
}

type Reply = (call: Call) => void;
const GIT_OK = 'git version 2.56.1.windows.1\n';
const EXES = new Set(['C:\\Git\\cmd\\git.exe', 'C:\\gh\\gh.exe']);

/** `reply` drives each child; `git --version` answers `version` unless `reply` handles it. */
function harness(reply: Reply = (call) => call.child.finish({ code: 0 }), version = GIT_OK) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const runner = createExecRunner({
    env: { Path: 'C:\\Git\\cmd;C:\\gh', SystemRoot: 'C:\\Windows', NODE_OPTIONS: 'x', SECRET_KEY: 'y' },
    cwd: 'C:\\Program Files\\Pixmates',
    log: (line) => logs.push(line),
    isFile: (file) => EXES.has(file),
    spawn: (file, args, options) => {
      const call = { file, args, options, child: new FakeChild() };
      calls.push(call);
      if (args[0] === '--version') call.child.finish({ stdout: [Buffer.from(version)], code: 0 });
      else reply(call);
      return call.child;
    },
  });
  return { runner, calls, logs };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('runner', () => {
  it('spawns the absolute exe with shell off, hidden window, the app dir as cwd and the allow-listed env', async () => {
    const { runner, calls } = harness((call) => call.child.finish({ stdout: [Buffer.from('{"x":1}')], code: 0 }));
    const result = await runner.run(ghRunList(SLUG, BRANCH));
    expect(result).toEqual({ ok: true, value: Buffer.from('{"x":1}') });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.file).toBe('C:\\gh\\gh.exe');
    expect(call?.args).toEqual(ghRunList(SLUG, BRANCH).argv);
    expect(call?.options).toEqual({
      shell: false,
      windowsHide: true,
      cwd: 'C:\\Program Files\\Pixmates',
      env: execEnv({ Path: 'C:\\Git\\cmd;C:\\gh', SystemRoot: 'C:\\Windows' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  });

  it('the cwd must be the app’s own drive-absolute folder', () => {
    expect(() => createExecRunner({ env: {}, cwd: '.', log: () => undefined })).toThrow();
  });

  it('the PATH scan is lazy: no file is checked at creation (an idle launch with dev off), then once at first use', async () => {
    const checked: string[] = [];
    const runner = createExecRunner({
      env: { PATH: 'C:\\Git\\cmd;C:\\gh' },
      cwd: 'C:\\app',
      log: () => undefined,
      isFile: (file) => {
        checked.push(file);
        return EXES.has(file);
      },
      spawn: () => new FakeChild(),
    });
    expect(checked).toEqual([]);
    expect(runner.installed('gh')).toBe(true);
    const scanned = checked.length;
    expect(scanned).toBeGreaterThan(0);
    expect(runner.installed('git')).toBe(true);
    runner.close();
    expect(await runner.run(ghAuthStatus())).toEqual({ ok: false, code: 'failed' });
    expect(checked).toHaveLength(scanned);
  });

  it('a missing executable → not-installed, nothing spawned', async () => {
    const calls: string[] = [];
    const runner = createExecRunner({
      env: { PATH: '.;bin' },
      cwd: 'C:\\app',
      log: () => undefined,
      isFile: () => true,
      spawn: (file) => {
        calls.push(file);
        return new FakeChild();
      },
    });
    expect(runner.installed('git')).toBe(false);
    expect(runner.installed('gh')).toBe(false);
    expect(await runner.run(ghAuthStatus())).toEqual({ ok: false, code: 'not-installed' });
    expect(await runner.run(gitBranch(REPO))).toEqual({ ok: false, code: 'not-installed' });
    expect(calls).toEqual([]);
  });

  it('an executable that vanished after the scan (ENOENT) → not-installed', async () => {
    const { runner } = harness((call) => {
      queueMicrotask(() => call.child.emit('error', Object.assign(new Error('spawn'), { code: 'ENOENT' })));
    });
    expect(await runner.run(ghAuthStatus())).toEqual({ ok: false, code: 'not-installed' });
  });

  it('a spawn that throws → failed', async () => {
    const runner = createExecRunner({
      env: { PATH: 'C:\\gh' },
      cwd: 'C:\\app',
      log: () => undefined,
      isFile: (file) => file === 'C:\\gh\\gh.exe',
      spawn: () => {
        throw new Error('EINVAL');
      },
    });
    expect(await runner.run(ghAuthStatus())).toEqual({ ok: false, code: 'failed' });
  });

  describe('git version gate (--attr-source needs git ≥ 2.42)', () => {
    it.each([
      ['git version 2.42.0.windows.1', true],
      ['git version 2.56.1.windows.1', true],
      ['git version 3.0.0', true],
      ['git version 2.41.9.windows.2', false],
      ['git version 1.99.0', false],
      ['garbage', false],
    ])('%s → %s', (output, ok) => {
      expect(gitSupportsAttrSource(output)).toBe(ok);
    });

    it('older git is refused before any repo call', async () => {
      const { runner, calls } = harness(undefined, 'git version 2.41.0.windows.1\n');
      expect(await runner.run(gitBranch(REPO))).toEqual({ ok: false, code: 'unsupported-git' });
      expect(await runner.run(gitDirtyCount(REPO))).toEqual({ ok: false, code: 'unsupported-git' });
      expect(calls.map((call) => call.args)).toEqual([['--version']]);
    });

    it('a supported git is checked once, then repo calls run', async () => {
      const { runner, calls } = harness((call) => call.child.finish({ stdout: [Buffer.from('main\n')], code: 0 }));
      expect(await runner.run(gitBranch(REPO))).toEqual({ ok: true, value: Buffer.from('main\n') });
      expect(await runner.run(gitBranch(REPO))).toEqual({ ok: true, value: Buffer.from('main\n') });
      expect(calls.map((call) => call.args[0])).toEqual(['--version', '-C', '-C']);
    });

    it('gh calls do not ask git', async () => {
      const { runner, calls } = harness();
      await runner.run(ghAuthStatus());
      expect(calls.map((call) => call.file)).toEqual(['C:\\gh\\gh.exe']);
    });
  });

  it.each([
    ['a short call', (r: ExecRunner) => r.run(ghRunList(SLUG, BRANCH)), EXEC_TIMEOUT_MS],
    ['the log call', (r: ExecRunner) => r.run(ghRunLogFailed(SLUG, runId(7))), CI_LOG_TIMEOUT_MS],
  ])('%s times out: the child is killed, result `timeout`', async (_label, start, timeoutMs) => {
    vi.useFakeTimers();
    const { runner, calls } = harness(() => undefined);
    const pending = start(runner);
    await vi.advanceTimersByTimeAsync(timeoutMs - 1);
    expect(calls[0]?.child.kills).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, code: 'timeout' });
    expect(calls[0]?.child.kills).toBe(1);
  });

  it('a child that exits while its pipes stay open settles after EXEC_EXIT_DRAIN_MS of silence', async () => {
    vi.useFakeTimers();
    const { runner, calls } = harness((call) => call.child.exitOnly({ stdout: [Buffer.from('{"ok":1}')], code: 0 }));
    let result: unknown = null;
    const pending = runner.run(ghRunList(SLUG, BRANCH)).then((value) => (result = value));
    await vi.advanceTimersByTimeAsync(EXEC_EXIT_DRAIN_MS - 1);
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(result).toEqual({ ok: true, value: Buffer.from('{"ok":1}') });
    expect(calls[0]?.child.stdout.destroyed).toBe(true);
    expect(calls[0]?.child.stderr.destroyed).toBe(true);
    expect(calls[0]?.child.kills).toBe(0);
  });

  it('a chunk read after `exit` restarts the drain: a late pipe buffer is never cut off', async () => {
    vi.useFakeTimers();
    const { runner, calls } = harness((call) => call.child.exitOnly({ stdout: [Buffer.from('a\n')], code: 0 }));
    let result: unknown = null;
    const pending = runner.run(gitDirtyCount(REPO)).then((value) => (result = value));
    await vi.advanceTimersByTimeAsync(400);
    calls.at(-1)?.child.stdout.emit('data', Buffer.from('b\n'));
    await vi.advanceTimersByTimeAsync(EXEC_EXIT_DRAIN_MS - 1);
    expect(result).toBeNull();
    calls.at(-1)?.child.stderr.emit('data', Buffer.from('warning'));
    await vi.advanceTimersByTimeAsync(EXEC_EXIT_DRAIN_MS - 1);
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(result).toEqual({ ok: true, value: 2 });
  });

  it('output over the cap that arrives after `exit` is still refused', async () => {
    vi.useFakeTimers();
    const half = Buffer.alloc(EXEC_JSON_MAX / 2, 0x20);
    const { runner, calls } = harness((call) => call.child.exitOnly({ stdout: [half, half], code: 0 }));
    const pending = runner.run(ghRunJobs(SLUG, runId(7)));
    await vi.advanceTimersByTimeAsync(100);
    calls[0]?.child.stdout.emit('data', Buffer.from('x'));
    expect(await pending).toEqual({ ok: false, code: 'too-large' });
  });

  it('pipes that never go quiet after `exit` are bounded by the call timeout', async () => {
    vi.useFakeTimers();
    const { runner, calls } = harness((call) => call.child.exitOnly({ code: 0 }));
    let result: unknown = null;
    const pending = runner.run(ghRunList(SLUG, BRANCH)).then((value) => (result = value));
    const step = EXEC_EXIT_DRAIN_MS - 100;
    for (let at = 0; at + step < EXEC_TIMEOUT_MS; at += step) {
      await vi.advanceTimersByTimeAsync(step);
      expect(result).toBeNull();
      calls[0]?.child.stdout.emit('data', Buffer.from(' '));
    }
    await vi.advanceTimersByTimeAsync(step);
    await pending;
    expect(result).toEqual({ ok: false, code: 'timeout' });
  });

  it('closing the runner while a drain is pending settles the call as failed at once', async () => {
    vi.useFakeTimers();
    const { runner, calls } = harness((call) => call.child.exitOnly({ stdout: [Buffer.from('{}')], code: 0 }));
    let result: unknown = null;
    const pending = runner.run(ghRunList(SLUG, BRANCH)).then((value) => (result = value));
    await vi.advanceTimersByTimeAsync(100);
    runner.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toEqual({ ok: false, code: 'failed' });
    expect(calls[0]?.child.stdout.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await pending;
  });

  it('data on the pipes after the call settled changes nothing: no kill, no log, same result', async () => {
    vi.useFakeTimers();
    const { runner, calls, logs } = harness((call) =>
      call.child.exitOnly({ stdout: [Buffer.from('{"ok":1}')], code: 0 }),
    );
    const pending = runner.run(ghRunList(SLUG, BRANCH));
    await vi.advanceTimersByTimeAsync(EXEC_EXIT_DRAIN_MS);
    const result = await pending;
    // The fake keeps emitting after destroy (worse than a real Readable): the runner must ignore it.
    calls[0]?.child.stdout.emit('data', Buffer.alloc(EXEC_JSON_MAX + 1, 0x41));
    calls[0]?.child.stderr.emit('data', Buffer.from('HTTP 404'));
    calls[0]?.child.emit('close', 1);
    await vi.advanceTimersByTimeAsync(EXEC_TIMEOUT_MS);
    expect(result).toEqual({ ok: true, value: Buffer.from('{"ok":1}') });
    expect(calls[0]?.child.kills).toBe(0);
    expect(logs).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a non-zero exit while the pipes stay open is classified from the stderr read so far', async () => {
    vi.useFakeTimers();
    const { runner } = harness((call) => call.child.exitOnly({ stderr: 'HTTP 404', code: 1 }));
    const pending = runner.run(ghRunJobs(SLUG, runId(7)));
    await vi.advanceTimersByTimeAsync(EXEC_EXIT_DRAIN_MS);
    expect(await pending).toEqual({ ok: false, code: 'not-found' });
  });

  it('`close` right after `exit` settles at once, no drain wait', async () => {
    vi.useFakeTimers();
    const { runner } = harness((call) => {
      call.child.exitOnly({ stdout: [Buffer.from('main\n')], code: 0 });
      queueMicrotask(() => {
        queueMicrotask(() => {
          call.child.emit('close', 0);
        });
      });
    });
    const pending = runner.run(gitBranch(REPO));
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toEqual({ ok: true, value: Buffer.from('main\n') });
  });

  it('JSON over the cap is refused and the child killed; exactly the cap is kept', async () => {
    const half = Buffer.alloc(EXEC_JSON_MAX / 2, 0x20);
    const over = harness((call) => call.child.finish({ stdout: [half, half, Buffer.from('x')], code: 0 }));
    expect(await over.runner.run(ghRunJobs(SLUG, runId(7)))).toEqual({ ok: false, code: 'too-large' });
    expect(over.calls[0]?.child.kills).toBe(1);

    const atCap = harness((call) => call.child.finish({ stdout: [half, half], code: 0 }));
    const result = await atCap.runner.run(ghRunJobs(SLUG, runId(7)));
    expect(result.ok && result.value.length).toBe(EXEC_JSON_MAX);
  });

  it('the log call keeps the last CI_LOG_READ_MAX bytes', async () => {
    const chunkSize = 64 * 1024 + 7;
    const chunks = Array.from({ length: Math.ceil((CI_LOG_READ_MAX * 2) / chunkSize) }, (_, i) =>
      Buffer.alloc(chunkSize, i % 251),
    );
    const all = Buffer.concat(chunks);
    const { runner } = harness((call) => call.child.finish({ stdout: chunks, code: 0 }));
    const result = await runner.run(ghRunLogFailed(SLUG, runId(7)));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.length).toBe(CI_LOG_READ_MAX);
    expect(result.value.equals(all.subarray(all.length - CI_LOG_READ_MAX))).toBe(true);
  });

  it('a short log is returned whole', async () => {
    const { runner } = harness((call) =>
      call.child.finish({ stdout: [Buffer.from('a\n'), Buffer.from('b\n')], code: 0 }),
    );
    expect(await runner.run(ghRunLogFailed(SLUG, runId(7)))).toEqual({ ok: true, value: Buffer.from('a\nb\n') });
  });

  it('status keeps only the line count', async () => {
    const { runner } = harness((call) =>
      call.child.finish({ stdout: [Buffer.from(' M a.txt\n M b'), Buffer.from('.txt\nM  "c\\nd"\n')], code: 0 }),
    );
    expect(await runner.run(gitDirtyCount(REPO))).toEqual({ ok: true, value: 3 });
  });

  it('auth status: exit code only (non-zero → not-authed, stdout dropped)', async () => {
    const out = harness((call) => call.child.finish({ stdout: [Buffer.from('Logged in as someone')], code: 0 }));
    expect(await out.runner.run(ghAuthStatus())).toEqual({ ok: true, value: null });
    const no = harness((call) => call.child.finish({ stderr: 'You are not logged into any GitHub hosts.', code: 1 }));
    expect(await no.runner.run(ghAuthStatus())).toEqual({ ok: false, code: 'not-authed' });
  });

  it.each([
    ['gh', 4, 'anything', 'not-authed'],
    ['gh', 1, 'HTTP 401: Bad credentials (https://api.github.com/graphql)', 'not-authed'],
    ['gh', 1, 'To get started with GitHub CLI, please run:  gh auth login', 'not-authed'],
    ['gh', 1, "GraphQL: Could not resolve to a Repository with the name 'o/n'. (repository)", 'not-found'],
    ['gh', 1, 'HTTP 404: Not Found (https://api.github.com/repos/o/n/actions/runs/1)', 'not-found'],
    ['gh', 1, 'HTTP 403: API rate limit exceeded for user ID 1.', 'rate-limited'],
    ['gh', 1, 'HTTP 429: too many requests', 'rate-limited'],
    ['gh', 1, 'You have exceeded a secondary rate limit', 'rate-limited'],
    ['gh', 1, 'error connecting to api.github.com', 'failed'],
    ['git', 128, 'fatal: not a git repository (or any of the parent directories): .git', 'not-found'],
    ['git', 2, "error: No such remote 'origin'", 'not-found'],
    ['git', 128, "fatal: detected dubious ownership in repository at 'C:/r'", 'failed'],
    ['git', null, '', 'failed'],
    ['git', 4, 'anything', 'failed'],
  ] as const)('%s exit %s %j → %s', (tool, code, stderr, expected) => {
    expect(classifyExit(tool, code, stderr)).toBe(expected);
  });

  it('stderr is classified through the runner, and only its first EXEC_STDERR_SCAN_MAX bytes are read', async () => {
    const found = harness((call) => call.child.finish({ stderr: 'HTTP 404: Not Found', code: 1 }));
    expect(await found.runner.run(ghRunJobs(SLUG, runId(7)))).toEqual({ ok: false, code: 'not-found' });
    const late = harness((call) =>
      call.child.finish({ stderr: `${'x'.repeat(EXEC_STDERR_SCAN_MAX)}HTTP 404`, code: 1 }),
    );
    expect(await late.runner.run(ghRunJobs(SLUG, runId(7)))).toEqual({ ok: false, code: 'failed' });
  });

  it('nothing from stdout or stderr reaches the log: command name and code only', async () => {
    const MARK_OUT = 'STDOUT-MARK-ghp_secret';
    const MARK_ERR = 'STDERR-MARK-https://user:token@github.com';
    const replies: Reply[] = [
      (call) => call.child.finish({ stdout: [Buffer.from(MARK_OUT)], stderr: MARK_ERR, code: 1 }),
      (call) => call.child.finish({ stdout: [Buffer.from(MARK_OUT)], stderr: `${MARK_ERR} HTTP 404`, code: 1 }),
      (call) => call.child.finish({ stdout: [Buffer.from(MARK_OUT)], stderr: MARK_ERR, code: 0 }),
      (call) => call.child.finish({ stdout: [Buffer.alloc(EXEC_JSON_MAX + 1, 0x41)], stderr: MARK_ERR, code: 0 }),
    ];
    const logs: string[] = [];
    for (const reply of replies) {
      const h = harness(reply);
      await h.runner.run(gitOriginUrl(REPO));
      await h.runner.run(ghRunJobs(SLUG, runId(7)));
      logs.push(...h.logs);
    }
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      expect(line).toMatch(/^\[companion\] exec [a-z-]+ [a-z-]+$/u);
      expect(line).not.toContain('MARK');
      expect(line).not.toContain('AAAA');
    }
  });

  it('close kills running children; later calls fail without spawning', async () => {
    const { runner, calls } = harness(() => undefined);
    const pending = runner.run(ghRunLogFailed(SLUG, runId(7)));
    await Promise.resolve();
    runner.close();
    expect(calls[0]?.child.kills).toBe(1);
    calls[0]?.child.emit('close', null);
    expect(await pending).toEqual({ ok: false, code: 'failed' });
    expect(await runner.run(ghAuthStatus())).toEqual({ ok: false, code: 'failed' });
    expect(calls).toHaveLength(1);
  });
});

// ---- A real child (node itself, never gh) that exits while a grandchild keeps its stdout (M4-25 finding 2) ----
describe('runner: a real child whose grandchild outlives it', () => {
  it('settles with the child’s own output once it exits, long before the timeout', async () => {
    // The child prints, starts an unref'd grandchild on the same stdout / stderr that writes 3 s later, and exits.
    // On Linux the pipes' `close` waits for the grandchild, on Windows it does not: the exit drain settles both alike.
    const child = [
      "const { spawn } = require('node:child_process');",
      "spawn(process.execPath, ['-e', 'setTimeout(() => process.stdout.write(\\'late\\\\n\\'), 3000)'],",
      "  { stdio: ['ignore', 'inherit', 'inherit'] }).unref();",
      'process.stdout.write(\'{"ok":1}\');',
    ].join('\n');
    const runner = createExecRunner({
      env: { Path: 'C:\\gh', SystemRoot: process.env['SystemRoot'] },
      cwd: 'C:\\Program Files\\Pixmates',
      log: () => undefined,
      isFile: (file) => file === 'C:\\gh\\gh.exe',
      spawn: (_file, _args, options) =>
        nodeSpawn(process.execPath, ['-e', child], { ...options, cwd: tmpdir(), stdio: [...options.stdio] }),
    });
    const started = performance.now();
    const result = await runner.run(ghRunList(SLUG, BRANCH));
    expect(result).toEqual({ ok: true, value: Buffer.from('{"ok":1}') });
    expect(performance.now() - started).toBeLessThan(2_500);
    runner.close();
  });
});

// ---- The real git.exe, against a temp repo only ----
const realGit = resolveExecutables(process.env['PATH'] ?? process.env['Path'], (file) => existsSync(file)).git;

describe.skipIf(realGit === null)('real git.exe (temp repo)', () => {
  let root: string;
  let repo: RepoDir;
  let runner: ExecRunner;
  const gitPlain = (...args: string[]): string =>
    execFileSync(realGit ?? 'git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pixmates-exec-'));
    const dir = join(root, 'repo');
    repo = must(repoDirOf(dir));
    execFileSync(realGit ?? 'git', ['init', '-q', '-b', 'main', dir], { windowsHide: true });
    gitPlain('config', 'user.email', 't@example.invalid');
    gitPlain('config', 'user.name', 't');
    gitPlain('config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    writeFileSync(join(dir, 'b.txt'), 'b\n');
    writeFileSync(join(dir, '.gitattributes'), '* filter=evil\n');
    gitPlain('add', '.');
    gitPlain('commit', '-qm', 'init');
    // The attacks the hardening stops: an fsmonitor program and a clean filter, both from the repo's own config.
    const marker = (name: string): string => join(root, name).replaceAll('\\', '/');
    gitPlain('config', 'filter.evil.clean', `echo x > '${marker('filter-ran')}'; cat`);
    gitPlain('config', 'core.fsmonitor', `echo y > '${marker('fsmonitor-ran')}'`);
    gitPlain('remote', 'add', 'origin', 'https://github.com/octo/demo.git');
    // a.txt: same bytes, older mtime → stat-dirty, so `status` must read its content (the clean filter's moment,
    // independent of racy-git timing). b.txt: a real change (its size differs: counted without reading it).
    const past = new Date('2001-01-01T00:00:00Z');
    utimesSync(join(dir, 'a.txt'), past, past);
    writeFileSync(join(dir, 'b.txt'), 'changed\n');
    runner = createExecRunner({ env: process.env, cwd: tmpdir(), log: () => undefined });
  });

  afterAll(() => {
    runner.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('git --version is new enough here (the gate passes)', async () => {
    const version = await runner.run(gitVersion());
    expect(version.ok && gitSupportsAttrSource(version.value.toString('utf8'))).toBe(true);
  });

  it('branch, dirty count and origin through the hardened argv; no repo program runs', async () => {
    expect(await runner.run(gitBranch(repo))).toEqual({ ok: true, value: Buffer.from('main\n') });
    expect(await runner.run(gitDirtyCount(repo))).toEqual({ ok: true, value: 1 });
    const origin = await runner.run(gitOriginUrl(repo));
    expect(origin.ok && slugOfRemoteUrl(origin.value.toString('utf8'))).toBe('octo/demo');
    expect(existsSync(join(root, 'filter-ran'))).toBe(false);
    expect(existsSync(join(root, 'fsmonitor-ran'))).toBe(false);
  });

  it('control: plain `git status` in the same repo does run them (the test above is meaningful)', () => {
    gitPlain('status', '--porcelain');
    expect(existsSync(join(root, 'filter-ran'))).toBe(true);
    expect(existsSync(join(root, 'fsmonitor-ran'))).toBe(true);
  });

  it('not a repo → not-found', async () => {
    expect(await runner.run(gitBranch(must(repoDirOf(root))))).toEqual({ ok: false, code: 'not-found' });
  });
});
