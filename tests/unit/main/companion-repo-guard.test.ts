// The repo guard (M4-13/14 security review): the picked repo's `.git` read before git runs there — local git dirs
// only (a `.git` file / `commondir` / realpath to a share or a device path refused), no link as `.git` or git dir, no
// config `include` / `attributesFile` / UNC value, no `filter=` in `info/attributes`, no alternates, capped reads; and
// `gitDirsMatch` against git's own answer. A fake file system for the refusals (nothing ever touches a share); the
// last block uses Node's file system and the real git.exe on temp repos only.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GIT_META_READ_MAX } from '../../../src/content/dev.ts';
import {
  createExecRunner,
  type ExecRunner,
  gitDirs,
  gitDirtyCount,
  type RepoDir,
  repoDirOf,
  resolveExecutables,
} from '../../../src/main/companion/exec.ts';
import {
  alternatesRefused,
  attributesRefused,
  checkRepo,
  configRefused,
  gitDirsMatch,
  metaPath,
  type MetaFile,
  nodeRepoFs,
  type RepoCheck,
  type RepoFs,
} from '../../../src/main/companion/repo-guard.ts';

const must = <T>(value: T | null): T => {
  if (value === null) throw new Error('fixture rejected');
  return value;
};
const REPO = must(repoDirOf('C:\\work\\repo'));
const GIT_DIR = 'C:\\work\\repo\\.git';

/** A file the fake refuses to read (a link, over the cap). */
const REFUSED = Symbol('refused');

/** A plain repo unless a test changes `files` / `entries` / `reals`; every path asked for is recorded. */
function fakeFs() {
  const files = new Map<string, string | typeof REFUSED>();
  const entries = new Map<string, 'dir' | 'file' | 'other' | null>([[GIT_DIR, 'dir']]);
  const reals = new Map<string, string | null>();
  const asked: string[] = [];
  const fs: RepoFs = {
    entry(path) {
      asked.push(path);
      return Promise.resolve(entries.get(path) ?? null);
    },
    read(path, max) {
      asked.push(path);
      expect(max).toBe(GIT_META_READ_MAX);
      const content = files.get(path);
      const file: MetaFile =
        content === undefined
          ? { kind: 'missing' }
          : content === REFUSED
            ? { kind: 'refused' }
            : { kind: 'ok', bytes: Buffer.from(content, 'utf8') };
      return Promise.resolve(file);
    },
    real(path) {
      asked.push(path);
      return Promise.resolve(reals.has(path) ? (reals.get(path) ?? null) : path);
    },
  };
  return { fs, files, entries, reals, asked };
}

describe('path and text rules', () => {
  it.each([
    ['C:\\work\\repo', '.git', 'C:\\work\\repo\\.git'],
    ['C:\\work\\wt', 'C:/work/main/.git/worktrees/wt', 'C:\\work\\main\\.git\\worktrees\\wt'],
    ['C:\\work\\main\\.git\\worktrees\\wt', '../..', 'C:\\work\\main\\.git'],
    ['C:\\work\\main\\.git\\worktrees\\wt', '../..\r\n', 'C:\\work\\main\\.git'],
  ])('metaPath(%j, %j) = %j', (base, value, expected) => {
    expect(metaPath(base, value)).toBe(expected);
  });

  it.each([
    '//host/share/x.git',
    '\\\\host\\share\\x.git',
    '\\\\?\\C:\\x',
    '\\\\.\\pipe\\x',
    '/x/.git',
    '\\x\\.git',
    'C:x\\.git',
    '',
    'a\u0000b',
  ])('metaPath refuses %j', (value) => {
    expect(metaPath('C:\\work\\repo', value)).toBeNull();
  });

  it.each([
    '[include]\n\tpath = other',
    '[includeIf "gitdir:C:/x/"]\n\tpath = other',
    '[ Include ]\npath=x',
    '[core]\n\tattributesFile = .git/evil-attributes',
    '[core]\n\tworktree = //host/share',
    '[core]\n\tworktree = \\\\\\\\host\\\\share',
    '[core]\n\texcludesFile = "\\\\\\\\host\\\\x"',
    '[core]\n\tworktree = "/""/host/share"',
    '[core]\n\tworktree = \\\n//host/share',
    '[core] worktree=//host',
  ])('configRefused: %j', (text) => {
    expect(configRefused(text)).toBe(true);
  });

  it.each([
    '',
    '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tsymlinks = false\n\tignorecase = true',
    '[remote "origin"]\n\turl = https://github.com/octo/app.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*',
    '[remote "origin"]\n\turl = git@github.com:octo/app.git',
    '[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main',
    '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tprocess = git-lfs filter-process\n\trequired = true',
    '[user]\n\temail = a@b.c',
  ])('configRefused keeps an ordinary config: %j', (text) => {
    expect(configRefused(text)).toBe(false);
  });

  it('attributes: only a filter is refused; alternates: any entry', () => {
    expect(attributesRefused('* filter=evil')).toBe(true);
    expect(attributesRefused('[attr]x filter=evil\n*.bin x')).toBe(true);
    expect(attributesRefused('*.png binary\n*.sh text eol=lf\n* -filter')).toBe(false);
    expect(alternatesRefused('C:/x/objects\n')).toBe(true);
    expect(alternatesRefused('\n  \n# comment\n')).toBe(false);
  });
});

describe('checkRepo', () => {
  const OK: RepoCheck = {
    kind: 'ok',
    gitDir: { path: GIT_DIR, real: GIT_DIR },
    commonDir: { path: GIT_DIR, real: GIT_DIR },
  };

  it('a plain repo: its .git folder is both dirs; the config, attributes and alternates are read', async () => {
    const f = fakeFs();
    f.files.set(`${GIT_DIR}\\config`, '[core]\n\tbare = false\n');
    await expect(checkRepo(REPO, f.fs)).resolves.toEqual(OK);
    expect(f.asked).toEqual(
      expect.arrayContaining([
        `${GIT_DIR}\\config`,
        `${GIT_DIR}\\config.worktree`,
        `${GIT_DIR}\\info\\attributes`,
        `${GIT_DIR}\\objects\\info\\alternates`,
      ]),
    );
  });

  it('a worktree: the .git file and commondir resolve to local dirs', async () => {
    const f = fakeFs();
    const repo = must(repoDirOf('C:\\work\\wt'));
    const wtGit = 'C:\\work\\main\\.git\\worktrees\\wt';
    f.entries.set('C:\\work\\wt\\.git', 'file');
    f.files.set('C:\\work\\wt\\.git', 'gitdir: C:/work/main/.git/worktrees/wt\n');
    f.entries.set(wtGit, 'dir');
    f.files.set(`${wtGit}\\commondir`, '../..\n');
    f.entries.set('C:\\work\\main\\.git', 'dir');
    await expect(checkRepo(repo, f.fs)).resolves.toEqual({
      kind: 'ok',
      gitDir: { path: wtGit, real: wtGit },
      commonDir: { path: 'C:\\work\\main\\.git', real: 'C:\\work\\main\\.git' },
    });
  });

  it('no .git in the folder → not-repo; a folder that does not resolve → not-repo', async () => {
    const f = fakeFs();
    f.entries.set(GIT_DIR, null);
    await expect(checkRepo(REPO, f.fs)).resolves.toEqual({ kind: 'not-repo' });
    const g = fakeFs();
    g.reals.set(REPO, null);
    await expect(checkRepo(REPO, g.fs)).resolves.toEqual({ kind: 'not-repo' });
  });

  type Plant = (f: ReturnType<typeof fakeFs>) => void;
  const gitFile =
    (target: string): Plant =>
    (f) => {
      f.entries.set(GIT_DIR, 'file');
      f.files.set(GIT_DIR, target);
    };
  it.each<[string, Plant]>([
    ['the repo on a mapped network drive (realpath → UNC)', (f) => f.reals.set(REPO, '\\\\server\\share\\repo')],
    ['the repo realpath to a device path', (f) => f.reals.set(REPO, '\\\\?\\Volume{x}\\repo')],
    ['.git a link or junction', (f) => f.entries.set(GIT_DIR, 'other')],
    ['a .git file to a share (forward slashes)', gitFile('gitdir: //attacker.example/share/x.git\n')],
    ['a .git file to a share (backslashes)', gitFile('gitdir: \\\\attacker.example\\share\\x.git\n')],
    ['a .git file to a device path', gitFile('gitdir: \\\\?\\UNC\\host\\share\\x\n')],
    ['a .git file without the gitdir prefix', gitFile('C:/work/x/.git\n')],
    [
      'a .git file over the cap (refused read)',
      (f) => {
        f.entries.set(GIT_DIR, 'file');
        f.files.set(GIT_DIR, REFUSED);
      },
    ],
    ['a .git file whose target is no folder', gitFile('gitdir: C:/work/missing\n')],
    ['a commondir to a share', (f) => f.files.set(`${GIT_DIR}\\commondir`, '//host/share/.git\n')],
    ['a git dir whose realpath is a share', (f) => f.reals.set(GIT_DIR, '\\\\host\\share\\.git')],
    ['an include', (f) => f.files.set(`${GIT_DIR}\\config`, '[include]\n\tpath = ../x\n')],
    ['an attributesFile', (f) => f.files.set(`${GIT_DIR}\\config`, '[core]\n\tattributesfile = x\n')],
    [
      'a UNC worktree in config.worktree',
      (f) => f.files.set(`${GIT_DIR}\\config.worktree`, '[core]\nworktree=//h/s\n'),
    ],
    ['a config over the cap', (f) => f.files.set(`${GIT_DIR}\\config`, REFUSED)],
    ['a filter in info/attributes', (f) => f.files.set(`${GIT_DIR}\\info\\attributes`, '* filter=evil\n')],
    ['alternates', (f) => f.files.set(`${GIT_DIR}\\objects\\info\\alternates`, 'C:/elsewhere/objects\n')],
  ])('%s → unsupported', async (_, plant) => {
    const f = fakeFs();
    plant(f);
    await expect(checkRepo(REPO, f.fs)).resolves.toEqual({ kind: 'unsupported' });
    // Nothing off the local drives was ever asked about.
    expect(f.asked.every((path) => /^[A-Za-z]:\\/u.test(path))).toBe(true);
  });
});

describe('gitDirsMatch', () => {
  const checked = {
    kind: 'ok',
    gitDir: { path: 'C:\\work\\repo\\.git', real: 'D:\\real\\repo\\.git' },
    commonDir: { path: 'C:\\work\\repo\\.git', real: 'D:\\real\\repo\\.git' },
  } as const;

  it('git’s forward-slash paths, any case, as resolved or as realpath', () => {
    expect(gitDirsMatch('C:/work/repo/.git\nc:/Work/Repo/.git\n', checked)).toBe(true);
    expect(gitDirsMatch('D:/real/repo/.git\r\nC:/work/repo/.git', checked)).toBe(true);
  });

  it.each([
    'C:/work/repo/.git\n',
    'C:/work/repo/.git\nC:/other/.git\n',
    '//host/share/.git\n//host/share/.git\n',
    'C:/work/repo/.git\nC:/work/repo/.git\nC:/work/repo/.git\n',
    '.git\n.git\n',
  ])('refuses %j', (output) => {
    expect(gitDirsMatch(output, checked)).toBe(false);
  });
});

// ---- Node's file system and the real git.exe, against temp repos only ----
const realGit = resolveExecutables(process.env['PATH'] ?? process.env['Path'], (file) => existsSync(file)).git;

describe('nodeRepoFs (temp folder)', () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pixmates-guard-'));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('entry / read with the cap / real', async () => {
    const file = join(root, 'a.txt');
    writeFileSync(file, 'abc');
    await expect(nodeRepoFs.entry(root)).resolves.toBe('dir');
    await expect(nodeRepoFs.entry(file)).resolves.toBe('file');
    await expect(nodeRepoFs.entry(join(root, 'none'))).resolves.toBeNull();
    await expect(nodeRepoFs.read(file, 3)).resolves.toEqual({ kind: 'ok', bytes: Buffer.from('abc') });
    await expect(nodeRepoFs.read(file, 2)).resolves.toEqual({ kind: 'refused' });
    await expect(nodeRepoFs.read(root, 10)).resolves.toEqual({ kind: 'refused' });
    await expect(nodeRepoFs.read(join(root, 'none', 'x'), 10)).resolves.toEqual({ kind: 'missing' });
    await expect(nodeRepoFs.real(join(root, 'none'))).resolves.toBeNull();
  });
});

describe.skipIf(realGit === null)('real git.exe (temp repos)', () => {
  let root: string;
  let runner: ExecRunner;
  const git = (...args: string[]): string =>
    execFileSync(realGit ?? 'git', args, { encoding: 'utf8', windowsHide: true });
  const repoAt = (name: string): RepoDir => must(repoDirOf(join(root, name)));

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pixmates-guard-git-'));
    git('init', '-q', '-b', 'main', join(root, 'main'));
    git(
      '-C',
      join(root, 'main'),
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'i',
    );
    git('-C', join(root, 'main'), 'worktree', 'add', '-q', join(root, 'wt'));
    runner = createExecRunner({ env: process.env, cwd: tmpdir(), log: () => undefined });
  });

  afterAll(() => {
    runner.close();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['main', 'wt'])('%s: checked locally, and git names the same dirs', async (name) => {
    const repo = repoAt(name);
    const checked = await checkRepo(repo, nodeRepoFs);
    if (checked.kind !== 'ok') throw new Error(`guard refused ${name}`);
    const dirs = await runner.run(gitDirs(repo));
    expect(dirs.ok && gitDirsMatch(dirs.value.toString('utf8'), checked)).toBe(true);
  });

  it('a filter in info/attributes (a copied .git) is refused; plain git status would run it', async () => {
    const dir = join(root, 'copied');
    git('init', '-q', '-b', 'main', dir);
    const marker = join(root, 'filter-ran').replaceAll('\\', '/');
    git('-C', dir, 'config', 'filter.evil.clean', `echo x > '${marker}'; cat`);
    mkdirSync(join(dir, '.git', 'info'), { recursive: true });
    writeFileSync(join(dir, '.git', 'info', 'attributes'), '* filter=evil\n');
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    git('-C', dir, 'add', 'a.txt');
    await expect(checkRepo(must(repoDirOf(dir)), nodeRepoFs)).resolves.toEqual({ kind: 'unsupported' });
    // Control: the hardened status alone still runs it (`--attr-source` does not cover info/attributes), so the guard
    // is what stops it. `git add` already ran it once: remove the marker first.
    rmSync(marker, { force: true });
    writeFileSync(join(dir, 'a.txt'), 'b\n');
    await runner.run(gitDirtyCount(must(repoDirOf(dir))));
    expect(existsSync(marker)).toBe(true);
  });
});
