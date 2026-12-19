// The Claude Code connection file writer (ADR 021 §1, plan M4b criterion 4) over a fake fs: temp + atomic rename with
// the exact `v1` text, serialized writes, removal only of a file whose pid is ours, nothing at all on a temp profile,
// and a write failure → state `failed` + a code-only log line. One round trip on the real fs (temp dir).
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type ConnectionFs,
  connectionFileAllowed,
  createConnectionFile,
  nodeConnectionFs,
  type PluginConfig,
} from '../../../src/main/companion/connection-file.ts';
import { serializeConnectionFile } from '../../../src/shared/claude-code.ts';

// Built with the host's separator: the writer takes `dirname` of the path, and CI runs these tests on Linux.
const DIR = join('C:', 'Users', 'u', 'AppData', 'Roaming', 'Pixmates');
const PATH = join(DIR, 'claude-code.json');
const PID = 4242;
const TOKEN = 'T'.repeat(43);
const CONFIG: PluginConfig = { port: 47_311, token: TOKEN, hooks: true, mcp: false };

const fsError = (code: string): Error => Object.assign(new Error(`${code}: secret path`), { code });

/** An in-memory fs that records every call; `fail` makes the next call of that op throw with a code. */
function fakeFs() {
  const files = new Map<string, string>();
  const ops: string[] = [];
  const fail = new Map<keyof ConnectionFs, string>();
  const maybeFail = (op: keyof ConnectionFs): void => {
    const code = fail.get(op);
    if (code !== undefined) {
      fail.delete(op);
      throw fsError(code);
    }
  };
  /** `body` as a promise: a throw inside becomes a rejection, like the real async fs. */
  const settle = <T>(body: () => T): Promise<T> =>
    new Promise((resolve) => {
      resolve(body());
    });
  const fs: ConnectionFs = {
    mkdir: (dir) =>
      settle(() => {
        ops.push(`mkdir ${dir}`);
        maybeFail('mkdir');
      }),
    writeNew: (path, text) =>
      settle(() => {
        ops.push(`writeNew ${path}`);
        maybeFail('writeNew');
        if (files.has(path)) throw fsError('EEXIST');
        files.set(path, text);
      }),
    rename: (from, to) =>
      settle(() => {
        ops.push(`rename ${from} -> ${to}`);
        maybeFail('rename');
        const text = files.get(from);
        if (text === undefined) throw fsError('ENOENT');
        files.delete(from);
        files.set(to, text);
      }),
    remove: (path) =>
      settle(() => {
        ops.push(`remove ${path}`);
        maybeFail('remove');
        files.delete(path);
      }),
    read: (path) =>
      settle(() => {
        ops.push(`read ${path}`);
        maybeFail('read');
        return files.get(path) ?? null;
      }),
  };
  return { fs, files, ops, fail };
}

function setup(path: string | null = PATH) {
  const fake = fakeFs();
  const logs: string[] = [];
  const file = createConnectionFile({ path, pid: PID, fs: fake.fs, log: (line) => logs.push(line) });
  return { ...fake, logs, file };
}

const textOf = (config: PluginConfig, pid = PID): string => serializeConnectionFile({ v: 1, pid, ...config });

describe('connection file write (criterion 4)', () => {
  it('writes the exact v1 text through a fresh temp file and an atomic rename', async () => {
    const { file, files, ops } = setup();
    expect(file.state()).toBe('off');
    await file.write(CONFIG);
    expect(files.get(PATH)).toBe(`{"v":1,"port":47311,"token":"${TOKEN}","pid":4242,"hooks":true,"mcp":false}`);
    expect([...files.keys()]).toEqual([PATH]);
    const tmp = `${PATH}.tmp`;
    // A leftover temp (or a link planted there) is removed first; the temp is then created exclusively.
    expect(ops).toEqual([`mkdir ${DIR}`, `remove ${tmp}`, `writeNew ${tmp}`, `rename ${tmp} -> ${PATH}`]);
    expect(file.state()).toBe('written');
  });

  it('rewrites the file on a later config (toggle / rotate / new port)', async () => {
    const { file, files } = setup();
    await file.write(CONFIG);
    const next = { port: 50_123, token: 'U'.repeat(43), hooks: true, mcp: true };
    await file.write(next);
    expect(files.get(PATH)).toBe(textOf(next));
  });

  it('serializes writes: overlapping calls land in call order, the last config wins', async () => {
    const { file, files, ops } = setup();
    const second = { ...CONFIG, mcp: true };
    await Promise.all([file.write(CONFIG), file.write(second), file.remove(), file.write(CONFIG)]);
    expect(files.get(PATH)).toBe(textOf(CONFIG));
    // Each write's steps stay together (no interleaving of two writes' temp files).
    const steps = ops.filter((op) => !op.startsWith('mkdir') && !op.startsWith('read'));
    expect(steps.slice(0, 3)).toEqual([`remove ${PATH}.tmp`, `writeNew ${PATH}.tmp`, `rename ${PATH}.tmp -> ${PATH}`]);
    expect(steps.slice(3, 6)).toEqual([`remove ${PATH}.tmp`, `writeNew ${PATH}.tmp`, `rename ${PATH}.tmp -> ${PATH}`]);
  });

  it.each([
    ['mkdir', 'EACCES'],
    ['writeNew', 'EEXIST'],
    ['rename', 'EPERM'],
  ] as const)(
    'a failing %s → state failed, one code-only log line, no temp left, never the token',
    async (op, code) => {
      const { file, files, fail, logs } = setup();
      fail.set(op, code);
      await file.write(CONFIG);
      expect(file.state()).toBe('failed');
      expect(logs).toEqual([`[companion] connection file not written (${code})`]);
      expect(files.has(`${PATH}.tmp`)).toBe(false);
      expect(logs.join(' ')).not.toContain(TOKEN);
      expect(logs.join(' ')).not.toContain('secret path');
      // The next write succeeds and clears the failure.
      await file.write(CONFIG);
      expect(file.state()).toBe('written');
    },
  );

  it('an invalid config (a bug) is a failure with a fixed code, never written', async () => {
    const { file, files, logs } = setup();
    await file.write({ ...CONFIG, token: 'short' });
    expect(file.state()).toBe('failed');
    expect(files.size).toBe(0);
    expect(logs).toEqual(['[companion] connection file not written (invalid)']);
  });

  it('never throws to its caller', async () => {
    const { file, fail } = setup();
    fail.set('remove', 'EBUSY');
    await expect(file.write(CONFIG)).resolves.toBeUndefined();
    fail.set('read', 'EIO');
    await expect(file.remove()).resolves.toBeUndefined();
  });
});

describe('connection file remove (criterion 4)', () => {
  it('removes a file whose pid is ours', async () => {
    const { file, files } = setup();
    await file.write(CONFIG);
    await file.remove();
    expect(files.has(PATH)).toBe(false);
    expect(file.state()).toBe('off');
  });

  it('keeps a file another process wrote (its pid), and a file it cannot parse', async () => {
    const { file, files } = setup();
    files.set(PATH, textOf(CONFIG, PID + 1));
    await file.remove();
    expect(files.get(PATH)).toBe(textOf(CONFIG, PID + 1));
    files.set(PATH, '{not json');
    await file.remove();
    expect(files.get(PATH)).toBe('{not json');
    expect(file.state()).toBe('off');
  });

  it('a missing file is fine', async () => {
    const { file, logs } = setup();
    await file.remove();
    expect(file.state()).toBe('off');
    expect(logs).toEqual([]);
  });

  it('a failing remove logs its code only', async () => {
    const { file, fail, logs } = setup();
    await file.write(CONFIG);
    fail.set('remove', 'EBUSY');
    await file.remove();
    expect(logs).toEqual(['[companion] connection file not removed (EBUSY)']);
  });
});

// `dev:check-connection` (plan M4b Design (c), M4B-06): main re-reads the file and compares it with the live plugin
// config — port, pid, features and the token (by digest). The answer is a code only; the token is never logged.
describe('connection file check (dev:check-connection)', () => {
  it('the file as written → written; nothing is changed on disk', async () => {
    const { file, files } = setup();
    await file.write(CONFIG);
    expect(await file.check(CONFIG)).toBe('written');
    expect(files.get(PATH)).toBe(textOf(CONFIG));
  });

  it('a file that is gone → missing; after a failed write it stays failed', async () => {
    const { file, files, fail } = setup();
    await file.write(CONFIG);
    files.delete(PATH);
    expect(await file.check(CONFIG)).toBe('missing');
    fail.set('rename', 'EPERM');
    await file.write(CONFIG);
    expect(await file.check(CONFIG)).toBe('failed');
  });

  it.each([
    ['another port', textOf({ ...CONFIG, port: 47_312 })],
    ['another pid (another instance)', textOf(CONFIG, PID + 1)],
    ['another token', textOf({ ...CONFIG, token: 'U'.repeat(43) })],
    ['other features', textOf({ ...CONFIG, mcp: true })],
    ['bad JSON', '{"v":1,'],
    ['an unknown version', textOf(CONFIG).replace('"v":1', '"v":2')],
    ['oversize', `${textOf(CONFIG)}${' '.repeat(5_000)}`],
  ])('%s → mismatch', async (_, text) => {
    const { file, files } = setup();
    await file.write(CONFIG);
    files.set(PATH, text);
    expect(await file.check(CONFIG)).toBe('mismatch');
  });

  it('nothing listens (no expected config) → off, whatever is on disk', async () => {
    const { file, files } = setup();
    expect(await file.check(null)).toBe('off');
    files.set(PATH, textOf(CONFIG, PID + 1));
    expect(await file.check(null)).toBe('off');
  });

  it('a temp profile never reads: temp-profile', async () => {
    const { file, ops } = setup(null);
    expect(await file.check(CONFIG)).toBe('temp-profile');
    expect(ops).toEqual([]);
  });

  it('a read error → failed, one log line with the code only (never the token)', async () => {
    const { file, fail, logs } = setup();
    await file.write(CONFIG);
    fail.set('read', 'EACCES');
    expect(await file.check(CONFIG)).toBe('failed');
    expect(logs).toEqual(['[companion] connection file not checked (EACCES)']);
    expect(logs.join('')).not.toContain(TOKEN);
  });

  it('runs after a write in flight (serialized)', async () => {
    const { file } = setup();
    void file.write(CONFIG);
    expect(await file.check(CONFIG)).toBe('written');
  });
});

describe('temp profile / perf / capture (criterion 4)', () => {
  it('with no path nothing touches the fs and the state says temp-profile', async () => {
    const { file, ops } = setup(null);
    expect(file.state()).toBe('temp-profile');
    await file.write(CONFIG);
    await file.remove();
    expect(ops).toEqual([]);
    expect(file.state()).toBe('temp-profile');
  });

  it.each([
    [false, [], true],
    [true, [], false],
    [false, ['--perf-dev-companion'], false],
    [false, ['--perf-walk'], false],
    [false, ['--perf-ai-load'], false],
    [false, ['--capture-settings=C:\\shots'], false],
    [false, ['--capture-stage=C:\\shots'], false],
    [false, ['--compat-mode', '--character=pixmates.maid'], true],
  ] as const)('tempProfile %s, argv %j → allowed %s', (tempProfile, argv, allowed) => {
    expect(connectionFileAllowed(['C:\\Pixmates.exe', ...argv], tempProfile)).toBe(allowed);
  });
});

describe('node fs (real temp dir)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('writes, replaces and removes the file; no temp is left; a planted temp is replaced, not written through', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pixmates-cc-'));
    const path = join(dir, 'Pixmates', 'claude-code.json');
    const file = createConnectionFile({ path, pid: PID, fs: nodeConnectionFs, log: () => undefined });
    await file.write(CONFIG);
    expect(readFileSync(path, 'utf8')).toBe(textOf(CONFIG));
    writeFileSync(`${path}.tmp`, 'planted');
    const next = { ...CONFIG, mcp: true };
    await file.write(next);
    expect(readFileSync(path, 'utf8')).toBe(textOf(next));
    expect(readdirSync(join(dir, 'Pixmates'))).toEqual(['claude-code.json']);
    await file.remove();
    expect(readdirSync(join(dir, 'Pixmates'))).toEqual([]);
  });

  it('read caps what it returns: an oversize file is not ours and stays', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pixmates-cc-'));
    const path = join(dir, 'claude-code.json');
    writeFileSync(path, `${textOf(CONFIG)}${' '.repeat(8 * 1024)}`);
    const file = createConnectionFile({ path, pid: PID, fs: nodeConnectionFs, log: () => undefined });
    await file.remove();
    expect(readdirSync(dir)).toEqual(['claude-code.json']);
  });
});
