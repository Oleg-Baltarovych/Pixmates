import { describe, expect, it } from 'vitest';
import { perfWalkArg, perfWalkStep } from '../../../src/main/stage/perf-walk.ts';
import { surfaceSpan } from '../../../src/core/travel.ts';
import type { Behavior, CoreState } from '../../../src/core/types.ts';
import { makeCoreState, makeWorld } from '../../fixtures/core-state.ts';

const NOW = 50_000;
const WORLD = makeWorld();
const FLOOR = { kind: 'floor' } as const;
const SPAN = surfaceSpan(FLOOR, WORLD);

const at = (x: number, behavior?: Behavior): CoreState =>
  makeCoreState({
    world: WORLD,
    pos: { surface: FLOOR, x, y: WORLD.workArea.height },
    ...(behavior === undefined ? {} : { behavior }),
  });

describe('perfWalkArg (pnpm perf --walk)', () => {
  it('is on only for the exact --perf-walk switch', () => {
    expect(perfWalkArg(['Pixmates.exe', '--perf-seed=1', '--perf-walk'])).toBe(true);
    expect(perfWalkArg(['Pixmates.exe', '--perf-seed=1'])).toBe(false);
    expect(perfWalkArg(['Pixmates.exe', '--perf-walk=1', '--perf-walker'])).toBe(false);
  });
});

describe('perfWalkStep: keeps the character crossing its surface', () => {
  it('a resting character on the left half turns to walk toward the right end', () => {
    const { state } = perfWalkStep(at(SPAN.left + 10, { kind: 'idle', anim: 'idle_a', since: 0, until: null }), NOW);
    expect(state.behavior).toMatchObject({ kind: 'turn', dir: 'right', then: { kind: 'walk' } });
  });

  it('a resting character on the right half walks toward the left end', () => {
    const behavior: Behavior = { kind: 'activity', id: 'fidget', anim: 'idle_b', since: 0, until: NOW + 3000 };
    const { state } = perfWalkStep(at(SPAN.right - 10, behavior), NOW);
    expect(state.behavior).toMatchObject({ kind: 'turn', dir: 'left', then: { kind: 'walk' } });
  });

  it.each<Behavior>([
    { kind: 'walk', dir: 'right', x0: 100, x1: 900, steps: 125, stepDip: 6.4, since: 0, until: NOW + 1000 },
    { kind: 'turn', dir: 'left', then: { kind: 'front' }, since: 0, until: NOW + 100 },
    { kind: 'menu', since: 0, until: null },
    { kind: 'sleep', since: 0, until: null },
    { kind: 'hidden', since: 0, until: null },
  ])('leaves $kind as it is', (behavior) => {
    const before = at(SPAN.left + 10, behavior);
    const { state, effects } = perfWalkStep(before, NOW);
    expect(state).toBe(before);
    expect(effects).toEqual([]);
  });

  it('waits out a pending switch so its leave walk is not raced', () => {
    const idle: Behavior = { kind: 'idle', anim: 'idle_a', since: 0, until: null };
    const before: CoreState = {
      ...at(SPAN.left + 10, idle),
      switching: { kind: 'loading', id: 'maid', mood: { mood: 50, affinity: 0, updatedAt: 0 }, requestedAt: NOW - 100 },
    };
    const { state, effects } = perfWalkStep(before, NOW);
    expect(state).toBe(before);
    expect(effects).toEqual([]);
  });
});
