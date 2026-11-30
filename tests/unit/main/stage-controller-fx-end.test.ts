// StageController `Fx` end handling (D-33): an `Fx` whose end has passed deletes that one mark and nothing else. The
// real core runs underneath; this file appends chosen `Fx` effects to the next step's result, since the core emits a
// past end only for the poof cover.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { USER_IDLE_SLEEP_MS } from '../../../src/content/behavior.ts';
import type { Effect } from '../../../src/core/types.ts';
import { rig, run } from '../../fixtures/stage-controller.ts';

const extra: { effects: Effect[] } = { effects: [] };

vi.mock('../../../src/core/behavior/engine.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/core/behavior/engine.ts')>();
  return {
    ...real,
    step: (...args: Parameters<typeof real.step>) => {
      const result = real.step(...args);
      if (extra.effects.length === 0) return result;
      const effects = [...result.effects, ...extra.effects];
      extra.effects = [];
      return { ...result, effects };
    },
  };
});

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
  extra.effects = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A sleeper with its Zzz (`untilMs: null`) on stage. */
function asleep() {
  const r = rig();
  r.stage.attach(r.window.win);
  run(0);
  r.stage.onUserIdle(USER_IDLE_SLEEP_MS);
  run(20_000);
  expect(r.stage.core?.behavior.kind).toBe('sleep');
  expect(r.window.lastFrame()?.fx).toEqual([{ mark: 'zzz', untilMs: null }]);
  return r;
}

describe('an Fx whose end has passed (D-33)', () => {
  it('ending another mark leaves the null-until Zzz on stage', () => {
    const { stage, window } = asleep();
    const heartUntil = Date.now() + 5_000;
    extra.effects = [
      { type: 'Fx', mark: 'heart', untilMs: heartUntil },
      { type: 'Fx', mark: 'poof', untilMs: Date.now() - 1 },
    ];
    stage.onUserIdle(USER_IDLE_SLEEP_MS + 30_000);
    expect(extra.effects).toEqual([]);
    expect(window.lastFrame()?.fx).toEqual([
      { mark: 'zzz', untilMs: null },
      { mark: 'heart', untilMs: heartUntil },
    ]);
  });

  it('deletes a live timed head mark before its own end', () => {
    const { stage, window } = asleep();
    extra.effects = [{ type: 'Fx', mark: 'heart', untilMs: Date.now() + 5_000 }];
    stage.onUserIdle(USER_IDLE_SLEEP_MS + 30_000);
    expect(window.lastFrame()?.fx.map((fx) => fx.mark)).toEqual(['zzz', 'heart']);
    extra.effects = [{ type: 'Fx', mark: 'heart', untilMs: Date.now() - 1 }];
    stage.onUserIdle(USER_IDLE_SLEEP_MS + 31_000);
    expect(extra.effects).toEqual([]);
    expect(window.lastFrame()?.fx).toEqual([{ mark: 'zzz', untilMs: null }]);
  });
});
