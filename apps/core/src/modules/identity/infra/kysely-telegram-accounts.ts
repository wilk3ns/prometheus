import { pgErrorCode, pgErrorConstraint, type Database } from '@prometheus/db';
import { isLocale } from '@prometheus/copy';
import { sql } from 'kysely';
import { firstName } from '../domain/email.js';

export type TelegramLocale = 'az' | 'ru' | 'en';

/** What the Telegram bot may know of an account: a first name, the preferred language and whether the account may be served. */
export interface TelegramAccount {
  readonly applicantId: string;
  readonly firstName: string;
  readonly locale: TelegramLocale;
  readonly eligible: boolean;
}

interface AccountRow {
  readonly id: string;
  readonly full_name_latin: string | null;
  readonly preferred_language: string;
  readonly profile_completed_at: Date | null;
  readonly deletion_requested_at: Date | null;
}

/** The stored preference, parsed against the closed set; anything else (a legacy value) is the platform default. */
const localeOf = (stored: string): TelegramLocale => {
  const value = stored.trim();
  return isLocale(value) ? value : 'az';
};

const accountOf = (r: AccountRow): TelegramAccount => ({
  applicantId: r.id,
  firstName: firstName(r.full_name_latin),
  locale: localeOf(r.preferred_language),
  eligible: r.profile_completed_at !== null && r.deletion_requested_at === null,
});

/**
 * The account side of the Telegram link (TC-19 F-18). It owns every write to the link columns of `identity.applicant`: the token
 * redemption is ONE compare-and-set, so a token is single-use and two chats can never redeem the same one.
 */
/** The auto-named UNIQUE constraint of `identity.applicant.telegram_chat_id` (0003). */
const CHAT_UNIQUE = 'applicant_telegram_chat_id_key';

export class KyselyTelegramAccounts {
  constructor(private readonly db: Database) {}

  /** `'REFUSED'` for an unknown, expired or spent token and an account that is incomplete or being deleted; `'CHAT_TAKEN'` for a chat already bound to another account (unique `telegram_chat_id`). */
  async redeemLinkToken(
    tokenSha256: string,
    chatId: bigint,
  ): Promise<TelegramAccount | 'REFUSED' | 'CHAT_TAKEN'> {
    try {
      const r = await sql<AccountRow>`
        UPDATE identity.applicant
           SET telegram_chat_id = ${chatId.toString()}::bigint, telegram_linked_at = now(),
               telegram_link_token_sha256 = NULL, telegram_link_expires_at = NULL
         WHERE telegram_link_token_sha256 = ${tokenSha256} AND telegram_link_expires_at > now()
           AND profile_completed_at IS NOT NULL AND deletion_requested_at IS NULL
        RETURNING id, full_name_latin, preferred_language, profile_completed_at, deletion_requested_at`.execute(
        this.db,
      );
      const row = r.rows[0];
      return row === undefined ? 'REFUSED' : accountOf(row);
    } catch (error) {
      // ONLY the chat's own unique constraint means "taken"; any other violation is a bug and surfaces
      if (pgErrorCode(error) === '23505' && pgErrorConstraint(error) === CHAT_UNIQUE) return 'CHAT_TAKEN';
      throw error;
    }
  }

  async findByChat(chatId: bigint): Promise<TelegramAccount | null> {
    const r = await sql<AccountRow>`
      SELECT id, full_name_latin, preferred_language, profile_completed_at, deletion_requested_at
        FROM identity.applicant WHERE telegram_chat_id = ${chatId.toString()}::bigint`.execute(this.db);
    const row = r.rows[0];
    return row === undefined ? null : accountOf(row);
  }

  async findChatByApplicant(applicantId: string): Promise<{ readonly chatId: bigint } | null> {
    const r = await sql<{ telegram_chat_id: string | null }>`
      SELECT telegram_chat_id::text AS telegram_chat_id FROM identity.applicant
       WHERE id = ${applicantId}::uuid AND telegram_chat_id IS NOT NULL AND deletion_requested_at IS NULL`.execute(
      this.db,
    );
    const id = r.rows[0]?.telegram_chat_id;
    return id === undefined || id === null ? null : { chatId: BigInt(id) };
  }
}
