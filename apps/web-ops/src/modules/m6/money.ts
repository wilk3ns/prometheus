import { apiPath } from '@prometheus/api-client';
import { queryOptions } from '@tanstack/preact-query';
import { api } from '../../api';

/**
 * Module 6 money reads and their rules as the ops-api serves them (apps/core/src/modules/admin `http/routes.ts` REFUND_REQUESTS_LIST /
 * REFUND_REQUEST_APPROVE, `app/manual-refund-service.ts`, `app/order-ops-services.ts`). No amount is computed here: the queue's amounts are
 * the server's cents; a manual refund amount is what the operator types, converted to cents digit by digit. Who may approve what is the
 * database's answer (`commerce.refund_approve_core`), rendered from the refusal it gives.
 */

/** Mirrors of `@prometheus/contracts` money-caps (kept out of the bundle: contracts is a zod module); `test/mc3.test.tsx` pins them equal. */
export const MANUAL_REFUND_MAX_CENTS = 100_000;
export const MANUAL_REFUND_REASON_CODES = [
  'GOODWILL_DELAY',
  'DUPLICATE_CHARGE',
  'TECH_FAILURE_VOICE_OR_VAULT',
  'WIKI_ERROR_POST_PAY',
  'OPS_ESCALATION_APPROVED',
  'LEGAL_WITHDRAWAL',
] as const;
export type ManualRefundReasonCode = (typeof MANUAL_REFUND_REASON_CODES)[number];

export const REASON_LABEL: Readonly<Record<ManualRefundReasonCode, string>> = {
  GOODWILL_DELAY: 'Goodwill: delay on our side',
  DUPLICATE_CHARGE: 'Duplicate charge',
  TECH_FAILURE_VOICE_OR_VAULT: 'Technical failure (voice or vault)',
  WIKI_ERROR_POST_PAY: 'Wiki error found after payment',
  OPS_ESCALATION_APPROVED: 'Ops escalation, approved',
  LEGAL_WITHDRAWAL: 'Legal withdrawal',
};

export interface PendingRefund {
  readonly id: string;
  readonly category: string;
  readonly group_key: string;
  readonly amount_eur_cents: number | null;
  readonly age_seconds: number;
  readonly legs: number;
}

export interface RefundApproved {
  readonly request_id: string;
  readonly newly_approved: number;
  readonly legs: number;
}

export interface ManualRefundResult {
  readonly request_id: string;
  readonly status: 'APPROVED' | 'PENDING_APPROVAL';
  readonly queued_reason?: 'CAP_EXCEEDED' | 'ROLE_REQUEST_ONLY' | 'APPROVER_REFUSED';
  readonly created: boolean;
}

export const pendingRefundsQuery = queryOptions({
  queryKey: ['m6', 'refunds'] as const,
  queryFn: ({ signal }) =>
    api.get<{ readonly requests: readonly PendingRefund[] }>(apiPath`/api/v1/admin/refund-requests`, {
      signal,
    }),
});

/** Why a manual refund was queued instead of approved by its creator, in the server's terms (`selfApproval`, `refund_approve_core`). */
export const QUEUED_REASON: Readonly<Record<NonNullable<ManualRefundResult['queued_reason']>, string>> = {
  CAP_EXCEEDED:
    'The amount (with what you already approved on this order) is above your self-approval ceiling: it waits for an approver with a higher ceiling.',
  ROLE_REQUEST_ONLY: 'Your role may request refunds but not approve them: it waits for an approver.',
  APPROVER_REFUSED: 'The approval gate refused your self-approval: it waits for another approver.',
};

/** The amount rule of a manual refund (`ManualRefundPayload`): whole cents, 1..MANUAL_REFUND_MAX_CENTS. */
export function refundAmountError(cents: number | null): string | null {
  if (cents === null) return 'Type the amount in euros, e.g. 49 or 49.50.';
  if (cents < 1) return 'The amount must be above zero.';
  if (cents > MANUAL_REFUND_MAX_CENTS) return 'A manual refund is at most €1,000.00 (finance U-7).';
  return null;
}
