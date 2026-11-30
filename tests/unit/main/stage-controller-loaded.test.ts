// M1-26 security review: `stage:loaded` counts once per pending target. Repeated reports must not each run a core step
// (the core ignores `character-loaded` outside `loading`, but every dispatch still steps the engine), and a later
// `ok: false` must not undo an accepted `ok: true`. The engine's `step` is wrapped to count core dispatches.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreEvent } from '../../../src/core/types.ts';
import { rig, run, stubPack } from '../../fixtures/stage-controller.ts';

const engine = vi.hoisted(() => ({ events: [] as CoreEvent[] }));

vi.mock('../../../src/core/behavior/engine.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/core/behavior/engine.ts')>();
  return {
    ...actual,
    step: (...args: Parameters<typeof actual.step>) => {
      engine.events.push(args[1]);
      return actual.step(...args);
    },
  };
});

beforeEach(() => {
  vi.useFakeTimers({ now: 1_750_000_000_000 });
  engine.events.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const goth = stubPack('pixmates.goth');
const loadedSteps = (): CoreEvent[] => engine.events.filter((e) => e.type === 'character-loaded');

describe('stage:loaded is accepted once per pending target', () => {
  it('a burst of ok reports for the pending target runs one core step', () => {
    const { stage, window, send } = rig({ pack: (id) => (id === goth.id ? goth : undefined) });
    stage.attach(window.win);
    run(0);
    stage.requestSwitch(goth.id);
    for (let i = 0; i < 20; i += 1) send('stage:loaded', { key: goth.id, ok: true });
    expect(loadedSteps()).toEqual([
      { type: 'character-loaded', id: goth.id, ok: true, anims: Object.keys(goth.manifest.animations) },
    ]);
  });

  it('ok: false after an accepted ok: true is ignored: the switch still commits', () => {
    const { stage, window, send } = rig({ pack: (id) => (id === goth.id ? goth : undefined) });
    stage.attach(window.win);
    run(0);
    stage.requestSwitch(goth.id);
    send('stage:loaded', { key: goth.id, ok: true });
    send('stage:loaded', { key: goth.id, ok: false });
    expect(loadedSteps()).toHaveLength(1);
    expect(
      window
        .characters()
        .at(-1)
        ?.entries.map((e) => [e.key, e.slot]),
    ).toEqual([
      ['pixmates.maid', 'active'],
      [goth.id, 'incoming'],
    ]);
    run(10_000, 100);
    expect(stage.core?.character.id).toBe(goth.id);
  });

  // M1-30 review: the stage re-sends its result on every push of its target (a coalesced abort + re-request looks
  // unchanged to it), so repeats after acceptance must stay free, and a report after a re-request must count again.
  it('repeats after acceptance run no core step; a report after a re-request of the same target is accepted', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const witch = stubPack('pixmates.witch');
    const packs = new Map([goth, witch].map((p) => [p.id, p]));
    const { stage, window, send } = rig({ pack: (id) => packs.get(id) });
    stage.attach(window.win);
    run(0);
    send('stage:input', { kind: 'drag-start' }); // held: the loaded target waits as ready (no commit yet)
    stage.requestSwitch(goth.id);
    for (let i = 0; i < 5; i += 1) send('stage:loaded', { key: goth.id, ok: true });
    expect(loadedSteps()).toHaveLength(1);
    stage.requestSwitch(witch.id); // supersedes goth
    stage.requestSwitch(goth.id); // and back: main resets `#ready`, the stage may see one unchanged payload
    for (let i = 0; i < 5; i += 1) send('stage:loaded', { key: goth.id, ok: true });
    expect(loadedSteps().map((e) => (e.type === 'character-loaded' ? e.id : ''))).toEqual([goth.id, goth.id]);
    send('stage:input', { kind: 'drag-end', x: 100, y: 100, vx: 0, vy: 0 });
    run(10_000, 100);
    expect(stage.core?.character.id).toBe(goth.id);
  });

  it('a new request for the same target after an abort is accepted again', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { stage, window, send } = rig({ pack: (id) => (id === goth.id ? goth : undefined) });
    stage.attach(window.win);
    run(0);
    stage.requestSwitch(goth.id);
    send('stage:loaded', { key: goth.id, ok: false });
    stage.requestSwitch(goth.id);
    send('stage:loaded', { key: goth.id, ok: true });
    expect(loadedSteps().map((e) => e.type === 'character-loaded' && e.ok)).toEqual([false, true]);
    run(10_000, 100);
    expect(stage.core?.character.id).toBe(goth.id);
  });
});
