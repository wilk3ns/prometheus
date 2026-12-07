/**
 * One-off generator of the committed smoke:t5 fixtures (`pnpm exec tsx tests/e2e/fixtures/smoke-t5/generate.ts`). The files are COMMITTED
 * and SHA-pinned by `manifest.json`: the smoke never regenerates them (the signed PDF carries a fresh RSA signature on every run, so a
 * regeneration changes its hash). Contents are synthetic: no real person, no real document.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng, type Bitmap } from '../../../../apps/doc-sandbox/src/png.js';
import { plainPdf, signedPdf } from '../../../../apps/doc-sandbox/test/support/fixtures.js';

const DIR = fileURLToPath(new URL('.', import.meta.url));
// jpeg-js is the doc-sandbox's own (pinned) dependency: the photo is encoded with the codec the sandbox decodes with
const jpeg = createRequire(join(DIR, '../../../../apps/doc-sandbox/package.json'))('jpeg-js') as {
  encode(image: { width: number; height: number; data: Uint8Array }, quality: number): { data: Uint8Array };
};

/** Written once and then pinned by `manifest.json`: a file that exists is never rewritten (the signed PDF carries a fresh signature per run). */
const writeOnce = (name: string, bytes: Uint8Array): void => {
  if (!existsSync(join(DIR, name))) writeFileSync(join(DIR, name), bytes);
};

/** A document page: paper with ruled lines of text-like stripes. */
function docPage(width: number, height: number): Bitmap {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      const ink =
        x > 120 && x < width - 120 && y > 160 && y < height - 160 && y % 36 < 7 && (x * 7 + y) % 53 > 9;
      const v = ink ? 30 : 250;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v;
      data[o + 3] = 255;
    }
  return { width, height, data };
}

/** A portrait: a flat skin-toned oval on a light backdrop (synthetic, no real person). */
function portrait(width: number, height: number): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      const dx = (x - width / 2) / (width * 0.32);
      const dy = (y - height * 0.45) / (height * 0.34);
      const face = dx * dx + dy * dy < 1;
      const [r, g, b] = face ? [224, 172, 140] : [236, 240, 245];
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = 255;
    }
  return data;
}

/** A bio page: cream paper, a flat portrait box on the left, stripes standing for the printed zone along the bottom. */
function page(width: number, height: number): Bitmap {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      const portrait = x >= 60 && x < 460 && y >= 180 && y < 640;
      const band = y >= Math.floor(height * 0.78) && (x + y) % 9 < 4;
      const [r, g, b] = portrait ? [255, 0, 255] : band ? [20, 20, 20] : [245, 243, 236];
      data[o] = r ?? 0;
      data[o + 1] = g ?? 0;
      data[o + 2] = b ?? 0;
      data[o + 3] = 255;
    }
  return { width, height, data };
}

writeOnce('passport.png', encodePng(page(1420, 1000))); // TD3 framing
writeOnce('idaze.png', encodePng(page(1586, 1000))); // ID-1 framing: a domestic ID card
writeOnce('apostille.pdf', signedPdf()); // detached CMS, ByteRange 0..EOF, clean AST: Track 2
writeOnce(
  'letter.pdf',
  plainPdf({ visible: 'I am applying to study computer science because I built my first network at twelve' }),
);
writeOnce('page.png', encodePng(docPage(1240, 1754)));
writeOnce('photo.jpg', jpeg.encode({ width: 413, height: 531, data: portrait(413, 531) }, 90).data);
console.log('fixtures written to', DIR);
