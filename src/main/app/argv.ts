// Main's own command-line switches (plan M1-22 review): pure parsing, so every accept / refuse case is unit-tested.
// Switches are `--name=value` only; Chromium has its own parser, these are read from `process.argv` by main.
import { win32 } from 'node:path';

/** `--name=value` (the first one), or undefined. */
export function argValue(argv: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  return argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

export type UserDataDirArg =
  | { readonly kind: 'none' }
  | { readonly kind: 'dir'; readonly dir: string }
  | { readonly kind: 'ignored'; readonly reason: 'space-separated' | 'not-drive-absolute' };

/** A drive-letter absolute path (`C:\…` / `C:/…`): no UNC (`\\host`, `//host`), device (`\\?\`, `\\.\`) or `\foo`. */
const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;

/**
 * `--user-data-dir=<dir>`: a production switch (`tools/perf.ts`, tests, a second dev instance; rules/security.md)
 * that moves the lock, settings and DB. Accepted only as a drive-letter absolute path, normalised with
 * `path.win32.resolve` (`..` segments collapsed); anything else is ignored (the real profile is used) and reported
 * once, so a typo never lands the profile somewhere relative to the working directory or on a share.
 */
export function userDataDirArg(argv: readonly string[]): UserDataDirArg {
  const value = argValue(argv, 'user-data-dir');
  if (value === undefined) {
    return argv.includes('--user-data-dir') ? { kind: 'ignored', reason: 'space-separated' } : { kind: 'none' };
  }
  if (!DRIVE_ABSOLUTE.test(value) || value.includes('\0')) return { kind: 'ignored', reason: 'not-drive-absolute' };
  return { kind: 'dir', dir: win32.resolve(value) };
}

/** A path as compared for «same folder»: resolved (no trailing separator but a drive root's), case-folded. */
const pathKey = (path: string): string => win32.resolve(path).toLowerCase();

/**
 * `path` through `real`, or, when it does not exist yet (first run: no default profile), its nearest existing
 * ancestor through `real` with the remaining parts appended (an 8.3 name in an ancestor is still resolved, M4-24).
 * Null when no ancestor resolves.
 */
function realOrAncestor(path: string, real: (path: string) => string | null): string | null {
  const rest: string[] = [];
  for (let at = win32.resolve(path); ;) {
    const resolved = real(at);
    if (resolved !== null) return win32.join(resolved, ...rest);
    const parent = win32.dirname(at);
    if (parent === at) return null;
    rest.unshift(win32.basename(at));
    at = parent;
  }
}

/**
 * Whether `--user-data-dir` names a temp profile (M4-24 security review): a `dir` that is not the default profile
 * (`defaultDir` = `appData` + the app name; Electron has already applied the switch to `app.getPath('userData')`, so
 * that value cannot be the default). Compared as given and through `real` (a `realpath`, null when it fails; a path
 * that does not exist yet goes through its nearest existing ancestor): an 8.3 name or a junction onto the real profile
 * is the real profile, also on first run. The perf switches run only on a temp profile.
 */
export function isTempProfile(
  arg: UserDataDirArg,
  defaultDir: string,
  real: (path: string) => string | null = () => null,
): boolean {
  if (arg.kind !== 'dir') return false;
  const forms = (path: string): string[] => {
    const resolved = realOrAncestor(path, real);
    return resolved === null ? [pathKey(path)] : [pathKey(path), pathKey(resolved)];
  };
  const defaults = new Set(forms(defaultDir));
  return !forms(arg.dir).some((form) => defaults.has(form));
}

/** Largest seed `--perf-seed` takes (the fresh seed's range, `randomInt(0, 2 ** 31)`). */
export const SEED_MAX = 2 ** 31 - 1;

/**
 * `--perf-seed=<n>` (`pnpm perf`): a decimal integer 0 … `SEED_MAX`; empty, signed, fractional or out of range →
 * undefined (a fresh seed), never `Number('') === 0`.
 */
export function perfSeedArg(argv: readonly string[]): number | undefined {
  const value = argValue(argv, 'perf-seed');
  if (value === undefined || !/^\d{1,10}$/.test(value)) return undefined;
  const seed = Number(value);
  return seed <= SEED_MAX ? seed : undefined;
}
