import type { RequirementCode } from '../../../durable/durable-types.js';

/**
 * Where engineering hears of a problem only it can fix (TC-18 3.3, architect A-4): ONE ops-owned port for every module. The union is
 * closed per category and every summary is PII-free by type (public product data, ids, counts, reason codes); a new category is a
 * deliberate edit here, never a free-form record built at the call site.
 */
export type IncidentKey = string & { readonly __brand: 'IncidentKey' };

/** The only constructor of a dedupe key: `<KIND>:<subject>`, one OPEN ticket per key (`uq_ops_ticket_open_dedupe`). */
export function incidentKey(kind: 'REQ_UNCLASSIFIED', requirementCode: RequirementCode): IncidentKey;
export function incidentKey(kind: 'DOC_REDRIVE', documentId: string): IncidentKey;
export function incidentKey(kind: 'BOUNCE', deliveryGroupKey: string): IncidentKey;
export function incidentKey(kind: 'PADES_FAULT', reason: PadesFaultReason, utcDay: string): IncidentKey;
export function incidentKey(kind: string, subject: string, extra?: string): IncidentKey {
  const key = extra === undefined ? `${kind}:${subject}` : `${kind}:${subject}:${extra}`;
  if (key.length > 200) throw new RangeError('incident key too long');
  return key as IncidentKey;
}

export type PadesFaultReason = 'CRYPTO_ENV_FAULT' | 'QPDF_WARNINGS' | 'TOOL_FAILURE';

export type Incident =
  | {
      readonly priority: 'P1';
      readonly category: 'REQUIREMENT_CODE_UNCLASSIFIED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly requirementCode: RequirementCode; readonly registryVersion: number };
    }
  | {
      readonly priority: 'P1';
      readonly category: 'DOCUMENT_REDRIVE_EXHAUSTED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly documentId: string; readonly runs: number };
    }
  | {
      /** Every row of a critical delivery group hard-bounced: the portal fallback is the only channel left (TC-19 F-19). */
      readonly priority: 'P1';
      readonly category: 'EMAIL_HARD_BOUNCE';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly groupKey: string; readonly recipients: number };
    }
  | {
      /** The signed-PDF gate hit a fault that is the platform's, not the document's (TC-23): once per reason per UTC day. */
      readonly priority: 'P1';
      readonly category: 'PADES_GATE_FAULT';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly reason: PadesFaultReason; readonly day: string };
    };

export interface IncidentSinkPort {
  raise(incident: Incident): Promise<void>;
}
