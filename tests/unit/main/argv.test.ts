import { describe, expect, it } from 'vitest';
import { argValue, perfSeedArg, SEED_MAX, userDataDirArg } from '../../../src/main/app/argv.ts';

const argv = (...args: string[]): string[] => ['Pixmates.exe', ...args];

describe('argValue', () => {
  it('reads the first --name=value, keeps "=" inside the value, misses other names', () => {
    expect(argValue(argv('--character=pixmates.goth', '--character=x'), 'character')).toBe('pixmates.goth');
    expect(argValue(argv('--capture-stage=C:\\a=b'), 'capture-stage')).toBe('C:\\a=b');
    expect(argValue(argv('--characters=x', '--character'), 'character')).toBeUndefined();
  });
});

describe('userDataDirArg (security review M1-22: drive-letter absolute only)', () => {
  it('absent → none', () => {
    expect(userDataDirArg(argv('--perf-seed=1'))).toEqual({ kind: 'none' });
  });

  it.each([
    ['C:\\Users\\me\\AppData\\Local\\Temp\\pixmates-perf-1', 'C:\\Users\\me\\AppData\\Local\\Temp\\pixmates-perf-1'],
    ['d:/tmp/profile', 'd:\\tmp\\profile'],
    ['C:\\tmp\\a\\..\\b\\.\\c', 'C:\\tmp\\b\\c'],
    ['C:\\tmp\\profile\\', 'C:\\tmp\\profile'],
  ])('accepts %s → %s (resolved)', (value, dir) => {
    expect(userDataDirArg(argv(`--user-data-dir=${value}`))).toEqual({ kind: 'dir', dir });
  });

  it.each([
    ['relative', 'profile'],
    ['dot-relative', '.\\profile'],
    ['drive-relative', 'C:profile'],
    ['root-relative', '\\profile'],
    ['root-relative slash', '/profile'],
    ['UNC', '\\\\host\\share\\profile'],
    ['UNC slashes', '//host/share/profile'],
    ['device namespace', '\\\\?\\C:\\profile'],
    ['device', '\\\\.\\C:\\profile'],
    ['empty', ''],
    ['NUL inside', 'C:\\tmp\0x'],
  ])('ignores a %s path', (_name, value) => {
    expect(userDataDirArg(argv(`--user-data-dir=${value}`))).toEqual({
      kind: 'ignored',
      reason: 'not-drive-absolute',
    });
  });

  it('ignores the space-separated form (Chromium switches take "=" only)', () => {
    expect(userDataDirArg(argv('--user-data-dir', 'C:\\tmp\\profile'))).toEqual({
      kind: 'ignored',
      reason: 'space-separated',
    });
  });
});

describe('perfSeedArg', () => {
  it.each([
    ['1', 1],
    ['0', 0],
    [String(SEED_MAX), SEED_MAX],
  ])('--perf-seed=%s → %d', (value, seed) => {
    expect(perfSeedArg(argv(`--perf-seed=${value}`))).toBe(seed);
  });

  it.each(['', ' ', '-1', '1.5', '1e3', '0x10', 'abc', String(SEED_MAX + 1), '99999999999'])(
    '--perf-seed=%j → none (a fresh seed, never seed 0)',
    (value) => {
      expect(perfSeedArg(argv(`--perf-seed=${value}`))).toBeUndefined();
    },
  );

  it('absent → none', () => {
    expect(perfSeedArg(argv())).toBeUndefined();
  });
});
