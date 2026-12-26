import { sql, type Kysely } from 'kysely';
import type { DB } from './generated/db.js';

/** Readiness only: `SELECT 1` as the pool's own login. Resolves when the database answers, rejects otherwise. */
export async function pingDatabase(db: Kysely<DB>): Promise<void> {
  await sql`SELECT 1`.execute(db);
}
