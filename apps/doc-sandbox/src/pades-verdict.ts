import { type GateReason, type SignaturePath } from './pades-gates.js';
import { type PadesVerdict } from './pades-runner.js';

/**
 * What the sandbox DOES with a PAdES verdict (TC-23, architect A-5): an exhaustive switch over the three outcomes, with every failure
 * mode of the classifier itself folded into a Track-1 `TOOL_FAILURE` (a parser that throws on a hostile file is a refusal of the
 * signature, never a failed upload). The log line is the metric source: no wire contract changes.
 */
export type PadesDecision =
  | { readonly action: 'TRACK_2'; readonly path: SignaturePath }
  | { readonly action: 'REJECT'; readonly code: 'SIGNED_PDF_ACTIVE_CONTENT' }
  | { readonly action: 'TRACK_1'; readonly reason: GateReason };

/** Reasons that are the platform's fault, not the document's: a rate above zero is an alert (a broken NSS db, a qpdf upgrade, an OOM). */
export const PADES_FAULT_REASONS: ReadonlySet<GateReason> = new Set<GateReason>([
  'CRYPTO_ENV_FAULT',
  'QPDF_WARNINGS',
  'TOOL_FAILURE',
]);

export function decidePades(verdict: PadesVerdict): PadesDecision {
  if (verdict.ok) return { action: 'TRACK_2', path: verdict.path };
  switch (verdict.outcome) {
    case 'REJECTED':
      return { action: 'REJECT', code: 'SIGNED_PDF_ACTIVE_CONTENT' };
    case 'TRACK_1':
      return { action: 'TRACK_1', reason: verdict.reason };
  }
}

/** Runs the classifier; anything it throws is a `TOOL_FAILURE` verdict (Track 1), not an exception that fails the whole job. */
export async function classifyPadesSafely(run: () => Promise<PadesVerdict>): Promise<PadesVerdict> {
  try {
    return await run();
  } catch {
    return { ok: false, outcome: 'TRACK_1', reason: 'TOOL_FAILURE' };
  }
}

/** One structured line per signed PDF: reasons and the path only (never a byte, a name or a URL). P1 for a platform fault. */
export function padesLogLine(decision: PadesDecision, jobId: string): Record<string, unknown> {
  // `jobId` is an opaque per-job uuid: an uploader can trigger these faults on purpose, so an alert counts DISTINCT jobs and never pages on one (TC-25 R-4)
  const base = { service: 'doc-sandbox', event: 'PADES_CLASSIFIED', jobId };
  switch (decision.action) {
    case 'TRACK_2':
      return { ...base, track: 2, path: decision.path };
    case 'REJECT':
      return { ...base, track: 1, outcome: 'REJECTED', code: decision.code };
    case 'TRACK_1':
      return {
        ...base,
        track: 1,
        reason: decision.reason,
        ...(PADES_FAULT_REASONS.has(decision.reason)
          ? { severity: 'P1', alert: 'PADES_PLATFORM_FAULT' }
          : {}),
      };
  }
}
