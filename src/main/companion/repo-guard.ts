// The picked repo's `.git`, read before git runs in it (M4-13/14 security review). A folder that arrived as a zip or a
// copy (not a clone) brings its own `.git`, config included, so git's own trust is not enough:
// - a `.git` file / `commondir` pointing at a UNC share (or a repo on a mapped network drive) makes git open it and
//   Windows sends the user's NTLM credentials there; `objects/info/alternates` and `include.path` reach further files;
// - `info/attributes` (or a `core.attributesFile`) naming a `filter=` runs the config's clean filter under `status`,
//   which `--attr-source` does not stop (it replaces only the in-tree `.gitattributes`).
// So, without spawning anything: the repo, its git dir and common dir must be local drive-letter folders (also after
// `realpath`, which turns a mapped network drive into `\\host\share`); `.git` and the git dirs are no links; the
// config has no `include` / `includeIf` section, no `attributesFile` and no value starting with two slashes (UNC);
// `info/attributes` names no `filter=`; alternates are refused. Each file is read with a cap (`GIT_META_READ_MAX`).
// Then `exec.ts` `gitDirs` must report the same two dirs (`gitDirsMatch`), or the repo is refused all the same.
// Residuals (plan § M4-13/14 security review fixes): a link in a parent folder of a git dir is followed by the checks
// themselves; files can change between this check and git's read (a local writer already runs code as the user).
import { lstat, open, realpath } from 'node:fs/promises';
import { win32 } from 'node:path';
import { GIT_META_READ_MAX } from '../../content/dev.ts';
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

/** The repo's git dirs, checked as the header says; reads only files, spawns nothing. */
export async function checkRepo(repo: RepoDir, fs: RepoFs): Promise<RepoCheck> {
  const unsupported = { kind: 'unsupported' } as const;
  const realRepo = await fs.real(repo);
  if (realRepo === null) return { kind: 'not-repo' };
  if (!isLocal(realRepo)) return unsupported;

  const dotGit = win32.join(repo, '.git');
  const entry = await fs.entry(dotGit);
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
  if ((await fs.entry(gitDir)) !== 'dir') return unsupported;

  const commondir = await fs.read(win32.join(gitDir, 'commondir'), GIT_META_READ_MAX);
  if (commondir.kind === 'refused') return unsupported;
  let commonDir = gitDir;
  if (commondir.kind === 'ok') {
    const resolved = metaPath(gitDir, decode(commondir.bytes).split(/\r?\n/u)[0] ?? '');
    if (resolved === null || (await fs.entry(resolved)) !== 'dir') return unsupported;
    commonDir = resolved;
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
    const read = await fs.read(file, GIT_META_READ_MAX);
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

/** Node's file system: `lstat` (a last-part link is never followed), a capped read, native `realpath`. */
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
};
