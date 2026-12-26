import type { Buffer } from 'node:buffer';
import type { Bitmap } from './png.js';
import { screenPreview, type PreviewScreen } from './prescreen.js';
import { encodeJpeg, framingOf, maskTd3, type Framing } from './raster.js';

/** What the vision model may see of a document: the whole decision and the bytes, as a pure function of page 1. The doc-vlm eval regenerates its committed previews with it. */
export interface Preview {
  readonly framing: 'NOT_APPLICABLE' | Framing;
  readonly screen: PreviewScreen;
  /** The JPEG; absent when the page is withheld, so that no model can see it. */
  readonly bytes: Buffer | undefined;
}

export const PASSPORT_TYPE = 'PASSPORT_BIO';
const PASSPORT_QUALITY = 95;
const GENERAL_QUALITY = 85;

/** The framing is measured on the page of a passport slot only, whether a preview is wanted or not. */
export const framingFor = (declaredType: string, first: Bitmap): Preview['framing'] =>
  declaredType === PASSPORT_TYPE ? framingOf(first.width, first.height) : 'NOT_APPLICABLE';

/** Page 1 as the model gets it: masked above the zone for a passport, screened for anything else. `pageOneText` is null for an image. */
export function previewOf(declaredType: string, first: Bitmap, pageOneText: string | null): Preview {
  const framing = framingFor(declaredType, first);
  if (framing !== 'NOT_APPLICABLE')
    // ID-1 is a domestic ID card, any other shape is unreadable for our purposes: NO preview exists, so no model can see the page
    return {
      framing,
      screen: 'NOT_APPLICABLE',
      bytes: framing === 'TD3_MRZ_BAND' ? encodeJpeg(maskTd3(first), PASSPORT_QUALITY) : undefined,
    };
  // a page that looks like an ID card, or whose text layer carries a machine readable zone, gets NO preview: no model can see it
  const screen = screenPreview(first.width, first.height, pageOneText);
  return { framing, screen, bytes: screen === 'CLEAR' ? encodeJpeg(first, GENERAL_QUALITY) : undefined };
}
