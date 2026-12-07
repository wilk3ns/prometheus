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
  /** Moves up to `limit` due rows to SENDING (lease `leaseMs`), attempt counter incremented; SKIP LOCKED. */
  claimDue(now: Date, limit: number, leaseMs: number): Promise<readonly OutboxRow[]>;
  /** The applicant's account address (APPLICANT rows) or `null` when the account is gone. */
  applicantEmail(applicantId: string): Promise<string | null>;
  gateFacts(
    row: OutboxRow,
  ): Promise<{ readonly latestMarketingConsent: boolean | null; readonly emailSuppressed: boolean }>;
  markSent(id: string, providerMessageId: string, now: Date): Promise<void>;
  /** Transactional with the group check: a suppressed row can be the last live row of a critical group (TC-25 R-1). */
  markSuppressed(id: string, reason: string, now: Date): Promise<DeadRowResult>;
  /** Transactional with the group check, like `markSuppressed`: a FAILED row is dead, and the last live row of a critical group falls back (TC-26 section 1). */
  markFailed(id: string, code: string, now: Date): Promise<DeadRowResult>;
  /** U-2: the applicant's waiting rows die as SOURCE_ERASED and no sealed address survives; groups are settled in the same transaction. */
  purgeRecipientsIn(tx: TxScope, applicantId: string, now: Date): Promise<void>;
  /** A transient send failure: back to the queue at `nextAttemptAt`. */
  requeue(id: string, code: string, nextAttemptAt: Date): Promise<void>;
  /** A permanent recipient rejection at the provider's door: the same effects as a hard-bounce webhook. */
  hardBounce(id: string, now: Date): Promise<DeadRowResult>;
}

/** An engineering-only fault of one row: its PII-free identity (TC-26 section 1). */
export interface MsgIncident {
  readonly code: 'RENDER_SOURCE_CHANGED' | 'IDEMPOTENCY_CONFLICT';
  readonly outboxId: string;
  readonly templateKey: string;
  readonly orderId: string | null;
}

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
