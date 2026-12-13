// M-DIST MD-07 (criteria 7, 8): main asks the core for the first-run welcome only on a profile never welcomed, never
// under `pnpm perf` (`--perf-seed` on a temp profile), and writes `welcomed` once, when the core is done with it.
import { describe, expect, it, vi } from 'vitest';
import { firstRunWelcome, welcomedOnce } from '../../../src/main/app/first-run.ts';

const APP = 'Pixmates.exe';

describe('firstRunWelcome', () => {
  it('a profile never welcomed asks for it', () => {
    expect(firstRunWelcome({ welcomed: false, argv: [APP], tempProfile: false })).toBe('ask');
    expect(firstRunWelcome({ welcomed: false, argv: [APP], tempProfile: true })).toBe('ask');
  });

  it('a welcomed profile never asks again', () => {
    expect(firstRunWelcome({ welcomed: true, argv: [APP], tempProfile: false })).toBe('welcomed');
  });

  it('pnpm perf (`--perf-seed` on a temp profile) suppresses it: the bubble would outlive the warm-up', () => {
    expect(firstRunWelcome({ welcomed: false, argv: [APP, '--perf-seed=1'], tempProfile: true })).toBe('perf');
  });

  it('`--perf-seed` on the real profile does not suppress it (perf switches need a temp profile)', () => {
    expect(firstRunWelcome({ welcomed: false, argv: [APP, '--perf-seed=1'], tempProfile: false })).toBe('ask');
  });

  it('an invalid `--perf-seed` is not a perf run', () => {
    expect(firstRunWelcome({ welcomed: false, argv: [APP, '--perf-seed=-1'], tempProfile: true })).toBe('ask');
  });
});

describe('welcomedOnce', () => {
  it('writes once, on the first call', () => {
    const persist = vi.fn();
    const done = welcomedOnce(false, persist);
    done();
    done();
    expect(persist).toHaveBeenCalledOnce();
  });

  it('never writes for a profile already welcomed', () => {
    const persist = vi.fn();
    welcomedOnce(true, persist)();
    expect(persist).not.toHaveBeenCalled();
  });
});
