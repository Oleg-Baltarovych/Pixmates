// The recency penalty table is content; this file swaps in a table whose first entry is 0 (a hard no-repeat), which
// the shipped numbers do not use, to check that a zero weight removes the candidate instead of merely lowering it.
import { describe, expect, it, vi } from 'vitest';
import { pickActivity } from '../../../src/core/activities.ts';
import { seedRng } from '../../../src/core/rng.ts';
import type { ActivityDef, ActivityId } from '../../../src/core/types.ts';
import { makeCharacter, makeCoreState } from '../../fixtures/core-state.ts';

vi.mock('../../../src/content/activities.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/content/activities.ts')>();
  return { ...original, ACTIVITY_PICK: { ...original.ACTIVITY_PICK, recentPenalty: [0, 0.5, 0.75] } };
});

// Ad-hoc ids exercise the picker apart from the shipped set; the picker treats ids as opaque keys.
const id = (name: string): ActivityId => name as ActivityId;

const play = (name: string): ActivityDef => ({
  id: id(name),
  does: { kind: 'play', anim: 'idle_b', durationMs: { min: 1_000, max: 2_000 } },
  weight: 1,
  where: ['floor'],
  cooldownMs: 0,
});

describe('recency penalty of 0', () => {
  const catalogue = [play('a'), play('b')];
  const state = makeCoreState({
    character: { ...makeCharacter(['idle_a', 'idle_b']), idle: 'idle_a' },
    recent: [{ id: id('a'), at: 0 }],
  });

  it('the last activity is never picked again while another one may start', () => {
    for (let seed = 1; seed <= 300; seed++) {
      expect(pickActivity({ ...state, rng: seedRng(seed) }, 1_000, { band: 'mid', catalogue }).pick?.id).toBe('b');
    }
  });

  it('as the only candidate it leaves no pick (and the rng untouched)', () => {
    const only = { band: 'mid', catalogue: [play('a')] } as const;
    expect(pickActivity(state, 1_000, only)).toEqual({ pick: null, rng: state.rng });
  });
});
