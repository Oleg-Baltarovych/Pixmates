// StageController `runCore` (plan M1-33): a dev scenario hands the controller a pure core transition; its effects are
// interpreted like an event's, the stage gets the snapshot and the wake timer follows the new state's deadline.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { startTravel, turnMs } from '../../../src/core/travel.ts';
import { PERF_WALK_CHECK_MS, perfWalkStep } from '../../../src/main/stage/perf-walk.ts';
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

describe('pnpm perf --walk: runCore(perfWalkStep) every PERF_WALK_CHECK_MS', () => {
  it('keeps the character walking: most checks over a minute find it in a walk, both ways', () => {
    const { stage, window } = rig();
    stage.attach(window.win);
    run(0);
    const kinds: string[] = [];
    const dirs = new Set<string>();
    for (let t = 0; t < 60_000; t += PERF_WALK_CHECK_MS) {
      stage.runCore(perfWalkStep);
      run(PERF_WALK_CHECK_MS, 10);
      kinds.push(stage.core?.behavior.kind ?? 'none');
      const frame = window.lastFrame();
      if (frame?.anim === 'walk') dirs.add(frame.facing);
    }
    const walking = kinds.filter((k) => k === 'walk').length / kinds.length;
    expect(walking).toBeGreaterThan(0.8);
    expect([...dirs].sort()).toEqual(['left', 'right']);
  });
});

describe('StageController Notice effect (M4-17)', () => {
  it('hands the core’s Notice to the notice sink (MCP say → quote, notify → its level)', () => {
    const notices: unknown[] = [];
    const { stage, window } = rig({ notice: (notice) => notices.push(notice) });
    stage.attach(window.win);
    run(0);
    stage.devEvent({ source: 'mcp', kind: 'say' });
    run(10);
    stage.devEvent({ source: 'mcp', kind: 'notify', level: 'warn' });
    expect(notices).toEqual([{ kind: 'quote' }, { kind: 'notify', level: 'warn' }]);
  });

  it('nothing while the character is hidden (the core drops it)', () => {
    const notices: unknown[] = [];
    const { stage, window } = rig({ notice: (notice) => notices.push(notice) });
    stage.attach(window.win);
    run(0);
    stage.setShown(false);
    run(10);
    stage.devEvent({ source: 'mcp', kind: 'say' });
    expect(notices).toEqual([]);
  });
});

describe('StageController.firstRun (M-DIST MD-07)', () => {
  it('the core tells the welcome once, after the character settles, with the wave; `welcomed` persisted once', () => {
    const notices: unknown[] = [];
    let persisted = 0;
    const { stage, window } = rig({ notice: (notice) => notices.push(notice), persistWelcomed: () => persisted++ });
    stage.attach(window.win);
    run(0);
    stage.firstRun();
    const anims = new Set<string>();
    for (let t = 0; t < 30_000; t += 100) {
      run(100, 100);
      const anim = window.lastFrame()?.anim;
      if (anim !== undefined) anims.add(anim);
    }
    expect(notices).toEqual([{ kind: 'welcome' }]);
    expect(anims.has('wave')).toBe(true);
    expect(persisted).toBe(1);
  });

  it('an open chat drops it: no notice, and `welcomed` is persisted once, from the effect', () => {
    const notices: unknown[] = [];
    let persisted = 0;
    const { stage, window } = rig({ notice: (notice) => notices.push(notice), persistWelcomed: () => persisted++ });
    stage.attach(window.win);
    run(0);
    stage.firstRun();
    stage.chatEvent({ type: 'chat', op: 'open', side: 'right' });
    expect(persisted).toBe(1);
    stage.chatEvent({ type: 'chat', op: 'close' });
    run(30_000);
    expect(notices).toEqual([]);
    expect(persisted).toBe(1);
  });
});
