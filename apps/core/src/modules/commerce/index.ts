/**
 * Public API of the `commerce` module (ENG-T4 §1, §3, §4): the pure bigint pricing waterfall, quotes, orders,
 * parent pay links, the append-only credit ledger and the settlement obligation machine (payment, close, refund,
 * dispute, receipt, VAT evidence) behind the L0 runner. Infra adapters are exported for the composition root only.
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
  VAT_RATE_BPS,
  type VatJurisdiction,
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
  marginFloorBps,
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
  InviteMailPort,
  MailOutboxPort,
  MailOutboxRequest,
  OrderStore,
  OrderView,
  PostPaymentStore,
  SwapOutcome,
  SwapStore,
} from './app/ports.js';
export {
  CheckoutService,
  tokenSha256,
  type CheckoutServiceDeps,
  type RequestFacts,
} from './app/checkout-service.js';
export { PayService, type PayIdempotencyPort } from './app/pay-service.js';
export { PostPaymentService, type RedactionPort } from './app/post-payment-service.js';
export {
  ACCOUNT_DELETE_CLOSE_WAIT_MS,
  AccountErasureService,
  type ErasureDeps,
  type ErasureStore,
} from './app/erasure-service.js';
export {
  decideErasure,
  DISPUTE_HOLD_DAYS,
  DSR_ESCALATION_DAYS,
  SETTLEMENT_RETRY_AFTER_S,
  type ErasureBlockReason,
  type ErasureFacts,
} from './domain/erasure.js';
export { InProcessCooldown } from './infra/in-process-cooldown.js';
export { assertAttestations, renderReceipt, WAIVER_KEYS, GUARDIAN_KEY } from './app/copy-bound.js';
export {
  CommerceRunner,
  PrioritySemaphore,
  SemaphoreTimeoutError,
  HTTP_SEMAPHORE,
  COOLDOWN_MS,
  RESERVED_LANE,
  WORKFLOW_LANE,
  type Trx,
} from './infra/commerce-runner.js';
export {
  ObligationQueue,
  ObligationWriter,
  type Claimed,
  type ObligationRow,
} from './infra/obligation-store.js';
export { PaidCommitter, type SignalHasher } from './infra/paid-commit.js';
export { SettlementStore } from './infra/settlement-store.js';
export { KyselyOrderStore } from './infra/kysely-order-store.js';
export { KyselyOrderReads } from './infra/kysely-order-reads.js';
export { KyselyPurchaseHolds } from './infra/kysely-purchase-holds.js';
export { KyselyTierListPrices } from './infra/kysely-tier-list-prices.js';
export { KyselyPublicPricing } from './infra/kysely-public-pricing.js';
export {
  PublicQuoteService,
  type PublicPricingPort,
  type PublicPriceQuote,
} from './app/public-quote-service.js';
export { KyselyPostPaymentStore } from './infra/kysely-post-payment-store.js';
export {
  KyselyErasureStore,
  replayErasureIn,
  requeueErasureRequest,
  type ReplayedErasure,
} from './infra/kysely-erasure-store.js';
export type { ErasureOutcome } from './domain/erasure.js';
export { KyselySwapStore } from './infra/kysely-swap-store.js';
export { KyselyScenarioAStore } from './infra/scenario-a-store.js';
export { KyselyMaterialBaselineReader } from './infra/material-baseline-reader.js';
export { KyselyResolutionEvents } from './infra/resolution-events.js';
export { RefundApprovalStore, type OpenRefundRequest } from './infra/refund-approval-store.js';
export { KyselyApplicantOrders } from './infra/admin/applicant-orders.js';
export { KyselyManualRefund } from './infra/admin/manual-refund.js';
export { KyselyDisputeUnlock } from './infra/admin/dispute-unlock.js';
export { KyselySiblingHold } from './infra/admin/sibling-hold.js';
export { KyselyPromoMint } from './infra/admin/promo-mint.js';
export { KyselyPricingAdmin } from './infra/admin/pricing-admin.js';
export { KyselyCampaignAdmin, type CampaignAdminOptions } from './infra/admin/campaign-admin.js';
export {
  validatePriceSet,
  worstMargin,
  tierMultisets,
  PRICE_MIN_CENTS,
  PRICE_MAX_CENTS,
  PRICE_MAX_STEP_PCT,
  type PriceSetViolation,
} from './domain/price-policy.js';
export { KyselyOrderOps } from './infra/admin/order-ops.js';
export { KyselySettlementAdmin } from './infra/admin/settlement-admin.js';
export { KyselyMinorCorrection } from './infra/admin/minor-correction.js';
export { KyselyRefundApprover } from './infra/refund-approver.js';
export {
  canApprove,
  refundApprovePayload,
  refundApprovePayloadSha256,
  requestGroupKey,
  paymentIntegrityAmount,
  REFUND_CATEGORIES,
  APPROVER_ROLES,
  REFUND_OVERDUE_MS,
  REFUND_STALE_MS,
  type RefundCategory,
  type ApproverRole,
} from './domain/refund-approval.js';
export type {} from './app/ports.js';
export { KyselyScenarioAEntryStore, SCENARIO_A_REMINDER_MS } from './infra/scenario-a-entry.js';
export { lineageDisputedIn, type LineageRefs } from './infra/lineage.js';
export { LockSetChanged, CreditOwnerNotLockedError } from './infra/lock-set.js';
export { lockScope, type LockScope } from './infra/lock-scope.js';
export { computeVatCreditNoteReduction } from './domain/vat-credit-note.js';
export { peerCodeFromBytes, PRM_ALPHABET } from './domain/prm-code.js';
export {
  guardInviteMailAgainstL0,
  guardPaymentReadsAgainstL0,
  guardPaymentsAgainstL0,
  guardBotProtectionAgainstL0,
} from './infra/l0-guard.js';
export { SettlementHandlers } from './settlement/handlers.js';
export { SettlementDriver, DEFAULT_DRIVER } from './settlement/driver.js';
export { SettlementAudit } from './settlement/audit.js';
export { RefundApprovalWatch } from './settlement/refund-watch.js';
export {
  createResolutionStore,
  createSettlementStores,
  type SettlementStores,
} from './infra/settlement/stores.js';
export { ReservationHealer } from './settlement/reservation-healer.js';
export {
  OrphanIntentSweep,
  DEFAULT_ORPHAN_SWEEP,
  STUCK_AFTER_ATTEMPTS,
} from './settlement/orphan-intents.js';
export {
  IntentConfirmationSweep,
  CONFIRM_HORIZON_MS,
  CONFIRM_MAX_ATTEMPTS,
  confirmBackoffMs,
} from './settlement/intent-confirmation.js';
export { IntentMinter, CONFIRM_FIRST_RETRY_MS, type MintOutcome } from './app/intent-minter.js';
export { ReceiptHandler } from './settlement/receipts.js';
export { receiptRenderers } from './infra/receipt-renderers.js';
export { RECEIPT_TEMPLATE_KEYS } from './domain/receipt-source.js';
export { recordReceiptDeliveredIn } from './infra/vos55-stamp.js';
export { StripeWebhooks } from './settlement/webhooks.js';
export { commerceTimerHandlers } from './settlement/timers.js';
export { commerceRoutes, STRIPE_SIGNATURE_HEADER } from './http/routes.js';
export { ObligationResolver, type ResolutionOutcome, type ResolverDeps } from './settlement/resolution.js';
export {
  RESOLUTIONS,
  SETTLE_NOTE_CODES,
  type Resolution,
  type SettleArgs,
  type SettleNoteCode,
  type RefusalCode,
} from './domain/resolution.js';

export { KyselyMrzReferralReconciler, type MrzReconcileOutcome } from './infra/mrz-reconcile.js';
export { UNKNOWN_ORIGIN, holdPressureHigh, type HoldOrigin } from './domain/campaign-hold.js';
