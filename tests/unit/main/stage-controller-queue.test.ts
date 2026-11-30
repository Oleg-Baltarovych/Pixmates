// StageController with the real engine wrapped (plan M1-22 review): the order in which events raised by effects reach
// the core, exact-repeat drops of `drag-end` / `pointer-leave`, and a commit main cannot honour.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as engine from '../../../src/core/behavior/engine.ts';
import type { CoreEvent } from '../../../src/core/types.ts';
import { rig, run, stubPack } from '../../fixtures/stage-controller.ts';

vi.mock('../../../src/core/behavior/engine.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/core/behavior/engine.ts')>();
  return { ...real, step: vi.fn(real.step) };
});

const { step: realStep } = await vi.importActual<typeof import('../../../src/core/behavior/engine.ts')>(
  '../../../src/core/behavior/engine.ts',
);
const step = vi.mocked(engine.step);

/** What the core was stepped with since the last `mockClear` (ticks left out). */
const delivered = (): string[] =>
  step.mock.calls
    .map(([, event]: [unknown, CoreEvent, number]) => event)
    .filter((event) => event.type !== 'tick')
    .map((event) => (event.type === 'input' ? `input:${event.input.kind}` : event.type));

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  step.mockImplementation(realStep);
  step.mockClear();
});

describe('events raised while effects are interpreted', () => {
  it('a re-entrant call queues after the effect that made it, and the refused load and menu-closed follow in order', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const late: { stage?: ReturnType<typeof rig>['stage'] } = {};
    // The menu window cannot open; while asked, the user picks a character main has no pack for.
    const openMenu = vi.fn(() => {
      late.stage?.requestSwitch('pixmates.nobody');
      return false;
    });
    const r = rig({ openMenu, pack: () => undefined });
    late.stage = r.stage;
    r.stage.attach(r.window.win);
    run(0);
    r.send('stage:hit', { overOpaque: true });
    step.mockClear();
    r.send('stage:input', { kind: 'context-menu' });
    expect(delivered()).toEqual(['input:context-menu', 'switch', 'menu-closed', 'character-loaded']);
    expect(r.stage.core?.behavior.kind).not.toBe('menu');
    expect(r.stage.core?.switching).toBeNull();
  });
});

describe('drag-end / pointer-leave: only an exact repeat of the last delivered input is dropped', () => {
  it('a repeated pointer-leave or drag-end with nothing in between reaches the core once', () => {
    const { stage, window, send } = rig();
    stage.attach(window.win);
    run(0);
    step.mockClear();
    send('stage:input', { kind: 'pointer-leave' });
    send('stage:input', { kind: 'pointer-leave' });
    send('stage:input', { kind: 'drag-end', x: 10, y: 20, vx: 0, vy: 0 });
    send('stage:input', { kind: 'drag-end', x: 10, y: 20, vx: 0, vy: 0 });
    send('stage:input', { kind: 'drag-end', x: 11, y: 20, vx: 0, vy: 0 });
    run(200, 100);
    send('stage:input', { kind: 'pointer', x: 5, y: 5 });
    send('stage:input', { kind: 'pointer-leave' });
    expect(delivered()).toEqual([
      'input:pointer-leave',
      'input:drag-end',
      'input:drag-end',
      'input:pointer',
      'input:pointer-leave',
    ]);
  });
});

describe('CommitSwitch main cannot honour', () => {
  it('resets the core to the character on stage, drops the rest of that step and keeps the wake timer', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const persistActive = vi.fn();
    const { stage, window, send } = rig({ persistActive, pack: () => stubPack('pixmates.goth') });
    stage.attach(window.win);
    run(0);
    // A core bug: it commits a character main never reported loaded.
    step.mockImplementationOnce((state, event, now) => {
      const result = realStep(state, event, now);
      return {
        ...result,
        state: { ...result.state, character: { ...result.state.character, id: 'pixmates.ghost' } },
        effects: [
          ...result.effects,
          { type: 'CommitSwitch', id: 'pixmates.ghost' },
          { type: 'PersistActive', id: 'pixmates.ghost' },
        ],
      };
    });
    send('stage:input', { kind: 'click' });
    expect(error).toHaveBeenCalledWith('[switch] pixmates.ghost: committed but never loaded; core reset');
    expect(stage.core?.character.id).toBe('pixmates.maid');
    expect(persistActive).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    run(60_000);
    expect(window.lastFrame()?.key).toBe('pixmates.maid');
    expect(stage.core?.character.id).toBe('pixmates.maid');
  });
});
