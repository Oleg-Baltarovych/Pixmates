// Minimal Windows ICO encoder (MD-01): every image stored as a PNG entry (PNG-in-ICO, read by Windows Vista and
// later), so `tools/lib/png.ts` does the pixel encoding and no icon dependency is needed. Same input → same bytes.
import { encodePng, type RgbaImage } from './png.ts';

const HEADER_BYTES = 6;
const ENTRY_BYTES = 16;
const ICON_TYPE = 1;
const MAX_SIDE = 256;

/** ICO file of square RGBA images (1..256 px, one per size), smallest first in the directory. */
export function encodeIco(images: readonly RgbaImage[]): Buffer {
  if (images.length === 0) throw new RangeError('ICO needs at least one image');
  const sorted = [...images].sort((a, b) => a.width - b.width);
  sorted.forEach((image, i) => {
    if (image.width !== image.height) {
      throw new RangeError(`ICO images must be square, got ${String(image.width)}×${String(image.height)}`);
    }
    if (!Number.isInteger(image.width) || image.width < 1 || image.width > MAX_SIDE) {
      throw new RangeError(`ICO image side must be 1..256, got ${String(image.width)}`);
    }
    if (sorted[i - 1]?.width === image.width) throw new RangeError(`duplicate ICO size ${String(image.width)}`);
  });
  const pngs = sorted.map((image) => encodePng(image));
  const header = Buffer.alloc(HEADER_BYTES + ENTRY_BYTES * pngs.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(ICON_TYPE, 2);
  header.writeUInt16LE(pngs.length, 4);
  let offset = header.length;
  pngs.forEach((png, i) => {
    const at = HEADER_BYTES + i * ENTRY_BYTES;
    const side = sorted[i]?.width ?? 0;
    header.writeUInt8(side % MAX_SIDE, at); // 256 is stored as 0
    header.writeUInt8(side % MAX_SIDE, at + 1);
    header.writeUInt8(0, at + 2); // no palette
    header.writeUInt8(0, at + 3);
    header.writeUInt16LE(1, at + 4); // colour planes
    header.writeUInt16LE(32, at + 6); // bits per px
    header.writeUInt32LE(png.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...pngs]);
}
