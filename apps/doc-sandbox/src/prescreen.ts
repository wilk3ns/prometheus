/**
 * The deterministic pre-screen of a preview the sandbox was asked to build for a GENERAL document (ENG-T6 TECH_CONSULT-18 2, F-05).
 * The vision model must not be shown an identity document in a slot that is not the passport slot. The registry already withholds every
 * code that is not a passport or a general document; this screen catches the rest by what the page IS:
 *  - geometry: a page-1 raster whose long edge over its short edge lies in the ID-1 band [1.52, 1.65] (orientation-independent) is a
 *    card, a photo crop or a US-Legal page: withheld, a person decides;
 *  - text layer: two or more consecutive lines of a machine readable zone (`[A-Z0-9<]{28,44}` with `<<`) on page 1: withheld.
 * NOT caught (the bytes reach the EU model, the judge rejects or parks): a raster passport or ID that is not ID-1 shaped, an image-only
 * zone, a face on a certificate, health content in a non-health slot (residual H-1, accepted).
 */
export type PreviewScreen = 'NOT_APPLICABLE' | 'CLEAR' | 'ID1_GEOMETRY' | 'MRZ_TEXT_LAYER';

export const ID1_ASPECT_MIN = 1.52;
export const ID1_ASPECT_MAX = 1.65;

/** `max(w, h) / min(w, h)` of the page-1 raster is inside the ID-1 band. */
export function isId1Geometry(width: number, height: number): boolean {
  const ratio = Math.max(width, height) / Math.min(width, height);
  return ratio >= ID1_ASPECT_MIN && ratio <= ID1_ASPECT_MAX;
}

const MRZ_LINE = /^[A-Z0-9<]{28,44}$/;

/** Two consecutive lines of the text layer, spaces stripped, that look like machine readable zone lines. */
export function hasMrzTextLayer(text: string): boolean {
  let run = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replaceAll(' ', '').trim();
    if (MRZ_LINE.test(line) && line.includes('<<')) {
      run += 1;
      if (run >= 2) return true;
    } else run = 0;
  }
  return false;
}

/** The screen of page 1: geometry first (it is free), then the text layer. `pageOneText` is null for an image or when none was read. */
export function screenPreview(width: number, height: number, pageOneText: string | null): PreviewScreen {
  if (isId1Geometry(width, height)) return 'ID1_GEOMETRY';
  if (pageOneText !== null && hasMrzTextLayer(pageOneText)) return 'MRZ_TEXT_LAYER';
  return 'CLEAR';
}
