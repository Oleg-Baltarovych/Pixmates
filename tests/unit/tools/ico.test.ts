import { describe, expect, it } from 'vitest';
import { encodeIco } from '../../../tools/lib/ico.ts';
import { decodePng, type RgbaImage } from '../../../tools/lib/png.ts';

function square(side: number, seed: number): RgbaImage {
  const data = new Uint8Array(side * side * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 13 + seed) & 0xff;
  return { width: side, height: side, data };
}

interface Entry {
  readonly width: number;
  readonly height: number;
  readonly colors: number;
  readonly reserved: number;
  readonly planes: number;
  readonly bitCount: number;
  readonly size: number;
  readonly offset: number;
}

function directory(ico: Buffer): { reserved: number; type: number; entries: Entry[] } {
  const count = ico.readUInt16LE(4);
  const entries = Array.from({ length: count }, (_, i) => {
    const at = 6 + i * 16;
    return {
      width: ico.readUInt8(at),
      height: ico.readUInt8(at + 1),
      colors: ico.readUInt8(at + 2),
      reserved: ico.readUInt8(at + 3),
      planes: ico.readUInt16LE(at + 4),
      bitCount: ico.readUInt16LE(at + 6),
      size: ico.readUInt32LE(at + 8),
      offset: ico.readUInt32LE(at + 12),
    };
  });
  return { reserved: ico.readUInt16LE(0), type: ico.readUInt16LE(2), entries };
}

describe('ICO encoder (PNG-in-ICO, MD-01)', () => {
  it('writes an icon header and one 32-bit directory entry per image, smallest first', () => {
    const ico = encodeIco([square(32, 1), square(16, 2), square(256, 3)]);
    const dir = directory(ico);
    expect(dir.reserved).toBe(0);
    expect(dir.type).toBe(1);
    expect(dir.entries.map((e) => [e.width, e.height])).toEqual([
      [16, 16],
      [32, 32],
      [0, 0], // 256 is stored as 0
    ]);
    for (const e of dir.entries) expect([e.colors, e.reserved, e.planes, e.bitCount]).toEqual([0, 0, 1, 32]);
  });

  it('stores each image as a PNG at its offset, back to back after the directory, covering the whole file', () => {
    const images = [square(16, 2), square(24, 5)];
    const ico = encodeIco(images);
    const { entries } = directory(ico);
    expect(entries[0]?.offset).toBe(6 + 16 * entries.length);
    let end = entries[0]?.offset ?? 0;
    entries.forEach((e, i) => {
      expect(e.offset).toBe(end);
      end = e.offset + e.size;
      const png = decodePng(ico.subarray(e.offset, e.offset + e.size));
      expect(Buffer.from(png.data).equals(Buffer.from(images[i]?.data ?? []))).toBe(true);
    });
    expect(end).toBe(ico.length);
  });

  it('is deterministic', () => {
    const images = [square(16, 7), square(48, 9)];
    expect(encodeIco(images).equals(encodeIco(images))).toBe(true);
  });

  it('refuses no images, non-square, out-of-range or duplicate sizes', () => {
    expect(() => encodeIco([])).toThrow(RangeError);
    expect(() => encodeIco([{ width: 16, height: 8, data: new Uint8Array(16 * 8 * 4) }])).toThrow(/square/);
    expect(() => encodeIco([square(257, 0)])).toThrow(/1\.\.256/);
    expect(() => encodeIco([square(16, 0), square(16, 1)])).toThrow(/duplicate/);
  });
});
