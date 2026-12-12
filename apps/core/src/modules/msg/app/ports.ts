import type { TxScope } from '@prometheus/db';
import type { OutboxChannel, Purpose } from '../domain/gate.js';

export type Locale = 'az' | 'ru' | 'en';
export type GroupKind = 'RECEIPT' | 'SCENARIO_A' | 'DEADLINE' | 'NON_CRITICAL';
export type RecipientRole = 'APPLICANT' | 'GUARDIAN' | 'PAYER';

/** AES-256-GCM envelope of a non-applicant recipient address: `0x01 | key_id | nonce(12) | ct | tag(16)`, AAD = the outbox id (F-34). */
export interface SealingPort {
  seal(plaintext: string, outboxId: string): Buffer;
  open(envelope: Buffer, outboxId: string): string;
}

/** HMAC of a normalised e-mail address: the only recipient identifier the outbox and the webhook matching hold. */
export interface RecipientHasher {
  hash(email: string): string;
}

/**
 * The student bot as the outbox dispatcher sees it: one verbatim text to one chat. Composed from the STUDENT bot only (never the send-only ops alert bot, SEC-05.3): a
 * student's reply must not leave through the channel that carries engineering alerts.
 */
export interface StudentTelegramSender {
  send(chatId: bigint, text: string): Promise<{ readonly messageId: number }>;
}

/** The chat a live account is linked to NOW (`null`: unlinked or being deleted); read at send time, never stored on the outbox row. */
export interface LinkedChatLookup {
  findChatByApplicant(applicantId: string): Promise<{ readonly chatId: bigint } | null>;
}

export interface EnqueueRequest {
  /** Stable per message: a replay of the enqueue (a retried settlement) inserts nothing. */
  readonly idempotencyKey: string;
  readonly applicantId: string | null;
  readonly group?: {
    readonly key: string;
    readonly kind: GroupKind;
    readonly orderId?: string;
    readonly applicationId?: string;
  };
  readonly orderId?: string;
  readonly applicationId?: string;
  /** APPLICANT: the address is read from the account at send time; GUARDIAN / PAYER: sealed into the row. */
  readonly recipient:
    | { readonly role: 'APPLICANT'; readonly email: string }
    | { readonly role: 'GUARDIAN' | 'PAYER'; readonly email: string };
  readonly channel: OutboxChannel;
  readonly purpose: Purpose;
  /** A COPY-U1 key (`msg.*`, `email.*`) rendered at send time; the row stores the key and public variables only. */
  readonly templateKey: string;
  readonly locale: Locale;
  readonly payload: Readonly<Record<string, string>>;
}

export interface OutboxRow {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly applicantId: string | null;
  readonly deliveryGroupKey: string | null;
  readonly recipientRole: RecipientRole;
  readonly channel: OutboxChannel;
  readonly purpose: Purpose;
  readonly recipientHmac: string;
  readonly ciphertext: Buffer | null;
  readonly templateKey: string;
  readonly locale: Locale;
  readonly payload: Readonly<Record<string, string>>;
  readonly listUnsubscribe: boolean;
  readonly attempts: number;
  readonly orderId: string | null;
  readonly applicationId: string | null;
}

/** A mail of the outbox as a renderer sees it: public facts only, never an address. */
export interface RenderInput {
  readonly templateKey: string;
  readonly locale: Locale;
  readonly payload: Readonly<Record<string, string>>;
  readonly recipientRole: RecipientRole;
  readonly orderId: string | null;
  readonly applicationId: string | null;
  readonly applicantId: string | null;
}

export interface RenderedMail {
  readonly subject: string;
  readonly html: string;
}

/** What enqueue and dispatch ask of the templates: COPY-U1 keys, msg's composed keys and the keys of the registered renderers. */
export interface TemplateCatalog {
  isKnown(key: string): boolean;
  /** The renderer of a module-owned key; `undefined` for a built-in (COPY-U1 / composed) key. */
  rendererFor(key: string): TemplateRenderer | undefined;
  /** The payload keys a row of this key may carry (the variables of its COPY-U1 text, or what its renderer declares): enqueue refuses any other. */
  allowedPayloadKeys(key: string): ReadonlySet<string>;
  /** Renders a built-in key; `null` when the key is not built in or its variables do not fit. */
  renderBuiltIn(key: string, locale: Locale, payload: Readonly<Record<string, string>>): RenderedMail | null;
}

/**
 * What a module-owned renderer answers at send time. GONE: the source the mail speaks about (or its recipient) no longer exists, so
 * nothing is sent. DRIFT: the source changed after the enqueue, so the bytes a retry would send are not the bytes that were promised.
 */
export type RenderResult =
  | RenderedMail
  | { readonly kind: 'GONE'; readonly code: 'SOURCE_ERASED' | 'RECIPIENT_GONE' }
  | { readonly kind: 'DRIFT' };

/**
 * A module-owned template (T6 TC-26 section 1). msg owns the port, the owning module implements it, only the composition root builds the
 * registry: msg never imports a module. Renderers are PURE over their sources (no clock, no random, no unordered read): a retry must
 * send the same bytes, because the provider de-duplicates on the idempotency key and answers 409 to a different body.
 */
export interface TemplateRenderer {
  readonly keys: readonly string[];
  /** Keys whose permanent bounce is a P1 on its own (an order-bound mail the portal cannot replace). */
  readonly p1OnBounce: readonly string[];
  /** Per key: the only payload keys a row may carry (public facts the renderer reads; never free text). */
  readonly payloadKeys: Readonly<Record<string, readonly string[]>>;
  render(row: RenderInput): Promise<RenderResult>;
}

export interface Settled {
  readonly outboxId: string;
  readonly groupKey: string | null;
}

/** Persistence of the outbox, the delivery groups, the suppression list and the webhook ledger (one adapter: `KyselyOutboxStore`). */
export interface OutboxStore {
  enqueueIn(
    tx: TxScope,
    req: EnqueueRequest,
    recipientHmac: string,
    sealed: ((id: string) => Buffer) | null,
  ): Promise<'ENQUEUED' | 'DUPLICATE'>;
  /**
   * Due rows whose attempt budget is already spent (a SENDING row whose lease expired at the last attempt): they die as
   * FAILED / SEND_RETRIES_EXHAUSTED, group-checked like any dead row. Claiming one would push `attempts` past its CHECK (M-A1 M-2).
   */
  failExhausted(now: Date): Promise<readonly DeadRowResult[]>;
  /** Moves up to `limit` due rows (attempts still below the budget) to SENDING (lease `leaseMs`), attempt counter incremented; SKIP LOCKED. */
  claimDue(now: Date, limit: number, leaseMs: number): Promise<readonly OutboxRow[]>;
  /** The applicant's account address (APPLICANT rows) or `null` when the account is gone. */
  applicantEmail(applicantId: string): Promise<string | null>;
  gateFacts(
    row: OutboxRow,
  ): Promise<{ readonly latestMarketingConsent: boolean | null; readonly emailSuppressed: boolean }>;
  /** The stored, scrubbed text of one staff message of this applicant (`null`: gone, e.g. erased, or another applicant's). */
  staffMessageText(applicantId: string, conversationMessageId: string): Promise<string | null>;
  markSent(id: string, providerMessageId: string, now: Date): Promise<void>;
  /** Transactional with the group check: a suppressed row can be the last live row of a critical group (TC-25 R-1). */
  markSuppressed(id: string, reason: string, now: Date): Promise<DeadRowResult>;
  /** Transactional with the group check, like `markSuppressed`: a FAILED row is dead, and the last live row of a critical group falls back (TC-26 section 1). */
  markFailed(id: string, code: string, now: Date): Promise<DeadRowResult>;
  /** U-2: the applicant's waiting rows die as SOURCE_ERASED and no sealed address survives; groups are settled in the same transaction. */
  purgeRecipientsIn(tx: TxScope, applicantId: string, now: Date): Promise<PurgeCounts>;
  /** A transient send failure: back to the queue at `nextAttemptAt`. */
  requeue(id: string, code: string, nextAttemptAt: Date): Promise<void>;
  /** A permanent recipient rejection at the provider's door: the same effects as a hard-bounce webhook. */
  hardBounce(id: string, now: Date): Promise<DeadRowResult>;
  /** RECEIPT groups still PENDING more than `minAgeS` after their first row was enqueued (the VÕS § 55 age alarm reads this). */
  staleReceiptGroups(now: Date, minAgeS: number): Promise<readonly StaleReceiptGroup[]>;
}

/** What an erasure purge removed: counts only, never ids (the P3 `OUTBOX_PURGED_BY_ERASURE` log line). */
export interface PurgeCounts {
  readonly rows: number;
  readonly receiptGroups: number;
}

/** A VÕS § 55 receipt group that has not been delivered: how long it has waited, and whether any of its mails reached the provider. */
export interface StaleReceiptGroup {
  readonly groupKey: string;
  readonly orderId: string;
  readonly ageS: number;
  /** At least one row is SENT / DELIVERED / BOUNCED_SOFT: the provider has it. */
  readonly handedOver: boolean;
}

/** An engineering-only fault of one row: its PII-free identity (TC-26 section 1). */
export interface MsgRowIncident {
  readonly code: 'RENDER_SOURCE_CHANGED' | 'IDEMPOTENCY_CONFLICT';
  readonly outboxId: string;
  readonly templateKey: string;
  readonly orderId: string | null;
}

/** Everything the msg module reports to engineering (typed, PII-free: ids, roles and template keys only). */
export type MsgIncident =
  | MsgRowIncident
  /** A recipient never got a VÕS § 55 receipt the group already delivered (roles, never addresses). */
  | {
      readonly code: 'RECEIPT_RECIPIENT_UNDELIVERED';
      readonly orderId: string;
      readonly roles: readonly string[];
    }
  /** An order-bound mail the portal cannot replace hard-bounced (T4 parity). */
  | { readonly code: 'ORDER_MAIL_BOUNCED'; readonly orderId: string; readonly templateKey: string };

/** A row that can no longer reach its recipient, and what that did to its critical group. */
export interface DeadRow {
  readonly outboxId: string;
  readonly cause: 'BOUNCED' | 'FAILED' | 'SUPPRESSED';
  readonly role: RecipientRole;
  readonly templateKey: string;
  readonly orderId: string | null;
  readonly groupKind: GroupKind | null;
  /** The group already holds a delivery (its VÕS § 55 proof exists): this row is a recipient that missed a delivered receipt. */
  readonly groupDelivered: boolean;
}

export interface DeadRowResult {
  readonly fallbackGroup: { readonly groupKey: string; readonly recipients: number } | null;
  readonly deadRow: DeadRow | null;
}

export interface OutboxDeps {
  readonly store: OutboxStore;
  readonly templates: TemplateCatalog;
  readonly hasher: RecipientHasher;
  readonly sealing: SealingPort;
  readonly ids: { next(): string };
}

/** The marketing consents msg can be told to withdraw (structurally the identity module's kinds; msg imports no module). */
export type MarketingKind = 'MARKETING_EMAIL' | 'MARKETING_TELEGRAM' | 'MARKETING_WHATSAPP';
export const ALL_MARKETING_KINDS: readonly MarketingKind[] = [
  'MARKETING_EMAIL',
  'MARKETING_TELEGRAM',
  'MARKETING_WHATSAPP',
];

/**
 * The consent ledger as msg needs it (architect F3): writes the system withdrawal rows INSIDE the caller's transaction and returns how many.
 * The composition root injects the identity module's writer; msg keeps only the suppression of its own queued rows.
 */
export interface ConsentLedgerHook {
  withdrawMarketingIn(tx: TxScope, applicantId: string, kinds: readonly MarketingKind[]): Promise<number>;
}
