import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  gateActiveContent,
  gatePdfsig,
  gateRender,
  gateRevisionDiff,
  gateSignatureShape,
  signatureDicts,
  type GateResult,
  type SignaturePath,
} from './pades-gates.js';
import { type PdfFacts } from './pdf-inspect.js';
import { parseQpdfJson, parseShowXref, type QDoc, type Xref } from './qpdf-model.js';
import { runTool, ToolFailure } from './tools.js';

/**
 * Runs the Track-2 gates of TC-23 on one signed PDF: the only place the pure gates meet the tools (`qpdf`, `mutool`, `pdfsig`). Cheapest
 * gate first; the first failure is the verdict (`TRACK_1`, or `REJECTED` for active content). Nothing from the document is executed
 * and nothing is repaired: qpdf exiting 3 (it recovered from damage) is refused by the structural gates.
 */
export const PDFSIG_NSS_DB = 'sql:/opt/pdfsig-nssdb';
const PREFIX_FILE = 'prefix.pdf';
const JSON_ARGS = ['--json=2', '--json-stream-data=none'] as const;
const DPI = 200;

export type PadesVerdict = GateResult<{ path: SignaturePath }>;

const toolFailure = { ok: false, outcome: 'TRACK_1', reason: 'TOOL_FAILURE' } as const;

/** Gate i, iv, then (B-LT) ii+iii and v, then vi: Track 2 only when every applicable gate passes. */
export async function classifyPades(
  dir: string,
  file: string,
  bytes: Buffer,
  facts: PdfFacts,
): Promise<PadesVerdict> {
  const shape = gateSignatureShape(bytes, signatureDicts(facts.qdoc));
  if (!shape.ok) return shape;
  const active = gateActiveContent(facts.activeKeys);
  if (!active.ok) return active;
  let cryptoFile = file;
  if (shape.path === 'B-LT') {
    await writeFile(join(dir, PREFIX_FILE), bytes.subarray(0, shape.end1));
    const diff = await runRevisionDiff(dir, file, PREFIX_FILE, facts);
    if (!diff.ok) return diff;
    const render = await runRender(dir, file, PREFIX_FILE);
    if (!render.ok) return render;
    cryptoFile = PREFIX_FILE;
  }
  const crypto = await runPdfsig(dir, cryptoFile);
  return crypto.ok ? { ok: true, path: shape.path } : crypto;
}

async function qpdfView(dir: string, file: string): Promise<{ doc: QDoc; xref: Xref } | null> {
  try {
    const json = await runTool('qpdf', [...JSON_ARGS, file], dir, { maxStdoutBytes: 32 * 1024 * 1024 });
    const xref = await runTool('qpdf', ['--show-xref', file], dir, { maxStdoutBytes: 4 * 1024 * 1024 });
    return {
      doc: parseQpdfJson(JSON.parse(json.stdout.toString('utf8'))),
      xref: parseShowXref(xref.stdout.toString('utf8')),
    };
  } catch (error) {
    if (error instanceof ToolFailure) return null;
    throw error;
  }
}

/** Gates ii + iii: both qpdf runs must exit 0 (exit 3 = recovered damage = QPDF_WARNINGS), then the pure diff. */
export async function runRevisionDiff(
  dir: string,
  full: string,
  prefix: string,
  facts: PdfFacts,
): Promise<GateResult> {
  if (facts.qpdfWarnings) return { ok: false, outcome: 'TRACK_1', reason: 'QPDF_WARNINGS' };
  const [a, b] = [await qpdfView(dir, prefix), await qpdfView(dir, full)];
  if (a === null || b === null) return { ok: false, outcome: 'TRACK_1', reason: 'QPDF_WARNINGS' };
  return gateRevisionDiff({ o1: a.doc, x1: a.xref, o2: b.doc, x2: b.xref });
}

async function pixmapSha(dir: string, file: string): Promise<string> {
  const r = await runTool(
    'mutool',
    ['draw', '-q', '-r', String(DPI), '-c', 'rgb', '-F', 'ppm', '-o', '-', file, '1'],
    dir,
  );
  return createHash('sha256').update(r.stdout).digest('hex');
}

/** Gate v: page 1 of the prefix and of the full file render to identical pixmaps at 200 DPI. */
export async function runRender(dir: string, full: string, prefix: string): Promise<GateResult> {
  try {
    return gateRender(await pixmapSha(dir, prefix), await pixmapSha(dir, full));
  } catch (error) {
    if (error instanceof ToolFailure) return toolFailure;
    throw error;
  }
}

/** Gate vi: `pdfsig -nocert` against the empty read-only NSS database baked into the image (no writable HOME, no tmpfs DB). */
export async function runPdfsig(dir: string, file: string): Promise<GateResult> {
  try {
    const r = await runTool('pdfsig', ['-nocert', '-nssdir', PDFSIG_NSS_DB, file], dir, {
      acceptExit: [0, 1, 2],
    });
    return gatePdfsig({
      stdout: r.stdout.toString('utf8'),
      stderr: r.stderr,
      timedOut: false,
      exitAllowed: true,
    });
  } catch (error) {
    if (error instanceof ToolFailure) {
      return gatePdfsig({ stdout: '', stderr: '', timedOut: error.timedOut, exitAllowed: false });
    }
    throw error;
  }
}
