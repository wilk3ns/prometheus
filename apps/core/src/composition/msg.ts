import type { Database } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import { FieldDigester } from '../modules/compliance/index.js';
import { recordReceiptDeliveredIn } from '../modules/commerce/index.js';
import {
  AesGcmSealing,
  EmailWebhooks,
  HmacRecipientHasher,
  KyselyOutboxStore,
  OutboxDispatcher,
  OutboxEnqueuer,
  msgRoutes,
  type DeliveryHooks,
} from '../modules/msg/index.js';
import { incidentKey, type IncidentSinkPort } from '../modules/ops/index.js';
import { toKysely } from '@prometheus/db';
import type { CoreConfig } from '@prometheus/config';
import type { RouteSpec } from '../http/context.js';
import type { CoreAdapters } from './adapters.js';

export interface MsgWiring {
  /** Other modules enqueue through this INSIDE their own transaction. */
  readonly enqueuer: OutboxEnqueuer;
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
    onHardBounceFallback,
    log,
  });
  return {
    enqueuer: new OutboxEnqueuer({ store, hasher, sealing, ids }),
    dispatcher: new OutboxDispatcher({
      store,
      hasher,
      sealing,
      ids,
      mail: adapters.mail,
      clock,
      appPublicOrigin: deps.config.appPublicOrigin,
      unsubscribeKey,
      log,
      onHardBounceFallback,
    }),
    webhooks,
    routes: () => msgRoutes(webhooks),
  };
}
