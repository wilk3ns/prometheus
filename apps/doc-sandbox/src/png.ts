import { deflateSync, inflateSync } from 'node:zlib';
import { Buffer } from 'node:buffer';

/** Minimal PNG codec: 8-bit, non-interlaced, color types 0 / 2 / 3 / 4 / 6 in; RGBA out; RGB 8-bit PNG out. Anything else is refused. */
export class PngUnsupported extends Error {
  override readonly name = 'PngUnsupported';
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
/**
 * Pixel ceiling of every decoded or rendered raster. 40 MP = 160 MB of RGBA, a few copies of which (decode, re-encode, mask) fit
 * the 1536 MiB container with the parsers' own ceilings; 100 MP did not (a hostile 100 MP image OOM-killed the container, and the
 * retry loop did it again). A test at exactly the ceiling runs under the real memory limit.
 */
export const MAX_PIXELS = 40_000_000;

export interface Bitmap {
  readonly width: number;
  readonly height: number;
  /** RGBA, row-major. */
  readonly data: Uint8Array;
}

export function pngHeader(png: Uint8Array): { width: number; height: number } {
  const b = Buffer.from(png);
  if (
    b.length < 33 ||
    !b.subarray(0, 8).equals(SIGNATURE) ||
    b.subarray(12, 16).toString('latin1') !== 'IHDR'
  )
    throw new PngUnsupported('not a PNG');
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

export function decodePng(png: Uint8Array): Bitmap {
  const b = Buffer.from(png);
  const { width, height } = pngHeader(b);
  if (width === 0 || height === 0 || width * height > MAX_PIXELS) throw new PngUnsupported('pixel limit');
  const depth = b[24];
  const colorType = b[25] ?? -1;
  if (depth !== 8 || b[28] !== 0 || CHANNELS[colorType] === undefined)
    throw new PngUnsupported('unsupported PNG variant');
  const channels = CHANNELS[colorType] ?? 0;
  let palette: Buffer | undefined;
  const idat: Buffer[] = [];
  for (let at = 8; at + 12 <= b.length;) {
    const length = b.readUInt32BE(at);
    const type = b.subarray(at + 4, at + 8).toString('latin1');
    const body = b.subarray(at + 8, at + 8 + length);
    if (type === 'PLTE') palette = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    at += 12 + length;
  }
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height + 16 });
  if (raw.length < (stride + 1) * height) throw new PngUnsupported('truncated PNG');
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    unfilter(filter, line, prev, channels);
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      const p = x * channels;
      if (colorType === 0) out.fill(line[p] ?? 0, o, o + 3);
      else if (colorType === 2) line.copy(out, o, p, p + 3);
      else if (colorType === 3) {
        const index = (line[p] ?? 0) * 3;
        out[o] = palette?.[index] ?? 0;
        out[o + 1] = palette?.[index + 1] ?? 0;
        out[o + 2] = palette?.[index + 2] ?? 0;
      } else if (colorType === 4) out.fill(line[p] ?? 0, o, o + 3);
      else line.copy(out, o, p, p + 3);
      out[o + 3] = 255; // transparency is flattened away: a document has none
    }
    prev = line;
  }
  return { width, height, data: out };
}

function unfilter(filter: number, line: Buffer, prev: Buffer, bpp: number): void {
  for (let i = 0; i < line.length; i += 1) {
    const a = i >= bpp ? (line[i - bpp] ?? 0) : 0;
    const b = prev[i] ?? 0;
    const c = i >= bpp ? (prev[i - bpp] ?? 0) : 0;
    const add =
      filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c);
    if (filter > 4) throw new PngUnsupported('bad filter');
    line[i] = ((line[i] ?? 0) + add) & 0xff;
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

const CRC = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = (CRC[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])));
  return Buffer.concat([head, body, crc]);
}

/** RGB 8-bit PNG, filter 0, no ancillary chunks: no EXIF, no text, no profile survives. */
export function encodePng(bitmap: Bitmap): Buffer {
  const { width, height, data } = bitmap;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const base = y * (width * 3 + 1);
    for (let x = 0; x < width; x += 1) {
      const s = (y * width + x) * 4;
      rows[base + 1 + x * 3] = data[s] ?? 0;
      rows[base + 2 + x * 3] = data[s + 1] ?? 0;
      rows[base + 3 + x * 3] = data[s + 2] ?? 0;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
