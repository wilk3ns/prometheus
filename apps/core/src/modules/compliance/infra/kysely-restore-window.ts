import type { Database, DB } from '@prometheus/db';
import type { LedgerRow } from '@prometheus/erasures-export';
import { sql, type Kysely } from 'kysely';

/** A restore the administrator began (migration 0047): `REPLAY_PENDING` until the erasures made after the backup are applied, `AWAITING_CONFIRMATION` until a person says the service may start. */
export type RestoreState = 'NONE' | 'REPLAY_PENDING' | 'AWAITING_CONFIRMATION';

/** `compliance.restore_window` as the core may use it: it reads the rows, and while one is open it may write the ledger with the instants of an export. */
export class KyselyRestoreWindow {
  constructor(private readonly db: Database) {}

  async state(): Promise<RestoreState> {
    const r = await sql<{ pending: boolean; unconfirmed: boolean }>`
      SELECT coalesce(bool_or(replayed_at IS NULL), false) AS pending,
             coalesce(bool_or(confirmed_at IS NULL), false) AS unconfirmed
        FROM compliance.restore_window`.execute(this.db);
    const row = r.rows[0];
    if (row === undefined) throw new Error('compliance.restore_window did not answer');
    if (row.pending) return 'REPLAY_PENDING';
    return row.unconfirmed ? 'AWAITING_CONFIRMATION' : 'NONE';
  }

  /** The instant of the backup whose restore waits for its erasures; `undefined` when no window is open. */
  async openBackupInstant(): Promise<string | undefined> {
    const r = await sql<{ at: Date }>`
      SELECT backup_created_at AS at FROM compliance.restore_window WHERE replayed_at IS NULL`.execute(
      this.db,
    );
    return r.rows[0]?.at.toISOString();
  }

  /** After this the window is closed: the ledger takes no instant from outside any more. */
  async replayed(): Promise<void> {
    await sql`SELECT compliance.restore_window_replayed()`.execute(this.db);
  }

  /** The withdrawal wrote the row with the instant of the replay; it gets the one it really had. */
  async redateArt9(row: LedgerRow): Promise<void> {
    await sql`SELECT compliance.restore_redate_art9(${row.subjectId}::uuid, ${row.erasedAt}::timestamptz)`.execute(
      this.db,
    );
  }
}

/** The ledger row of an account, before the erasure is applied again in the same transaction: the erasing definer finds it and keeps its instant. */
export async function seedErasedAccountIn(trx: Kysely<DB>, row: LedgerRow): Promise<void> {
  await sql`SELECT compliance.restore_seed_account(${row.subjectId}::uuid, ${row.erasedAt}::timestamptz)`.execute(
    trx,
  );
}
