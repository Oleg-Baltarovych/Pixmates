// M4-15 (SPEC §6.4 `get_dev_status`, plan M4 F4): the status the model may read — hook kind + minutes, branch, dirty
// count, CI on / watching / red — and nothing else (no path, session or run id). One git probe only with a picked repo.
import { describe, expect, it, vi } from 'vitest';
import { createDevStatusReader, type LastAgentEvent } from '../../../src/main/companion/dev-status.ts';
import { gitBranchOf } from '../../../src/main/companion/exec.ts';
import type { GitProbe } from '../../../src/main/companion/git-ci.ts';

const NOW = Date.UTC(2026, 11, 7, 12, 0);
const REPO = { path: 'C:\\Users\\me\\secret-project', slug: 'me/secret-project' };

function setup(
  over: {
    dev?: Partial<{ hooks: boolean; ci: boolean; repo: object | null }>;
    probe?: GitProbe | Error;
    last?: LastAgentEvent | null;
    noCi?: boolean;
  } = {},
) {
  const dev = { hooks: true, ci: true, repo: REPO, ...over.dev };
  const probe = vi.fn(() => {
    const value = over.probe ?? { kind: 'ok', branch: gitBranchOf('feat/m4'), dirty: 3 };
    return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
  });
  const gitCi = {
    probe,
    status: () => ({ watching: true, gh: 'ok' as const, issue: null }),
    hasFailure: () => true,
  };
  const read = createDevStatusReader({
    settings: { get: () => ({ dev }) },
    gitCi: () => (over.noCi === true ? undefined : gitCi),
    lastAgent: () => (over.last === undefined ? { kind: 'done', at: NOW - 5 * 60_000 - 1 } : over.last),
    now: () => NOW,
  });
  return { read, probe };
}

describe('get_dev_status value', () => {
  it('hooks with the last event kind and whole minutes since, branch, dirty count, CI state', async () => {
    const { read } = setup();
    const status = await read();
    expect(status).toEqual({
      hooks: { on: true, lastEvent: 'done', minutesAgo: 5 },
      git: { repo: true, branch: 'feat/m4', dirty: 3 },
      ci: { on: true, watching: true, red: true },
    });
    expect(JSON.stringify(status)).not.toMatch(/secret-project|Users|session|slot|runId/u);
  });

  it('no repo picked → no git probe; hooks off → no event even if one was seen', async () => {
    const { read, probe } = setup({ dev: { repo: null, hooks: false } });
    const status = await read();
    expect(probe).not.toHaveBeenCalled();
    expect(status.git).toEqual({ repo: false, branch: null, dirty: null });
    expect(status.hooks).toEqual({ on: false, lastEvent: null, minutesAgo: null });
  });

  it('the CI watcher off → no git probe even with a repo picked (M4-15 ai review)', async () => {
    const { read, probe } = setup({ dev: { ci: false } });
    const status = await read();
    expect(probe).not.toHaveBeenCalled();
    expect(status.git).toEqual({ repo: true, branch: null, dirty: null });
    expect(status.ci.on).toBe(false);
  });

  it('a probe error, a rejected probe or a detached HEAD leave the fields unknown', async () => {
    for (const probe of [
      { kind: 'error', code: 'timeout' } as const,
      new Error('C:\\Users\\me'),
      { kind: 'ok', branch: null, dirty: 0 } as const,
    ]) {
      const status = await setup({ probe }).read();
      expect(status.git.branch).toBeNull();
    }
  });

  it('an event stamped after now (clock stepped back) and no watcher read as unknown / off', async () => {
    const status = await setup({ last: { kind: 'failed', at: NOW + 1 }, noCi: true }).read();
    expect(status.hooks).toEqual({ on: true, lastEvent: null, minutesAgo: null });
    expect(status.ci).toEqual({ on: true, watching: false, red: false });
    expect(status.git.branch).toBeNull();
  });
});
