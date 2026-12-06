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
  /** Every `/ByteRange` of the document reaches the last byte: no unsigned incremental-save bytes follow. */
  readonly byteRangeCoversEof: boolean;
}

export async function inspectPdf(jobDir: string, file: string, size: number): Promise<PdfFacts> {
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
    byteRangeCoversEof:
      byteRanges.length > 0 && byteRanges.every((r) => r.length === 4 && (r[2] ?? 0) + (r[3] ?? 0) === size),
  };
}

/** `pdfsig -nocert`: the CMS digest of EVERY signature matches the signed bytes. Trust anchors are NOT evaluated (see `pades_present`). */
export async function signaturesDigestValid(jobDir: string, file: string): Promise<boolean> {
  try {
    const r = await runTool('pdfsig', ['-nocert', file], jobDir, { acceptExit: [0, 1, 2] });
    const text = r.stdout.toString('utf8');
    const verdicts = [...text.matchAll(/Signature Validation:\s*(.+)/g)].map((m) => m[1] ?? '');
    return verdicts.length > 0 && verdicts.every((v) => /Signature is Valid/i.test(v));
  } catch {
    return false;
  }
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
