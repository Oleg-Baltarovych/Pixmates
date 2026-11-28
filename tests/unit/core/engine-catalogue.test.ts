// M1-15 wiring: the engine picks from the active character's catalogue (`ACTIVITY_CATALOGUES[character.id]`), and a
// character without an entry (an imported pack) gets the shared set.
import { describe, expect, it } from 'vitest';
import { drive } from '../../fixtures/engine.ts';
import { makeCoreState } from '../../fixtures/core-state.ts';
import type { CoreState } from '../../../src/core/types.ts';

const ANIMS = [
  'idle_a',
  'idle_b',
  'walk',
  'turn',
  'sit_edge',
  'sleep',
  'drag',
  'fall',
  'land',
  'think',
  'wave',
  'happy',
];
const HOUR_MS = 3_600_000;

/** Every activity id the engine started over an hour of idle time. */
function startedIn(id: string): Set<string> {
  const state: CoreState = makeCoreState({ character: { id, anims: ANIMS, idle: 'idle_a' }, wakeAt: 0 });
  const run = drive(state, [], HOUR_MS);
  return new Set(run.log.flatMap((entry) => entry.result.state.recent.map((r) => r.id)));
}

describe('engine activity catalogue', () => {
  it('a built-in character starts its own activities', () => {
    expect(startedIn('pixmates.ronin').has('meditate')).toBe(true);
  });

  it('a character without a catalogue (an imported pack) only gets the shared set', () => {
    const seen = startedIn('com.example.pack');
    expect(seen.size).toBeGreaterThan(2);
    expect(seen.has('meditate')).toBe(false);
  });
});
