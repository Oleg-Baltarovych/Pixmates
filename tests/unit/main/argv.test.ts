import { describe, expect, it } from 'vitest';
import { argValue, isTempProfile, perfSeedArg, SEED_MAX, userDataDirArg } from '../../../src/main/app/argv.ts';

const argv = (...args: string[]): string[] => ['Pixmates.exe', ...args];

describe('argValue', () => {
  it('reads the first --name=value, keeps "=" inside the value, misses other names', () => {
    expect(argValue(argv('--character=pixmates.goth', '--character=x'), 'character')).toBe('pixmates.goth');
    expect(argValue(argv('--capture-stage=C:\\a=b'), 'capture-stage')).toBe('C:\\a=b');
    expect(argValue(argv('--characters=x', '--character'), 'character')).toBeUndefined();
  });
});

describe('isTempProfile (M4-24 security review: the perf switches never run on the real profile)', () => {
  const DEFAULT = 'C:\\Users\\me\\AppData\\Roaming\\Pixmates';
  const dir = (path: string) => userDataDirArg(argv(`--user-data-dir=${path}`));

  it('a --user-data-dir other than the default profile is a temp profile', () => {
    expect(isTempProfile(dir('C:\\Users\\me\\AppData\\Local\\Temp\\pixmates-perf-1'), DEFAULT)).toBe(true);
  });

  it('no switch, an ignored one, or the default profile itself (any case, slashes, trailing separator, ..) is not', () => {
    expect(isTempProfile(userDataDirArg(argv()), DEFAULT)).toBe(false);
    expect(isTempProfile(userDataDirArg(argv('--user-data-dir=profile')), DEFAULT)).toBe(false);
    for (const same of [
      DEFAULT,
      'c:\\users\\ME\\appdata\\roaming\\pixmates',
      'C:/Users/me/AppData/Roaming/Pixmates/',
      'C:\\Users\\me\\AppData\\Roaming\\x\\..\\Pixmates',
    ]) {
      expect(isTempProfile(dir(same), DEFAULT), same).toBe(false);
    }
  });

  it('a path that resolves to the default profile (8.3 name, junction) is not', () => {
    const short = 'C:\\Users\\ME~1\\AppData\\Roaming\\Pixmates';
    const real = (path: string): string | null => (path.toLowerCase() === short.toLowerCase() ? DEFAULT : path);
    expect(isTempProfile(dir(short), DEFAULT, real)).toBe(false);
    expect(isTempProfile(dir('D:\\perf\\profile'), DEFAULT, real)).toBe(true);
    // A path that does not exist yet (realpath fails) is compared as given.
    expect(isTempProfile(dir('D:\\perf\\new'), DEFAULT, () => null)).toBe(true);
  });
});

describe('isTempProfile on first run (M4-24 re-review: the default profile does not exist yet)', () => {
  it('an 8.3 name of the default profile is not a temp profile when only an ancestor exists', () => {
    const LONG = 'C:\\Users\\olegb\\AppData\\Roaming';
    // Only the ancestors exist: realpath of the profile itself fails for both spellings.
    const existing = new Map([
      ['c:\\users\\olegb~1\\appdata\\roaming', LONG],
      ['c:\\users\\olegb\\appdata\\roaming', LONG],
      ['c:\\users\\olegb~1\\appdata', 'C:\\Users\\olegb\\AppData'],
      ['c:\\users\\olegb\\appdata', 'C:\\Users\\olegb\\AppData'],
      ['c:\\users\\olegb~1', 'C:\\Users\\olegb'],
      ['c:\\users\\olegb', 'C:\\Users\\olegb'],
      ['c:\\users', 'C:\\Users'],
      ['c:\\', 'C:\\'],
    ]);
    const real = (path: string): string | null => existing.get(path.toLowerCase()) ?? null;
    const arg = userDataDirArg(argv('--user-data-dir=C:\\Users\\OLEGB~1\\AppData\\Roaming\\Pixmates'));
    expect(isTempProfile(arg, `${LONG}\\Pixmates`, real)).toBe(false);
    const other = userDataDirArg(argv('--user-data-dir=C:\\Users\\OLEGB~1\\AppData\\Local\\Temp\\perf'));
    expect(isTempProfile(other, `${LONG}\\Pixmates`, real)).toBe(true);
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
