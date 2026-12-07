import type { Database } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import { FieldDigester } from '../modules/compliance/index.js';
import {
  RECEIPT_TEMPLATE_KEYS,
  receiptRenderers,
  recordReceiptDeliveredIn,
  type MailOutboxPort,
} from '../modules/commerce/index.js';
import {
  AesGcmSealing,
  EmailWebhooks,
  HmacRecipientHasher,
  KyselyOutboxStore,
  OutboxDispatcher,
  OutboxEnqueuer,
  OutboxPurger,
  TemplateRegistry,
  msgRoutes,
  type DeliveryHooks,
  type MsgIncident,
} from '../modules/msg/index.js';
import { incidentKey, type IncidentSinkPort } from '../modules/ops/index.js';
import { toKysely } from '@prometheus/db';
import type { CoreConfig } from '@prometheus/config';
import type { RouteSpec } from '../http/context.js';
import type { CoreAdapters } from './adapters.js';

export interface MsgWiring {
  /** Other modules enqueue through this INSIDE their own transaction. */
  readonly enqueuer: OutboxEnqueuer;
  /** What commerce's settlement handlers enqueue receipts through (its own port, adapted here). */
  readonly receiptOutbox: MailOutboxPort;
  /** U-2: called inside the erasure transaction, before the applicant row goes. */
  readonly purger: OutboxPurger;
  readonly dispatcher: OutboxDispatcher;
  readonly webhooks: EmailWebhooks;
  routes(): readonly RouteSpec[];
}

/**
 * The msg module's composition (TC-19 F-19). Secrets are read here, once: the recipient HMAC key, the 32-byte sealing key (hex), the
 * unsubscribe-token key and the Svix signing secret of the Resend webhook. The VOS55 stamp hook is commerce's `recordReceiptDeliveredIn`,
 * run inside the webhook transaction.
 */
export async function wireMsg(deps: {
  readonly db: Database;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly config: CoreConfig;
  readonly adapters: CoreAdapters;
  readonly incidents: IncidentSinkPort;
  readonly log: (event: Record<string, unknown>) => void;
}): Promise<MsgWiring> {
  const { db, ids, clock, adapters, incidents, log } = deps;
  const secret = (name: string) => adapters.secrets.getSecret(name);
  const hasher = new HmacRecipientHasher(Buffer.from(await secret('msg_recipient_hmac_key'), 'base64url'));
  const sealing = new AesGcmSealing(
    new Map([[1, Buffer.from(await secret('msg_recipient_seal_key_1'), 'hex')]]),
    1,
  );
  const unsubscribeKey = Buffer.from(await secret('unsubscribe_token_key'), 'base64url');
  const digester = new FieldDigester(await secret('compliance_digest_key'));
  const store = new KyselyOutboxStore(db, ids);
  // the registry is built HERE and nowhere else: msg never imports a module (depcruise `msg-never-imports-modules`); a key without a renderer fails the boot
  const templates = new TemplateRegistry(
    receiptRenderers({ db, appPublicOrigin: deps.config.appPublicOrigin }),
  );
  templates.assertCovers(RECEIPT_TEMPLATE_KEYS);
  const onHardBounceFallback = (group: {
    readonly groupKey: string;
    readonly recipients: number;
  }): Promise<void> =>
    incidents.raise({
      priority: 'P1',
      category: 'EMAIL_HARD_BOUNCE',
      dedupeKey: incidentKey('BOUNCE', group.groupKey),
      summary: { groupKey: group.groupKey, recipients: group.recipients },
    });
  const onIncident = (incident: MsgIncident): Promise<void> =>
    incidents.raise({
      priority: 'P1',
      category: 'EMAIL_ROW_FAILED',
      dedupeKey: incidentKey('EMAIL_ROW', incident.outboxId, incident.code),
      summary: incident,
    });
  const enqueuer = new OutboxEnqueuer({ store, templates, hasher, sealing, ids });
  const hooks: DeliveryHooks = {
    receiptDelivered: (tx, orderId, at, recipients) =>
      recordReceiptDeliveredIn(toKysely(tx), { ids, digester }, orderId, at, recipients),
  };
  const webhooks = new EmailWebhooks({
    store,
    hasher,
    secret: await secret('resend_webhook_secret'),
    unsubscribeKey,
    clock,
    hooks,
    templates,
    onHardBounceFallback,
    log,
  });
  return {
    enqueuer,
    receiptOutbox: {
      enqueueIn: (tx, request) =>
        enqueuer.enqueueIn(tx, {
          idempotencyKey: request.idempotencyKey,
          applicantId: request.applicantId,
          orderId: request.orderId,
          ...(request.group === undefined
            ? {}
            : { group: { key: request.group.key, kind: 'RECEIPT' as const, orderId: request.orderId } }),
          recipient: request.recipient,
          channel: 'EMAIL',
          purpose: 'TRANSACTIONAL',
          templateKey: request.templateKey,
          locale: request.locale,
          payload: request.payload,
        }),
    },
    purger: new OutboxPurger(store, clock),
    dispatcher: new OutboxDispatcher({
      store,
      templates,
      hasher,
      sealing,
      ids,
      mail: adapters.mail,
      clock,
      appPublicOrigin: deps.config.appPublicOrigin,
      unsubscribeKey,
      log,
      onHardBounceFallback,
      onIncident,
    }),
    webhooks,
    routes: () => msgRoutes(webhooks),
  };
}
