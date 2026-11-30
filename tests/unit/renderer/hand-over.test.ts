// M1-30 review items 5–6: at commit the newcomer replaces every actor on stage. A drag in progress commits the switch
// at once (SPEC §4.4), so the hand moves to the newcomer: it takes the held actor's pivot and pose and is shown at once
// (no invisible, unhittable gap until main's frame-state for the new key arrives).
import { describe, expect, it } from 'vitest';
import type { DragState } from '../../../src/renderer/stage/drag.ts';
import { handOver, type Holdable } from '../../../src/renderer/stage/hand-over.ts';

interface FakeActor extends Holdable<string> {
  readonly name: string;
}

const actor = (name: string, over: Partial<Holdable<string>> = {}): FakeActor => ({
  name,
  pivot: { x: 0, y: 0 },
  held: false,
  pose: undefined,
  marks: [],
  ...over,
});

const isCover = (mark: string): boolean => mark === 'poof';
const live = (mark: string, start: number) => ({ mark, untilMs: 5_000, start, end: start + 417 });

const dragOf = (held: FakeActor, moved = true): DragState<FakeActor> => ({
  actor: held,
  pointerId: 1,
  dx: 3,
  dy: -40,
  startX: 100,
  startY: 200,
  moved,
  pivot: held.pivot,
  track: [{ x: 300, y: 400, t: 16 }],
});

describe('handOver', () => {
  it('replaces every other actor; without a drag the newcomer keeps its own state and waits for its frame-state', () => {
    const maid = actor('maid', { pivot: { x: 50, y: 60 }, pose: 'idle_a' });
    const witch = actor('witch');
    const result = handOver([maid], witch, undefined, isCover);
    expect(result.replaced).toEqual([maid]);
    expect(result.drag).toBeUndefined();
    expect(result.carry).toBeUndefined();
  });

  it('moves a drag in progress to the newcomer with the held pivot and pose, to be shown at once', () => {
    const maid = actor('maid', { pivot: { x: 300, y: 440 }, held: true, pose: 'drag' });
    const witch = actor('witch');
    const drag = dragOf(maid);
    const result = handOver([maid], witch, drag, isCover);
    expect(result.replaced).toEqual([maid]);
    expect(result.carry).toEqual({ pivot: { x: 300, y: 440 }, held: true, pose: 'drag' });
    expect(result.drag).toEqual({ ...drag, actor: witch }); // the gesture itself (offset, fling trail) carries on
  });

  it('a press that has not moved yet is handed over too (the next move drags the newcomer)', () => {
    const maid = actor('maid', { pivot: { x: 10, y: 20 }, pose: 'idle_a' });
    const witch = actor('witch');
    const result = handOver([maid], witch, dragOf(maid, false), isCover);
    expect(result.drag?.actor).toBe(witch);
    expect(result.carry).toEqual({ pivot: { x: 10, y: 20 }, held: false, pose: 'idle_a' });
  });

  it('a drag already on the newcomer, or on nothing being replaced, is left as it is', () => {
    const witch = actor('witch', { held: true });
    const drag = dragOf(witch);
    const same = handOver([actor('maid'), witch], witch, drag, isCover);
    expect(same.replaced.map((a) => a.name)).toEqual(['maid']);
    expect(same.drag).toBe(drag);
    expect(same.carry).toBeUndefined();
  });

  it('carries the live covers of the replaced actor to the newcomer on every commit, drag or not (D-33)', () => {
    const cloud = live('poof', 1_000);
    const maid = actor('maid', { marks: [live('heart', 900), cloud] });
    const witch = actor('witch');
    // Only the cover: the head marks belonged to the old character's pose.
    expect(handOver([maid], witch, undefined, isCover).covers).toEqual([cloud]);
    expect(handOver([maid], witch, dragOf(maid), isCover).covers).toEqual([cloud]);
    expect(handOver([actor('maid')], witch, undefined, isCover).covers).toEqual([]);
    // The newcomer's own marks are not "carried" (nothing replaced it).
    expect(handOver([witch], witch, undefined, isCover).covers).toEqual([]);
  });
});
