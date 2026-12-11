import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';

/**
 * The economics side of `BREAKER_CLEAR` (architect MC2B-PART2 R4): `econ.clear_breaker(breaker, admin, challenge)` in the admin's transaction. The definer proves the
 * step-up inside the database (`ops.assert_step_up_in_tx(..., 'BREAKER_CLEAR')`), locks the breaker row, sets it GREEN and writes the breaker event and the flags
 * that breaker tripped; this adapter only calls it and reports the state the breaker had. The admin module declares the port (`BreakerClearPort`); it never imports
 * this module, the composition wires the two.
 */
export class KyselyBreakerClear {
  async clear(
    tx: TxScope,
    input: {
      readonly breakerId: string;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly reason: string;
    },
  ): Promise<{ readonly fromState: string }> {
    const db = toKysely(tx);
    await sql`SELECT econ.clear_breaker(${input.breakerId}, ${input.adminId}::uuid, ${input.challengeSha256})`.execute(
      db,
    );
    // the definer holds the breaker row until this transaction ends, so the newest event of the breaker is the one it just wrote
    const event = (
      await sql<{ from_state: string }>`SELECT from_state FROM econ.breaker_event
        WHERE breaker_id = ${input.breakerId} ORDER BY id DESC LIMIT 1`.execute(db)
    ).rows[0];
    if (event === undefined) throw new Error('clear_breaker wrote no breaker event');
    return { fromState: event.from_state };
  }
}
