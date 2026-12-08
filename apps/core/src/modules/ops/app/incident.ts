import type { TxScope } from '@prometheus/db';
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
export function incidentKey(kind: 'NOTICE_EXHAUSTED', dedupeKey: string): IncidentKey;
export function incidentKey(kind: 'BOUNCE', deliveryGroupKey: string): IncidentKey;
export function incidentKey(kind: 'EMAIL_ROW', outboxId: string, code: string): IncidentKey;
export function incidentKey(kind: 'RECEIPT_AGE', deliveryGroupKey: string, level: 'P1' | 'P0'): IncidentKey;
export function incidentKey(kind: 'RECEIPT_NO_RECIPIENT', orderId: string): IncidentKey;
export function incidentKey(kind: string, subject: string, extra?: string): IncidentKey {
  const key = extra === undefined ? `${kind}:${subject}` : `${kind}:${subject}:${extra}`;
  if (key.length > 200) throw new RangeError('incident key too long');
  return key as IncidentKey;
}

export type Incident =
  | {
      /** A WF-07 notice could not be enqueued after its retry budget: the message is LOST until Ops re-drives it. */
      readonly priority: 'P1';
      readonly category: 'NOTICE_SEND_EXHAUSTED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly kind: string; readonly dedupeKey: string };
    }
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
      /**
       * One e-mail row failed for a reason only engineering can fix (TC-26 section 1): the receipt's source changed after the promise
       * (`RENDER_SOURCE_CHANGED`) or the provider holds other bytes under its idempotency key (`IDEMPOTENCY_CONFLICT`).
       */
      readonly priority: 'P1';
      readonly category: 'EMAIL_ROW_FAILED';
      readonly dedupeKey: IncidentKey;
      readonly summary: {
        readonly code: 'RENDER_SOURCE_CHANGED' | 'IDEMPOTENCY_CONFLICT';
        readonly outboxId: string;
        readonly templateKey: string;
        readonly orderId: string | null;
      };
    }
  | {
      /** A VÕS § 55 receipt group is older than 60 s and no mail of it has reached the provider (T4 M-l, TC-26 F-1). */
      readonly priority: 'P1';
      readonly category: 'RECEIPT_NOT_SENT';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly groupKey: string; readonly orderId: string; readonly ageS: number };
    }
  | {
      /** A VÕS § 55 receipt group is still undelivered 15 minutes after it was enqueued: the legal proof is missing (T4 M-l). */
      readonly priority: 'P0';
      readonly category: 'RECEIPT_UNDELIVERED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly groupKey: string; readonly orderId: string; readonly ageS: number };
    }
  | {
      /** A paid order has no address to send its VÕS § 55 receipt to; the obligation settled without a mail. */
      readonly priority: 'P1';
      readonly category: 'RECEIPT_NO_RECIPIENT';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly orderId: string };
    };

export interface IncidentSinkPort {
  /** Own transaction (a standalone statement). */
  raise(incident: Incident): Promise<void>;
  /**
   * The caller's transaction (TC-25 R-2): the ticket commits or rolls back with the state change that caused it, so a rolled-back request
   * leaves no ticket. Never catches: a failing ticket write fails the caller's transaction.
   */
  raiseIn(tx: TxScope, incident: Incident): Promise<void>;
}
