// StageController `runCore` (plan M1-33): a dev scenario hands the controller a pure core transition; its effects are
// interpreted like an event's, the stage gets the snapshot and the wake timer follows the new state's deadline.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { startTravel, turnMs } from '../../../src/core/travel.ts';
import { rig, run } from '../../fixtures/stage-controller.ts';

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('StageController.runCore', () => {
  it('shows the transition and wakes the core at its deadline, so the travel goes on by itself', () => {
    const { stage, window } = rig();
    stage.attach(window.win);
    run(0);
    const from = stage.core?.pos.x ?? 0;
    stage.runCore((state, now) => startTravel(state, from - 400, now));
    expect(window.lastFrame()).toMatchObject({ anim: 'turn', facing: 'left', playback: 'fwd' });
    expect(stage.core?.behavior.kind).toBe('turn');
    run(Math.ceil(turnMs) + 10, 10);
    expect(stage.core?.behavior.kind).toBe('walk');
    expect(window.lastFrame()).toMatchObject({ anim: 'walk', motion: { kind: 'walk', dir: 'left' } });
  });

  it('does nothing after dispose', () => {
    const { stage, window } = rig();
    stage.attach(window.win);
    run(0);
    const before = stage.core;
    stage.dispose();
    stage.runCore((state, now) => startTravel(state, 0, now));
    expect(stage.core).toBe(before);
  });
});
