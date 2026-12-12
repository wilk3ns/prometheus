import { parseQpdfJson, type QDoc } from './qpdf-model.js';
import { runTool, ToolFailure } from './tools.js';

/**
 * Structural inspection of an UNTRUSTED PDF through `qpdf --json` (every object, `/ObjStm` contents included) and `pdfsig`.
 * Only facts leave this file: active-content keys found, whether a signature exists, whether its CMS digest verifies, and
 * whether its `/ByteRange` reaches end of file. Nothing is repaired and nothing from the document is executed.
 */
export const ACTIVE_KEYS: readonly string[] = [
  '/JavaScript',
  '/JS',
  '/OpenAction',
  '/AA',
  '/Launch',
  '/RichMedia',
  '/EmbeddedFiles',
  '/Filespec',
  '/SubmitForm',
  '/ImportData',
  '/GoToR',
  '/GoToE',
  '/XFA',
  '/Encrypt',
];

export interface PdfFacts {
  readonly pages: number;
  /** Largest page box in points (width, height): bounds the raster size before it is made. */
  readonly maxBoxPoints: { readonly width: number; readonly height: number };
  readonly activeKeys: readonly string[];
  readonly hasSignature: boolean;
  /** The parsed `qpdf --json=2 --json-stream-data=none` of the whole file (the PAdES gates read it; TC-23). */
  readonly qdoc: QDoc;
  /** qpdf exited 3 (recovered from damage): the structural PAdES gates refuse such a file (QPDF_WARNINGS). */
  readonly qpdfWarnings: boolean;
}

export async function inspectPdf(jobDir: string, file: string): Promise<PdfFacts> {
  const json = await runTool('qpdf', ['--json=2', '--json-stream-data=none', file], jobDir, {
    maxStdoutBytes: 32 * 1024 * 1024,
    acceptExit: [0, 3],
  });
  const doc: unknown = JSON.parse(json.stdout.toString('utf8'));
  const found = new Set<string>();
  const byteRanges: number[][] = [];
  let boxW = 0;
  let boxH = 0;
  const walk = (node: unknown, key?: string): void => {
    if (typeof node === 'string') {
      if (ACTIVE_KEYS.includes(node)) found.add(node);
      return;
    }
    if (Array.isArray(node)) {
      if (key === '/ByteRange' && node.every((n) => typeof n === 'number')) byteRanges.push(node);
      if (key === '/MediaBox' && node.length === 4 && node.every((n) => typeof n === 'number')) {
        const [a, b, c, d] = node as [number, number, number, number];
        boxW = Math.max(boxW, Math.abs(c - a));
        boxH = Math.max(boxH, Math.abs(d - b));
      }
      for (const n of node) walk(n, key);
      return;
    }
    if (typeof node === 'object' && node !== null) {
      for (const [k, v] of Object.entries(node)) {
        if (ACTIVE_KEYS.includes(k)) found.add(k);
        walk(v, k);
      }
    }
  };
  walk(doc);
  const root = doc as { pages?: unknown[]; encrypt?: { encrypted?: boolean } };
  const pageCount = Array.isArray(root.pages) ? root.pages.length : 0;
  if (root.encrypt?.encrypted === true) found.add('/Encrypt');
  if (pageCount === 0) throw new ToolFailure('the PDF has no pages', null, false);
  return {
    pages: pageCount,
    maxBoxPoints: { width: boxW, height: boxH },
    activeKeys: [...found].sort(),
    hasSignature: byteRanges.length > 0,
    qdoc: parseQpdfJson(doc),
    qpdfWarnings: json.exitCode === 3,
  };
}

const LT = 0x3c;
const GT = 0x3e;
const isHex = (b: number): boolean =>
  (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);

/**
 * The gap rule of a `/ByteRange` (TC-14 HIGH-4, TC-23 gate i). `[a b c d]` signs bytes `a..a+b` and `c..c+d`; the range is sound only when
 *  - it has four non-negative integers, `a === 0` (no unsigned prefix is shifted in front of the signed bytes) and `c + d` is inside the file,
 *  - the gap `[a+b, c)` is NON-EMPTY and is exactly one hex string `<...>` (the `/Contents` placeholder): a wider gap could hide a whole
 *    unsigned object (an `/OpenAction`, an embedded file) that the digest does not cover.
 * Whether anything follows the signed bytes is NOT decided here: gate i classifies `c + d === file size` as PAdES-B-B and a shorter range as
 * a B-LT candidate. A failure falls the document to Track 1 (rebuilt from pixels), never to a rejection.
 */
export function byteRangeGapSound(bytes: Uint8Array, r: readonly number[]): boolean {
  if (r.length !== 4 || !r.every((n) => Number.isInteger(n) && n >= 0)) return false;
  const [a, b, c, d] = r as [number, number, number, number];
  if (a !== 0 || a + b >= c || c + d > bytes.length) return false;
  if (bytes[b] !== LT || bytes[c - 1] !== GT) return false;
  for (let i = b + 1; i < c - 1; i += 1) if (!isHex(bytes[i] ?? 0)) return false;
  return true;
}

export async function pdfText(jobDir: string, file: string, maxBytes: number): Promise<string> {
  const r = await runTool('mutool', ['draw', '-q', '-F', 'text', '-o', '-', file], jobDir, {
    maxStdoutBytes: 4 * 1024 * 1024,
  });
  const text = r.stdout.toString('utf8').replace(/\0/g, '');
  return Buffer.from(text, 'utf8')
    .subarray(0, maxBytes)
    .toString('utf8')
    .replace(/\uFFFD$/, '');
}

/**
 * The text layer of page 1 only (`pdftotext -f 1 -l 1`), bounded: the MRZ pre-screen reads it, nothing returns it. A tool failure
 * propagates (the job is refused PDF_UNPARSABLE): a page we cannot screen is not previewed.
 */
export async function pageOneText(jobDir: string, file: string): Promise<string> {
  const r = await runTool('pdftotext', ['-f', '1', '-l', '1', '-q', file, '-'], jobDir, {
    maxStdoutBytes: 1024 * 1024,
  });
  return r.stdout.toString('utf8').replace(/\0/g, '');
}
