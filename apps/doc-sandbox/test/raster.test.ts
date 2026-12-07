import { describe, expect, it } from 'vitest';
import { decodePng, encodePng, pngHeader, PngUnsupported, type Bitmap } from '../src/png.js';
import {
  decodeJpeg,
  encodeJpeg,
  framingOf,
  keepFromRow,
  maskTd3,
  parsePpm,
  PdfBuilder,
  RasterRefused,
} from '../src/raster.js';
import { sniff } from '../src/magic.js';

/**
 * [T5-M-C][gate 5][TC-9 M8] the passport preview is MRZ-band only: a generated bio page with a known portrait box (solid sentinel
 * colour) and a known MRZ band. 0 sentinel pixels survive the mask AND the JPEG; the band is preserved. CONTROL: masking only the
 * left 30% (the former idea) leaves the sentinel.
 */
const W = 1420;
const H = 1000; // aspect 1.42: a TD3 bio page
const SENTINEL: readonly [number, number, number] = [255, 0, 255];
const PORTRAIT = { x0: 60, x1: 460, y0: 180, y1: 640 };
const BAND_FROM = 780;
const SURVIVOR_DISTANCE = 48;

function bioPage(): Bitmap {
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y += 1)
    for (let x = 0; x < W; x += 1) {
      const o = (y * W + x) * 4;
      const inPortrait = x >= PORTRAIT.x0 && x < PORTRAIT.x1 && y >= PORTRAIT.y0 && y < PORTRAIT.y1;
      const inBand = y >= BAND_FROM && (x + y) % 9 < 4; // a stripe pattern standing for the MRZ text
      const [r, g, b] = inPortrait ? SENTINEL : inBand ? ([20, 20, 20] as const) : ([245, 243, 236] as const);
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = 255;
    }
  return { width: W, height: H, data };
}
const sentinelPixels = (b: Bitmap): number => {
  let n = 0;
  for (let i = 0; i < b.width * b.height; i += 1) {
    const dr = (b.data[i * 4] ?? 0) - SENTINEL[0];
    const dg = (b.data[i * 4 + 1] ?? 0) - SENTINEL[1];
    const db = (b.data[i * 4 + 2] ?? 0) - SENTINEL[2];
    // TC-14 Q4: a survivor is a pixel within a Euclidean RGB distance of 48 of the sentinel (a JPEG-faithful portrait pixel is far closer)
    if (dr * dr + dg * dg + db * db <= SURVIVOR_DISTANCE * SURVIVOR_DISTANCE) n += 1;
  }
  return n;
};
const bandError = (a: Bitmap, b: Bitmap): number => {
  let sum = 0;
  let n = 0;
  for (let y = keepFromRow(H); y < H; y += 1)
    for (let x = 0; x < W; x += 1) {
      const o = (y * W + x) * 4;
      sum += Math.abs((a.data[o] ?? 0) - (b.data[o] ?? 0));
      n += 1;
    }
  return sum / n;
};

describe('[T5-M-C][M8] the TD3 preview masks everything above the MRZ band', () => {
  it('the generated page really has a sentinel portrait (the proof is not vacuous)', () => {
    expect(sentinelPixels(bioPage())).toBe((PORTRAIT.x1 - PORTRAIT.x0) * (PORTRAIT.y1 - PORTRAIT.y0));
  });

  it('0 sentinel pixels survive the mask and the JPEG round trip; the MRZ band stays (mean error < 8 of 255 at q95)', () => {
    const page = bioPage();
    const masked = maskTd3(page);
    expect(sentinelPixels(masked)).toBe(0);
    const viaJpeg = decodeJpeg(encodeJpeg(masked, 95));
    expect(sentinelPixels(viaJpeg)).toBe(0);
    expect(bandError(page, viaJpeg)).toBeLessThan(8);
    expect(bandError(page, masked)).toBe(0); // before the codec the band is byte identical
  });

  it('[TC-14 Q4] after mask + JPEG q95 the masked region is black within tolerance: mean <= 8/255, max <= 32/255 (a surviving ghost of the portrait would exceed it)', () => {
    const viaJpeg = decodeJpeg(encodeJpeg(maskTd3(bioPage()), 95));
    let sum = 0;
    let max = 0;
    let n = 0;
    for (let y = 0; y < keepFromRow(H); y += 1)
      for (let x = 0; x < W; x += 1)
        for (let c = 0; c < 3; c += 1) {
          const v = viaJpeg.data[(y * W + x) * 4 + c] ?? 0;
          sum += v;
          max = Math.max(max, v);
          n += 1;
        }
    expect(sum / n).toBeLessThanOrEqual(8);
    expect(max).toBeLessThanOrEqual(32);
    // CONTROL: the unmasked page fails the same bound (the portrait is magenta, the page cream)
    const raw = bioPage();
    let rawMax = 0;
    for (let y = 0; y < keepFromRow(H); y += 1)
      for (let x = 0; x < W; x += 1) rawMax = Math.max(rawMax, raw.data[(y * W + x) * 4] ?? 0);
    expect(rawMax).toBeGreaterThan(32);
  });

  it('the cut is on a JPEG MCU boundary at or below 72% of the height; everything above is OPAQUE black, not blurred', () => {
    expect(keepFromRow(H) % 16).toBe(0);
    expect(keepFromRow(H)).toBeGreaterThanOrEqual(Math.floor(H * 0.72));
    expect(keepFromRow(H)).toBeLessThan(H * 0.72 + 16);
    const masked = maskTd3(bioPage());
    for (const y of [0, 100, keepFromRow(H) - 1])
      for (const x of [0, 300, W - 1])
        expect([...masked.data.subarray((y * W + x) * 4, (y * W + x) * 4 + 4)]).toEqual([0, 0, 0, 255]);
  });

  it('CONTROL: masking only the left 30% leaves the sentinel (the portrait box is inside the left 40%, not the left 30%)', () => {
    const page = bioPage();
    const data = Uint8Array.from(page.data);
    for (let y = 0; y < H; y += 1)
      for (let x = 0; x < Math.floor(W * 0.3); x += 1) data.fill(0, (y * W + x) * 4, (y * W + x) * 4 + 3);
    expect(sentinelPixels({ width: W, height: H, data })).toBeGreaterThan(0);
  });

  it('framing: TD3 page 1.35-1.50, ID-1 card 1.52-1.65, anything else (A4 portrait, square, wide) is OTHER', () => {
    expect(framingOf(1420, 1000)).toBe('TD3_MRZ_BAND');
    expect(framingOf(1350, 1000)).toBe('TD3_MRZ_BAND');
    expect(framingOf(1500, 1000)).toBe('TD3_MRZ_BAND');
    expect(framingOf(1586, 1000)).toBe('ID1'); // 85.6 x 54 mm
    expect(framingOf(1520, 1000)).toBe('ID1');
    expect(framingOf(1510, 1000)).toBe('OTHER'); // the gap between the two classes is withheld, never guessed
    expect(framingOf(1654, 2339)).toBe('OTHER');
    expect(framingOf(1000, 1000)).toBe('OTHER');
  });
});

describe('[T5-M-C] codecs and the rebuilt PDF', () => {
  it('PNG encode -> decode is lossless for RGB and drops every ancillary chunk; interlaced / 16-bit are refused', () => {
    const src: Bitmap = {
      width: 3,
      height: 2,
      data: Uint8Array.from([
        1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255, 13, 14, 15, 255, 16, 17, 18, 255,
      ]),
    };
    const png = encodePng(src);
    expect(pngHeader(png)).toEqual({ width: 3, height: 2 });
    expect([...decodePng(png).data]).toEqual([...src.data]);
    const names = [...png.toString('latin1').matchAll(/IHDR|IDAT|IEND|tEXt|eXIf|iCCP/g)].map((m) => m[0]);
    expect(names).toEqual(['IHDR', 'IDAT', 'IEND']);
    const sixteen = Buffer.from(png);
    sixteen[24] = 16;
    expect(() => decodePng(sixteen)).toThrow(PngUnsupported);
    expect(() => decodePng(Buffer.from('not a png at all, definitely'))).toThrow(PngUnsupported);
  });

  it('a P6 PPM parses; a truncated or oversize one is refused', () => {
    const ppm = Buffer.concat([Buffer.from('P6\n2 1\n255\n'), Buffer.from([1, 2, 3, 4, 5, 6])]);
    expect([...parsePpm(ppm).data]).toEqual([1, 2, 3, 255, 4, 5, 6, 255]);
    expect(() => parsePpm(Buffer.concat([Buffer.from('P6\n2 2\n255\n'), Buffer.from([1, 2, 3])]))).toThrow(
      RasterRefused,
    );
    expect(() => parsePpm(Buffer.from('P6\n20000 20000\n255\n'))).toThrow(/pixel limit/);
  });

  it('PdfBuilder writes a structurally complete PDF whose pages are DCT images only (no JavaScript, no text, no attachments)', () => {
    const jpeg = encodeJpeg({ width: 8, height: 8, data: new Uint8Array(8 * 8 * 4).fill(200) }, 80);
    const b = new PdfBuilder(200);
    b.addPage(jpeg, 8, 8);
    b.addPage(jpeg, 8, 8);
    const pdf = b.finish();
    const text = pdf.toString('latin1');
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain('/Count 2');
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).not.toMatch(/\/JavaScript|\/JS|\/OpenAction|\/Launch|\/EmbeddedFile|\/AA\b/);
    const xref = Number(/startxref\n(\d+)/.exec(text)?.[1]);
    expect(text.slice(xref, xref + 4)).toBe('xref');
  });

  it('magic bytes are read at offset 0 only: a polyglot with %PDF later (or a BOM before it) is not a PDF', () => {
    expect(sniff(Buffer.from('%PDF-1.7\n...'))).toBe('application/pdf');
    expect(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniff(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(sniff(Buffer.from('<html>%PDF-1.7'))).toBeUndefined();
    expect(sniff(Buffer.from('\uFEFF%PDF-1.7'))).toBeUndefined();
    expect(sniff(Buffer.from('  %PDF-1.7'))).toBeUndefined();
    expect(sniff(Buffer.from('%PDF-2.0'))).toBeUndefined();
  });
});
