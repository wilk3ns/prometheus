import { assertNoL0 } from '@prometheus/db';
import type { BotProtectionPort, PaymentPort, PaymentReadPort } from '@prometheus/infra-ports';
import type { InviteMailPort } from '../app/ports.js';

/**
 * Vendor-call fitness hook (ENG-T4 consult item 9.5): a Stripe or mail round trip while this async context holds L0
 * would stall every commerce write behind a vendor's latency. The composition root wraps the vendor ports with these
 * decorators, so the violation throws `VendorCallUnderL0Error` in tests and in production alike.
 */
export function guardPaymentsAgainstL0(inner: PaymentPort): PaymentPort {
  return {
    createPaymentIntent: (r) => {
      assertNoL0('payments.createPaymentIntent');
      return inner.createPaymentIntent(r);
    },
    retrievePaymentFacts: (id) => {
      assertNoL0('payments.retrievePaymentFacts');
      return inner.retrievePaymentFacts(id);
    },
    listIntentsForOrder: (orderId) => {
      assertNoL0('payments.listIntentsForOrder');
      return inner.listIntentsForOrder(orderId);
    },
    retrieveClientSecret: (id) => {
      assertNoL0('payments.retrieveClientSecret');
      return inner.retrieveClientSecret(id);
    },
    cancelPaymentIntent: (id, key) => {
      assertNoL0('payments.cancelPaymentIntent');
      return inner.cancelPaymentIntent(id, key);
    },
    createRefund: (r) => {
      assertNoL0('payments.createRefund');
      return inner.createRefund(r);
    },
    retrieveRefund: (id) => {
      assertNoL0('payments.retrieveRefund');
      return inner.retrieveRefund(id);
    },
    listRefunds: (id) => {
      assertNoL0('payments.listRefunds');
      return inner.listRefunds(id);
    },
    listDisputes: (id) => {
      assertNoL0('payments.listDisputes');
      return inner.listDisputes(id);
    },
    // signature verification is local HMAC work, not a vendor round trip
    verifyStripeWebhook: (body, header, nowMs) => inner.verifyStripeWebhook(body, header, nowMs),
  };
}

/** The same hook for the read-only vendor face of the ops-api process. */
export function guardPaymentReadsAgainstL0(inner: PaymentReadPort): PaymentReadPort {
  return {
    listRefunds: (id) => {
      assertNoL0('payments.listRefunds');
      return inner.listRefunds(id);
    },
    listDisputes: (id) => {
      assertNoL0('payments.listDisputes');
      return inner.listDisputes(id);
    },
  };
}

export function guardInviteMailAgainstL0(inner: InviteMailPort): InviteMailPort {
  return {
    send: (mail) => {
      assertNoL0('mail.send');
      return inner.send(mail);
    },
  };
}

/** The same hook for the Turnstile check of a checkout (ENG-T8 ADR-S-T8-11 item 1): a siteverify round trip, never under L0. */
export function guardBotProtectionAgainstL0(inner: BotProtectionPort): BotProtectionPort {
  return {
    verify: (check) => {
      assertNoL0('bot.verify');
      return inner.verify(check);
    },
  };
}
