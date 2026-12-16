import { createHmac } from 'node:crypto';
import type { CoreConfig } from '@prometheus/config';
import type { Database } from '@prometheus/db';
import type { ServerEventPort } from '@prometheus/infra-ports';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import { CLOSE_RESERVE_MS, DRAIN_DEADLINE_MS } from '@prometheus/serve';
import {
  DueTimerRunner,
  KyselyDueTimerStore,
  type AppsWiring,
  type BlueprintResolutionPort,
  type CommerceFacing,
  type IneligibilityPort,
} from '../modules/apps/index.js';
import {
  ACCOUNT_DELETE_CLOSE_WAIT_MS,
  AccountErasureService,
  CheckoutService,
  KyselyPublicPricing,
  PublicQuoteService,
  CommerceRunner,
  KyselyErasureStore,
  KyselyMaterialBaselineReader,
  KyselyMrzReferralReconciler,
  KyselyOrderReads,
  KyselyOrderStore,
  KyselyPostPaymentStore,
  KyselyResolutionEvents,
  RefundApprovalStore,
  KyselyScenarioAEntryStore,
  KyselyScenarioAStore,
  KyselySwapStore,
  ObligationQueue,
  ObligationWriter,
  IntentConfirmationSweep,
  IntentMinter,
  OrphanIntentSweep,
  DEFAULT_ORPHAN_SWEEP,
  PaidCommitter,
  PayService,
  PostPaymentService,
  ReceiptHandler,
  ReservationHealer,
  RefundApprovalWatch,
  createSettlementStores,
  SettlementAudit,
  SettlementDriver,
  SettlementHandlers,
  SettlementStore,
  StripeWebhooks,
  commerceTimerHandlers,
  guardInviteMailAgainstL0,
  guardPaymentsAgainstL0,
  type CommerceConfig,
  type InviteMailPort,
  type MailOutboxPort,
  type OrderStore,
  type RejectedWrite,
} from '../modules/commerce/index.js';
import { FieldDigester, KyselyComplianceStore } from '../modules/compliance/index.js';
import type { IncidentSinkPort } from '../modules/ops/index.js';
import { isMinor, type AccountEraser, type IdempotencyStore } from '../modules/identity/index.js';
import type { CoreAdapters } from './adapters.js';

/**
 * How long `driver.stop()` waits for in-flight settlement attempts. It must END INSIDE the process's own drain budget: the managed server cuts `stopClaiming` at `DRAIN_DEADLINE_MS - CLOSE_RESERVE_MS`, and
 * `runtime.close()` calls `stop()` a second time. With the driver's own 20 s wait the second call could wait a further 20 s after the first was cut off, past the 20 s deadline (R1 early read M-8). One second
 * under the cut-off, the first `stop()` has finished (and emptied the loops) before the budget ends, so the second returns at once.
 */
export const SETTLEMENT_DRAIN_MS = DRAIN_DEADLINE_MS - CLOSE_RESERVE_MS - 1_000;

/**
 * Commerce + compliance + apps wiring (ENG-T4): the L0 runner, the obligation machine (store, handlers, driver,
 * webhook, audit), the stores and services behind the HTTP routes, the WF-21 timer table and the U-2 gate. Vendor
 * ports are wrapped with the no-vendor-call-under-L0 guard here, once, for every consumer.
 */
export interface CommerceWiring {
  readonly checkout: CheckoutService;
  /** The one place an order gets its PaymentIntent. */
  readonly intents: IntentMinter;
  /** Retries the PaymentIntent creates whose outcome was unknown (run by the 60 s settlement audit). */
  readonly intentConfirmation: IntentConfirmationSweep;
  /** The landing's anonymous price card (same waterfall as the cart). */
  readonly publicQuote: PublicQuoteService;
  readonly pay: PayService;
  readonly post: PostPaymentService;
  /** The WF-02 -> money transition for an INELIGIBLE verdict (the compiler workflow calls it). */
  readonly ineligibility: IneligibilityPort;
  /** The DBOS WF-02 starter (`blueprint:{application_id}:{attempt}`), built by the apps wiring. */
  readonly blueprint: BlueprintResolutionPort;
  /** WF-02 / WF-07 wiring: the starter, the WF-21 application-timer handlers and the restart sweep. */
  readonly apps: AppsWiring;
  readonly webhooks: StripeWebhooks;
  readonly orders: OrderStore;
  readonly driver: SettlementDriver;
  readonly queue: ObligationQueue;
  readonly runner: CommerceRunner;
  readonly audit: SettlementAudit;
  readonly dueTimers: DueTimerRunner;
  readonly compliance: KyselyComplianceStore;
  /** The retroactive 4-factor passport check of a validated PASSPORT_BIO (consumed by the vault's WF-04). */
  readonly mrzReferrals: KyselyMrzReferralReconciler;
  /** The payment side of U-2: D1 / D2 / D3a before the cleanup hooks, the locked atomic D3b after them. */
  readonly eraser: AccountEraser;
  /** Runs freshly enqueued obligations now (best effort). */
  kick(obligationIds: readonly string[]): Promise<void>;
}

/** The parent pay invite is the one mail commerce still sends itself (its link is a bearer secret): any provider failure is the caller's to swallow. */
const inviteMailOver = (transport: CoreAdapters['mail']): InviteMailPort => ({
  send: async (mail) => {
    await transport.send(mail);
  },
});

const REJECTED_PER_APPLICANT = { limit: 5, windowSeconds: 600 } as const;
const REJECTED_PER_IP = { limit: 20, windowSeconds: 600 } as const;

export async function wireCommerce(deps: {
  readonly db: Database;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly config: CoreConfig;
  readonly adapters: CoreAdapters;
  readonly idempotency: IdempotencyStore;
  /** The msg outbox the receipts are enqueued into (built first, see composition/msg.ts). */
  readonly outbox: MailOutboxPort;
  /** The ops incident port (the receipt handler's NO_RECIPIENT alarm commits inside its settlement transaction). */
  readonly incidents: IncidentSinkPort;
  readonly ipRef: (ip: string) => string;
  readonly log: (event: Record<string, unknown>) => void;
  /** The funnel's server-authoritative events (told after the paying commit). Optional: a composition without analytics wires none. */
  readonly events?: ServerEventPort;
  /**
   * Builds the apps wiring around the money port this function owns (apps never imports commerce): the WF-02 workflow
   * calls `IneligibilityPort`, and the settlement handlers call the resulting `BlueprintResolutionPort` after payment.
   */
  readonly wireApps: (
    ineligibility: IneligibilityPort,
    digester: FieldDigester,
    facing: CommerceFacing,
  ) => AppsWiring;
}): Promise<CommerceWiring> {
  const { db, ids, clock, adapters, log } = deps;
  const settings = deps.config.commerce;
  const config: CommerceConfig = {
    catalog: settings.catalog,
    azVatRegime: settings.azVatRegime,
    campaignsEnabled: settings.campaignsEnabled,
    vatTin: settings.vatTin,
    seasonCode: settings.seasonCode,
    payPublicOrigin: settings.payPublicOrigin,
    appPublicOrigin: deps.config.appPublicOrigin,
  };
  const digester = new FieldDigester(await adapters.secrets.getSecret('compliance_digest_key'));
  const pepper = await adapters.secrets.getSecret('commerce_signal_pepper');
  const hashSignal = (kind: 'card' | 'phone', value: string) =>
    createHmac('sha256', pepper).update(`${kind}:${value}`, 'utf8').digest('hex');
  const payments = guardPaymentsAgainstL0(adapters.payments);
  const mail = guardInviteMailAgainstL0(inviteMailOver(adapters.mail));

  const compliance = new KyselyComplianceStore(db, digester);
  const runner = new CommerceRunner(db, adapters.rateLimit, log, { driverPermits: settings.driverL0Permits });
  const writer = new ObligationWriter(ids, log);
  const queue = new ObligationQueue(db, log, writer);
  const store = new SettlementStore({ db, ids, clock, writer, digester, incidents: deps.incidents, log });
  const approvals = new RefundApprovalStore(ids, deps.incidents, log);
  const paid = new PaidCommitter({ ids, clock, writer, approvals, hashSignal, config, log });
  const receipts = new ReceiptHandler({
    db,
    writer,
    outbox: deps.outbox,
    incidents: deps.incidents,
    vendor: payments,
    log,
  });
  const ineligibility = new KyselyScenarioAEntryStore(runner, ids, deps.incidents, () => clock.now(), log);
  const apps = deps.wireApps(ineligibility, digester, {
    baselines: new KyselyMaterialBaselineReader(db),
    resolution: new KyselyResolutionEvents(db),
  });
  const blueprint = apps.blueprint;
  const handlers = new SettlementHandlers({
    db,
    runner,
    store,
    paid,
    writer,
    receipts,
    blueprint,
    vendor: payments,
    log,
    ...(deps.events === undefined ? {} : { events: deps.events }),
  });
  const driver = new SettlementDriver(queue, handlers, log, {
    workers: settings.driveWorkers,
    reserved: 1,
    tickMs: settings.driveTickMs,
    drainMs: SETTLEMENT_DRAIN_MS,
  });
  const kick = async (obligationIds: readonly string[]): Promise<void> => {
    await Promise.all(obligationIds.map((id) => driver.kick(id)));
  };

  const orders = new KyselyOrderStore(db, runner, writer, ids, clock, config, digester, log);
  const postStore = new KyselyPostPaymentStore(runner, ids, clock, deps.incidents, log);
  const reads = new KyselyOrderReads(db);
  const stores = createSettlementStores({ db, writer, runner, ids, log });
  const intents = new IntentMinter({
    orders,
    payments,
    confirmations: stores.intentConfirmation,
    settle: kick,
    clock,
    log,
  });
  const checkout = new CheckoutService({
    orders,
    reads,
    settle: kick,
    payments,
    rateLimit: adapters.rateLimit,
    intents,
    evidence: {
      appendRejected: async (e): Promise<RejectedWrite> => {
        if (!(await withinRejectedBudget(adapters, deps.ipRef, e.applicantId, e.clientIp, log)))
          return 'THROTTLED';
        return compliance.appendRejectedGate(e.applicantId, e.orderId, {
          id: ids.next(),
          orderId: e.orderId,
          attemptId: ids.next(),
          ipCountry: e.ipCountry,
          cardBinCountry: e.cardBinCountry,
          declaredResidency: e.declaredResidency,
          vpnDetected: e.vpnDetected,
          asn: e.asn,
          fxRateSource: 'ECB',
          fxRate: '1.8800',
          outcome: 'REJECTED',
          clientIp: e.clientIp,
          createdAt: clock.now(),
        });
      },
    },
    mail,
    ids,
    clock,
    config,
    isMinor,
    log,
  });
  const pay = new PayService({
    orders,
    checkout,
    payments,
    rateLimit: adapters.rateLimit,
    idempotency: deps.idempotency,
    clock,
    isMinor,
    ipRef: deps.ipRef,
    log,
  });
  const webhooks = new StripeWebhooks({
    store: stores.webhook,
    vendor: payments,
    writer,
    log,
    nowMs: () => clock.now().getTime(),
    kick,
    awaitMs: settings.webhookAwaitMs,
  });
  const scenarioStore = new KyselyScenarioAStore(
    runner,
    ids,
    writer,
    approvals,
    deps.incidents,
    () => clock.now(),
    log,
  );
  const dueTimers = new DueTimerRunner(
    new KyselyDueTimerStore(db),
    {
      ...commerceTimerHandlers({ db, writer, post: postStore, scenarios: scenarioStore, kick, log }),
      ...apps.timerHandlers,
    },
    log,
  );
  const intentConfirmation = new IntentConfirmationSweep({
    store: stores.intentConfirmation,
    orders,
    minter: intents,
    log,
  });
  const audit = new SettlementAudit({
    store: stores.audit,
    deletionStore: stores.deletionAudit,
    writer,
    log,
    kick,
    claimStaleAfterMs: settings.claimStaleAfterHours * 3_600_000,
    healer: new ReservationHealer({ store: stores.reservationHeal, log }),
    refundWatch: new RefundApprovalWatch({ store: stores.refundWatch, incidents: deps.incidents }),
    intentConfirmation,
    orphanIntents: new OrphanIntentSweep({
      store: stores.orphanIntent,
      vendor: payments,
      enqueueCancel: (orderId, intentId) => orders.enqueueCancelIntent(orderId, intentId),
      kick,
      log,
      ...DEFAULT_ORPHAN_SWEEP,
    }),
  });
  return {
    checkout,
    intents,
    intentConfirmation,
    publicQuote: new PublicQuoteService({ pricing: new KyselyPublicPricing(db), config }),
    pay,
    post: new PostPaymentService(
      new KyselySwapStore(runner, ids, clock, writer, log),
      scenarioStore,
      blueprint,
      log,
    ),
    blueprint,
    apps,
    ineligibility,
    webhooks,
    orders,
    driver,
    queue,
    runner,
    audit,
    dueTimers,
    compliance,
    mrzReferrals: new KyselyMrzReferralReconciler(runner, ids, log),
    eraser: new AccountErasureService({
      store: new KyselyErasureStore(db, runner, ids),
      orders,
      kick,
      log,
      closeWaitMs: ACCOUNT_DELETE_CLOSE_WAIT_MS,
    }),
    kick,
  };
}

/** M-10: REJECTED evidence appends a permanent WORM row, so it is rate limited per applicant and per IP. */
async function withinRejectedBudget(
  adapters: CoreAdapters,
  ipRef: (ip: string) => string,
  applicantId: string,
  clientIp: string | null,
  log: (event: Record<string, unknown>) => void,
): Promise<boolean> {
  try {
    const a = await adapters.rateLimit.hit(
      `rejected-app:${applicantId}`,
      REJECTED_PER_APPLICANT.limit,
      REJECTED_PER_APPLICANT.windowSeconds,
    );
    const i =
      clientIp === null
        ? { allowed: true }
        : await adapters.rateLimit.hit(
            `rejected-ip:${ipRef(clientIp)}`,
            REJECTED_PER_IP.limit,
            REJECTED_PER_IP.windowSeconds,
          );
    return a.allowed && i.allowed;
  } catch {
    // the evidence matters more than the throttle: a Valkey outage must not drop a legally relevant row
    log({ event: 'REJECTED_THROTTLE_STORE_DOWN', severity: 'P1' });
    return true;
  }
}
