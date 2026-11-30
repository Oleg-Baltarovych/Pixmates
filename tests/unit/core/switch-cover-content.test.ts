// D-33 (plan 2026-11-30-m1-switch-poof, criterion 3): the poof's swap lands under the opaque cover frames with room to
// spare on both sides, the cloud ends with the cover, and the core's frame-level `COVER_PLAY` stays within the stage
// cap. The pin to the built atlas lives in tests/unit/art/fx-cover.test.ts.
import { describe, expect, it } from 'vitest';
import { COVER_SWAP_MARGIN_MS, SWITCH_POOF, WAKE_MIN_GAP_MS } from '../../../src/content/behavior.ts';
import { COVER_PLAY, STAGE_FPS } from '../../../src/content/stage.ts';
import { MS_PER_S } from '../../../src/shared/motion.ts';

const frameMs = MS_PER_S / COVER_PLAY.fps;

describe('switch cover timing (D-33)', () => {
  it('plays the cover at most at the stage cap, its opaque frames inside the strip', () => {
    expect(COVER_PLAY.fps).toBeLessThanOrEqual(STAGE_FPS.max);
    expect(COVER_PLAY.coverFrom).toBeGreaterThan(0);
    expect(COVER_PLAY.coverTo).toBeGreaterThan(COVER_PLAY.coverFrom);
    expect(COVER_PLAY.coverTo).toBeLessThan(COVER_PLAY.frames);
  });

  it('swaps under the opaque frames with ≥ COVER_SWAP_MARGIN_MS on both sides, and no sooner than one wake gap', () => {
    const coverStart = COVER_PLAY.coverFrom * frameMs;
    const coverEnd = COVER_PLAY.coverTo * frameMs;
    expect(SWITCH_POOF.swapMs - coverStart).toBeGreaterThanOrEqual(COVER_SWAP_MARGIN_MS);
    expect(coverEnd - SWITCH_POOF.swapMs).toBeGreaterThanOrEqual(COVER_SWAP_MARGIN_MS);
    expect(SWITCH_POOF.swapMs).toBeGreaterThanOrEqual(WAKE_MIN_GAP_MS);
  });

  it('ends the switch with the cloud: the whole strip, whole ms', () => {
    expect(SWITCH_POOF.coverMs).toBe(Math.ceil(COVER_PLAY.frames * frameMs));
    expect(SWITCH_POOF.fx).toBe('poof');
  });
});
