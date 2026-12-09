// The picked repo's `.git`, read before git runs in it (M4-13/14 security review + re-review). A folder that arrived as
// a zip or a copy (not a clone) brings its own `.git`, config included, so git's own trust is not enough:
// - a `.git` file / `commondir` pointing at a UNC share (or a repo on a mapped network drive) makes git open it and
//   Windows sends the user's NTLM credentials there; `objects/info/alternates` and `include.path` reach further files;
// - `info/attributes` (or a `core.attributesFile`) naming a `filter=` runs the config's clean filter under `status`,
//   which `--attr-source` does not stop (it replaces only the in-tree `.gitattributes`);
// - a folder extracted or copied with its symlinks kept can hold a link to `\\attacker\share` anywhere on the way:
//   Windows follows a link in an earlier path part (and local → remote symlinks are on by default), so even this
//   guard's own `lstat` / `open` / `realpath` through it would send NTLM before any refusal.
// So, without spawning anything:
// - first the drive root's `realpath` must stay a local drive (a mapped network drive root comes back as UNC);
// - every path (repo, git dir, common dir, each file read) is `lstat`ed part by part from the drive root down, and a
//   link, junction or anything else that is not a plain folder / file refuses before anything goes through it;
// - the repo, its git dir and common dir are local drive-letter folders (also after `realpath`); a `.git` file /
//   `commondir` only to such a path; git's own entries (`HEAD`, `index`, `refs`, `objects`, …), every entry at the
//   top level of the git dir and common dir (listed, not walked: `shallow`, `MERGE_HEAD`, `sharedindex.*`,
//   `rebase-*/`, `sequencer/`, …; M4-24) and everything under `refs/`, `objects/info/` and `objects/pack/`
//   (`GIT_META_WALK_MAX` in total) are plain files or folders;
// - the config has no `include` / `includeIf` section, no `attributesFile` and no value starting with two slashes
//   (UNC); `info/attributes` names no `filter=`; alternates are refused. Each file is read with a cap
//   (`GIT_META_READ_MAX`).
// Then `exec.ts` `gitDirs` must report the same two dirs (`gitDirsMatch`), or the repo is refused all the same.
// Residuals (plan § repo-guard link fixes, § M4-24): loose objects under `objects/xx/` and folders below the top level
// other than the walked ones (`rebase-merge/…`, `worktrees/<other>/…`) are not walked; the parts of a `subst` drive's
// target are not walked (its root's `realpath` only has to stay local); a link inside the work tree is git's own
// business under `status`; an entry can be swapped for a link between this check and the read (a local writer already
// runs code as the user). Any other tool running `git status` in such a folder has the same exposure.
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { win32 } from 'node:path';
import { GIT_META_READ_MAX, GIT_META_WALK_MAX } from '../../content/dev.ts';
import type { RepoDir } from './exec.ts';

/** A metadata file: absent, refused (a link, not a regular file, over the cap, unreadable) or its bytes. */
export type MetaFile =
  { readonly kind: 'missing' } | { readonly kind: 'refused' } | { readonly kind: 'ok'; readonly bytes: Uint8Array };

/** The file system as the guard sees it (injectable; the default is Node's, without following a last-part link). */
export interface RepoFs {
  /** `lstat`: a folder, a regular file, anything else (link, junction, device, unreadable), or null when absent. */
  entry(path: string): Promise<'dir' | 'file' | 'other' | null>;
  /** At most `max` bytes of a regular file. */
  read(path: string, max: number): Promise<MetaFile>;
  /** The final path (`realpath`, native: a mapped network drive comes back as `\\host\share\…`); null on failure. */
  real(path: string): Promise<string | null>;
  /** A folder's entries as listed (a link or junction is `other`, never followed); refused past `max` entries. */
  list(path: string, max: number): Promise<DirList>;
}

/** A folder's entries: absent, refused (over the cap, unreadable) or the names with their kind. */
export type DirList =
  | { readonly kind: 'missing' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'ok'; readonly entries: readonly DirEntry[] };

export interface DirEntry {
  readonly name: string;
  readonly kind: 'dir' | 'file' | 'other';
}

export type RepoCheck =
  | { readonly kind: 'ok'; readonly gitDir: GitDirPaths; readonly commonDir: GitDirPaths }
  /** No `.git` in the folder itself (git would look in the parents): not a repo root. */
  | { readonly kind: 'not-repo' }
  | { readonly kind: 'unsupported' };

/** A git dir as resolved from the `.git` file, and its `realpath` (git may print either). */
export interface GitDirPaths {
  readonly path: string;
  readonly real: string;
}

/** A local drive-letter absolute path (`C:\…`): no UNC (`\\host`), device (`\\?\`, `\\.\`) or relative path. */
const DRIVE_ABSOLUTE = /^[A-Za-z]:\\/u;
const CONTROL = /[\u0000-\u001f]/u;
const isLocal = (path: string): boolean => DRIVE_ABSOLUTE.test(path) && !CONTROL.test(path);

/**
 * A path from a `.git` file or `commondir`: drive-absolute (either slash) or relative to `base`; a rooted (`\x`,
 * `//host`) or drive-relative (`C:x`) one is refused. Null when the result is not local.
 */
export function metaPath(base: string, value: string): string | null {
  const text = value.trim();
  if (text === '' || CONTROL.test(text)) return null;
  if (/^[\\/]/u.test(text) || (/^[A-Za-z]:/u.test(text) && !/^[A-Za-z]:[\\/]/u.test(text))) return null;
  const resolved = /^[A-Za-z]:[\\/]/u.test(text) ? win32.resolve(text) : win32.resolve(base, text);
  return isLocal(resolved) ? resolved : null;
}

/**
 * True when a git config text could reach another file or a share: an `include` / `includeIf` section, an
 * `attributesFile` key (attributes outside `info/attributes`), or any value starting with two slashes of either kind
 * once line continuations, quotes and escaped backslashes are undone (`core.worktree = \\host\x`, `"/""/host"`).
 * Over-refuses on purpose (the words inside a value refuse too).
 */
export function configRefused(text: string): boolean {
  const joined = text.replace(/\\\r?\n/gu, '');
  if (/\[\s*include/iu.test(joined) || /attributesfile/iu.test(joined)) return true;
  const plain = joined.replaceAll('"', '').replaceAll('\\\\', '\\');
  return /=\s*[\\/]{2}/u.test(plain);
}

/** `info/attributes` naming a filter driver (a macro defining one included). */
export const attributesRefused = (text: string): boolean => text.includes('filter=');

/** Any alternate object store (a line that is not blank or a comment). */
export const alternatesRefused = (text: string): boolean =>
  text.split(/\r?\n/u).some((line) => line.trim() !== '' && !line.trim().startsWith('#'));

const decode = (bytes: Uint8Array): string => new TextDecoder('utf-8').decode(bytes);

/** A path's kind after every part was `lstat`ed clean; `link` = a link, junction or other entry on the way (or the drive). */
type Clean = 'dir' | 'file' | 'link' | null;

/**
 * Per check: the drive root's `realpath` first (once per drive), then each part of a path from the root down
 * (`lstat`, once per exact prefix: a case-sensitive folder can hold `repo` and a link `REPO`, M4-24), stopping at the
 * first link before anything goes through it. Drive letters are case-insensitive, so the drive cache folds them.
 */
function cleanWalker(fs: RepoFs): (path: string) => Promise<Clean> {
  const drives = new Map<string, boolean>();
  const parts = new Map<string, 'dir' | 'file' | 'other' | null>();
  return async (path) => {
    if (!isLocal(path)) return 'link';
    const root = path.slice(0, 3);
    let local = drives.get(root.toUpperCase());
    if (local === undefined) {
      const real = await fs.real(root);
      local = real !== null && isLocal(real);
      drives.set(root.toUpperCase(), local);
    }
    if (!local) return 'link';
    const names = path
      .slice(3)
      .split('\\')
      .filter((name) => name !== '');
    let prefix = root;
    let kind: Clean = 'dir';
    for (const [index, name] of names.entries()) {
      prefix = index === 0 ? `${root}${name}` : `${prefix}\\${name}`;
      let entry = parts.get(prefix);
      if (entry === undefined) {
        entry = await fs.entry(prefix);
        parts.set(prefix, entry);
      }
      if (entry === 'other') return 'link';
      // Absent, or a file in the middle (ENOTDIR): nothing further exists.
      if (entry === null || (entry === 'file' && index < names.length - 1)) return null;
      kind = entry;
    }
    return kind;
  };
}

/** Git's own entries in a git dir: each a plain file or folder when present (`/` parts joined by `win32.join`). */
const GIT_OWN_ENTRIES: readonly (readonly string[])[] = [
  ['HEAD'],
  ['index'],
  ['packed-refs'],
  ['config'],
  ['commondir'],
  ['info'],
  ['objects'],
  ['objects', 'info'],
  ['objects', 'pack'],
  ['refs'],
];
/** The folders walked whole (each entry a plain file or folder), within `GIT_META_WALK_MAX` entries in total. */
const GIT_WALKED: readonly (readonly string[])[] = [['refs'], ['objects', 'info'], ['objects', 'pack']];

/** The entries of `dir` (already checked clean), one level: each a plain file or folder, within the shared `budget`. */
async function topLevelPlain(fs: RepoFs, dir: string, budget: { left: number }): Promise<boolean> {
  const listed = await fs.list(dir, budget.left);
  if (listed.kind === 'missing') return true;
  if (listed.kind === 'refused') return false;
  budget.left -= listed.entries.length;
  return listed.entries.every((entry) => entry.kind !== 'other');
}

/** Every entry under `start` (already checked clean) a plain file or folder, within the shared `budget`. */
async function walkPlain(fs: RepoFs, start: string, budget: { left: number }): Promise<boolean> {
  const pending = [start];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    const listed = await fs.list(dir, budget.left);
    if (listed.kind === 'missing') continue;
    if (listed.kind === 'refused') return false;
    budget.left -= listed.entries.length;
    for (const entry of listed.entries) {
      if (entry.kind === 'other') return false;
      if (entry.kind === 'dir') pending.push(win32.join(dir, entry.name));
    }
  }
  return true;
}

/** The repo's git dirs, checked as the header says; reads only files, spawns nothing. */
export async function checkRepo(repo: RepoDir, fs: RepoFs): Promise<RepoCheck> {
  const unsupported = { kind: 'unsupported' } as const;
  const clean = cleanWalker(fs);
  /** A metadata file read only once its whole path is clean; a folder or a link in its place is refused. */
  const readMeta = async (path: string): Promise<MetaFile> => {
    const kind = await clean(path);
    if (kind === null) return { kind: 'missing' };
    return kind === 'file' ? fs.read(path, GIT_META_READ_MAX) : { kind: 'refused' };
  };

  const repoKind = await clean(repo);
  if (repoKind === 'link') return unsupported;
  if (repoKind !== 'dir') return { kind: 'not-repo' };
  const realRepo = await fs.real(repo);
  if (realRepo === null) return { kind: 'not-repo' };
  if (!isLocal(realRepo)) return unsupported;

  const dotGit = win32.join(repo, '.git');
  const entry = await clean(dotGit);
  if (entry === null) return { kind: 'not-repo' };
  let gitDir: string;
  if (entry === 'dir') gitDir = dotGit;
  else if (entry === 'file') {
    const file = await fs.read(dotGit, GIT_META_READ_MAX);
    if (file.kind !== 'ok') return unsupported;
    // git: `gitdir: <path>`, trailing whitespace trimmed; relative to the folder holding the file.
    const target = /^gitdir: (?<path>.+)$/u.exec(decode(file.bytes).split(/\r?\n/u)[0] ?? '')?.groups?.['path'];
    const resolved = target === undefined ? null : metaPath(repo, target);
    if (resolved === null) return unsupported;
    gitDir = resolved;
  } else return unsupported;
  if ((await clean(gitDir)) !== 'dir') return unsupported;

  const commondir = await readMeta(win32.join(gitDir, 'commondir'));
  if (commondir.kind === 'refused') return unsupported;
  let commonDir = gitDir;
  if (commondir.kind === 'ok') {
    const resolved = metaPath(gitDir, decode(commondir.bytes).split(/\r?\n/u)[0] ?? '');
    if (resolved === null || (await clean(resolved)) !== 'dir') return unsupported;
    commonDir = resolved;
  }

  const dirs = gitDir.toLowerCase() === commonDir.toLowerCase() ? [gitDir] : [gitDir, commonDir];
  for (const dir of dirs) {
    for (const parts of GIT_OWN_ENTRIES) if ((await clean(win32.join(dir, ...parts))) === 'link') return unsupported;
  }
  const budget = { left: GIT_META_WALK_MAX };
  for (const dir of dirs) {
    if (!(await topLevelPlain(fs, dir, budget))) return unsupported;
    for (const parts of GIT_WALKED) if (!(await walkPlain(fs, win32.join(dir, ...parts), budget))) return unsupported;
  }

  const realGit = await fs.real(gitDir);
  const realCommon = await fs.real(commonDir);
  if (realGit === null || realCommon === null || !isLocal(realGit) || !isLocal(realCommon)) return unsupported;

  const checks: readonly (readonly [string, (text: string) => boolean])[] = [
    [win32.join(commonDir, 'config'), configRefused],
    [win32.join(commonDir, 'config.worktree'), configRefused],
    [win32.join(gitDir, 'config.worktree'), configRefused],
    [win32.join(commonDir, 'info', 'attributes'), attributesRefused],
    [win32.join(commonDir, 'objects', 'info', 'alternates'), alternatesRefused],
  ];
  for (const [file, refused] of checks) {
    const read = await readMeta(file);
    if (read.kind === 'refused' || (read.kind === 'ok' && refused(decode(read.bytes)))) return unsupported;
  }
  return { kind: 'ok', gitDir: { path: gitDir, real: realGit }, commonDir: { path: commonDir, real: realCommon } };
}

const sameDir = (printed: string, dir: GitDirPaths): boolean => {
  const path = printed.replaceAll('/', '\\').toLowerCase();
  return isLocal(path) && (path === dir.path.toLowerCase() || path === dir.real.toLowerCase());
};

/** `gitDirs` output (two lines: git dir, common dir) names the dirs `checkRepo` read, local drive-letter paths. */
export function gitDirsMatch(output: string, checked: Extract<RepoCheck, { kind: 'ok' }>): boolean {
  const lines = output.trim().split(/\r?\n/u);
  const [gitDir, commonDir] = lines;
  return (
    lines.length === 2 &&
    gitDir !== undefined &&
    commonDir !== undefined &&
    sameDir(gitDir, checked.gitDir) &&
    sameDir(commonDir, checked.commonDir)
  );
}

const errorCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
const ABSENT: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR']);

/** Node's file system: `lstat` (a last-part link is never followed), a capped read, native `realpath`, a capped list. */
export const nodeRepoFs: RepoFs = {
  async entry(path) {
    try {
      const info = await lstat(path);
      return info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other';
    } catch (error) {
      return ABSENT.has(errorCode(error)) ? null : 'other';
    }
  },
  async read(path, max) {
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.size > max) return { kind: 'refused' };
      const handle = await open(path, 'r');
      try {
        const buffer = Buffer.alloc(max + 1);
        const { bytesRead } = await handle.read(buffer, 0, max + 1, 0);
        return bytesRead > max ? { kind: 'refused' } : { kind: 'ok', bytes: buffer.subarray(0, bytesRead) };
      } finally {
        await handle.close();
      }
    } catch (error) {
      return ABSENT.has(errorCode(error)) ? { kind: 'missing' } : { kind: 'refused' };
    }
  },
  async real(path) {
    try {
      // `fs.promises.realpath` is the native one (libuv `GetFinalPathNameByHandle`).
      return await realpath(path);
    } catch {
      return null;
    }
  },
  async list(path, max) {
    try {
      const entries: DirEntry[] = [];
      // libuv lists any reparse point (link, junction, a OneDrive placeholder) as a link and some entries as unknown:
      // such an entry is classified by its own `lstat` (`entry`: a link or junction stays `other`, a placeholder is the
      // plain file / folder it stands for; M4-24). Leaving the loop closes the dir.
      for await (const dirent of await opendir(path)) {
        if (entries.length >= max) return { kind: 'refused' };
        const listed = dirent.isDirectory() ? 'dir' : dirent.isFile() ? 'file' : null;
        const kind = listed ?? (await nodeRepoFs.entry(win32.join(path, dirent.name))) ?? 'other';
        entries.push({ name: dirent.name, kind });
      }
      return { kind: 'ok', entries };
    } catch (error) {
      return ABSENT.has(errorCode(error)) ? { kind: 'missing' } : { kind: 'refused' };
    }
  },
};
