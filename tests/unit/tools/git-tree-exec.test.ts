import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { GIT_TIMEOUT_MS, resolveCommit } from '../../../tools/lib/git-tree.ts';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn(() => Buffer.from('c'.repeat(40))) }));

describe('git-tree git calls', () => {
  it('bound every git call by a timeout and an output cap (security rule: tools exceptions)', () => {
    expect(resolveCommit('HEAD', 'C:/repo')).toBe('c'.repeat(40));
    const options = vi.mocked(execFileSync).mock.calls[0]?.[2];
    expect(options).toMatchObject({ cwd: 'C:/repo', timeout: GIT_TIMEOUT_MS });
    expect(GIT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(options?.maxBuffer).toBeGreaterThan(0);
  });
});
