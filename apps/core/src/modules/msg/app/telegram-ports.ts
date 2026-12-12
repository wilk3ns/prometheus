import type { TelegramUndeliverableClass } from '@prometheus/infra-ports/telegram';
import type { Locale } from './ports.js';

/** What the Telegram bot knows of the account behind a chat. Never the e-mail, phone, birth date or any document field. */
export interface LinkedAccount {
  readonly applicantId: string;
  /** First word of the Latin name: the `{first_name}` of the welcome. */
  readonly firstName: string;
  readonly locale: Locale;
  /** A completed profile that is not being deleted. An ineligible chat gets the static unlinked text and 0 model calls. */
  readonly eligible: boolean;
}

/**
 * The identity side of the account link (TC-19 F-18). msg owns this port and never imports the identity module: the composition root hands
 * it the identity module's adapter (structurally the same shape).
 */
export interface AccountDirectory {
  /**
   * One CAS: binds `chatId` to the account whose live, unexpired link token hashes to `tokenSha256`, consuming the token. `REFUSED` for an
   * unknown, expired or already spent token and an account that cannot be linked (profile incomplete, deletion requested);
   * `CHAT_TAKEN` when the chat is already bound to another account (the unique constraint; the token stays unspent).
   */
  redeemLinkToken(tokenSha256: string, chatId: bigint): Promise<LinkedAccount | 'REFUSED' | 'CHAT_TAKEN'>;
  findByChat(chatId: bigint): Promise<LinkedAccount | null>;
  /** The chat a live, undeleted account is linked to (`null`: not linked). Outbound pushes only; nothing else about the account. */
  findChatByApplicant(applicantId: string): Promise<{ readonly chatId: bigint } | null>;
}

export interface InboundTurn {
  readonly applicantId: string;
  readonly chatId: bigint;
  readonly updateId: number;
  readonly messageId: number;
  /** Already PII-scrubbed. */
  readonly scrubbedText: string;
}

/** How long a claimed, uncompleted update is protected from a retry. */
export const UPDATE_LEASE_SECONDS = 120;

export type UploadLinkRedemption = 'REDEEMED' | 'GONE' | 'NOT_FOUND';

/** Persistence of the Telegram channel (one adapter: `KyselyTelegramStore`). */
export interface TelegramStore {
  /**
   * `false` when this `update_id` is already claimed. The claim is a LEASE (TC-MA2-C1 F4): a claim that was never completed and is older than
   * {@link UPDATE_LEASE_SECONDS} is taken over, so a process that crashed mid-dispatch does not swallow Telegram's retry as a duplicate.
   */
  claimUpdate(updateId: number): Promise<boolean>;
  /**
   * The dispatch succeeded (or failed permanently): the update is done for good and no retry may take it over. `undeliverableClass` records why
   * a permanently refused update was undeliverable (the M-A3b spike sweep counts it); absent on success.
   */
  completeUpdate(updateId: number, undeliverableClass?: TelegramUndeliverableClass): Promise<void>;
  /** Updates Telegram permanently refused as `BAD_REQUEST` (FORBIDDEN, a blocked bot, is a user's choice and never counted), completed within the last 10 and 60 minutes. */
  badRequestCounts(): Promise<{ readonly last10m: number; readonly last60m: number }>;
  /** The processing failed: the claim is dropped so Telegram's retry is processed instead of swallowed as a duplicate. */
  releaseUpdate(updateId: number): Promise<void>;
  /** The conversation thread (created on first use) and the scrubbed inbound message; idempotent on the update id. */
  recordInboundTurn(turn: InboundTurn): Promise<void>;
  /** The first message of a chat carried the AI disclosure (EU AI Act Art. 50(1)): stamped once on the thread. */
  markDisclosureShown(applicantId: string): Promise<void>;
  /** A single-use 15-minute vault upload link; `false` when the applicant already holds too many live ones (the reply then carries no minted link). */
  mintUploadLink(applicantId: string, tokenSha256: string): Promise<boolean>;
  redeemUploadLink(applicantId: string, tokenSha256: string): Promise<UploadLinkRedemption>;
  /** STOP: withdraws every marketing consent that is still granted and suppresses the queued marketing messages, in one transaction. */
  withdrawAllMarketing(applicantId: string): Promise<{ readonly withdrawnKinds: number }>;
  /** The 60 s sweep: dedupe rows older than 7 days and upload links a day past their expiry. */
  purgeExpired(): Promise<{ readonly updates: number; readonly links: number }>;
}

/**
 * The counselor turn. M-A2 ships a stub that only receives the SCRUBBED text (0 model calls); the counselor itself (grounding, claim
 * validator, quotas, takeover short-circuit) is M-B1, which replaces the stub behind this port.
 */
export interface CounselorTurnPort {
  handleTurn(turn: {
    /** `tg:in:<update_id>`: the key `recordInboundTurn` stores the message under; the counselor workflow (M-B1) is keyed by it. */
    readonly inboundKey: string;
    readonly applicantId: string;
    readonly chatId: bigint;
    readonly locale: Locale;
    readonly scrubbedText: string;
  }): Promise<void>;
}

/** An action a signed inline button may trigger (the reminder mute of M-A3 is the first). */
export type CallbackAction = (ctx: {
  readonly applicantId: string;
  readonly chatId: bigint;
  readonly payload: string;
}) => Promise<void>;
