import { randomBytes } from 'node:crypto';
import type { Database } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import { FieldDigester } from '../modules/compliance/index.js';
import { KyselyTelegramAccounts, withdrawMarketingConsentIn } from '../modules/identity/index.js';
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
  KyselyTelegramStore,
  MUTE_ACTION,
  OutboxDispatcher,
  OutboxEnqueuer,
  OutboxPurger,
  ReceiptGroupWatch,
  ReminderMute,
  TelegramBot,
  TelegramSpikeWatch,
  TemplateRegistry,
  UploadLinks,
  emailRoutes,
  muteRoutes,
  telegramRoutes,
  type DeliveryHooks,
  type MsgIncident,
  type ReceiptAlarm,
  type ConsentLedgerHook,
  type CounselorTurnPort,
  type LinkedChatLookup,
  type StudentTelegramSender,
} from '../modules/msg/index.js';
import { incidentKey, type Incident, type IncidentSinkPort } from '../modules/ops/index.js';
import { toKysely } from '@prometheus/db';
import type { CoreConfig } from '@prometheus/config';
import type { RouteSpec } from '../http/context.js';
import type { CoreAdapters } from './adapters.js';
import { readMsgSecrets } from './msg-secrets.js';

/** The ticket of a stuck receipt: one OPEN ticket per (group, level), so a sweep that finds it again rolls the counter instead of paging twice. */
export function receiptAlarmIncident(alarm: ReceiptAlarm): Incident {
  const base = {
    dedupeKey: incidentKey('RECEIPT_AGE', alarm.groupKey, alarm.level),
    summary: { groupKey: alarm.groupKey, orderId: alarm.orderId, ageS: alarm.ageS },
  } as const;
  return alarm.level === 'P0'
    ? { priority: 'P0', category: 'RECEIPT_UNDELIVERED', ...base }
    : { priority: 'P1', category: 'RECEIPT_NOT_SENT', ...base };
}

/** The consent ledger as msg sees it: the identity module's system-withdrawal writer behind msg's structural hook (architect F3). */
export function consentLedger(ids: IdGen): ConsentLedgerHook {
  return {
    withdrawMarketingIn: (tx, applicantId, kinds) =>
      withdrawMarketingConsentIn(toKysely(tx), () => ids.next(), applicantId, kinds),
  };
}

/** Raises the alarm's ticket; raising the P0 resolves the P1 of the same group (MA1-C2 ruling 2: it escalated, it did not clear). */
export function receiptAlarmHandler(incidents: IncidentSinkPort): (alarm: ReceiptAlarm) => Promise<void> {
  return async (alarm) => {
    await incidents.raise(receiptAlarmIncident(alarm));
    if (alarm.level === 'P0')
      await incidents.resolve(incidentKey('RECEIPT_AGE', alarm.groupKey, 'P1'), 'ESCALATED');
  };
}

/**
 * What the outbox dispatcher pushes a staff message through: the STUDENT bot (`adapters.telegram`) and the chat the account is linked to now. The send-only ops alert bot is not
 * reachable from here: a student's reply must never leave through the channel that carries engineering alerts (SEC-05.3).
 */
export function staffPushChannel(
  adapters: Pick<CoreAdapters, 'telegram'>,
  chats: LinkedChatLookup,
): { readonly telegram: StudentTelegramSender; readonly chats: LinkedChatLookup } {
  return {
    telegram: { send: (chatId, text) => adapters.telegram.sendMessage(chatId, text) },
    chats,
  };
}

export interface MsgWiring {
  /** Other modules enqueue through this INSIDE their own transaction. */
  readonly enqueuer: OutboxEnqueuer;
  /** What commerce's settlement handlers enqueue receipts through (its own port, adapted here). */
  readonly receiptOutbox: MailOutboxPort;
  /** U-2: called inside the erasure transaction, before the applicant row goes. */
  readonly purger: OutboxPurger;
  readonly dispatcher: OutboxDispatcher;
  readonly webhooks: EmailWebhooks;
  /** The VÕS § 55 receipt-age alarm; the runtime sweep runs it. */
  readonly receiptWatch: ReceiptGroupWatch;
  /** T6 M-A2: the student bot's update handler (the webhook route calls it). */
  readonly telegramBot: TelegramBot;
  /** F-32: the reminder mute (e-mail token door, Telegram button door, Telegram push); the application module binds it after msg is composed. */
  readonly reminderMute: ReminderMute;
  /** MA3A-C1 ruling 2: the BAD_REQUEST spike ticket (the 60 s sweep runs it). */
  readonly telegramSpike: TelegramSpikeWatch;
  /** The 60 s sweep: 7-day update-id dedupe purge and spent upload links. */
  purgeTelegram(): Promise<{ readonly updates: number; readonly links: number }>;
  routes(): readonly RouteSpec[];
}

/**
 * The msg module's composition (TC-19 F-19, F-26). Secrets are read here, once: the recipient HMAC key, the 32-byte sealing key (hex), the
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
  /** The counselor behind the linked Telegram chat (M-B1): receives the scrubbed text of an eligible chat. */
  readonly counselor: CounselorTurnPort;
  /** An opaque reference of a client address (the public mute route's rate-limit key). */
  readonly ipRef: (ip: string) => string;
  readonly log: (event: Record<string, unknown>) => void;
}): Promise<MsgWiring> {
  const { db, ids, clock, adapters, incidents, log } = deps;
  // every key is validated (length, placeholders, repeats) before anything is built from it: a weak key must fail the boot, never sign
  const keys = await readMsgSecrets(adapters.secrets, {
    telegram: adapters.telegramEnabled,
    opsAlerts: adapters.opsAlertBot !== undefined,
  });
  const hasher = new HmacRecipientHasher(keys.recipientHmacKey);
  const sealing = new AesGcmSealing(new Map([[1, keys.recipientSealKey]]), 1);
  const { unsubscribeKey } = keys;
  const digester = new FieldDigester(keys.complianceDigestKey);
  const consent = consentLedger(ids);
  const store = new KyselyOutboxStore(db, ids, consent);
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
  const onIncident = (incident: MsgIncident): Promise<void> => {
    switch (incident.code) {
      case 'RENDER_SOURCE_CHANGED':
      case 'IDEMPOTENCY_CONFLICT':
        return incidents.raise({
          priority: 'P1',
          category: 'EMAIL_ROW_FAILED',
          dedupeKey: incidentKey('EMAIL_ROW', incident.outboxId, incident.code),
          summary: { ...incident, code: incident.code },
        });
      case 'RECEIPT_RECIPIENT_UNDELIVERED':
        return incidents.raise({
          priority: 'P1',
          category: 'RECEIPT_RECIPIENT_UNDELIVERED',
          dedupeKey: incidentKey('RECEIPT_ROW_DEAD', incident.orderId, [...incident.roles].sort().join('+')),
          summary: { orderId: incident.orderId, roles: incident.roles },
        });
      case 'ORDER_MAIL_BOUNCED':
        return incidents.raise({
          priority: 'P1',
          category: 'ORDER_MAIL_BOUNCED',
          dedupeKey: incidentKey('ORDER_MAIL_BOUNCED', incident.orderId, incident.templateKey),
          summary: { orderId: incident.orderId, templateKey: incident.templateKey },
        });
    }
  };
  const enqueuer = new OutboxEnqueuer({ store, templates, hasher, sealing, ids });
  const hooks: DeliveryHooks = {
    receiptDelivered: async (tx, orderId, at, recipients, groupKey) => {
      await recordReceiptDeliveredIn(toKysely(tx), { ids, digester }, orderId, at, recipients);
      // ticket lifecycle (MA1-C2 ruling 2): the delivery that stamps the VÕS § 55 proof closes the group's age tickets, in the same transaction
      for (const level of ['P1', 'P0'] as const)
        await incidents.resolveIn(tx, incidentKey('RECEIPT_AGE', groupKey, level), 'DELIVERED');
    },
  };
  const webhooks = new EmailWebhooks({
    store,
    hasher,
    secret: keys.resendWebhookSecret,
    unsubscribeKey,
    clock,
    hooks,
    templates,
    onHardBounceFallback,
    onIncident,
    log,
  });
  const telegramStore = new KyselyTelegramStore(db, ids, consent);
  const telegramAccounts = new KyselyTelegramAccounts(db);
  const reminderMute = new ReminderMute({
    muteKey: keys.reminderMuteKey,
    callbackKey: keys.telegramCallbackKey,
    now: () => clock.now(),
    telegram: adapters.telegram,
    accounts: telegramAccounts,
    log,
  });
  const telegramBot = new TelegramBot({
    telegram: adapters.telegram,
    accounts: telegramAccounts,
    now: () => clock.now(),
    store: telegramStore,
    counselor: deps.counselor,
    callbackKey: keys.telegramCallbackKey,
    botUsername: deps.config.telegramBotUsername,
    rateLimit: adapters.rateLimit,
    callbackActions: new Map([[MUTE_ACTION, reminderMute.callbackAction()]]),
    appPublicOrigin: deps.config.appPublicOrigin,
    newToken: () => randomBytes(32).toString('base64url'),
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
    purger: new OutboxPurger(store, clock, log),
    dispatcher: new OutboxDispatcher({
      store,
      templates,
      hasher,
      sealing,
      ids,
      mail: adapters.mail,
      ...staffPushChannel(adapters, telegramAccounts),
      clock,
      publicSiteOrigin: deps.config.publicSiteOrigin,
      unsubscribeKey,
      muteToken: (applicationId) => reminderMute.mintToken(applicationId),
      log,
      onHardBounceFallback,
      onIncident,
    }),
    webhooks,
    receiptWatch: new ReceiptGroupWatch({
      store,
      clock,
      onAlarm: receiptAlarmHandler(incidents),
    }),
    telegramBot,
    reminderMute,
    telegramSpike: new TelegramSpikeWatch(telegramStore, {
      raise: (summary) =>
        incidents.raise({
          priority: 'P1',
          category: 'TELEGRAM_UNDELIVERABLE_SPIKE',
          dedupeKey: incidentKey('tg-undeliverable', 'spike'),
          summary,
        }),
      resolve: async () => {
        await incidents.resolve(incidentKey('tg-undeliverable', 'spike'), 'RECOVERED');
      },
    }),
    purgeTelegram: () => telegramStore.purgeExpired(),
    routes: () => [
      ...emailRoutes(webhooks),
      ...muteRoutes(reminderMute, { rateLimit: adapters.rateLimit, ipRef: deps.ipRef, log }),
      ...telegramRoutes({
        bot: telegramBot,
        uploadLinks: new UploadLinks(telegramStore),
        webhookSecret: keys.telegramWebhookSecret,
      }),
    ],
  };
}
