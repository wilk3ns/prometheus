import { sql, type Transaction } from 'kysely';
import { asTxScope, type DB } from '@prometheus/db';
import type { ConsentLedgerHook, MarketingKind } from '../app/ports.js';

type Trx = Transaction<DB>;

/** The outbox channel each marketing consent governs (WhatsApp has no outbox channel yet). */
const CHANNEL_OF: Readonly<Record<MarketingKind, 'EMAIL' | 'TELEGRAM' | null>> = {
  MARKETING_EMAIL: 'EMAIL',
  MARKETING_TELEGRAM: 'TELEGRAM',
  MARKETING_WHATSAPP: null,
};

/**
 * A marketing withdrawal as msg sees it: the ledger rows are written by the consent ledger's owner (the hook, injected by the composition
 * root), and msg alone suppresses its own queued marketing rows of the governed channels, whether or not a grant existed (the gate already
 * refuses them at dispatch). Returns how many withdrawal rows the ledger wrote.
 */
export async function withdrawMarketingIn(
  trx: Trx,
  ledger: ConsentLedgerHook,
  applicantId: string,
  kinds: readonly MarketingKind[],
): Promise<number> {
  const written = await ledger.withdrawMarketingIn(asTxScope(trx), applicantId, kinds);
  const channels = kinds.flatMap((kind) => CHANNEL_OF[kind] ?? []);
  if (channels.length > 0)
    await sql`UPDATE msg.outbox SET status = 'SUPPRESSED', recipient_override_ciphertext = NULL, next_attempt_at = NULL
               WHERE applicant_id = ${applicantId}::uuid AND purpose = 'MARKETING' AND channel = ANY(${channels}::text[])
                 AND status IN ('QUEUED','BOUNCED_SOFT')`.execute(trx);
  return written;
}
