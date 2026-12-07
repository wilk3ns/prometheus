import type { DocumentReasonCode } from '@prometheus/contracts';
import type { Verdict } from '../domain/document-judge.js';

/**
 * A {@link Verdict} as a durable step output: the validity date is epoch-ms (a plain date string is not a Durable value). It is
 * converted at the step boundary only; the domain keeps its `YYYY-MM-DD`.
 */
export type DurableVerdict =
  | { readonly status: 'VALIDATED'; readonly expiresOnMs: number | null }
  | { readonly status: 'REJECTED' | 'NEEDS_HUMAN_GLANCE'; readonly reasons: readonly DocumentReasonCode[] };

export function toDurableVerdict(v: Verdict): DurableVerdict {
  if (v.status !== 'VALIDATED') return { status: v.status, reasons: v.reasons };
  return {
    status: 'VALIDATED',
    expiresOnMs: v.expiresOn === null ? null : Date.parse(`${v.expiresOn}T00:00:00Z`),
  };
}

export function fromDurableVerdict(v: DurableVerdict): Verdict {
  if (v.status !== 'VALIDATED') return { status: v.status, reasons: v.reasons };
  return {
    status: 'VALIDATED',
    reasons: [],
    expiresOn: v.expiresOnMs === null ? null : new Date(v.expiresOnMs).toISOString().slice(0, 10),
  };
}
