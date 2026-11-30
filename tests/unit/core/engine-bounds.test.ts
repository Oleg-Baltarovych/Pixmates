// Engine bounds and content wiring (plan M1-14 review): the transition chain bound (`ENGINE_CHAIN_MAX`, lowered here so
// a chain runs past it) never hands main a deadline at or before `now`, and the cursor context comes from the
// per-character `CURSOR_ANIMS` table (injected here; M1-15 fills the real one).
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CURSOR_ANIMS } from '../../../src/content/cursor.ts';
import { ENGINE_RETRY_MS, SWITCH_LOAD_TIMEOUT_MS } from '../../../src/content/behavior.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import { makeCoreState } from '../../fixtures/core-state.ts';
import { drive, effectsOf, input, TICK } from '../../fixtures/engine.ts';

vi.mock('../../../src/content/behavior.ts', async (original) => ({
  ...(await original<typeof import('../../../src/content/behavior.ts')>()),
  ENGINE_CHAIN_MAX: 1,
}));

vi.mock('../../../src/content/cursor.ts', async (original) => {
  const actual = await original<typeof import('../../../src/content/cursor.ts')>();
  return { ...actual, CURSOR_ANIMS: { 'pixmates.maid': { ...actual.DEFAULT_CURSOR_ANIMS, poked: 'wave' } } };
});

describe('a due chain longer than ENGINE_CHAIN_MAX', () => {
  it('returns a deadline strictly ahead (a short retry), and the next tick finishes the chain', () => {
    // Due at 3 000: an expired load (1), a finished landing (2), then the pick (3) — one more than two bounded runs.
    const start = makeCoreState({
      behavior: { kind: 'land', since: 1_500, until: 2_000 },
      wakeAt: 2_000,
      switching: {
        kind: 'loading',
        id: 'pixmates.goth',
        mood: { mood: 50, affinity: 0, updatedAt: 0 },
        requestedAt: 3_000 - SWITCH_LOAD_TIMEOUT_MS - 1,
      },
    });
    const result = step(start, TICK, 3_000);
    expect(effectsOf(result.effects, 'AbortSwitch')).toHaveLength(1);
    expect(result.state.behavior.kind).toBe('idle');
    expect(result.wakeAt).toBe(3_000 + ENGINE_RETRY_MS);
    const next = step(result.state, TICK, result.wakeAt ?? 0);
    expect(next.state.behavior.kind).not.toBe('idle');
    expect(next.wakeAt ?? 0).toBeGreaterThan(3_000 + ENGINE_RETRY_MS);
  });

  it('a whole run never schedules the past', () => {
    drive(makeCoreState(), [[5_000, input({ kind: 'click' })]], 120_000, (entry) => {
      const { wakeAt } = entry.result;
      if (wakeAt !== null) expect(wakeAt).toBeGreaterThan(entry.now);
    });
  });
});

describe('cursor anims per character', () => {
  it('a poke plays the anim the character’s CURSOR_ANIMS entry names, not the default', () => {
    expect(DEFAULT_CURSOR_ANIMS.poked).not.toBe('wave');
    const result = step(makeCoreState({ wakeAt: null }), input({ kind: 'click' }), 1_500);
    expect(result.state.behavior).toMatchObject({ kind: 'react', reaction: 'poked', anim: 'wave' });
  });
});
