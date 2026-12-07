/**
 * One-off generator of the committed smoke:t5 fixtures (`pnpm exec tsx tests/e2e/fixtures/smoke-t5/generate.ts`). The files are COMMITTED
 * and SHA-pinned by `manifest.json`: the smoke never regenerates them (the signed PDF carries a fresh RSA signature on every run, so a
 * regeneration changes its hash). Contents are synthetic: no real person, no real document.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng, type Bitmap } from '../../../../apps/doc-sandbox/src/png.js';
import { plainPdf, signedPdf } from '../../../../apps/doc-sandbox/test/support/fixtures.js';

const DIR = fileURLToPath(new URL('.', import.meta.url));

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

writeFileSync(join(DIR, 'passport.png'), encodePng(page(1420, 1000))); // TD3 framing
writeFileSync(join(DIR, 'idaze.png'), encodePng(page(1586, 1000))); // ID-1 framing: a domestic ID card
writeFileSync(join(DIR, 'apostille.pdf'), signedPdf()); // detached CMS, ByteRange 0..EOF, clean AST: Track 2
writeFileSync(
  join(DIR, 'letter.pdf'),
  plainPdf({ visible: 'I am applying to study computer science because I built my first network at twelve' }),
);
console.log('fixtures written to', DIR);
