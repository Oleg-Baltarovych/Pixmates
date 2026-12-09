// The repo guard (M4-13/14 security review): the picked repo's `.git` read before git runs there — local git dirs
// only (a `.git` file / `commondir` / realpath to a share or a device path refused), no link as `.git` or git dir, no
// config `include` / `attributesFile` / UNC value, no `filter=` in `info/attributes`, no alternates, capped reads; and
// `gitDirsMatch` against git's own answer. A fake file system for the refusals (nothing ever touches a share); the
// last block uses Node's file system and the real git.exe on temp repos only.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GIT_META_READ_MAX, GIT_META_WALK_MAX } from '../../../src/content/dev.ts';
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
const SEP = '\\';

/** A file the fake refuses to read (a link, over the cap). */
const REFUSED = Symbol('refused');

/**
 * A plain repo unless a test changes `files` / `entries` / `reals`; every path asked for is recorded. A path not in
 * `entries` is a folder when anything set lies under it, a file when it is in `files`, else absent; `list` derives a
 * folder's entries from the same maps.
 */
function fakeFs() {
  const files = new Map<string, string | typeof REFUSED>();
  const entries = new Map<string, 'dir' | 'file' | 'other' | null>([[GIT_DIR, 'dir']]);
  const reals = new Map<string, string | null>();
  const asked: string[] = [];
  const ops: (readonly ['entry' | 'read' | 'real' | 'list', string])[] = [];
  const known = (): string[] => [...entries.keys(), ...files.keys()];
  const under = (path: string): string[] => known().filter((other) => other.startsWith(path + SEP));
  const kindOf = (path: string): 'dir' | 'file' | 'other' | null => {
    if (entries.has(path)) return entries.get(path) ?? null;
    if (under(path).length > 0) return 'dir';
    return files.has(path) ? 'file' : null;
  };
  const fs: RepoFs = {
    entry(path) {
      asked.push(path);
      ops.push(['entry', path]);
      return Promise.resolve(kindOf(path));
    },
    read(path, max) {
      asked.push(path);
      ops.push(['read', path]);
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
      ops.push(['real', path]);
      return Promise.resolve(reals.has(path) ? (reals.get(path) ?? null) : path);
    },
    list(path, max) {
      asked.push(path);
      ops.push(['list', path]);
      if (kindOf(path) !== 'dir') return Promise.resolve({ kind: 'missing' });
      const names = new Set(under(path).map((other) => other.slice(path.length + 1).split(SEP)[0] ?? ''));
      const listed = [...names].map((name) => ({ name, kind: kindOf(path + SEP + name) ?? 'file' }));
      return Promise.resolve(listed.length > max ? { kind: 'refused' } : { kind: 'ok', entries: listed });
    },
  };
  return { fs, files, entries, reals, asked, ops };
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

  /** A repo as `git init` + a commit leaves it, plus attributes and an empty alternates file. */
  const plainRepo = (f: ReturnType<typeof fakeFs>, gitDir = GIT_DIR): void => {
    f.files.set(`${gitDir}\\HEAD`, 'ref: refs/heads/main\n');
    f.files.set(`${gitDir}\\index`, 'DIRC');
    f.files.set(`${gitDir}\\packed-refs`, '');
    f.files.set(`${gitDir}\\config`, '[core]\n\tbare = false\n');
    f.files.set(`${gitDir}\\info\\attributes`, '*.png binary\n');
    f.files.set(`${gitDir}\\objects\\info\\alternates`, '');
    f.files.set(`${gitDir}\\objects\\pack\\pack-1.pack`, 'PACK');
    f.files.set(`${gitDir}\\objects\\ab\\cdef`, 'x');
    f.files.set(`${gitDir}\\refs\\heads\\main`, '0123\n');
    f.files.set(`${gitDir}\\refs\\tags\\v1`, '0123\n');
  };

  /** Each part of `path` from below the drive root down, e.g. `C:\a`, `C:\a\b`. */
  const prefixes = (path: string): string[] =>
    path
      .slice(3)
      .split(SEP)
      .map((_, index, names) => path.slice(0, 3) + names.slice(0, index + 1).join(SEP));

  /**
   * Every read / realpath / list went only through parts vetted before it: `lstat`ed, or listed in their parent (the
   * walk sees each entry's kind in the listing; the drive root aside).
   */
  const lstatFirst = (f: ReturnType<typeof fakeFs>): void => {
    f.ops.forEach(([op, path], index) => {
      if (op === 'entry' || path.length === 3) return;
      const earlier = f.ops.slice(0, index);
      const seen = (kind: string): Set<string> =>
        new Set(earlier.filter(([was]) => was === kind).map(([, at]) => at.toLowerCase()));
      const lstated = seen('entry');
      const listed = seen('list');
      for (const part of prefixes(path)) {
        const key = part.toLowerCase();
        const vetted = lstated.has(key) || listed.has(key.slice(0, key.lastIndexOf(SEP)));
        expect(vetted, `${op} ${path}: ${part}`).toBe(true);
      }
    });
  };

  it('a plain repo: its .git folder is both dirs; the config, attributes and alternates are read', async () => {
    const f = fakeFs();
    plainRepo(f);
    await expect(checkRepo(REPO, f.fs)).resolves.toEqual(OK);
    const reads = f.ops.filter(([op]) => op === 'read').map(([, path]) => path);
    expect(reads).toEqual(
      expect.arrayContaining([
        `${GIT_DIR}\\config`,
        `${GIT_DIR}\\info\\attributes`,
        `${GIT_DIR}\\objects\\info\\alternates`,
      ]),
    );
    lstatFirst(f);
  });

  it('the drive root realpath comes first; a mapped network drive root refuses before anything else', async () => {
    const f = fakeFs();
    plainRepo(f);
    await checkRepo(REPO, f.fs);
    expect(f.ops[0]).toEqual(['real', 'C:\\']);
    const g = fakeFs();
    plainRepo(g);
    g.reals.set('C:\\', '\\\\server\\share\\');
    await expect(checkRepo(REPO, g.fs)).resolves.toEqual({ kind: 'unsupported' });
    expect(g.ops).toEqual([['real', 'C:\\']]);
  });

  type Setup = (f: ReturnType<typeof fakeFs>) => void;
  const worktreeAt =
    (gitDir: string): Setup =>
    (f) => {
      f.entries.set(GIT_DIR, 'file');
      f.files.set(GIT_DIR, `gitdir: ${gitDir}\n`);
    };
  it.each<[string, string, Setup]>([
    ['the repo’s parent folder', 'C:\\work', () => undefined],
    ['the repo folder itself', 'C:\\work\\repo', () => undefined],
    ['a middle part of a .git file target', 'C:\\work\\main', worktreeAt('C:/work/main/.git/worktrees/wt')],
    [
      'a middle part of a commondir target',
      'C:\\work\\shared',
      (f) => f.files.set(`${GIT_DIR}\\commondir`, '../../shared/.git\n'),
    ],
    ['info (before info/attributes is read)', `${GIT_DIR}\\info`, () => undefined],
    ['objects/info (before alternates is read)', `${GIT_DIR}\\objects\\info`, () => undefined],
    ['config.worktree', `${GIT_DIR}\\config.worktree`, () => undefined],
    ...['HEAD', 'index', 'packed-refs', 'config', 'commondir', 'objects', 'objects\\pack', 'refs'].map(
      (name): [string, string, Setup] => [`git’s own ${name}`, `${GIT_DIR}\\${name}`, () => undefined],
    ),
    ['a ref under refs/heads', `${GIT_DIR}\\refs\\heads\\evil`, () => undefined],
    [
      'a folder deep in refs',
      `${GIT_DIR}\\refs\\remotes\\origin\\feat`,
      (f) => f.files.set(`${GIT_DIR}\\refs\\remotes\\origin\\feat\\x`, ''),
    ],
    ['an entry in objects/pack', `${GIT_DIR}\\objects\\pack\\pack-2.idx`, () => undefined],
    // M4-24: objects/info is walked; the top level of the git dir and common dir is listed (one level), no link.
    ['an entry in objects/info', `${GIT_DIR}\\objects\\info\\packs`, () => undefined],
    ...['shallow', 'MERGE_HEAD', 'FETCH_HEAD', 'sharedindex.0123abcd', 'rebase-merge', 'sequencer'].map(
      (name): [string, string, Setup] => [`a top-level ${name}`, `${GIT_DIR}\\${name}`, () => undefined],
    ),
    [
      'a top-level entry of a worktree’s common dir',
      'C:\\work\\shared\\.git\\shallow',
      (f) => {
        f.files.set(`${GIT_DIR}\\commondir`, '../../shared/.git\n');
        f.entries.set('C:\\work\\shared\\.git', 'dir');
      },
    ],
  ])('a link on the way: %s → unsupported, nothing goes through it', async (_, link, setup) => {
    const f = fakeFs();
    plainRepo(f);
    setup(f);
    f.entries.set(link, 'other');
    await expect(checkRepo(REPO, f.fs)).resolves.toEqual({ kind: 'unsupported' });
    const through = f.ops.filter(
      ([op, path]) => path.toLowerCase().startsWith(link.toLowerCase() + SEP) || (op !== 'entry' && path === link),
    );
    expect(through).toEqual([]);
    lstatFirst(f);
  });

  it('a worktree whose common dir holds a link in refs → unsupported', async () => {
    const f = fakeFs();
    const repo = must(repoDirOf('C:\\work\\wt'));
    const wtGit = 'C:\\work\\main\\.git\\worktrees\\wt';
    plainRepo(f, 'C:\\work\\main\\.git');
    f.files.set('C:\\work\\wt\\.git', 'gitdir: C:/work/main/.git/worktrees/wt\n');
    f.files.set(`${wtGit}\\commondir`, '../..\n');
    f.files.set(`${wtGit}\\HEAD`, 'ref: refs/heads/wt\n');
    f.entries.set('C:\\work\\main\\.git\\refs\\heads\\wt', 'other');
    await expect(checkRepo(repo, f.fs)).resolves.toEqual({ kind: 'unsupported' });
  });

  it(`refs/ and objects/pack/ share one walk cap of GIT_META_WALK_MAX (${String(GIT_META_WALK_MAX)}) entries`, async () => {
    const run = async (inRefs: number, inPack: number): Promise<RepoCheck> => {
      const f = fakeFs();
      plainRepo(f);
      const synthetic: Record<string, number> = {
        [`${GIT_DIR}\\refs\\heads`]: inRefs,
        [`${GIT_DIR}\\objects\\pack`]: inPack,
      };
      const fs: RepoFs = {
        ...f.fs,
        async list(path, max) {
          const count = synthetic[path];
          if (count === undefined) return f.fs.list(path, max);
          if (count > max) return { kind: 'refused' };
          return {
            kind: 'ok',
            entries: Array.from({ length: count }, (_, i) => ({ name: `e${String(i)}`, kind: 'file' })),
          };
        },
      };
      return checkRepo(REPO, fs);
    };
    // Each walk adds the fixture's own few entries (refs: heads, tags, v1; pack: none beyond the synthetic ones; the
    // git dir's top level (M4-24): 7; objects/info: 1).
    const half = GIT_META_WALK_MAX / 2;
    await expect(run(half - 20, half)).resolves.toMatchObject({ kind: 'ok' });
    await expect(run(half, half + 1)).resolves.toEqual({ kind: 'unsupported' });
  });

  it('the walk cache is keyed by the exact path: an other-case twin in a case-sensitive folder is lstat’ed (M4-24)', async () => {
    // `C:\cs` is case-sensitive (fsutil setCaseSensitiveInfo): `repo` is a plain folder, `REPO` a link next to it.
    const f = fakeFs();
    const repo = must(repoDirOf('C:\\cs\\repo'));
    plainRepo(f, 'C:\\cs\\REPO\\.git');
    f.entries.set('C:\\cs\\repo', 'dir');
    f.entries.set('C:\\cs\\repo\\.git', 'file');
    f.files.set('C:\\cs\\repo\\.git', 'gitdir: C:/cs/REPO/.git\n');
    f.entries.set('C:\\cs\\REPO', 'other');
    await expect(checkRepo(repo, f.fs)).resolves.toEqual({ kind: 'unsupported' });
    expect(f.ops).toContainEqual(['entry', 'C:\\cs\\REPO']);
    expect(f.ops.filter(([op, path]) => op !== 'entry' && path.startsWith('C:\\cs\\REPO\\'))).toEqual([]);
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

  // A junction needs no Developer Mode; its target is a local temp folder, never a share.
  it('list: kinds, a junction as other (not followed), the cap; entry: a junction is other', async () => {
    const dir = join(root, 'list');
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'f'), '');
    symlinkSync(join(dir, 'sub'), join(dir, 'jn'), 'junction');
    const listed = await nodeRepoFs.list(dir, 3);
    expect(listed.kind === 'ok' ? [...listed.entries].sort((a, b) => a.name.localeCompare(b.name)) : listed).toEqual([
      { name: 'f', kind: 'file' },
      { name: 'jn', kind: 'other' },
      { name: 'sub', kind: 'dir' },
    ]);
    await expect(nodeRepoFs.list(dir, 2)).resolves.toEqual({ kind: 'refused' });
    await expect(nodeRepoFs.list(join(root, 'none'), 2)).resolves.toEqual({ kind: 'missing' });
    await expect(nodeRepoFs.entry(join(dir, 'jn'))).resolves.toBe('other');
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

  it('a junction as a middle part of the repo path, or as the repo itself → unsupported', async () => {
    const mid = join(root, 'mid');
    git('init', '-q', '-b', 'main', join(mid, 'r'));
    await expect(checkRepo(must(repoDirOf(join(mid, 'r'))), nodeRepoFs)).resolves.toMatchObject({ kind: 'ok' });
    symlinkSync(mid, join(root, 'via'), 'junction');
    await expect(checkRepo(must(repoDirOf(join(root, 'via', 'r'))), nodeRepoFs)).resolves.toEqual({
      kind: 'unsupported',
    });
    symlinkSync(join(mid, 'r'), join(root, 'via-r'), 'junction');
    await expect(checkRepo(must(repoDirOf(join(root, 'via-r'))), nodeRepoFs)).resolves.toEqual({
      kind: 'unsupported',
    });
  });

  it('a junction under .git/refs (a folder extracted with its links) → unsupported', async () => {
    const dir = join(root, 'junction-ref');
    git('init', '-q', '-b', 'main', dir);
    await expect(checkRepo(must(repoDirOf(dir)), nodeRepoFs)).resolves.toMatchObject({ kind: 'ok' });
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(dir, '.git', 'refs', 'heads', 'evil'), 'junction');
    await expect(checkRepo(must(repoDirOf(dir)), nodeRepoFs)).resolves.toEqual({ kind: 'unsupported' });
  });

  it('a file symlink as .git/packed-refs → unsupported (skipped without the symlink privilege)', async (ctx) => {
    const dir = join(root, 'symlink-file');
    git('init', '-q', '-b', 'main', dir);
    const target = join(root, 'target-refs');
    writeFileSync(target, '');
    try {
      symlinkSync(target, join(dir, '.git', 'packed-refs'), 'file');
    } catch {
      ctx.skip('creating a symlink needs Developer Mode or admin');
    }
    await expect(checkRepo(must(repoDirOf(dir)), nodeRepoFs)).resolves.toEqual({ kind: 'unsupported' });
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
