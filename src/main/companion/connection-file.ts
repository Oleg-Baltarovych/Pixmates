// The Claude Code connection file (ADR 021 §1, plan M4b M4B-05): `<appData>/Pixmates/claude-code.json`, the `v1`
// contract of `shared/claude-code.ts`, read by the plugin's scripts. It exists only while the listener runs with hooks
// or MCP on (the lifecycle's `onConfig` drives it) and holds the per-start plugin token only, never the stored
// `devToken`.
// - Written through a temp file and an atomic rename: a leftover temp (a crash, or a link planted at that name) is
//   removed first and the temp created exclusively (`wx`), so a write never follows a link (as `secrets.ts`, M4-08).
//   `mode` does nothing on NTFS; the profile ACL of `%APPDATA%` is the boundary (ADR 021 §1 «No custom ACL»).
// - Writes and removals are serialized; a later call runs after the one before it settled.
// - Swept at creation (M4B-10 review S2): only the default profile writes the file (`connectionFileAllowed`) and this
//   writer is created after the single-instance lock, so a file already there is a crash leftover whose pid Windows
//   may have handed to another process. It is removed, whatever its pid.
// - Later removed only when its `pid` is ours; an unreadable file counts as ours (it may be), an oversize or
//   unparseable one does not.
// - A removal that fails (EBUSY / EPERM, e.g. an antivirus) must not leave a live file behind while settings say off
//   (M4B-10 review S1): the tombstone (`CONNECTION_FILE_TOMBSTONE`, refused by the scripts) is renamed over it; if that
//   fails too the state is `failed`, the call reports false (the lifecycle retries at its next call) and the next
//   removal takes the file whatever its pid.
// - Never on a temp profile or under the perf / capture switches (`connectionFileAllowed`): `path` null = no fs call.
// - Never throws; a failure is the state `failed` and one log line with the error code only (never the token, the
//   path or an error message).
// - `check(expected)` (`dev:check-connection`, M4B-06) re-reads the file (capped, zod-checked, never logged) and compares
//   it with the live plugin config: port, pid, features, and the token by SHA-256 digest in constant time. With nothing
//   listening (`expected` null) any `v1` file still on disk is a `mismatch`.
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CONNECTION_FILE_MAX } from '../../content/dev.ts';
import {
  CONNECTION_FILE_TOMBSTONE,
  CONNECTION_FILE_VERSION,
  parseConnectionFile,
  serializeConnectionFile,
} from '../../shared/claude-code.ts';

/** What the lifecycle publishes while the listener runs with a feature on: the file minus `v` and `pid`. */
export interface PluginConfig {
  readonly port: number;
  /** The per-start plugin token (43 base64url). */
  readonly token: string;
  readonly hooks: boolean;
  readonly mcp: boolean;
}

/**
 * `written`: the last write landed; `off`: no live file of ours (never written, removed or tombstoned); `temp-profile`:
 * this run never writes one; `failed`: the last write, removal or sweep did not land (the file may be stale or
 * missing).
 */
export type ConnectionFileState = 'written' | 'off' | 'temp-profile' | 'failed';
/**
 * What `check` finds: the states above, plus `missing` (a write landed but the file is gone now) and `mismatch` (the
 * file on disk is not this listener's: other port, pid, features or token, or unreadable as `v1`).
 */
export type ConnectionCheck = ConnectionFileState | 'missing' | 'mismatch';

/** The few fs calls the writer needs (injected in tests). Each rejects with a Node error carrying `code`. */
export interface ConnectionFs {
  /** `mkdir -p`. */
  readonly mkdir: (dir: string) => Promise<void>;
  /** Creates `path` exclusively (fails on anything already there, a link included), writes `text`, flushes it. */
  readonly writeNew: (path: string, text: string) => Promise<void>;
  /** Atomic replace of `to`. */
  readonly rename: (from: string, to: string) => Promise<void>;
  /** Removes `path`; a missing file is no error. */
  readonly remove: (path: string) => Promise<void>;
  /** At most `maxChars + 1` characters of `path` (so an oversize file is seen as such); null when it is missing. */
  readonly read: (path: string, maxChars: number) => Promise<string | null>;
}

const codeOf = (error: unknown): string =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown';

/** The real fs. */
export const nodeConnectionFs: ConnectionFs = {
  mkdir: async (dir) => {
    await mkdir(dir, { recursive: true });
  },
  writeNew: async (path, text) => {
    const handle = await open(path, 'wx', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  rename: (from, to) => rename(from, to),
  remove: (path) => rm(path, { force: true }),
  read: async (path, maxChars) => {
    let handle;
    try {
      handle = await open(path, 'r');
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return null;
      throw error;
    }
    try {
      // A valid file is ASCII: one byte per character. One byte over the cap marks an oversize file.
      const buffer = Buffer.alloc(maxChars + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  },
};

/**
 * Whether this run may write the connection file: not on a temp profile (`isTempProfile`) and with no perf or capture
 * switch on the command line (those runs must never clobber the real file, ADR 021 §1).
 */
export function connectionFileAllowed(argv: readonly string[], tempProfile: boolean): boolean {
  return !tempProfile && !argv.some((arg) => arg.startsWith('--perf-') || arg.startsWith('--capture-'));
}

export interface ConnectionFile {
  /** Writes (or rewrites) the file for `config`; settles once it landed (true) or failed (false). */
  write(config: PluginConfig): Promise<boolean>;
  /** Removes the file if its `pid` is ours (else leaves it); false only when a file of ours is still live. */
  remove(): Promise<boolean>;
  state(): ConnectionFileState;
  /**
   * The file on disk against `expected` (the live plugin config; null = nothing listens: `off`, or `mismatch` while a
   * `v1` file is still there). Runs after any write, removal or sweep in flight; changes nothing on disk.
   */
  check(expected: PluginConfig | null): Promise<ConnectionCheck>;
}

const digest = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();
/** Constant-time token compare (equal-length digests). */
const sameToken = (a: string, b: string): boolean => timingSafeEqual(digest(a), digest(b));

export function createConnectionFile({
  path,
  pid,
  fs,
  log,
}: {
  /** `<appData>/Pixmates/claude-code.json`; null when this run must not write it (`connectionFileAllowed`). */
  readonly path: string | null;
  readonly pid: number;
  readonly fs: ConnectionFs;
  /** Fixed text with an error code only. */
  readonly log: (line: string) => void;
}): ConnectionFile {
  let state: ConnectionFileState = path === null ? 'temp-profile' : 'off';
  /** The sweep or a removal could not clear the file: the next removal takes it whatever its pid. */
  let force = false;
  let queue: Promise<unknown> = Promise.resolve();
  /** Runs `run` after every call before it (none of them rejects); `fallback` with no path (no fs call at all). */
  const serial = <T>(fallback: T, run: (path: string) => Promise<T>): Promise<T> => {
    if (path === null) return Promise.resolve(fallback);
    const next = queue.then(() => run(path));
    queue = next;
    return next;
  };

  /** `text` into `target` through a fresh temp and an atomic rename; throws the fs error (the temp cleaned up). */
  const replace = async (target: string, text: string): Promise<void> => {
    const tmp = `${target}.tmp`;
    try {
      await fs.mkdir(dirname(target));
      await fs.remove(tmp);
      await fs.writeNew(tmp, text);
      await fs.rename(tmp, target);
    } catch (error) {
      await fs.remove(tmp).catch(() => undefined);
      throw error;
    }
  };

  const write = async (target: string, config: PluginConfig): Promise<boolean> => {
    let text: string;
    try {
      text = serializeConnectionFile({ v: CONNECTION_FILE_VERSION, pid, ...config });
    } catch {
      state = 'failed';
      log('[companion] connection file not written (invalid)');
      return false;
    }
    try {
      await replace(target, text);
      state = 'written';
      force = false;
      return true;
    } catch (error) {
      state = 'failed';
      log(`[companion] connection file not written (${codeOf(error)})`);
      return false;
    }
  };

  /** Deletes `target`; failing that, renames the tombstone over it. False when the file may still be live. */
  const clear = async (target: string): Promise<boolean> => {
    try {
      await fs.remove(target);
      return true;
    } catch (error) {
      log(`[companion] connection file not removed (${codeOf(error)})`);
    }
    try {
      await replace(target, CONNECTION_FILE_TOMBSTONE);
      log('[companion] connection file replaced by a tombstone');
      return true;
    } catch (error) {
      log(`[companion] connection file tombstone not written (${codeOf(error)})`);
      return false;
    }
  };

  const remove = async (target: string): Promise<boolean> => {
    let ours: boolean;
    try {
      const text = await fs.read(target, CONNECTION_FILE_MAX);
      ours = text !== null && (force || parseConnectionFile(text)?.pid === pid);
    } catch (error) {
      log(`[companion] connection file not read (${codeOf(error)})`);
      ours = true;
    }
    if (ours && !(await clear(target))) {
      state = 'failed';
      force = true;
      return false;
    }
    state = 'off';
    force = false;
    return true;
  };

  const check = async (target: string, expected: PluginConfig | null): Promise<ConnectionCheck> => {
    let text: string | null;
    try {
      text = await fs.read(target, CONNECTION_FILE_MAX);
    } catch (error) {
      log(`[companion] connection file not checked (${codeOf(error)})`);
      return 'failed';
    }
    const file = text === null ? null : parseConnectionFile(text);
    if (expected === null) return file === null ? 'off' : 'mismatch';
    if (text === null) return state === 'failed' ? 'failed' : 'missing';
    // Every field is compared (no early exit before the token digest).
    const same =
      file !== null &&
      [
        file.pid === pid,
        file.port === expected.port,
        file.hooks === expected.hooks,
        file.mcp === expected.mcp,
        sameToken(file.token, expected.token),
      ].every(Boolean);
    return same ? 'written' : 'mismatch';
  };

  // The creation sweep (S2): whatever is on disk now is a leftover.
  force = true;
  void serial(true, remove);

  return {
    write: (config) => serial(true, (target) => write(target, config)),
    remove: () => serial(true, remove),
    state: () => state,
    check: (expected) => serial<ConnectionCheck>('temp-profile', (target) => check(target, expected)),
  };
}
