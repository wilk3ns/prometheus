import type Stripe from 'stripe';
import { PaymentProviderError, type RefundFacts, type RefundStatus } from '@prometheus/infra-ports';

const REFUND_STATUSES: ReadonlySet<string> = new Set<RefundStatus>([
  'pending',
  'requires_action',
  'succeeded',
  'failed',
  'canceled',
]);

export function refundFacts(refund: Stripe.Refund, intentId: string | undefined): RefundFacts {
  const pi = typeof refund.payment_intent === 'string' ? refund.payment_intent : refund.payment_intent?.id;
  const status = refund.status ?? 'pending';
  if (!REFUND_STATUSES.has(status)) throw new PaymentProviderError('unknown refund status');
  const obligationId = refund.metadata?.['obligation_id'];
  return {
    refundId: refund.id,
    paymentIntentId: pi ?? intentId ?? '',
    status: status as RefundStatus,
    amountCents: BigInt(refund.amount),
    obligationId: obligationId === undefined || obligationId === '' ? undefined : obligationId,
    failureReason: refund.failure_reason ?? undefined,
  };
}
