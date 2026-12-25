import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import jpegJs from 'jpeg-js';
import { encodePng } from '../src/png.js';
import { bioPagePdf, plainPdf } from './support/fixtures.js';
import { createRig, REPO } from './support/rig.js';

/**
 * [T6-G3][TC-18 2][F-05] the deterministic pre-screen against the REAL doc-sandbox container (rebuilt image: `pdftotext` on page 1, the
 * ID-1 geometry): every GENERAL preview is screened before it is encoded. Synthetic fixtures and ICAO specimen lines only. Controls:
 * a landscape A4 diploma and a portrait transcript are CLEAR and get a preview; a raster passport on A4 in a diploma slot is the
 * KNOWN RESIDUAL (the bytes reach the model blind, the judge rejects: H-1 accepted).
 */
const TD3_1 = 'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<';
const TD3_2 = 'L898902C36UTO7408122F1204159ZE184226B<<<<<10';

const solid = (w: number, h: number) => ({ width: w, height: h, data: new Uint8Array(w * h * 4).fill(200) });
const jpegOf = (w: number, h: number): Buffer =>
  Buffer.from(jpegJs.encode({ width: w, height: h, data: Buffer.from(solid(w, h).data) }, 90).data);

describe('[T6-G3][F-05] universal pre-screen of GENERAL previews (real sandbox)', () => {
  const { store, run, fetchClean } = createRig();
  afterAll(() => store.destroy());
  beforeAll(() => {
    const up = execFileSync(
      'docker',
      ['compose', '-f', join(REPO, 'deploy/compose/compose.yaml'), 'ps', '-q', 'doc-sandbox'],
      {
        encoding: 'utf8',
      },
    );
    expect(up.trim(), 'the doc-sandbox container must be up').not.toBe('');
  });

  const withheld = (screen: 'ID1_GEOMETRY' | 'MRZ_TEXT_LAYER') => ({
    outcome: 'OK',
    preview_screen: screen,
    preview_sha256: null,
    preview_pages: 0,
  });

  it('an ID-1 shaped JPEG, PNG and single-page PDF in a general (diploma) slot is withheld: no preview upload, preview_sha256 null, preview_pages 0', async () => {
    const jpeg = await run(jpegOf(1586, 1000), 'HIGH_SCHOOL_CERT_FINAL', 'image/jpeg');
    expect(jpeg.r).toMatchObject(withheld('ID1_GEOMETRY'));
    const png = await run(encodePng(solid(1000, 1586)), 'HIGH_SCHOOL_CERT_FINAL', 'image/png'); // portrait: orientation-independent
    expect(png.r).toMatchObject(withheld('ID1_GEOMETRY'));
    const pdf = await run(bioPagePdf(1586, 1000).pdf, 'HIGH_SCHOOL_CERT_FINAL');
    expect(pdf.r).toMatchObject(withheld('ID1_GEOMETRY'));
    // the clean document is still stored (the applicant keeps it; a person may look); only the preview is absent
    for (const { r, id } of [jpeg, png, pdf]) {
      expect(r.outcome).toBe('OK');
      expect((await fetchClean(id, 'c')).length).toBeGreaterThan(0);
      const preview = await fetch(
        await store.presignGet({
          bucket: 'clean-vault',
          key: `doc/${id}/p`,
          ttlSeconds: 30,
          audience: 'CLIENT',
        }),
      );
      expect(preview.status, `no preview object for ${id}`).toBe(404);
    }
  });

  it('a text-layer PDF carrying TD3 lines in a transcript slot is withheld (MRZ_TEXT_LAYER), on an A4 page that passes the geometry', async () => {
    const { r } = await run(
      plainPdf({ lines: ['Transcript of records', TD3_1, TD3_2], mediaBox: [595, 842] }),
      'TRANSCRIPT_OF_RECORDS',
    );
    expect(r).toMatchObject(withheld('MRZ_TEXT_LAYER'));
  });

  it('CONTROL: a landscape A4 diploma (1.414) and a portrait transcript are CLEAR and get a preview', async () => {
    const landscape = await run(
      plainPdf({ visible: 'Diploma', mediaBox: [842, 595] }),
      'HIGH_SCHOOL_CERT_FINAL',
    );
    expect(landscape.r).toMatchObject({ outcome: 'OK', preview_screen: 'CLEAR', preview_pages: 1 });
    expect(landscape.r.outcome === 'OK' && landscape.r.preview_sha256).toMatch(/^[0-9a-f]{64}$/);
    const portrait = await run(plainPdf({ visible: 'Transcript of records' }), 'TRANSCRIPT_OF_RECORDS');
    expect(portrait.r).toMatchObject({ outcome: 'OK', preview_screen: 'CLEAR', preview_pages: 1 });
    expect((await fetchClean(portrait.id, 'p')).length).toBeGreaterThan(0);
  });

  it('CONTROL: two lines of prose, or one zone-shaped line, are not a zone', async () => {
    const one = await run(plainPdf({ lines: ['Transcript', TD3_1] }), 'TRANSCRIPT_OF_RECORDS');
    expect(one.r).toMatchObject({ outcome: 'OK', preview_screen: 'CLEAR' });
  });

  it('a passport is not screened (NOT_APPLICABLE: it has its own TD3 mask); a plain image of text asked without a preview is NOT_APPLICABLE', async () => {
    const passport = await run(bioPagePdf().pdf, 'PASSPORT_BIO');
    expect(passport.r).toMatchObject({
      outcome: 'OK',
      preview_screen: 'NOT_APPLICABLE',
      preview_framing: 'TD3_MRZ_BAND',
    });
    const noPreview = await run(plainPdf(), 'MOTIVATION_LETTER', 'application/pdf', {
      want_text: true,
      preview_put_url: undefined,
      preview_put_headers: undefined,
    });
    expect(noPreview.r).toMatchObject({ outcome: 'OK', preview_screen: 'NOT_APPLICABLE', preview_pages: 0 });
  });

  it('KNOWN_RESIDUAL (H-1, accepted): a raster passport on an A4 page in a diploma slot is not caught by the screen (1 preview; the model reads it blind and the judge rejects it)', async () => {
    const { r } = await run(bioPagePdf(1684, 1191).pdf, 'HIGH_SCHOOL_CERT_FINAL');
    expect(r).toMatchObject({ outcome: 'OK', preview_screen: 'CLEAR', preview_pages: 1 });
  });
});
