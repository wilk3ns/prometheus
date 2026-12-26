import { sql, type Kysely } from 'kysely';
import type { DB } from './generated/db.js';

const STATES = ['NONE', 'REPLAY_PENDING', 'AWAITING_CONFIRMATION'] as const;

/** A restore the administrator began (migration 0047): `REPLAY_PENDING` until the erasures made after the backup are applied, `AWAITING_CONFIRMATION` until a person says the service may start. */
export type RestoreState = (typeof STATES)[number];

/** Asks `ops.restore_state()`. Core, ops-api and the curator may: whoever reads the deployment marker. A word this code does not know throws (it never reads as "no restore"). */
export async function readRestoreState(db: Kysely<DB>): Promise<RestoreState> {
  const { rows } = await sql<{ state: string }>`SELECT ops.restore_state() AS state`.execute(db);
  const state = STATES.find((known) => known === rows[0]?.state);
  if (state === undefined) throw new Error('ops.restore_state() gave no known answer');
  return state;
}
