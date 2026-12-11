import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';

/**
 * The economics side of `BREAKER_CLEAR` (COMM-ARCH-T6-OPTION-B): `econ.clear_breaker(breaker, reason, admin, challenge)` in the admin's transaction. The definer proves the
 * step-up inside the database (`ops.assert_step_up_in_tx(..., 'BREAKER_CLEAR')`), checks that the challenge was signed for exactly this breaker and reason, locks the
 * breaker row and, unless it is already GREEN (then nothing changes), sets it GREEN and writes the breaker event and the flags that breaker tripped. It returns the
 * state the breaker had; this adapter only calls it and passes that on. The admin module declares the port (`BreakerClearPort`); it never imports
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
    const row = (
      await sql<{
        from_state: string;
      }>`SELECT econ.clear_breaker(${input.breakerId}, ${input.reason}, ${input.adminId}::uuid, ${input.challengeSha256}) AS from_state`.execute(
        db,
      )
    ).rows[0];
    if (row === undefined) throw new Error('clear_breaker returned no state');
    return { fromState: row.from_state };
  }
}
