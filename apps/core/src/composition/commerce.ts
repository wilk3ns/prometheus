import { createHmac } from 'node:crypto';
import type { CoreConfig } from '@prometheus/config';
import type { Database } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import { DueTimerRunner, KyselyDueTimerStore } from '../modules/apps/index.js';
import {
  CheckoutService,
  KyselyOrderStore,
  KyselyPaymentStore,
  KyselyPostPaymentStore,
  PayService,
  PaymentLifecycle,
  PostPaymentService,
  StripeWebhooks,
  commerceCleanupHook,
  commerceTimerHandlers,
  registerCommerceWorkflows,
  type CommerceConfig,
  type CommerceWorkflowsPort,
  type OrderStore,
} from '../modules/commerce/index.js';
import { FieldDigester, KyselyComplianceStore } from '../modules/compliance/index.js';
import { isMinor, type AccountCleanupHook, type IdempotencyStore } from '../modules/identity/index.js';
import type { CoreAdapters } from './adapters.js';

/**
 * Commerce + compliance + apps wiring (ENG-T4): stores, the payment lifecycle and its durable workflows (registered
 * here, BEFORE DBOS launches), the WF-21 timer runner, the services behind the HTTP routes, and the U-2 hook.
 */
export interface CommerceWiring {
  readonly checkout: CheckoutService;
  readonly pay: PayService;
  readonly post: PostPaymentService;
  readonly webhooks: StripeWebhooks;
  readonly orders: OrderStore;
  readonly workflows: CommerceWorkflowsPort;
  readonly lifecycle: PaymentLifecycle;
  readonly dueTimers: DueTimerRunner;
  readonly compliance: KyselyComplianceStore;
  readonly cleanupHook: AccountCleanupHook;
}

export async function wireCommerce(deps: {
  readonly db: Database;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly config: CoreConfig;
  readonly adapters: CoreAdapters;
  readonly idempotency: IdempotencyStore;
  readonly ipRef: (ip: string) => string;
  readonly log: (event: Record<string, unknown>) => void;
}): Promise<CommerceWiring> {
  const { db, ids, clock, adapters, log } = deps;
  const settings = deps.config.commerce;
  const config: CommerceConfig = {
    catalog: settings.catalog,
    azVatRegime: settings.azVatRegime,
    foundingBetaEnabled: settings.foundingBetaEnabled,
    vatRegistrations: settings.vatRegistrations,
    seasonCode: settings.seasonCode,
    payPublicOrigin: settings.payPublicOrigin,
    appPublicOrigin: deps.config.appPublicOrigin,
  };
  const digester = new FieldDigester(await adapters.secrets.getSecret('compliance_digest_key'));
  const pepper = await adapters.secrets.getSecret('commerce_signal_pepper');
  const hashSignal = (kind: 'card' | 'phone', value: string) =>
    createHmac('sha256', pepper).update(`${kind}:${value}`, 'utf8').digest('hex');

  const compliance = new KyselyComplianceStore(db, digester);
  const orders = new KyselyOrderStore(db, ids, clock, config, digester);
  const payments = new KyselyPaymentStore(db, ids, clock, digester, hashSignal);
  const postStore = new KyselyPostPaymentStore(db, ids, clock);
  const lifecycle = new PaymentLifecycle({
    orders,
    payments,
    post: postStore,
    vendor: adapters.payments,
    mail: adapters.mail,
    clock,
    config,
    log,
  });
  const workflows = registerCommerceWorkflows(lifecycle);
  const checkout = new CheckoutService({
    orders,
    workflows,
    payments: adapters.payments,
    evidence: {
      appendRejected: (e) =>
        compliance.appendVatEvidence({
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
        }),
    },
    mail: adapters.mail,
    ids,
    clock,
    config,
    isMinor,
    log,
  });
  const pay = new PayService({
    orders,
    checkout,
    payments: adapters.payments,
    rateLimit: adapters.rateLimit,
    idempotency: deps.idempotency,
    clock,
    isMinor,
    ipRef: deps.ipRef,
    log,
  });
  const post = new PostPaymentService({ orders, post: postStore, checkout, workflows, config, log });
  const webhooks = new StripeWebhooks({
    vendor: adapters.payments,
    payments,
    orders,
    workflows,
    log,
    nowMs: () => clock.now().getTime(),
    awaitMs: settings.webhookAwaitMs,
  });
  const dueTimers = new DueTimerRunner(
    new KyselyDueTimerStore(db),
    commerceTimerHandlers(workflows, lifecycle),
    log,
  );
  return {
    checkout,
    pay,
    post,
    webhooks,
    orders,
    workflows,
    lifecycle,
    dueTimers,
    compliance,
    cleanupHook: commerceCleanupHook({ orders, post: postStore, workflows, redaction: compliance }),
  };
}
