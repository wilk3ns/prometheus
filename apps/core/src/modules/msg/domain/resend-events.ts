import { z } from 'zod';

/**
 * Resend delivery events (shape captured in `tests/fixtures/resend/*.json`): only the fields below are read. Anything else in the payload
 * is ignored and never stored. `email.bounced` with `bounce.type === 'Permanent'` is a hard bounce; any other bounce is soft.
 */
export type DeliveryEvent =
  | {
      readonly kind: 'SENT' | 'DELIVERED' | 'DEFERRED' | 'COMPLAINT' | 'BOUNCED_SOFT' | 'BOUNCED_HARD';
      readonly providerMessageId: string;
      readonly recipient: string;
      readonly diagnostic: string | null;
    }
  | { readonly kind: 'IGNORED' };

const Payload = z.object({
  type: z.string().max(64),
  data: z.object({
    email_id: z.string().min(1).max(128),
    to: z.array(z.string().max(320)).min(1).max(50),
    bounce: z
      .object({ type: z.string().max(32).optional(), subType: z.string().max(64).optional() })
      .optional(),
  }),
});

const DIAGNOSTIC = /^[0-9A-Za-z._ -]{1,64}$/;

export function parseDeliveryEvent(rawBody: string): DeliveryEvent {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return { kind: 'IGNORED' };
  }
  const parsed = Payload.safeParse(json);
  if (!parsed.success) return { kind: 'IGNORED' };
  const { type, data } = parsed.data;
  const recipient = (data.to[0] ?? '').trim().toLowerCase();
  const diag = data.bounce?.subType;
  const diagnostic = diag !== undefined && DIAGNOSTIC.test(diag) ? diag : null;
  const base = { providerMessageId: data.email_id, recipient, diagnostic };
  switch (type) {
    case 'email.sent':
      return { kind: 'SENT', ...base };
    case 'email.delivered':
      return { kind: 'DELIVERED', ...base };
    case 'email.delivery_delayed':
      return { kind: 'DEFERRED', ...base };
    case 'email.complained':
      return { kind: 'COMPLAINT', ...base };
    case 'email.bounced':
      return { kind: data.bounce?.type === 'Permanent' ? 'BOUNCED_HARD' : 'BOUNCED_SOFT', ...base };
    default:
      return { kind: 'IGNORED' };
  }
}
