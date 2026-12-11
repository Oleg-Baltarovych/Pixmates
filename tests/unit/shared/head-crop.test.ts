import { describe, expect, it } from 'vitest';
import {
  HEAD_CROP_PX,
  headCrop,
  idleFrameRect,
  type IconFrames,
  type IconRect,
} from '../../../src/shared/head-crop.ts';

const frames = (over: Partial<IconFrames> = {}): IconFrames => ({
  frameSize: { w: 48, h: 56 },
  animations: {
    walk: { origin: { x: 0, y: 0 } },
    idle_a: { origin: { x: 96, y: 112 } },
  },
  fallbacks: { '*': 'idle_a' },
  ...over,
});

/** A transparent image with opaque boxes (alpha at byte 3 of each px). */
function image(width: number, height: number, boxes: readonly IconRect[]) {
  const data = new Uint8Array(width * height * 4);
  for (const box of boxes) {
    for (let y = box.y; y < box.y + box.height; y++) {
      for (let x = box.x; x < box.x + box.width; x++) data[(y * width + x) * 4 + 3] = 255;
    }
  }
  return { width, height, data };
}

const FRAME: IconRect = { x: 96, y: 112, width: 48, height: 56 };

describe('head crop source frame (MA-30)', () => {
  it('is frame 0 of idle_a', () => {
    expect(idleFrameRect(frames())).toEqual(FRAME);
  });

  it('follows the pack idle when there is no idle_a (fallback branch)', () => {
    const plainIdle = frames({ animations: { idle: { origin: { x: 48, y: 0 } } }, fallbacks: {} });
    expect(idleFrameRect(plainIdle)).toEqual({ x: 48, y: 0, width: 48, height: 56 });
  });

  it('reads a missing origin as the atlas corner (SPEC §5.1)', () => {
    expect(idleFrameRect(frames({ animations: { idle_a: {} } }))).toEqual({ x: 0, y: 0, width: 48, height: 56 });
  });

  it('gives no frame when the pack has no idle animation at all', () => {
    expect(idleFrameRect(frames({ animations: { walk: { origin: { x: 0, y: 0 } } }, fallbacks: {} }))).toBeUndefined();
  });
});

describe('head crop (shared by the tray icon and the app icon, MD-01)', () => {
  it('is a HEAD_CROP_PX square from the figure top, centred on the head rows, in atlas coordinates', () => {
    const img = image(256, 256, [
      { x: 96 + 14, y: 112 + 7, width: 20, height: 26 },
      { x: 96 + 12, y: 112 + 33, width: 24, height: 23 },
    ]);
    expect(headCrop(FRAME, img)).toEqual({ x: 96 + 8, y: 112 + 7, width: HEAD_CROP_PX, height: HEAD_CROP_PX });
  });

  it('widens for headwear wider than HEAD_CROP_PX, capped by the frame', () => {
    const wide = image(256, 256, [{ x: 96 + 8, y: 112 + 7, width: 34, height: 3 }]);
    expect(headCrop(FRAME, wide)?.width).toBe(34);
    const full = image(256, 256, [{ x: 96, y: 112, width: 48, height: 56 }]);
    expect(headCrop(FRAME, full)).toEqual({ x: 96, y: 112, width: 48, height: 48 });
  });

  it('gives no crop for an empty frame, a frame outside the image or a short pixel buffer', () => {
    expect(headCrop(FRAME, image(256, 256, []))).toBeUndefined();
    expect(headCrop(FRAME, image(100, 100, [{ x: 0, y: 0, width: 100, height: 100 }]))).toBeUndefined();
    const short = { width: 256, height: 256, data: new Uint8Array(16).fill(255) };
    expect(headCrop(FRAME, short)).toBeUndefined();
  });
});
