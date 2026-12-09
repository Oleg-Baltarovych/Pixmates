// `--perf-dev-companion` (M4-01 review): a production switch honoured only with a temp profile (rules/security.md),
// like the AI perf switches (`perfAiSwitch`). M4-23: `--perf-dev-ci-repo=<path>` names the watched folder.
import { describe, expect, it } from 'vitest';
import { PERF_DEV_IGNORED, perfDevCiRepo, perfDevSwitch } from '../../../src/main/companion/perf-switch.ts';

describe('perfDevSwitch (temp-profile gate)', () => {
  it('runs only with the exact switch and a temp profile', () => {
    expect(perfDevSwitch(['x', '--perf-dev-companion'], true)).toBe('run');
    expect(perfDevSwitch(['x'], true)).toBe('off');
    expect(perfDevSwitch(['x', '--perf-dev-companion=1'], true)).toBe('off');
  });

  it('is ignored without --user-data-dir (a fixed log line), and no switch is just off', () => {
    expect(perfDevSwitch(['x', '--perf-dev-companion'], false)).toBe('ignored');
    expect(perfDevSwitch(['x'], false)).toBe('off');
    expect(PERF_DEV_IGNORED).toBe('[companion] perf switch ignored: no --user-data-dir');
  });
});

describe('perfDevCiRepo', () => {
  it('is the value of the one --perf-dev-ci-repo= switch', () => {
    expect(perfDevCiRepo(['x', '--perf-dev-companion', '--perf-dev-ci-repo=C:\\src\\repo'])).toBe('C:\\src\\repo');
  });
  it('is undefined when absent, empty, given twice or without the = form', () => {
    expect(perfDevCiRepo(['x', '--perf-dev-companion'])).toBeUndefined();
    expect(perfDevCiRepo(['x', '--perf-dev-ci-repo='])).toBeUndefined();
    expect(perfDevCiRepo(['x', '--perf-dev-ci-repo=C:\\a', '--perf-dev-ci-repo=C:\\b'])).toBeUndefined();
    expect(perfDevCiRepo(['x', '--perf-dev-ci-repo', 'C:\\a'])).toBeUndefined();
  });
});
