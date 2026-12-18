// The Claude Code connection file (ADR 021 §1, plan M4b M4B-05): `<appData>/Pixmates/claude-code.json`, the `v1`
// contract of `shared/claude-code.ts`, read by the plugin's scripts. It exists only while the listener runs with hooks
// or MCP on (the lifecycle's `onConfig` drives it) and holds the per-start plugin token only, never the stored
// `devToken`.
// - Written through a temp file and an atomic rename: a leftover temp (a crash, or a link planted at that name) is
//   removed first and the temp created exclusively (`wx`), so a write never follows a link (as `secrets.ts`, M4-08).
//   `mode` does nothing on NTFS; the profile ACL of `%APPDATA%` is the boundary (ADR 021 §1 «No custom ACL»).
// - Writes and removals are serialized; a later call runs after the one before it settled.
// - Removed only when its `pid` is ours, so the file of another running instance survives; an unreadable or oversize
//   file is not ours either.
// - Never on a temp profile or under the perf / capture switches (`connectionFileAllowed`): `path` null = no fs call.
// - Never throws; a failure is the state `failed` and one log line with the error code only (never the token, the
//   path or an error message).
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CONNECTION_FILE_MAX } from '../../content/dev.ts';
import { CONNECTION_FILE_VERSION, parseConnectionFile, serializeConnectionFile } from '../../shared/claude-code.ts';

/** What the lifecycle publishes while the listener runs with a feature on: the file minus `v` and `pid`. */
export interface PluginConfig {
  readonly port: number;
  /** The per-start plugin token (43 base64url). */
  readonly token: string;
  readonly hooks: boolean;
  readonly mcp: boolean;
}

/**
 * `written`: the last write landed; `off`: no file of ours (never written, or removed); `temp-profile`: this run never
 * writes one; `failed`: the last write did not land (the file may be stale or missing).
 */
export type ConnectionFileState = 'written' | 'off' | 'temp-profile' | 'failed';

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
  /** Writes (or rewrites) the file for `config`; settles once it landed or failed. */
  write(config: PluginConfig): Promise<void>;
  /** Removes the file if its `pid` is ours; settles once done. */
  remove(): Promise<void>;
  state(): ConnectionFileState;
}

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
  let queue: Promise<void> = Promise.resolve();
  /** Runs `run` after every call before it; never rejects. */
  const serial = (run: (path: string) => Promise<void>): Promise<void> => {
    if (path === null) return Promise.resolve();
    const next = queue.then(() => run(path));
    queue = next;
    return next;
  };

  const write = async (target: string, config: PluginConfig): Promise<void> => {
    let text: string;
    try {
      text = serializeConnectionFile({ v: CONNECTION_FILE_VERSION, pid, ...config });
    } catch {
      state = 'failed';
      log('[companion] connection file not written (invalid)');
      return;
    }
    const tmp = `${target}.tmp`;
    try {
      await fs.mkdir(dirname(target));
      await fs.remove(tmp);
      await fs.writeNew(tmp, text);
      await fs.rename(tmp, target);
      state = 'written';
    } catch (error) {
      state = 'failed';
      log(`[companion] connection file not written (${codeOf(error)})`);
      await fs.remove(tmp).catch(() => undefined);
    }
  };

  const remove = async (target: string): Promise<void> => {
    try {
      const text = await fs.read(target, CONNECTION_FILE_MAX);
      if (text !== null && parseConnectionFile(text)?.pid === pid) await fs.remove(target);
    } catch (error) {
      log(`[companion] connection file not removed (${codeOf(error)})`);
    }
    state = 'off';
  };

  return {
    write: (config) => serial((target) => write(target, config)),
    remove: () => serial(remove),
    state: () => state,
  };
}
