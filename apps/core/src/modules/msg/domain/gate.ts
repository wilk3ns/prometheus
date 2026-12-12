/**
 * The send-time purpose gate of the outbox (TC-19 F-19, TC-20 section 4 / founder override FO-T6-3). Pure: the facts are read by the store,
 * the decision is made here, and it is made AGAIN at dispatch (a withdrawal between enqueue and send must win).
 *
 * MARKETING keeps exactly these gates and NO age gate: the latest `consent_record` for the channel is `granted = true` (a later withdrawal
 * IS a later row, so "latest" covers it), no `email_suppression` row exists (deliverability), and an email carries a List-Unsubscribe
 * (also a table CHECK). Other purposes are only subject to the deliverability suppression.
 */
export type Purpose = 'TRANSACTIONAL' | 'SECURITY' | 'DISCREPANCY' | 'FEEDBACK' | 'MARKETING';
export type OutboxChannel = 'EMAIL' | 'TELEGRAM' | 'IN_APP';

export interface GateFacts {
  readonly purpose: Purpose;
  readonly channel: OutboxChannel;
  /** The latest `identity.consent_record.granted` for `MARKETING_<CHANNEL>`; `null` when the applicant never answered. */
  readonly latestMarketingConsent: boolean | null;
  readonly emailSuppressed: boolean;
  readonly listUnsubscribe: boolean;
}

export type GateReason =
  | 'MARKETING_CONSENT_MISSING'
  | 'MARKETING_CONSENT_WITHDRAWN'
  | 'EMAIL_SUPPRESSED'
  | 'MARKETING_WITHOUT_UNSUBSCRIBE';

export type GateDecision = { readonly send: true } | { readonly send: false; readonly reason: GateReason };

export function decideSend(f: GateFacts): GateDecision {
  if (f.channel === 'EMAIL' && f.emailSuppressed) return { send: false, reason: 'EMAIL_SUPPRESSED' };
  if (f.purpose !== 'MARKETING') return { send: true };
  if (f.latestMarketingConsent === null) return { send: false, reason: 'MARKETING_CONSENT_MISSING' };
  if (!f.latestMarketingConsent) return { send: false, reason: 'MARKETING_CONSENT_WITHDRAWN' };
  if (f.channel === 'EMAIL' && !f.listUnsubscribe)
    return { send: false, reason: 'MARKETING_WITHOUT_UNSUBSCRIBE' };
  return { send: true };
}
