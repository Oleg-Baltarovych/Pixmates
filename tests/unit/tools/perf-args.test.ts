// MA-31 + review: `pnpm perf` parses its command line strictly (a bad flag never measures the default character
// silently), measures a built-in with `--character=<id>`, and names the report per character.
import { describe, expect, it } from 'vitest';
import { UsageError } from '../../../tools/lib/cli.ts';
import {
  checkShipped,
  coldStartSummary,
  median,
  parsePerfArgs,
  PERF_BUDGET,
  perfAppFlags,
  perfReportName,
  perfVerdict,
  unloadMark,
} from '../../../tools/lib/perf-args.ts';

/** The UsageError message parsePerfArgs throws for `argv` ('' when it does not throw one). */
function usageMessage(argv: readonly string[]): string {
  try {
    parsePerfArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) return error.message;
    throw error;
  }
  return '';
}

describe('parsePerfArgs', () => {
  it('defaults: build, 30 s warm-up, 120 s measured, the app default character', () => {
    expect(parsePerfArgs([])).toEqual({
      help: false,
      skipBuild: false,
      compat: false,
      walk: false,
      aiLoad: false,
      aiUnload: false,
      warmupS: 30,
      durationS: 120,
    });
  });
  it('reads every flag in the = form, after an optional pnpm `--` separator', () => {
    expect(
      parsePerfArgs([
        '--',
        '--character=knight',
        '--skip-build',
        '--compat-mode',
        '--walk',
        '--ai-load',
        '--warmup=10',
        '--duration=60',
      ]),
    ).toEqual({
      help: false,
      skipBuild: true,
      compat: true,
      walk: true,
      aiLoad: true,
      aiUnload: false,
      warmupS: 10,
      durationS: 60,
      character: 'pixmates.knight',
    });
    expect(parsePerfArgs(['--character=pixmates.goth']).character).toBe('pixmates.goth');
    expect(parsePerfArgs(['--help']).help).toBe(true);
    expect(parsePerfArgs(['--ai-unload']).aiUnload).toBe(true);
  });
  it('rejects --ai-load with --ai-unload (two different AI states), and a repeated --ai-unload', () => {
    expect(() => parsePerfArgs(['--ai-load', '--ai-unload'])).toThrow(/either --ai-load or --ai-unload/);
    expect(() => parsePerfArgs(['--ai-unload', '--ai-unload'])).toThrow(/once/);
  });
  it('rejects unknown flags and stray arguments', () => {
    for (const argv of [['--scenario=idle'], ['--skipbuild'], ['maid'], ['--', '--', '--skip-build']]) {
      expect(() => parsePerfArgs(argv)).toThrow(UsageError);
    }
  });
  it('rejects the space-separated form, so `--character maid` never measures the default', () => {
    expect(() => parsePerfArgs(['--character', 'maid'])).toThrow(/--character=<value>/);
    expect(() => parsePerfArgs(['--warmup', '10'])).toThrow(/--warmup=<value>/);
    expect(() => parsePerfArgs(['--character'])).toThrow(UsageError);
  });
  it('rejects bad seconds', () => {
    for (const bad of ['abc', '0', '-5', '1.5', '', '1e3', '3601']) {
      expect(() => parsePerfArgs([`--duration=${bad}`])).toThrow(/--duration/);
    }
    expect(() => parsePerfArgs(['--warmup=0'])).toThrow(/--warmup/);
  });
  it('rejects repeated flags', () => {
    expect(() => parsePerfArgs(['--character=maid', '--character=goth'])).toThrow(/once/);
    expect(() => parsePerfArgs(['--warmup=5', '--warmup=6'])).toThrow(/once/);
    expect(() => parsePerfArgs(['--walk', '--walk'])).toThrow(/once/);
    expect(() => parsePerfArgs(['--ai-load', '--ai-load'])).toThrow(/once/);
    expect(() => parsePerfArgs(['--ai-load=1'])).toThrow(UsageError);
    expect(() => parsePerfArgs(['--compat-mode', '--compat-mode'])).toThrow(/once/);
  });
  it('rejects anything that is not a built-in id, echoing at most 64 chars of it', () => {
    for (const bad of ['Maid', '', 'pixmates.', '../maid', 'pixmates.maid;rm']) {
      expect(() => parsePerfArgs([`--character=${bad}`])).toThrow(/not a built-in id/);
    }
    const idMessage = usageMessage([`--character=${'x'.repeat(200)}`]);
    expect(idMessage).toContain('x'.repeat(64));
    expect(idMessage).not.toContain('x'.repeat(65));
    const unknownMessage = usageMessage([`--${'u'.repeat(200)}`]);
    expect(unknownMessage).toMatch(/unknown argument/);
    expect(unknownMessage).not.toContain('u'.repeat(65));
    const secondsMessage = usageMessage([`--duration=${'9'.repeat(200)}`]);
    expect(secondsMessage).toMatch(/--duration/);
    expect(secondsMessage).not.toContain('9'.repeat(65));
  });
});

describe('perfReportName', () => {
  it('is per date and character, so same-day runs of different characters keep their reports', () => {
    expect(perfReportName('2026-11-27', 'pixmates.maid')).toBe('2026-11-27-maid.md');
    expect(perfReportName('2026-11-27', 'pixmates.goth')).toBe('2026-11-27-goth.md');
    expect(perfReportName('2026-11-27', undefined)).toBe('2026-11-27-default.md');
  });
  it('names the mode, so a compat or walk run never overwrites the idle report of the same character', () => {
    expect(perfReportName('2026-11-30', 'pixmates.maid', { compat: true, walk: true })).toBe(
      '2026-11-30-maid-compat-walk.md',
    );
    expect(perfReportName('2026-11-30', 'pixmates.maid', { compat: true, walk: false })).toBe(
      '2026-11-30-maid-compat.md',
    );
    expect(perfReportName('2026-11-30', undefined, { compat: false, walk: true })).toBe('2026-11-30-default-walk.md');
    expect(perfReportName('2026-11-30', 'pixmates.maid', { compat: false, walk: false })).toBe('2026-11-30-maid.md');
    expect(perfReportName('2026-12-01', 'pixmates.maid', { compat: false, walk: false, aiLoad: true })).toBe(
      '2026-12-01-maid-ai.md',
    );
    expect(perfReportName('2026-12-03', 'pixmates.maid', { compat: false, walk: false, aiUnload: true })).toBe(
      '2026-12-03-maid-unload.md',
    );
  });
});

describe('perfAppFlags', () => {
  it('passes the app its own switches: --compat-mode (software rendering), --perf-walk (keep walking)', () => {
    expect(perfAppFlags({ compat: false, walk: false })).toEqual([]);
    expect(perfAppFlags({ compat: true, walk: false })).toEqual(['--compat-mode']);
    expect(perfAppFlags({ compat: true, walk: true })).toEqual(['--compat-mode', '--perf-walk']);
    // M2-02 (ADR 017): the AI worker started and its providers built, for the AI-loaded measurement.
    expect(perfAppFlags({ compat: false, walk: false, aiLoad: true })).toEqual(['--perf-ai-load']);
    // M2-28: the unload check through the chat's own worker lifecycle.
    expect(perfAppFlags({ compat: true, walk: false, aiUnload: true })).toEqual(['--compat-mode', '--perf-ai-unload']);
  });
});

describe('perfVerdict (SPEC §1, ADR 007, D-46)', () => {
  const idle = { compat: false, walk: false };
  it('idle: CPU avg strictly under 2 % and private-bytes sum avg at most 280 MB', () => {
    expect(PERF_BUDGET).toEqual({ cpuPercent: 2, idleMemoryMb: 280, aiLoadedMemoryMb: 350 });
    expect(perfVerdict({ cpuAvg: 1.99, privAvgMb: 280 }, idle)).toBe('within budget');
    expect(perfVerdict({ cpuAvg: 0.1, privAvgMb: 280.1 }, idle)).toBe('OVER BUDGET');
    expect(perfVerdict({ cpuAvg: 2, privAvgMb: 200 }, idle)).toBe('OVER BUDGET');
    expect(perfVerdict({ cpuAvg: 0.1, privAvgMb: 300 }, { compat: true, walk: true })).toBe('OVER BUDGET');
  });
  it('AI loaded: the same CPU gate, memory up to 350 MB (D-46) and no further', () => {
    const ai = { ...idle, aiLoad: true };
    expect(perfVerdict({ cpuAvg: 0.4, privAvgMb: 307 }, ai)).toBe('within budget');
    expect(perfVerdict({ cpuAvg: 0.4, privAvgMb: 350 }, ai)).toBe('within budget');
    expect(perfVerdict({ cpuAvg: 0.4, privAvgMb: 350.1 }, ai)).toBe('OVER BUDGET');
    expect(perfVerdict({ cpuAvg: 2.5, privAvgMb: 300 }, ai)).toBe('OVER BUDGET');
  });
  it('unload check: the window after the unload is idle again, so the idle 280 MB applies', () => {
    const unload = { ...idle, aiUnload: true };
    expect(perfVerdict({ cpuAvg: 0.4, privAvgMb: 279 }, unload)).toBe('within budget');
    expect(perfVerdict({ cpuAvg: 0.4, privAvgMb: 300 }, unload)).toBe('OVER BUDGET');
  });
});

describe('unloadMark', () => {
  it('reads the unload steps the app logs; anything else is not a mark', () => {
    expect(unloadMark('[ai] perf-ai-unload: bubble closed')).toBe('closed');
    expect(unloadMark('[ai] perf-ai-unload: chat window destroyed')).toBe('window-gone');
    expect(unloadMark('[ai] perf-ai-unload: worker unloaded')).toBe('unloaded');
    expect(unloadMark('[ai] perf-ai-unload: worker not started')).toBeUndefined();
    expect(unloadMark('[ai] worker unloaded')).toBeUndefined();
  });
});

describe('median', () => {
  it('is the middle value, or the mean of the middle two', () => {
    expect(median([])).toBeUndefined();
    expect(median([7])).toBe(7);
    expect(median([400, 300, 350])).toBe(350);
    expect(median([300, 400, 350, 310])).toBe(330);
  });
});

describe('coldStartSummary', () => {
  const sample = (n: number, ms: number): string =>
    `[ai] perf-ai-load #${String(n)}/3: spawn 50 ms, worker ready 300 ms (worker uptime 250 ms), 3 models built in 2 ms, cold start ${String(ms)} ms`;

  it('reports every cold start in order, their median and the bubble show', () => {
    expect(
      coldStartSummary([
        sample(1, 420),
        '[ai] perf-ai-load: bubble first show 180 ms (open → ready-to-show)',
        sample(2, 340),
        sample(3, 350),
      ]),
    ).toBe(
      'AI worker cold start (fork → providers built): median **350 ms** over 3 (420, 340, 350 ms; the first is the coldest); chat bubble open → first show 180 ms',
    );
  });

  it('is undefined with no cold start logged; other [ai] lines do not count', () => {
    expect(coldStartSummary([])).toBeUndefined();
    expect(coldStartSummary(['[ai] worker error: build-failed', '[ai] worker exited (code 3)'])).toBeUndefined();
  });
});

describe('checkShipped', () => {
  it('after the build, accepts only a pack the unpacked app ships (a stale art-spike id fails)', () => {
    const shipped = ['pixmates.goth', 'pixmates.maid'];
    expect(() => {
      checkShipped('pixmates.goth', shipped);
    }).not.toThrow();
    expect(() => {
      checkShipped('pixmates.knight', shipped);
    }).toThrow(/ships no such pack.*pixmates\.goth, pixmates\.maid/);
  });
});
