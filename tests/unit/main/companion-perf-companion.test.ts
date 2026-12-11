// `--perf-dev-companion` (M4-23, criterion 8): the switch's own listener takes one hook burst over real loopback
// through the 9 hook routes and the session slots (one signal per event, one slot), then one MCP call that loads the SDK;
// it logs the fixed `PERF_DEV_LOG` lines `pnpm perf --dev` marks its phases on, and never the token or a payload.
// `perfCiWatch` picks the repo and turns the watcher on (fakes: no git, no gh).
import { afterEach, describe, expect, it } from 'vitest';
import type { DevSignal } from '../../../src/core/dev/signals.ts';
import type { GitCi } from '../../../src/main/companion/git-ci.ts';
import type { RepoPick } from '../../../src/main/companion/repo-pick.ts';
import {
  PERF_HOOK_BURST,
  perfCiWatch,
  type PerfDevSettings,
  perfDevSettings,
  startPerfDevCompanion,
} from '../../../src/main/companion/perf-companion.ts';
import { PERF_DEV_LOG } from '../../../src/main/companion/perf-switch.ts';
import { DEFAULT_SETTINGS, type Settings } from '../../../src/main/storage/settings.ts';
import { HOOK_EVENTS } from '../../../src/shared/hooks.ts';

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((d) => d()));
});

/** Resolves once `lines` holds `line` (polled; the calls are real loopback requests). */
async function logged(lines: readonly string[], line: string, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!lines.includes(line)) {
    if (Date.now() > until) throw new Error(`not logged: ${line} (got: ${lines.join(' | ')})`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('startPerfDevCompanion', () => {
  it('listens, then one hook burst (every route, one slot), then the MCP call: all served, logged in order', async () => {
    const lines: string[] = [];
    const signals: DevSignal[] = [];
    const run = startPerfDevCompanion({
      now: () => performance.now(),
      log: (line) => lines.push(line),
      onSignal: (signal) => signals.push(signal),
      timing: { burstMs: 20, mcpMs: 200 },
    });
    disposers.push(() => run.dispose());
    await logged(lines, PERF_DEV_LOG.burst);
    await logged(lines, PERF_DEV_LOG.mcp, 20_000);

    const marks = lines.filter((l) => (Object.values(PERF_DEV_LOG) as string[]).includes(l));
    expect(marks).toEqual([PERF_DEV_LOG.listening, PERF_DEV_LOG.burst, PERF_DEV_LOG.mcp]);
    expect(lines).toContainEqual(expect.stringMatching(/^\[companion\] perf: hook burst (204 ){8}204 in \d+ ms$/));
    expect(lines).toContainEqual(expect.stringMatching(/^\[companion\] perf: first MCP call 200 200 in \d+ ms$/));

    // Every hook path once; each became the agent signal its event means, all on one session slot.
    expect(PERF_HOOK_BURST.map((c) => c.path).sort()).toEqual(HOOK_EVENTS.map((e) => `/hook/${e}`).sort());
    expect(signals.map((s) => (s.source === 'agent' ? s.kind : s.source))).toEqual([
      'session-start',
      'helpers-start',
      'failed',
      'helpers-stop',
      'needs-you',
      'needs-you',
      'failed',
      'done',
      'session-end',
    ]);
    expect(new Set(signals.map((s) => (s.source === 'agent' ? s.slot : null))).size).toBe(1);
    // Statuses and timings only: no token, header or payload text.
    for (const line of lines) expect(line).not.toMatch(/Bearer|session_id|Bash|Explore|rate_limit/);
  }, 30_000);

  it('dispose before the timers fire: no call is made, the listener closes', async () => {
    const lines: string[] = [];
    const signals: DevSignal[] = [];
    const run = startPerfDevCompanion({
      now: () => performance.now(),
      log: (line) => lines.push(line),
      onSignal: (signal) => signals.push(signal),
      timing: { burstMs: 60_000, mcpMs: 60_000 },
    });
    await logged(lines, PERF_DEV_LOG.listening);
    await run.dispose();
    expect(lines).toEqual([PERF_DEV_LOG.listening]);
    expect(signals).toEqual([]);
  });
});

describe('perfCiWatch', () => {
  /** The real store as a perf run sees it: read only (no `set` to call). */
  const realStore = (): { get: () => Settings } => ({ get: () => DEFAULT_SETTINGS });
  const fakeCi = (
    pick: RepoPick | Error,
    settings?: PerfDevSettings,
  ): Pick<GitCi, 'pickRepo' | 'sync'> & { syncs: number; picked: string[] } => {
    const ci = {
      syncs: 0,
      picked: [] as string[],
      pickRepo: (path: string) => {
        ci.picked.push(path);
        if (pick instanceof Error) return Promise.reject(pick);
        // Like the real pick: the confirmed repo is stored through the settings the watcher was built with.
        if (pick.ok) settings?.set({ dev: { ...settings.get().dev, repo: pick.repo } });
        return Promise.resolve(pick);
      },
      sync: () => {
        ci.syncs += 1;
      },
    };
    return ci;
  };
  const REPO = { path: 'C:\\src\\repo', slug: 'owner/repo' };

  it('a picked repo turns dev.ci on in memory and syncs the watcher; the real store is never written', async () => {
    const real = realStore();
    const settings = perfDevSettings(real);
    const ci = fakeCi({ ok: true, repo: REPO }, settings);
    const lines: string[] = [];
    await perfCiWatch('C:\\src\\repo', { gitCi: ci, settings, closed: () => false, log: (l) => lines.push(l) });
    expect(ci.picked).toEqual(['C:\\src\\repo']);
    expect(settings.get().dev).toMatchObject({ ci: true, repo: REPO });
    expect(real.get().dev).toMatchObject({ ci: false, repo: null });
    expect(ci.syncs).toBe(1);
    expect(lines).toEqual([PERF_DEV_LOG.ciWatching]);
  });

  it('perfDevSettings reads the real store through and keeps every write in memory', () => {
    let stored = DEFAULT_SETTINGS;
    const real = { get: () => stored };
    const settings = perfDevSettings(real);
    expect(settings.memoryOnly).toBe(true);
    expect(settings.get()).toBe(stored);
    settings.set({ dev: { ...settings.get().dev, ci: true } });
    expect(settings.get().dev.ci).toBe(true);
    expect(stored.dev.ci).toBe(false);
    // Other settings still read through.
    stored = { ...stored, ai: { ...stored.ai, dailyTokenBudget: 60_000 } };
    expect(settings.get().ai.dailyTokenBudget).toBe(60_000);
    expect(settings.get().dev.ci).toBe(true);
  });

  it('a quit while the pick runs: no state write, no sync, no log', async () => {
    const settings = perfDevSettings(realStore());
    let closed = false;
    let answer: (pick: RepoPick) => void = () => undefined;
    const ci = {
      syncs: 0,
      pickRepo: () =>
        new Promise<RepoPick>((resolve) => {
          answer = resolve;
        }),
      sync: () => {
        ci.syncs += 1;
      },
    };
    const lines: string[] = [];
    const done = perfCiWatch('C:\\src\\repo', { gitCi: ci, settings, closed: () => closed, log: (l) => lines.push(l) });
    closed = true;
    answer({ ok: true, repo: REPO });
    await done;
    expect(settings.get().dev.ci).toBe(false);
    expect(ci.syncs).toBe(0);
    expect(lines).toEqual([]);
  });

  it('a refused or failed pick, or no runner, leaves CI off and logs the failure with its code', async () => {
    const settings = perfDevSettings(realStore());
    const lines: string[] = [];
    const log = (l: string): number => lines.push(l);
    const closed = (): boolean => false;
    const refused = fakeCi({ ok: false, code: 'not-authed' });
    await perfCiWatch('C:\\src\\repo', { gitCi: refused, settings, closed, log });
    await perfCiWatch('C:\\src\\repo', { gitCi: fakeCi(new Error('boom')), settings, closed, log });
    await perfCiWatch('C:\\src\\repo', { gitCi: undefined, settings, closed, log });
    expect(lines).toEqual([
      `${PERF_DEV_LOG.ciFailed}: not-authed`,
      `${PERF_DEV_LOG.ciFailed}: failed`,
      `${PERF_DEV_LOG.ciFailed}: no runner`,
    ]);
    expect(settings.get().dev.ci).toBe(false);
    expect(refused.syncs).toBe(0);
  });
});
