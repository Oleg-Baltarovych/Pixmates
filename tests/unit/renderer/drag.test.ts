import { describe, expect, it } from 'vitest';
import { CLICK_SLOP_DIP, DRAG_STALL_MS } from '../../../src/content/stage.ts';
import { stepDrag, type DragEffect, type DragEvent, type DragState } from '../../../src/renderer/stage/drag.ts';

/** The actor under the press: the stage passes its own `Actor`; any value works for the lifecycle. */
const ACTOR = 'maid';
const PIVOT = { x: 500, y: 900 };

/**
 * Drives the lifecycle like the stage does, with a fake stall timer: `arm-stall` (re)starts it for
 * `DRAG_STALL_MS`, `clear-stall` stops it; `advance(ms)` fires it once it is due. Collects every effect.
 */
function harness() {
  let state: DragState<string> | undefined;
  let now = 0;
  let stallDue: number | undefined;
  let stallFired = 0;
  const effects: DragEffect<string>[] = [];
  const run = (event: DragEvent<string>): void => {
    const step = stepDrag(state, event);
    state = step.state;
    for (const effect of step.effects) {
      effects.push(effect);
      if (effect.kind === 'arm-stall') stallDue = now + DRAG_STALL_MS;
      if (effect.kind === 'clear-stall') stallDue = undefined;
    }
  };
  return {
    effects,
    get state() {
      return state;
    },
    get stallArmed() {
      return stallDue !== undefined;
    },
    get stallFired() {
      return stallFired;
    },
    at: (t: number) => {
      now = t;
    },
    advance(ms: number) {
      now += ms;
      if (stallDue !== undefined && now >= stallDue) {
        stallDue = undefined;
        stallFired++;
        run({ type: 'stall' });
      }
    },
    down(x: number, y: number, pointerId = 1, button = 0) {
      run({ type: 'down', pointerId, button, x, y, t: now, actor: ACTOR, pivot: PIVOT });
    },
    move(x: number, y: number, pointerId = 1) {
      run({ type: 'move', pointerId, x, y, t: now });
    },
    up(x: number, y: number, pointerId = 1) {
      run({ type: 'up', pointerId, x, y, t: now });
    },
    run,
  };
}

const ends = (effects: readonly DragEffect<string>[]) => effects.filter((e) => e.kind === 'drag-end');
const kinds = (effects: readonly DragEffect<string>[]) => effects.map((e) => e.kind);

/** A press on the character at (500, 880) that travels 100 DIP right in 10 moves, 8 ms apart. */
function dragged() {
  const h = harness();
  h.at(1_000);
  h.down(500, 880);
  for (let i = 1; i <= 10; i++) {
    h.at(1_000 + i * 8);
    h.move(500 + i * 10, 880);
  }
  return h;
}

describe('drag lifecycle (M1-28 review: one drag-end per drag on every path)', () => {
  it('a drag sends drag-start once it passes the slop, follows 1:1 and drops at the pivot with the fling', () => {
    const h = dragged();
    expect(kinds(h.effects).filter((k) => k === 'drag-start')).toHaveLength(1);
    const follows = h.effects.filter((e) => e.kind === 'follow');
    // The pointer owns the foot pivot: the press offset (0, −20) is kept.
    expect(follows.at(-1)).toMatchObject({ actor: ACTOR, pivot: { x: 600, y: 900 } });
    h.at(1_088);
    h.up(610, 880);
    const [end] = ends(h.effects);
    expect(ends(h.effects)).toHaveLength(1);
    expect(end).toMatchObject({ x: 610, y: 900 });
    expect(end?.kind === 'drag-end' && end.vx).toBeGreaterThan(1_000); // 10 DIP / 8 ms = 1 250 DIP/s
    expect(kinds(h.effects)).not.toContain('click');
    expect(h.state).toBeUndefined();
  });

  it('pointerup then lostpointercapture (and a second up) end it once', () => {
    const h = dragged();
    h.up(600, 880);
    h.run({ type: 'cancel', pointerId: 1 });
    h.up(600, 880);
    h.run({ type: 'blur' });
    expect(ends(h.effects)).toHaveLength(1);
    expect(kinds(h.effects).filter((k) => k === 'end')).toHaveLength(1);
  });

  it.each<[string, DragEvent<string>]>([
    ['pointercancel / lostpointercapture', { type: 'cancel', pointerId: 1 }],
    ['window blur', { type: 'blur' }],
    ['stall', { type: 'stall' }],
    ['teardown', { type: 'teardown' }],
  ])('a forced end (%s) drops at the last pivot with zero fling, once', (_, event) => {
    const h = dragged();
    h.run(event);
    h.run(event);
    h.run({ type: 'cancel', pointerId: 1 });
    expect(ends(h.effects)).toEqual([{ kind: 'drag-end', x: 600, y: 900, vx: 0, vy: 0 }]);
    expect(h.state).toBeUndefined();
  });

  it('a press released inside the slop is a click, never a drag', () => {
    const h = harness();
    h.down(500, 880);
    h.move(500 + CLICK_SLOP_DIP - 1, 880);
    h.up(500 + CLICK_SLOP_DIP - 1, 880);
    expect(kinds(h.effects)).toContain('click');
    expect(kinds(h.effects)).not.toContain('drag-start');
    expect(ends(h.effects)).toHaveLength(0);
  });

  it.each<[string, DragEvent<string>]>([
    ['cancel', { type: 'cancel', pointerId: 1 }],
    ['blur', { type: 'blur' }],
    ['stall', { type: 'stall' }],
    ['teardown', { type: 'teardown' }],
  ])('a press that never moved ends on a forced end (%s) with no drag-end and no click', (_, event) => {
    const h = harness();
    h.down(500, 880);
    h.run(event);
    expect(kinds(h.effects)).not.toContain('drag-end');
    expect(kinds(h.effects)).not.toContain('click');
    expect(h.state).toBeUndefined();
  });

  it('the stall timer is re-armed by moves, fires once and is cleared on finish', () => {
    const h = dragged();
    expect(h.stallArmed).toBe(true);
    h.advance(DRAG_STALL_MS - 1);
    h.move(620, 880); // re-arms
    h.advance(DRAG_STALL_MS - 1);
    expect(h.stallFired).toBe(0);
    h.advance(1);
    expect(h.stallFired).toBe(1);
    expect(ends(h.effects)).toHaveLength(1);
    expect(h.stallArmed).toBe(false);
    h.advance(10 * DRAG_STALL_MS);
    expect(h.stallFired).toBe(1);
  });

  it('a release clears the stall timer', () => {
    const h = dragged();
    h.up(600, 880);
    expect(h.stallArmed).toBe(false);
    h.advance(10 * DRAG_STALL_MS);
    expect(h.stallFired).toBe(0);
    expect(ends(h.effects)).toHaveLength(1);
  });

  it('a second pointer during a drag is ignored (its down, moves, up and cancel)', () => {
    const h = dragged();
    const before = h.effects.length;
    h.down(100, 100, 2);
    h.move(300, 300, 2);
    h.up(300, 300, 2);
    h.run({ type: 'cancel', pointerId: 2 });
    expect(h.effects.slice(before).filter((e) => e.kind !== 'arm-stall')).toEqual([]);
    expect(h.state).toMatchObject({ pointerId: 1 });
    h.up(600, 880);
    expect(ends(h.effects)).toHaveLength(1);
  });

  it('only a primary-button press on a character starts anything', () => {
    const h = harness();
    h.down(500, 880, 1, 2);
    h.run({ type: 'down', pointerId: 1, button: 0, x: 0, y: 0, t: 0, actor: undefined, pivot: PIVOT });
    expect(h.state).toBeUndefined();
    expect(h.effects).toEqual([]);
  });

  it('events with no drag do nothing', () => {
    const h = harness();
    for (const event of [
      { type: 'move', pointerId: 1, x: 1, y: 1, t: 0 },
      { type: 'up', pointerId: 1, x: 1, y: 1, t: 0 },
      { type: 'cancel', pointerId: 1 },
      { type: 'blur' },
      { type: 'stall' },
      { type: 'teardown' },
    ] as const)
      h.run(event);
    expect(h.effects).toEqual([]);
  });

  it('teardown mid-drag clears the stall and sends the drop, with no cursor or capture work after it', () => {
    const h = dragged();
    const before = h.effects.length;
    h.run({ type: 'teardown' });
    expect(kinds(h.effects.slice(before))).toEqual(['clear-stall', 'drag-end']);
  });
});
