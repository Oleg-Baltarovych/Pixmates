// The picked repo's rules (ADR 019 §1–2, M4-08 security review), shared by the settings schema and the git/gh
// runner (`exec.ts`, M4-13) without pulling electron-store into the runner.
import { win32 } from 'node:path';
import { z } from 'zod';

/** Longest repo path kept (a folder dialog path; Windows long paths beyond this are not supported for the repo). */
export const REPO_PATH_MAX = 1024;
/** GitHub caps an owner at 39 characters and a repo name at 100: a slug past this is not one. */
export const REPO_SLUG_MAX = 140;
/** A drive-letter absolute path (`C:\…`): no UNC (`\\host`), device (`\\?\`) or relative path. */
const DRIVE_ABSOLUTE = /^[A-Za-z]:\\/u;

/**
 * Characters Win32 refuses in a name after the drive (`:` included, so no `C:\repo:stream` alternate data stream),
 * and the C0 controls (NUL included).
 */
const PATH_FORBIDDEN = /[<>:"|?*\u0000-\u001f]/u;
/** A segment Win32 silently changes (it drops a trailing `.` or space), so the folder opened is not the one named. */
const SEGMENT_TRAILING = /[. ]$/u;
/** A reserved device name, with or without an extension (`nul.txt` is NUL): Win32 opens the device, not a folder. */
const DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/iu;

/** A folder Win32 opens as named: no forbidden character after the drive and no changed or device segment. */
function isPlainWin32Path(value: string): boolean {
  const rest = value.slice('C:\\'.length);
  if (PATH_FORBIDDEN.test(rest)) return false;
  return rest === '' || rest.split('\\').every((part) => !SEGMENT_TRAILING.test(part) && !DEVICE_NAME.test(part));
}

/**
 * The picked repo's folder: drive-letter absolute, already canonical (`win32.resolve` leaves it unchanged: no `..`,
 * `/`, doubled or trailing separators), and plain (`isPlainWin32Path`; M4-08 security review). git gets it as
 * `-C <path>` (ADR 019 §2).
 */
export const repoPathSchema = z
  .string()
  .min(3)
  .max(REPO_PATH_MAX)
  .refine((value) => DRIVE_ABSOLUTE.test(value) && isPlainWin32Path(value) && win32.resolve(value) === value, {
    message: 'not a canonical drive-absolute path',
  });

/**
 * `owner/name` as `gh repo view --json nameWithOwner` gives it (ADR 019 §1), by GitHub's rules (M4-08 security
 * review): an owner is 1–39 letters, digits or `-`; a name is 1–100 letters, digits, `_`, `.` or `-`; neither starts
 * with `-` (never an option), and `.` / `..` are not names.
 */
export const repoSlugSchema = z
  .string()
  .max(REPO_SLUG_MAX)
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/u)
  .refine((value) => value.split('/').every((part) => part !== '.' && part !== '..'), { message: 'dot segment' });
