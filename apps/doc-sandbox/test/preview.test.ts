import { describe, expect, it } from 'vitest';
import type { Bitmap } from '../src/png.js';
import { framingFor, PASSPORT_TYPE, previewOf } from '../src/preview.js';
import { encodeJpeg, maskTd3 } from '../src/raster.js';

/** [ENG-T8 P17.0b] What the model may see, as one pure function: `finishRaster` and the doc-vlm corpus both take it from here. */
const page = (width: number, height: number): Bitmap => ({
  width,
  height,
  data: Uint8Array.from({ length: width * height * 4 }, (_, i) => (i % 4 === 3 ? 255 : (i * 7) % 256)),
});
const ZONE = 'P<UTOSPECIMEN<<ALPHA<<<<<<<<<<<<<<<<<<<<<<<<\nU0000001<3UTO0704124<3304112<<<<<<<<<<<<<<<0';

describe('[ENG-T8 P17.0b] previewOf', () => {
  it('a passport page framed TD3 is the masked page at quality 95; CONTROL: neither the unmasked page nor quality 85', () => {
    const td3 = page(144, 102);
    const { framing, screen, bytes } = previewOf(PASSPORT_TYPE, td3, null);
    expect([framing, screen]).toEqual(['TD3_MRZ_BAND', 'NOT_APPLICABLE']);
    expect(bytes?.equals(encodeJpeg(maskTd3(td3), 95))).toBe(true);
    expect(bytes?.equals(encodeJpeg(td3, 95))).toBe(false);
    expect(bytes?.equals(encodeJpeg(maskTd3(td3), 85))).toBe(false);
  });

  it('a passport slot with a card or any other shape has no preview, and the shape is still reported', () => {
    expect(previewOf(PASSPORT_TYPE, page(159, 100), null)).toEqual({
      framing: 'ID1',
      screen: 'NOT_APPLICABLE',
      bytes: undefined,
    });
    expect(previewOf(PASSPORT_TYPE, page(100, 100), null)).toMatchObject({
      framing: 'OTHER',
      bytes: undefined,
    });
  });

  it('any other document is the whole page at quality 85, unless it is card shaped or its text layer holds a zone', () => {
    const a4 = page(100, 142);
    const clear = previewOf('TRANSCRIPT_OF_RECORDS', a4, 'Transcript of records');
    expect([clear.framing, clear.screen]).toEqual(['NOT_APPLICABLE', 'CLEAR']);
    expect(clear.bytes?.equals(encodeJpeg(a4, 85))).toBe(true);
    expect(previewOf('TRANSCRIPT_OF_RECORDS', page(159, 100), null)).toEqual({
      framing: 'NOT_APPLICABLE',
      screen: 'ID1_GEOMETRY',
      bytes: undefined,
    });
    expect(previewOf('TRANSCRIPT_OF_RECORDS', a4, ZONE)).toMatchObject({
      screen: 'MRZ_TEXT_LAYER',
      bytes: undefined,
    });
  });

  it('the framing is measured for a passport slot only', () => {
    expect(framingFor(PASSPORT_TYPE, page(144, 102))).toBe('TD3_MRZ_BAND');
    expect(framingFor('TRANSCRIPT_OF_RECORDS', page(144, 102))).toBe('NOT_APPLICABLE');
  });
});
