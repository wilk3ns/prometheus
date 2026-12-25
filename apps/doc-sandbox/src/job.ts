import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { assertProducedType, download, TooLarge, upload } from './blob.js';
import { scan } from './clamd.js';
import type { SandboxConfig } from './config.js';
import { sniff, type Kind } from './magic.js';
import { decodePng, encodePng, MAX_PIXELS, pngHeader, PngUnsupported, type Bitmap } from './png.js';
import { classifyPades } from './pades-runner.js';
import { classifyPadesSafely, decidePades, padesLogLine } from './pades-verdict.js';
import type { UploadLink } from './put-headers.js';
import { inspectPdf, pageOneText, pdfText } from './pdf-inspect.js';
import { screenPreview, type PreviewScreen } from './prescreen.js';
import {
  decodeJpeg,
  encodeJpeg,
  framingOf,
  maskTd3,
  parsePpm,
  PdfBuilder,
  RasterRefused,
  type Framing,
} from './raster.js';
import { runTool, ToolFailure } from './tools.js';

/** The job envelope as the sandbox sees it (validated by hand: this app imports nothing from the monorepo). */
export interface JobRequest {
  readonly job_id: string;
  readonly input_url: string;
  readonly declared_sha256: string;
  readonly declared_mime: Kind;
  readonly declared_type: string;
  /** The upload targets, each URL paired with its headers; no preview is wanted when `preview_put` is absent. */
  readonly clean_put: UploadLink;
  readonly preview_put: UploadLink | undefined;
  readonly want_text: boolean;
  readonly max_pages: number;
}

export type RejectCode =
  | 'MAGIC_BYTES_MISMATCH'
  | 'INFECTED'
  | 'SIGNED_PDF_ACTIVE_CONTENT'
  | 'INPUT_SHA256_MISMATCH'
  | 'INPUT_TOO_LARGE'
  | 'TOO_MANY_PAGES'
  | 'PIXEL_LIMIT'
  | 'PDF_UNPARSABLE'
  | 'PROCESSING_LIMIT';

export type JobResult =
  | {
      readonly outcome: 'OK';
      readonly input_sha256: string;
      readonly out_sha256: string;
      readonly out_size_bytes: number;
      readonly out_mime: Kind;
      readonly preview_sha256: string | null;
      readonly preview_framing: 'NOT_APPLICABLE' | Framing;
      readonly preview_screen: PreviewScreen;
      readonly pades_present: boolean;
      readonly pages: number;
      readonly preview_pages: number;
      readonly extracted_text: string | null;
    }
  | { readonly outcome: 'REJECTED'; readonly reject_code: RejectCode; readonly input_sha256: string | null };

export const MAX_INPUT_BYTES = 15_728_640;
export const PASSPORT_TYPE = 'PASSPORT_BIO';
const PASSPORT_MAX_PAGES = 4;
const MAX_TEXT_BYTES = 65_536;
const DPI = 200;
const MAX_EDGE_PX = 10_000;
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

const reject = (code: RejectCode, input: string | null): JobResult => ({
  outcome: 'REJECTED',
  reject_code: code,
  input_sha256: input,
});

/**
 * One job, end to end (ENG-T5 5.1). Nothing the document contains is trusted or executed: it is downloaded under a byte cap,
 * hashed, type-sniffed at offset 0, scanned, then parsed ONLY by resource-limited child processes. The output is either the
 * original bytes of a cryptographically verified, clean, signed PDF (Track 2) or a document REBUILT from pixels (Track 1).
 */
export async function runJob(config: SandboxConfig, job: JobRequest): Promise<JobResult> {
  const dir = join(config.jobsDir, job.job_id);
  await mkdir(dir, { mode: 0o700 });
  try {
    return await processJob(config, job, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function processJob(config: SandboxConfig, job: JobRequest, dir: string): Promise<JobResult> {
  const input = join(dir, 'in');
  let fetched: { bytes: number; sha256: string };
  try {
    fetched = await download(job.input_url, input, MAX_INPUT_BYTES, config.blobHosts);
  } catch (error) {
    if (error instanceof TooLarge) return reject('INPUT_TOO_LARGE', null);
    throw error;
  }
  const inputSha = fetched.sha256;
  if (inputSha !== job.declared_sha256) return reject('INPUT_SHA256_MISMATCH', inputSha);
  const bytes = await readFile(input);
  const kind = sniff(bytes);
  if (kind === undefined || kind !== job.declared_mime) return reject('MAGIC_BYTES_MISMATCH', inputSha);
  if ((await scan(config.clamdHost, config.clamdPort, input)) === 'INFECTED')
    return reject('INFECTED', inputSha);
  try {
    return kind === 'application/pdf'
      ? await pdfJob(config, job, dir, input, bytes, inputSha)
      : await imageJob(config, job, bytes, kind, inputSha);
  } catch (error) {
    if (error instanceof RasterRefused) return reject(error.code, inputSha);
    if (error instanceof PngUnsupported) return reject('PDF_UNPARSABLE', inputSha);
    if (error instanceof ToolFailure && error.exitCode !== null && !error.timedOut)
      return reject('PDF_UNPARSABLE', inputSha);
    throw error;
  }
}

async function imageJob(
  config: SandboxConfig,
  job: JobRequest,
  bytes: Buffer,
  kind: Kind,
  inputSha: string,
): Promise<JobResult> {
  if (kind === 'image/png') {
    const { width, height } = pngHeader(bytes);
    if (width * height > MAX_PIXELS || width > MAX_EDGE_PX || height > MAX_EDGE_PX)
      return reject('PIXEL_LIMIT', inputSha);
  }
  const bitmap = kind === 'image/png' ? decodePng(bytes) : decodeJpeg(bytes);
  // re-encoding from pixels is the CDR: EXIF, ICC profiles, comments, thumbnails and trailing bytes do not survive
  const clean = kind === 'image/png' ? encodePng(bitmap) : encodeJpeg(bitmap, 90);
  return finishRaster(config, job, {
    inputSha,
    cleanBytes: clean,
    cleanMime: kind,
    first: bitmap,
    pages: 1,
    pades: false,
    text: null,
    pageOneText: null,
  });
}

async function pdfJob(
  config: SandboxConfig,
  job: JobRequest,
  dir: string,
  input: string,
  bytes: Buffer,
  inputSha: string,
): Promise<JobResult> {
  const facts = await inspectPdf(dir, input);
  const passport = job.declared_type === PASSPORT_TYPE;
  const pageCap = passport ? PASSPORT_MAX_PAGES : Math.min(job.max_pages, 50);
  if (facts.pages > pageCap) return reject('TOO_MANY_PAGES', inputSha);
  const pxW = (facts.maxBoxPoints.width / 72) * DPI;
  const pxH = (facts.maxBoxPoints.height / 72) * DPI;
  if (pxW > MAX_EDGE_PX || pxH > MAX_EDGE_PX || pxW * pxH > MAX_PIXELS)
    return reject('PIXEL_LIMIT', inputSha);
  const text = job.want_text ? await pdfText(dir, input, MAX_TEXT_BYTES) : null;
  // the text layer of page 1 is read only when a preview of a general document is wanted (it feeds the MRZ screen, never the response)
  const screenText = !passport && job.preview_put !== undefined ? await pageOneText(dir, input) : null;

  if (facts.hasSignature) {
    // a signed PDF with ANY active key is refused, whatever else it is
    if (facts.activeKeys.length > 0) return reject('SIGNED_PDF_ACTIVE_CONTENT', inputSha);
    const decision = decidePades(await classifyPadesSafely(() => classifyPades(dir, input, bytes, facts)));
    console.error(JSON.stringify(padesLogLine(decision, randomUUID())));
    if (decision.action === 'REJECT') return reject(decision.code, inputSha);
    if (decision.action === 'TRACK_2') {
      // Track 2: verified + clean -> the ORIGINAL bytes, never mutated (pades_present is NOT proof of authenticity: no trust anchor)
      const first = await renderPage(dir, input, 1);
      return finishRaster(config, job, {
        inputSha,
        cleanBytes: bytes,
        cleanMime: 'application/pdf',
        first,
        pages: facts.pages,
        pades: true,
        text,
        pageOneText: screenText,
      });
    }
    // a signature that fails any gate (TC-23) with a clean AST falls closed to Track 1: the signature is dropped, not trusted
  }

  // Track 1: rasterise at 200 DPI and rebuild: hidden text, scripts, attachments and incremental saves cannot survive pixels
  const builder = new PdfBuilder(DPI);
  let first: Bitmap | undefined;
  for (let page = 1; page <= facts.pages; page += 1) {
    const bitmap = await renderPage(dir, input, page);
    first ??= bitmap;
    builder.addPage(encodeJpeg(bitmap, 85), bitmap.width, bitmap.height);
  }
  if (first === undefined) return reject('PDF_UNPARSABLE', inputSha);
  return finishRaster(config, job, {
    inputSha,
    cleanBytes: builder.finish(),
    cleanMime: 'application/pdf',
    first,
    pages: facts.pages,
    pades: false,
    text,
    pageOneText: screenText,
  });
}

/** One page at 200 DPI as a bitmap (`mutool draw`, forced RGB, PPM on stdout). */
async function renderPage(dir: string, input: string, page: number): Promise<Bitmap> {
  const r = await runTool(
    'mutool',
    ['draw', '-q', '-r', String(DPI), '-c', 'rgb', '-F', 'ppm', '-o', '-', input, String(page)],
    dir,
    {
      maxStdoutBytes: 400 * 1024 * 1024,
    },
  );
  return parsePpm(r.stdout);
}

interface Raster {
  readonly inputSha: string;
  readonly cleanBytes: Buffer;
  readonly cleanMime: Kind;
  readonly first: Bitmap;
  readonly pages: number;
  readonly pades: boolean;
  readonly text: string | null;
  /** Text layer of page 1 (PDF, general document with a wanted preview), for the MRZ screen only. */
  readonly pageOneText: string | null;
}

/** Builds the preview (page 1, masked for a passport; screened for anything else), uploads both objects and reports hashes. */
async function finishRaster(config: SandboxConfig, job: JobRequest, r: Raster): Promise<JobResult> {
  let previewSha: string | null = null;
  let framing: 'NOT_APPLICABLE' | Framing = 'NOT_APPLICABLE';
  let previewBytes: Buffer | undefined;
  let screen: PreviewScreen = 'NOT_APPLICABLE';
  if (job.declared_type === PASSPORT_TYPE) {
    framing = framingOf(r.first.width, r.first.height);
    // ID-1 is a domestic ID card, any other shape is unreadable for our purposes: NO preview exists, so no model can see the page
    if (framing === 'TD3_MRZ_BAND' && job.preview_put !== undefined)
      previewBytes = encodeJpeg(maskTd3(r.first), 95);
  } else if (job.preview_put !== undefined) {
    // a page that looks like an ID card, or whose text layer carries a machine readable zone, gets NO preview: no model can see it
    screen = screenPreview(r.first.width, r.first.height, r.pageOneText);
    if (screen === 'CLEAR') previewBytes = encodeJpeg(r.first, 85);
  }
  const previewLink = previewBytes === undefined ? undefined : job.preview_put;
  assertProducedType(job.clean_put, r.cleanMime);
  if (previewLink !== undefined) assertProducedType(previewLink, 'image/jpeg');
  await upload(job.clean_put, r.cleanBytes, config.blobHosts);
  if (previewBytes !== undefined && previewLink !== undefined) {
    await upload(previewLink, previewBytes, config.blobHosts);
    previewSha = sha(previewBytes);
  }
  return {
    outcome: 'OK',
    input_sha256: r.inputSha,
    out_sha256: sha(r.cleanBytes),
    out_size_bytes: r.cleanBytes.length,
    out_mime: r.cleanMime,
    preview_sha256: previewSha,
    preview_framing: framing,
    preview_screen: screen,
    pades_present: r.pades,
    pages: r.pages,
    preview_pages: previewBytes === undefined ? 0 : 1,
    extracted_text: r.text,
  };
}

/** Everything left in the jobs directory after a job: the wipe must have removed it all. */
export async function jobsDirResidue(jobsDir: string): Promise<string[]> {
  try {
    return await readdir(jobsDir);
  } catch {
    return [];
  }
}
