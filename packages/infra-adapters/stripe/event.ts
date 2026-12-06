import type { StripeWebhookEvent } from '@prometheus/infra-ports';

/**
 * Pure reduction of a verified Stripe event JSON to the allowlisted facts (shared by prod and the fake). Everything
 * else in the payload (names, emails, addresses, full card data) is dropped here and never reaches the core or
 * `commerce.stripe_event`. Malformed bodies yield `undefined`.
 */
function rec(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

const str = (v: unknown, re: RegExp): string | undefined =>
  typeof v === 'string' && re.test(v) ? v : undefined;

const ID = /^[A-Za-z0-9_]{1,255}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseStripeEvent(rawBody: string): StripeWebhookEvent | undefined {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return undefined;
  }
  const root = rec(json);
  const id = str(root?.['id'], /^evt_[A-Za-z0-9_]{1,250}$/);
  const type = str(root?.['type'], /^[a-z_.]{1,100}$/);
  const created = root?.['created'];
  const object = rec(rec(root?.['data'])?.['object']);
  if (id === undefined || type === undefined || typeof created !== 'number' || object === undefined)
    return undefined;
  const isIntent = object['object'] === 'payment_intent';
  const isDispute = object['object'] === 'dispute';
  const isRefund = object['object'] === 'refund';
  const metadata = rec(object['metadata']);
  const dispAmount = object['amount'];
  const lastError = rec(object['last_payment_error']);
  const errorCard = rec(rec(lastError?.['payment_method'])?.['card']);
  return {
    id,
    type,
    createdUnix: created,
    paymentIntentId: isIntent ? str(object['id'], ID) : str(object['payment_intent'], ID),
    disputeId: isDispute ? str(object['id'], ID) : undefined,
    declineCode: str(lastError?.['decline_code'], /^[a-z0-9_]{1,64}$/),
    cardBinCountry: str(errorCard?.['country'], /^[A-Z]{2}$/),
    refundId: isRefund ? str(object['id'], ID) : undefined,
    refundObligationId: isRefund ? str(metadata?.['obligation_id'], UUID) : undefined,
    disputeStatus: isDispute ? str(object['status'], /^[a-z_]{1,40}$/) : undefined,
    disputeAmountCents:
      isDispute &&
      object['currency'] === 'eur' &&
      typeof dispAmount === 'number' &&
      Number.isSafeInteger(dispAmount) &&
      dispAmount > 0
        ? BigInt(dispAmount)
        : undefined,
    metadataOrderId: str(metadata?.['order_id'], UUID),
  };
}
