// M1-29: the FX layer's pure helpers. Anchor placement (M1-16 contract: `fx[i]` = frame px from the frame's top-left in
// the authored facing; mirrored → `mirrorFxX`, y kept; no `fx` → top-centre of the frame's opaque bbox, once per
// frame), FX lifetime (timed `untilMs`; null = as long as main keeps listing it, i.e. until the next `Show` or hide),
// and the marks' own frame clock (a Zzz at its own fps, never the body's 2 fps sleep steps).
import { describe, expect, it } from 'vitest';
import {
  coverOffsetOf,
  coverTopLeft,
  frameAnchors,
  isCoverMark,
  markOffsetOf,
  markTopLeft,
  opaqueTopCentre,
  planMarks,
  receiveMarks,
  shownAnchor,
  type LiveMark,
} from '../../../src/renderer/stage/fx.ts';
import type { AlphaMask } from '../../../src/renderer/stage/hit-test.ts';
import { FX_COVER_OFFSET_ART, FX_MARK_OFFSET_ART } from '../../../src/content/stage.ts';

/** An atlas mask `width` × `height` with opaque px at the given (x, y). */
function mask(width: number, height: number, opaque: readonly (readonly [number, number])[]): AlphaMask {
  const alpha = new Uint8Array(width * height);
  for (const [x, y] of opaque) alpha[y * width + x] = 255;
  return { width, height, alpha };
}

describe('opaqueTopCentre (packs without fx)', () => {
  it('is the top-centre of the opaque bbox of that frame only: x = ⌊(left + right) / 2⌋, y = top row', () => {
    // Two 8 × 6 frames side by side; frame 1 holds px at columns 2..5 (frame px), top row 1.
    const m = mask(16, 6, [
      [1, 0], // frame 0 art: must not count for frame 1
      [10, 1],
      [13, 3],
      [11, 5],
    ]);
    expect(opaqueTopCentre(m, { x: 8, y: 0, w: 8, h: 6 })).toEqual({ x: 3, y: 1 }); // ⌊(2 + 5) / 2⌋ = 3
    expect(opaqueTopCentre(m, { x: 0, y: 0, w: 8, h: 6 })).toEqual({ x: 1, y: 0 });
  });

  it('ignores faint px below the hit-test alpha', () => {
    const m = mask(8, 4, [[6, 3]]);
    m.alpha[0] = 20; // (0, 0) faint
    expect(opaqueTopCentre(m, { x: 0, y: 0, w: 8, h: 4 })).toEqual({ x: 6, y: 3 });
  });

  it('an empty frame falls back to the frame top-centre (never undefined)', () => {
    expect(opaqueTopCentre(mask(8, 4, []), { x: 0, y: 0, w: 8, h: 4 })).toEqual({ x: 3, y: 0 });
  });
});

describe('frameAnchors', () => {
  const m = mask(16, 4, [
    [2, 1],
    [5, 2],
    [12, 0],
  ]);
  it('keeps the authored per-frame anchors when the pack has them', () => {
    const authored = [
      { x: 1, y: 1 },
      { x: 2, y: 2 },
    ];
    const anchors = frameAnchors({ frames: 2, origin: { x: 0, y: 0 }, fx: authored }, { w: 8, h: 4 }, m);
    expect(anchors).toEqual(authored);
  });

  it('computes one bbox anchor per frame from the atlas mask when `fx` is absent (imports)', () => {
    const anchors = frameAnchors({ frames: 2, origin: { x: 0, y: 0 } }, { w: 8, h: 4 }, m);
    expect(anchors).toEqual([
      { x: 3, y: 1 }, // ⌊(2 + 5) / 2⌋
      { x: 4, y: 0 }, // column 12 − 8
    ]);
  });
});

describe('shownAnchor', () => {
  const anchors = [
    { x: 33, y: 13 },
    { x: 30, y: 10 },
  ];
  it('authored facing: the frame px as is', () => {
    expect(shownAnchor(anchors, 1, 48, false)).toEqual({ x: 30, y: 10 });
  });
  it('mirrored frame: x = w − 1 − x from the mirrored frame top-left, y kept', () => {
    expect(shownAnchor(anchors, 0, 48, true)).toEqual({ x: 14, y: 13 });
  });
  it('an index past the list keeps the last anchor (never undefined)', () => {
    expect(shownAnchor(anchors, 5, 48, false)).toEqual({ x: 30, y: 10 });
  });
  it('a pack without fx: the bbox anchor of the shown frame, mirrored like an authored one', () => {
    // Two 8 × 4 frames side by side; frame 1's opaque bbox spans x 1..4, top row 2 → anchor (2, 2).
    const atlas = mask(16, 4, [
      [3, 0],
      [9, 2],
      [12, 3],
    ]);
    const fallback = frameAnchors({ frames: 2, origin: { x: 0, y: 0 } }, { w: 8, h: 4 }, atlas);
    expect(shownAnchor(fallback, 1, 8, false)).toEqual({ x: 2, y: 2 });
    expect(shownAnchor(fallback, 1, 8, true)).toEqual({ x: 8 - 1 - 2, y: 2 });
  });
});

describe('markOffsetOf', () => {
  it('is the content offset of a known mark', () => {
    expect(markOffsetOf('heart')).toEqual(FX_MARK_OFFSET_ART.heart);
    expect(markOffsetOf('zzz')).toEqual(FX_MARK_OFFSET_ART.zzz);
  });
  it('a name the table lacks (atlas names are data) → undefined, inherited keys included', () => {
    expect(markOffsetOf('vein')).toBeUndefined();
    expect(markOffsetOf('toString')).toBeUndefined();
    expect(markOffsetOf('__proto__')).toBeUndefined();
  });
});

describe('covers (D-33)', () => {
  it('knows the covers by own keys only; marks are not covers', () => {
    expect(isCoverMark('poof')).toBe(true);
    expect(coverOffsetOf('poof')).toEqual(FX_COVER_OFFSET_ART.poof);
    for (const name of ['smoke', 'zzz', 'toString', '__proto__']) {
      expect(isCoverMark(name), name).toBe(false);
      expect(coverOffsetOf(name), name).toBeUndefined();
    }
  });

  it("puts the cover frame's centre px (⌊w/2⌋, ⌊h/2⌋) on the foot pivot + offset, in art px of the character", () => {
    const at = coverTopLeft({
      pivot: { x: 400, y: 1_000 },
      offset: { x: 0, y: -28 },
      w: 48,
      h: 56,
      pixelDip: 4,
      dpr: 1,
    });
    expect(at).toEqual({ x: 400 - 24 * 4, y: 1_000 + (-28 - 28) * 4 });
    const odd = coverTopLeft({
      pivot: { x: 400, y: 1_000 },
      offset: { x: 3, y: -20 },
      w: 41,
      h: 39,
      pixelDip: 4,
      dpr: 1,
    });
    expect(odd).toEqual({ x: 400 + (3 - 20) * 4, y: 1_000 + (-20 - 19) * 4 });
  });

  it('lands on whole device px at 125 %', () => {
    const at = coverTopLeft({
      pivot: { x: 333.3, y: 801.7 },
      offset: { x: 0, y: -28 },
      w: 48,
      h: 56,
      pixelDip: 3.2,
      dpr: 1.25,
    });
    // Snapped like the body sprite (`snapDip`): the nearest whole device px.
    expect(at.x).toBe(Math.round((333.3 - 24 * 3.2) * 1.25) / 1.25);
    expect(at.y).toBe(Math.round((801.7 - 56 * 3.2) * 1.25) / 1.25);
  });
});

describe('markTopLeft', () => {
  const base = { frameX: 100, frameY: 200, markW: 16, markH: 16, pixelDip: 4, dpr: 1 } as const;
  it("puts the mark frame's centre px (8, 8) on anchor + offset, in art px of the character's scale", () => {
    const at = markTopLeft({ ...base, anchor: { x: 33, y: 13 }, offset: { x: 2, y: -3 }, mirrored: false });
    expect(at).toEqual({ x: 100 + (33 + 2 - 8) * 4, y: 200 + (13 - 3 - 8) * 4 });
  });
  it('mirrors the side offset with the frame (the mark texture itself is never flipped)', () => {
    const at = markTopLeft({ ...base, anchor: { x: 14, y: 13 }, offset: { x: 2, y: -3 }, mirrored: true });
    expect(at.x).toBe(100 + (14 - 2 - 8) * 4);
  });
  it('lands on whole device px at 125 %', () => {
    const at = markTopLeft({
      ...base,
      frameX: 80,
      pixelDip: 3.2,
      dpr: 1.25,
      anchor: { x: 33, y: 13 },
      offset: { x: 0, y: 0 },
      mirrored: false,
    });
    expect(Number.isInteger(at.x * 1.25)).toBe(true);
    expect(Number.isInteger(at.y * 1.25)).toBe(true);
  });
});

describe('receiveMarks (lifetime)', () => {
  // Wall 10 000 ↔ stage 500 at receipt.
  const WALL = 10_000;
  const MONO = 500;
  it('converts a timed untilMs to the stage clock and starts the mark at receipt', () => {
    expect(receiveMarks([], [{ mark: 'heart', untilMs: 12_000 }], WALL, MONO)).toEqual([
      { mark: 'heart', untilMs: 12_000, start: 500, end: 2_500 },
    ]);
  });

  it('null untilMs = no end of its own', () => {
    const [zzz] = receiveMarks([], [{ mark: 'zzz', untilMs: null }], WALL, MONO);
    expect(zzz?.end).toBeNull();
  });

  it('a mark the new frame-state no longer lists ends (main dropped the Zzz at the next Show or on hide)', () => {
    const prev = receiveMarks([], [{ mark: 'zzz', untilMs: null }], WALL, MONO);
    expect(receiveMarks(prev, [], WALL + 100, MONO + 100)).toEqual([]);
  });

  it('the same mark re-listed unchanged keeps its clock (a re-shown sleeper: the Zzz does not jump back)', () => {
    const prev = receiveMarks([], [{ mark: 'zzz', untilMs: null }], WALL, MONO);
    const next = receiveMarks(prev, [{ mark: 'zzz', untilMs: null }], WALL + 700, MONO + 700);
    expect(next).toEqual(prev);
  });

  it('a re-emitted mark with a new end restarts', () => {
    const prev = receiveMarks([], [{ mark: 'sweat', untilMs: 11_000 }], WALL, MONO);
    const [sweat] = receiveMarks(prev, [{ mark: 'sweat', untilMs: 13_000 }], WALL + 500, MONO + 500);
    expect(sweat).toEqual({ mark: 'sweat', untilMs: 13_000, start: 1_000, end: 3_500 });
  });
});

describe('planMarks (own clock, expiry, wake)', () => {
  const STRIPS = {
    zzz: { frames: 4, fps: 3, loop: true, origin: { x: 0, y: 80 } },
    exclaim: { frames: 3, fps: 8, loop: false, origin: { x: 0, y: 128 } },
    smoke: { frames: 4, fps: 10, loop: false, origin: { x: 0, y: 144 } },
  };
  const live = (mark: string, start: number, end: number | null): LiveMark => ({
    mark,
    untilMs: end,
    start,
    end,
  });

  it('a Zzz plays its own fps from its own start (not the 2 fps body): frame 1 at 1/3 s', () => {
    const plan = planMarks([live('zzz', 1_000, null)], STRIPS, 1_000 + 340, 12);
    expect(plan.shown).toEqual([{ mark: 'zzz', index: 1 }]);
    expect(plan.wakeInMs).toBeCloseTo((1_000 / 3) * 2 - 340, 5);
  });

  it('a looping null mark never asks to end: it loops until the frame-state drops it', () => {
    const plan = planMarks([live('zzz', 0, null)], STRIPS, 3_600_000, 12);
    expect(plan.shown).toHaveLength(1);
    expect(plan.wakeInMs).not.toBeNull();
  });

  it('a timed mark is gone at its end and wakes the stage for it', () => {
    const marks = [live('exclaim', 0, 1_000)];
    // A one-shot holds its last frame until its end: the only wake left is the end.
    const held = planMarks(marks, STRIPS, 600, 12);
    expect(held.shown).toEqual([{ mark: 'exclaim', index: 2 }]);
    expect(held.wakeInMs).toBe(400);
    expect(planMarks(marks, STRIPS, 1_000, 12)).toEqual({ shown: [], wakeInMs: null });
  });

  it('two marks: each on its own clock, the wake is the sooner change; one ending leaves the other', () => {
    // zzz from 0 (next frame at 333 ms), exclaim from 200 until 300 (frame 1 at 325 ms, but its end comes first).
    const marks = [live('zzz', 0, null), live('exclaim', 200, 300)];
    const both = planMarks(marks, STRIPS, 250, 12);
    expect(both.shown).toEqual([
      { mark: 'zzz', index: 0 },
      { mark: 'exclaim', index: 0 },
    ]);
    expect(both.wakeInMs).toBe(50);
    const after = planMarks(marks, STRIPS, 300, 12);
    expect(after.shown).toEqual([{ mark: 'zzz', index: 0 }]);
    expect(after.wakeInMs).toBeCloseTo(1_000 / 3 - 300, 5);
  });

  it('a one-shot with no end of its own holds its last frame and asks for no wake', () => {
    const plan = planMarks([live('exclaim', 0, null)], STRIPS, 5_000, 12);
    expect(plan).toEqual({ shown: [{ mark: 'exclaim', index: 2 }], wakeInMs: null });
  });

  it('caps a mark at the stage fps budget', () => {
    // smoke 10 fps capped to 5: frame 1 at 200 ms, not 100.
    expect(planMarks([live('smoke', 0, 400)], STRIPS, 150, 5).shown).toEqual([{ mark: 'smoke', index: 0 }]);
  });

  it('a mark the FX atlas does not have is skipped, never a crash', () => {
    expect(planMarks([live('heart', 0, null)], STRIPS, 10, 12)).toEqual({ shown: [], wakeInMs: null });
  });
});
