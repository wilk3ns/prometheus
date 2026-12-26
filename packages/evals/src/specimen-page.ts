import { crc32, deflateSync } from 'node:zlib';

/**
 * Draws a synthetic page as an 8-bit greyscale PNG (an upload the sandbox decodes) from the lines a corpus item prints: no scan, no
 * photograph and no portrait can enter the corpus, and the page is a pure function of the committed text. Capitals, digits and the
 * punctuation of the corpus only; any other character, a line too wide and a line that does not fit are errors, never a blank or a cut.
 */
const SCALE = 4;
const GLYPH_WIDTH = 5;
const GLYPH_HEIGHT = 7;
const ADVANCE = (GLYPH_WIDTH + 1) * SCALE;
const LINE_HEIGHT = (GLYPH_HEIGHT + 4) * SCALE;
const MARGIN = 12 * SCALE;
const A4_RATIO = 1.4142;

/**
 * The shape of the page. `BIO_PAGE`: a passport data page of 1152 x 816 (aspect 1.41). Its `page` lines end above row `maskEnd`, the first
 * row the sandbox's passport mask keeps, and its `band` lines (the machine readable zone) start below it. `CARD`: an ID-1 card. `A4`:
 * portrait, as wide as its longest line.
 */
export type SpecimenCanvas = 'BIO_PAGE' | 'CARD' | 'A4';
export const BIO_PAGE = { width: 1152, height: 816, maskEnd: 592, bandFrom: 604, bandLines: 4 } as const;
const CARD = { width: 816, height: 512 } as const;

export interface SpecimenPage {
  readonly canvas: SpecimenCanvas;
  /** Lines from the top of the page. */
  readonly page: readonly string[];
  /** The lines of a `BIO_PAGE` below the mask; no other canvas has them. */
  readonly band?: readonly string[] | undefined;
}

/** 5 x 7 dot matrix, one byte per column, the lowest bit is the top row. */
const GLYPHS: Readonly<Record<string, readonly number[]>> = {
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00],
  '%': [0x23, 0x13, 0x08, 0x64, 0x62],
  '(': [0x00, 0x1c, 0x22, 0x41, 0x00],
  ')': [0x00, 0x41, 0x22, 0x1c, 0x00],
  ',': [0x00, 0x50, 0x30, 0x00, 0x00],
  '-': [0x08, 0x08, 0x08, 0x08, 0x08],
  '.': [0x00, 0x60, 0x60, 0x00, 0x00],
  '/': [0x20, 0x10, 0x08, 0x04, 0x02],
  '0': [0x3e, 0x51, 0x49, 0x45, 0x3e],
  '1': [0x00, 0x42, 0x7f, 0x40, 0x00],
  '2': [0x42, 0x61, 0x51, 0x49, 0x46],
  '3': [0x21, 0x41, 0x45, 0x4b, 0x31],
  '4': [0x18, 0x14, 0x12, 0x7f, 0x10],
  '5': [0x27, 0x45, 0x45, 0x45, 0x39],
  '6': [0x3c, 0x4a, 0x49, 0x49, 0x30],
  '7': [0x01, 0x71, 0x09, 0x05, 0x03],
  '8': [0x36, 0x49, 0x49, 0x49, 0x36],
  '9': [0x06, 0x49, 0x49, 0x29, 0x1e],
  ':': [0x00, 0x36, 0x36, 0x00, 0x00],
  '<': [0x08, 0x14, 0x22, 0x41, 0x00],
  A: [0x7e, 0x11, 0x11, 0x11, 0x7e],
  B: [0x7f, 0x49, 0x49, 0x49, 0x36],
  C: [0x3e, 0x41, 0x41, 0x41, 0x22],
  D: [0x7f, 0x41, 0x41, 0x22, 0x1c],
  E: [0x7f, 0x49, 0x49, 0x49, 0x41],
  F: [0x7f, 0x09, 0x09, 0x09, 0x01],
  G: [0x3e, 0x41, 0x49, 0x49, 0x7a],
  H: [0x7f, 0x08, 0x08, 0x08, 0x7f],
  I: [0x00, 0x41, 0x7f, 0x41, 0x00],
  J: [0x20, 0x40, 0x41, 0x3f, 0x01],
  K: [0x7f, 0x08, 0x14, 0x22, 0x41],
  L: [0x7f, 0x40, 0x40, 0x40, 0x40],
  M: [0x7f, 0x02, 0x0c, 0x02, 0x7f],
  N: [0x7f, 0x04, 0x08, 0x10, 0x7f],
  O: [0x3e, 0x41, 0x41, 0x41, 0x3e],
  P: [0x7f, 0x09, 0x09, 0x09, 0x06],
  Q: [0x3e, 0x41, 0x51, 0x21, 0x5e],
  R: [0x7f, 0x09, 0x19, 0x29, 0x46],
  S: [0x46, 0x49, 0x49, 0x49, 0x31],
  T: [0x01, 0x01, 0x7f, 0x01, 0x01],
  U: [0x3f, 0x40, 0x40, 0x40, 0x3f],
  V: [0x1f, 0x20, 0x40, 0x20, 0x1f],
  W: [0x3f, 0x40, 0x38, 0x40, 0x3f],
  X: [0x63, 0x14, 0x08, 0x14, 0x63],
  Y: [0x07, 0x08, 0x70, 0x08, 0x07],
  Z: [0x61, 0x51, 0x49, 0x45, 0x43],
};

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

const widthOf = (lines: readonly string[]): number =>
  2 * MARGIN + Math.max(...lines.map((l) => l.length)) * ADVANCE;

function sizeOf(specimen: SpecimenPage): { readonly width: number; readonly height: number } {
  switch (specimen.canvas) {
    case 'BIO_PAGE':
      return BIO_PAGE;
    case 'CARD':
      return CARD;
    case 'A4': {
      const width = widthOf(specimen.page);
      return { width, height: Math.ceil(width * A4_RATIO) };
    }
  }
}

/** Lines of text from row `top`; the ink of the last one ends above row `end`. */
interface Block {
  readonly lines: readonly string[];
  readonly top: number;
  readonly end: number;
}

function blocksOf({ canvas, page, band = [] }: SpecimenPage, height: number): readonly Block[] {
  if (canvas !== 'BIO_PAGE') {
    if (band.length > 0) throw new RangeError(`a ${canvas} specimen has no band`);
    return [{ lines: page, top: MARGIN, end: height - MARGIN }];
  }
  if (band.length > BIO_PAGE.bandLines) throw new RangeError('the band of a specimen page is full');
  return [
    { lines: page, top: MARGIN, end: BIO_PAGE.maskEnd },
    { lines: band, top: BIO_PAGE.bandFrom, end: height },
  ];
}

export function renderSpecimenPage(specimen: SpecimenPage): Buffer {
  const { width, height } = sizeOf(specimen);
  // one byte per pixel, 255 = white; every row starts with its filter byte (0: none)
  const stride = 1 + width;
  const pixels = Buffer.alloc(stride * height, 0xff);
  for (let y = 0; y < height; y += 1) pixels[y * stride] = 0;
  for (const { lines, top, end } of blocksOf(specimen, height)) {
    if (lines.length === 0) continue;
    if (widthOf(lines) > width || top + (lines.length - 1) * LINE_HEIGHT + GLYPH_HEIGHT * SCALE > end)
      throw new RangeError(`the lines do not fit a ${specimen.canvas} specimen page`);
    lines.forEach((line, row) => {
      [...line].forEach((ch, column) => {
        const glyph = GLYPHS[ch];
        if (glyph === undefined) throw new RangeError(`a specimen page cannot print ${JSON.stringify(ch)}`);
        glyph.forEach((bits, gx) => {
          const x = MARGIN + column * ADVANCE + gx * SCALE;
          for (let gy = 0; gy < GLYPH_HEIGHT; gy += 1) {
            if ((bits & (1 << gy)) === 0) continue;
            const y = top + row * LINE_HEIGHT + gy * SCALE;
            for (let dy = 0; dy < SCALE; dy += 1)
              pixels.fill(0, (y + dy) * stride + 1 + x, (y + dy) * stride + 1 + x + SCALE);
          }
        });
      });
    });
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth; colour type, compression, filter and interlace stay 0 (greyscale, deflate, none)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
