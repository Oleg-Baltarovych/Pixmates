// M1-15 wiring: the engine picks from the active character's catalogue (`ACTIVITY_CATALOGUES[character.id]`) and plays
// its cursor anims (`CURSOR_ANIMS[character.id]`); a character without an entry (an imported pack) gets the shared set
// and the default cursor anims — also when its id names an inherited object property (`constructor`, `__proto__`).
import { describe, expect, it } from 'vitest';
import { DEFAULT_CURSOR_ANIMS } from '../../../src/content/cursor.ts';
import { step } from '../../../src/core/behavior/engine.ts';
import { drive, input } from '../../fixtures/engine.ts';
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
  'talk',
  'startle',
  'worried',
];
const HOUR_MS = 3_600_000;
const IMPORTED = ['com.example.pack', 'constructor', '__proto__', 'toString', 'hasOwnProperty'];

const stateOf = (id: string, wakeAt: number | null): CoreState =>
  makeCoreState({ character: { id, anims: ANIMS, idle: 'idle_a' }, wakeAt });

/** Every activity id the engine started over an hour of idle time. */
function startedIn(id: string): Set<string> {
  const run = drive(stateOf(id, 0), [], HOUR_MS);
  return new Set(run.log.flatMap((entry) => entry.result.state.recent.map((r) => r.id)));
}

/** The anim a click on the resting character plays. */
const pokeAnim = (id: string): unknown => {
  const { behavior } = step(stateOf(id, null), input({ kind: 'click' }), 1_500).state;
  return behavior.kind === 'react' ? behavior.anim : behavior.kind;
};

describe('engine activity catalogue', () => {
  it('a built-in character starts its own activities', () => {
    expect(startedIn('pixmates.ronin').has('meditate')).toBe(true);
  });

  it.each(IMPORTED)('a character without a catalogue (%s) gets the shared set, no own activities', (id) => {
    const seen = startedIn(id);
    for (const shared of ['stand', 'fidget', 'stroll', 'think']) expect(seen.has(shared), shared).toBe(true);
    expect(seen.has('meditate')).toBe(false);
  });
});

describe('engine cursor anims', () => {
  it('a built-in character plays its persona poke anim', () => {
    expect(pokeAnim('pixmates.knight')).toBe('startle');
  });

  it.each(IMPORTED)('a character without cursor anims (%s) plays the default poke anim', (id) => {
    expect(pokeAnim(id)).toBe(DEFAULT_CURSOR_ANIMS.poked);
  });
});
