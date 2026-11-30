/**
 * Public API of the `commerce` module (ENG-T4 §1, §3, §4): the pure bigint pricing waterfall, quotes, orders,
 * parent pay links, the append-only credit ledger, Stripe payment lifecycle (WF-01 / closeUnpaidOrder / WF-07 /
 * WF-09 / WF-10 / WF-18), pre-submission swaps and the Scenario A choice. Infra adapters are exported for the
 * composition root only.
 */
export {
  priceCart,
  pricedSha256,
  pricedView,
  applyCredits,
  splitVat,
  inclusiveVat,
  approxAzn,
  largestRemainderSplit,
  pctHalfUp,
  FOUNDING_BETA_ORDER_LIMIT,
  PROMO_CODE_DISCOUNT_CENTS,
  STRIPE_MIN_CHARGE_CENTS,
  type CreditHeadInput,
  type PriceTable,
  type PricedOrder,
  type PricedLine,
  type Totals,
  type WaterfallInput,
  type WaterfallResult,
  type PromoCodeInput,
  type TaxContext,
} from './domain/pricing.js';
export {
  contributionMarginBps,
  cardFeeCents,
  DEFAULT_MARGIN_ASSUMPTIONS,
  type MarginAssumptions,
} from './domain/margin.js';
export {
  priceFromState,
  priceSwapDelta,
  catalogKey,
  type CatalogEntry,
  type PricingState,
  type PricingContext,
} from './domain/cart-pricing.js';
export {
  nonEuGate,
  checkCartItem,
  eurAmount,
  referralRewardCents,
  QUOTE_TTL_MS,
  PARENT_LINK_TTL_MS,
  STUDENT_PAYMENT_WINDOW_MS,
  PROCESSING_REARM_ALERT,
} from './domain/rules.js';
export type {
  Buyer,
  CommerceConfig,
  CommerceWorkflowsPort,
  CloseOutcome,
  OrderStore,
  OrderView,
  PaymentStore,
  PostPaymentStore,
} from './app/ports.js';
export {
  CheckoutService,
  tokenSha256,
  type CheckoutServiceDeps,
  type RejectedEvidencePort,
  type RequestFacts,
} from './app/checkout-service.js';
export { PayService, type PayIdempotencyPort } from './app/pay-service.js';
export { PaymentLifecycle, StripeWebhooks } from './app/payment-lifecycle.js';
export { PostPaymentService, commerceCleanupHook, type RedactionPort } from './app/post-payment-service.js';
export { commerceTimerHandlers } from './app/timer-handlers.js';
export { assertAttestations, renderReceipt, WAIVER_KEYS, GUARDIAN_KEY } from './app/copy-bound.js';
export { KyselyOrderStore } from './infra/kysely-order-store.js';
export { KyselyPaymentStore, type SignalHasher } from './infra/kysely-payment-store.js';
export { KyselyPostPaymentStore } from './infra/kysely-post-payment-store.js';
export { registerCommerceWorkflows, orderPaidWorkflowId } from './infra/commerce-workflows.js';
export { commerceRoutes, STRIPE_SIGNATURE_HEADER } from './http/routes.js';
