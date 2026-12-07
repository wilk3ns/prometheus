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
  markSuppressed(id: string, reason: string, now: Date): Promise<HardBounceResult>;
  markFailed(id: string, code: string): Promise<void>;
  /** A transient send failure: back to the queue at `nextAttemptAt`. */
  requeue(id: string, code: string, nextAttemptAt: Date): Promise<void>;
  /** A permanent recipient rejection at the provider's door: the same effects as a hard-bounce webhook. */
  hardBounce(id: string, now: Date): Promise<HardBounceResult>;
}

export interface HardBounceResult {
  readonly fallbackGroup: { readonly groupKey: string; readonly recipients: number } | null;
}

export interface OutboxDeps {
  readonly store: OutboxStore;
  readonly hasher: RecipientHasher;
  readonly sealing: SealingPort;
  readonly ids: { next(): string };
}
