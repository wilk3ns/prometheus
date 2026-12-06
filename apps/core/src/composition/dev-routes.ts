import { z } from 'zod';
import { ApiError } from '@prometheus/contracts';
import type { StripeFake } from '@prometheus/infra-adapters/local';
import { readBody } from '../http/body.js';
import type { AppContext, RouteSpec } from '../http/context.js';

/**
 * LOCAL ONLY (registered by the app only when `devEndpoints`, i.e. INFRA_PROFILE=local): lets an out-of-process
 * client (`pnpm smoke:t4`) act as the payer's browser + Stripe towards the in-process `stripe-fake`:
 *   POST /api/v1/dev/stripe/payment-intents/:id/confirm  -> the payer confirms through Elements
 *   POST /api/v1/dev/stripe/payment-intents/:id/event    -> a webhook event exactly as Stripe would sign it
 * The event is returned (raw body + `Stripe-Signature`) and must be POSTed to /api/v1/webhooks/stripe like Stripe
 * does: nothing here bypasses the signature check or the workflows.
 */
const Confirm = z.strictObject({
  outcome: z.enum(['succeeded', 'processing', 'requires_action', 'declined']),
  card_country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  card_fingerprint: z
    .string()
    .regex(/^[A-Za-z0-9_]{1,64}$/)
    .optional(),
  payer_email: z.email().max(254).optional(),
});
const Event = z.strictObject({
  type: z.enum(['payment_intent.succeeded', 'payment_intent.canceled', 'payment_intent.payment_failed']),
});

function intentId(c: AppContext): string {
  const id = c.req.param('id');
  if (id === undefined || !/^pi_fake_[0-9a-f]{24}$/.test(id)) throw new ApiError('NOT_FOUND');
  return id;
}

export function stripeFakeDevRoutes(fake: StripeFake): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/dev/stripe/payment-intents/:id/confirm',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, Confirm);
        const status = fake.confirm(intentId(c), {
          outcome: body.outcome,
          ...(body.card_country === undefined ? {} : { cardCountry: body.card_country }),
          ...(body.card_fingerprint === undefined ? {} : { cardFingerprint: body.card_fingerprint }),
          ...(body.payer_email === undefined ? {} : { payerEmail: body.payer_email }),
        });
        return c.json({ status });
      },
    },
    {
      method: 'POST',
      path: '/api/v1/dev/stripe/payment-intents/:id/event',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, Event);
        const signed = fake.signedEvent(body.type, intentId(c));
        return c.json({ raw_body: signed.rawBody, signature: signed.signature });
      },
    },
  ];
}
