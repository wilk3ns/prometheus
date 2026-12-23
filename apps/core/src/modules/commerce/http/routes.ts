import {
  ApiError,
  CreateOrderRequest,
  ParentLinkRequest,
  PayCheckoutRequest,
  PayDeclineHelpRequest,
  PayResolveRequest,
  PayStatusRequest,
  PublicCampaignResponse,
  PublicPriceQuoteQuery,
  QuoteRequest,
  ScenarioAChoiceRequest,
  SwapRequest,
} from '@prometheus/contracts';
import type { EdgeContextPort } from '@prometheus/infra-ports';
import { pathId, readBody, readQuery } from '../../../http/body.js';
import { principal, replayPick, type AppContext, type RouteSpec } from '../../../http/context.js';
import type { PublicReadThrottle } from '../../../http/public-read-throttle.js';
import type { CheckoutService, RequestFacts } from '../app/checkout-service.js';
import type { PayService } from '../app/pay-service.js';
import type { PublicQuoteService } from '../app/public-quote-service.js';
import type { StripeWebhooks } from '../settlement/webhooks.js';
import type { PostPaymentService } from '../app/post-payment-service.js';

/**
 * Commerce HTTP surface (ENG-T4 §4):
 *   student (`aud=app`, profile-gated): POST /cart/quote, POST /orders, POST /orders/parent-link,
 *     POST /orders/:id/share-link/regenerate, GET /orders, GET /orders/:id, POST /orders/:id/payment-session, GET /credits, POST /applications/:id/swap,
 *     POST /orders/:id/items/:itemId/scenario-a-choice
 *   parent (`aud=pay`, capability token in the body): POST /pay/resolve, /pay/checkout, /pay/decline-help
 *   vendor: POST /webhooks/stripe (raw-body signature)
 * Idempotent replays store only non-secret views; the order client secret is re-read from Stripe (Q7).
 */
export const STRIPE_SIGNATURE_HEADER = 'stripe-signature';

/** The Turnstile token of a checkout attempt: single use, so a retry of the same create carries another one. */
const CHECKOUT_CREDENTIAL_FIELDS = ['turnstile_token'] as const;

export interface CommerceRouteDeps {
  readonly checkout: CheckoutService;
  readonly pay: PayService;
  readonly post: PostPaymentService;
  readonly webhooks: StripeWebhooks;
  readonly edge: EdgeContextPort;
  /** `GET /api/v1/public/price-quote`: the landing's price card (anonymous, cacheable). */
  readonly publicQuote: PublicQuoteService;
  /** The per-address budget of the anonymous routes (R1). */
  readonly throttle: PublicReadThrottle;
}

export function commerceRoutes(d: CommerceRouteDeps): RouteSpec[] {
  // `c.get('clientIp')` is the ONLY source of the client address (ARCHITECT-CLIENT-ADDRESS-RULING)
  const facts = (c: AppContext): RequestFacts => ({
    edge: { ...d.edge.read((name) => c.req.header(name)), clientIp: c.get('clientIp') },
    userAgent: c.req.header('user-agent'),
  });
  return [
    {
      method: 'GET',
      path: '/api/v1/public/price-quote',
      audience: 'public',
      handler: async (c) => {
        await d.throttle.enforce(c, 'priceQuote');
        const { quote, maxAgeSeconds } = await d.publicQuote.quote(readQuery(c, PublicPriceQuoteQuery));
        // the same tiers cost the same until the price list or the Founding Beta count moves: a minute at the edge is safe, but never past the instant the next scheduled list takes effect
        c.header(
          'cache-control',
          `public, max-age=${String(maxAgeSeconds)}, s-maxage=${String(maxAgeSeconds)}`,
        );
        return c.json(quote);
      },
    },
    {
      method: 'GET',
      path: '/api/v1/public/campaign',
      audience: 'public',
      handler: async (c) => {
        await d.throttle.enforce(c, 'campaign');
        const { campaign, maxAgeSeconds } = await d.publicQuote.campaign();
        c.header(
          'cache-control',
          `public, max-age=${String(maxAgeSeconds)}, s-maxage=${String(maxAgeSeconds)}`,
        );
        return c.json(PublicCampaignResponse.parse({ campaign }));
      },
    },
    {
      method: 'POST',
      path: '/api/v1/cart/quote',
      audience: 'app',
      idempotent: true,
      replayView: replayPick('quote_id', 'priced_sha256', 'gross_eur_cents', 'expires_at'),
      handler: async (c) =>
        c.json(
          await d.checkout.quote(principal(c).applicantId, await readBody(c, QuoteRequest), facts(c)),
          201,
        ),
    },
    {
      method: 'POST',
      path: '/api/v1/orders',
      audience: 'app',
      idempotent: true,
      idempotencyCredentialFields: CHECKOUT_CREDENTIAL_FIELDS,
      replayView: replayPick(
        'order_id',
        'order_ref',
        'status',
        'priced_sha256',
        'gross_eur_cents',
        'replaced_order_ids',
      ),
      replayHydrate: async (c, view) => {
        const secret = await d.checkout.replaySecret(principal(c).applicantId, String(view['order_id']));
        return {
          ...view,
          payment_intent_client_secret: secret,
          intent_state:
            secret !== null ? 'READY' : view['gross_eur_cents'] === 0 ? 'NOT_REQUIRED' : 'CONFIRMING',
        };
      },
      handler: async (c) =>
        c.json(
          await d.checkout.createOrder(
            principal(c).applicantId,
            await readBody(c, CreateOrderRequest),
            facts(c),
          ),
          201,
        ),
    },
    {
      method: 'POST',
      path: '/api/v1/orders/parent-link',
      audience: 'app',
      idempotent: true,
      idempotencyCredentialFields: CHECKOUT_CREDENTIAL_FIELDS,
      // the share URL carries the capability token: only the order id and expiry are replayable, and the replay says the link EXISTS (it is not shown again)
      replayView: (body) => ({
        ...replayPick('order_id', 'order_ref', 'expires_at', 'replaced_order_ids')(body),
        link_state: 'EXISTS',
        share_url: null,
      }),
      handler: async (c) =>
        c.json(
          await d.checkout.createParentLink(
            principal(c).applicantId,
            await readBody(c, ParentLinkRequest),
            facts(c),
          ),
          201,
        ),
    },
    {
      method: 'POST',
      path: '/api/v1/orders/:id/share-link/regenerate',
      audience: 'app',
      idempotent: true,
      replayView: (body) => ({ ...replayPick('order_id', 'expires_at')(body), share_url: null }),
      handler: async (c) =>
        c.json(await d.checkout.regenerateLink(principal(c).applicantId, pathId(c, 'id')), 201),
    },
    {
      // ENG-T7 M-Q: the applicant's open orders and recent settled ones (a reload restores `current_open_order_id`); never carries a link token
      method: 'GET',
      path: '/api/v1/orders',
      audience: 'app',
      handler: async (c) => {
        c.header('cache-control', 'no-store');
        return c.json(await d.checkout.listOrders(principal(c).applicantId));
      },
    },
    {
      method: 'GET',
      path: '/api/v1/orders/:id',
      audience: 'app',
      handler: async (c) => {
        c.header('cache-control', 'no-store');
        return c.json(await d.checkout.order(principal(c).applicantId, pathId(c, 'id')));
      },
    },
    {
      // M-21: the same order's card payment again (a decline, a reload): the SAME PaymentIntent's secret, refused at the failed-confirmation cap. Never idempotent-replayed: the secret is re-read each time.
      method: 'POST',
      path: '/api/v1/orders/:id/payment-session',
      audience: 'app',
      handler: async (c) => {
        c.header('cache-control', 'no-store');
        return c.json(await d.checkout.paymentSession(principal(c).applicantId, pathId(c, 'id')));
      },
    },
    {
      method: 'GET',
      path: '/api/v1/credits',
      audience: 'app',
      handler: async (c) => c.json(await d.checkout.credits(principal(c).applicantId)),
    },
    {
      // ENG-T7 M-0.2b: the student's referral ledger (own `PRM-` code, rewards with their 72 h vest); under /account so the app. edge's existing prefix carries it
      method: 'GET',
      path: '/api/v1/account/referrals',
      audience: 'app',
      handler: async (c) => c.json(await d.checkout.referrals(principal(c).applicantId)),
    },
    {
      // equal-tier / downgrade / waived-upgrade swap; a paid upgrade (N - E >= 50) answers PAYMENT_REQUIRED (S-3)
      method: 'POST',
      path: '/api/v1/applications/:id/swap',
      audience: 'app',
      idempotent: true,
      replayView: replayPick(
        'result',
        'swap_quote_inputs',
        'delta_eur_cents',
        'swap_kind',
        'closed_application_id',
        'application_id',
        'order_item_id',
        'new_price_eur_cents',
        'swap_credit_eur_cents',
      ),
      handler: async (c) =>
        c.json(await d.post.swap(principal(c).applicantId, pathId(c, 'id'), await readBody(c, SwapRequest))),
    },
    {
      // `S-4`: the Scenario A choice (SWAP_CREDIT or CARD_REFUND) of a CREDITED_INELIGIBLE item
      method: 'POST',
      path: '/api/v1/orders/:id/items/:itemId/scenario-a-choice',
      audience: 'app',
      idempotent: true,
      replayView: replayPick(
        'choice',
        'item_status',
        'swap_credit_eur_cents',
        'card_refund_eur_cents',
        'card_refund_state',
        'application_id',
      ),
      handler: async (c) => {
        const orderId = pathId(c, 'id');
        const itemId = pathId(c, 'itemId');
        const body = await readBody(c, ScenarioAChoiceRequest);
        return c.json(await d.post.scenarioAChoice(principal(c).applicantId, orderId, itemId, body.choice));
      },
    },
    {
      method: 'POST',
      path: '/api/v1/pay/resolve',
      audience: 'pay',
      bodyLimitBytes: 4 * 1024,
      handler: async (c) => {
        const body = await readBody(c, PayResolveRequest);
        return c.json(await d.pay.resolve(body.token, c.get('clientIp')));
      },
    },
    {
      method: 'POST',
      path: '/api/v1/pay/status',
      audience: 'pay',
      bodyLimitBytes: 4 * 1024,
      handler: async (c) => {
        const body = await readBody(c, PayStatusRequest);
        return c.json(await d.pay.status(body.token, c.get('clientIp')));
      },
    },
    {
      method: 'POST',
      path: '/api/v1/pay/checkout',
      audience: 'pay',
      bodyLimitBytes: 16 * 1024,
      handler: async (c) => {
        const body = await readBody(c, PayCheckoutRequest);
        return c.json(await d.pay.checkout(body, facts(c)));
      },
    },
    {
      method: 'POST',
      path: '/api/v1/pay/decline-help',
      audience: 'pay',
      bodyLimitBytes: 4 * 1024,
      handler: async (c) => {
        const body = await readBody(c, PayDeclineHelpRequest);
        return c.json(await d.pay.declineHelp(body.locale, c.get('clientIp')));
      },
    },
    {
      method: 'POST',
      path: '/api/v1/webhooks/stripe',
      audience: 'webhook',
      bodyLimitBytes: 512 * 1024,
      handler: async (c) => {
        // the signature covers the RAW body: read it once, verify, then parse (inside the dispatcher)
        const raw = await c.req.text();
        const signature = c.req.header(STRIPE_SIGNATURE_HEADER);
        if (signature === undefined) throw new ApiError('WEBHOOK_SIGNATURE_INVALID');
        return c.json(await d.webhooks.handle(raw, signature));
      },
    },
  ];
}
