import type { CartItem, OrderStatus } from '@prometheus/contracts';
import { sql } from 'kysely';
import type { ProgramHold } from '../domain/purchase-holds.js';
import type { Executor } from './commerce-reads.js';

/** `commerce.order_hold` (migration 0029): the programmes an applicant's open or paid orders keep. The unique index is the guard; the writers below are the only code that inserts a row, the triggers release. */
export const ORDER_HOLD_UNIQUE = 'uq_order_hold_applicant_program';

export async function readHoldsIn(ex: Executor, applicantId: string): Promise<ProgramHold[]> {
  const { rows } = await sql<{
    order_id: string;
    status: OrderStatus;
    program_id: string;
    admission_season: string;
  }>`SELECT h.order_id, o.status, h.program_id, h.admission_season
       FROM commerce.order_hold h JOIN commerce."order" o ON o.id = h.order_id
      WHERE h.applicant_id = ${applicantId}::uuid
      ORDER BY h.program_id, h.admission_season`.execute(ex);
  return rows.map((r) => ({
    orderId: r.order_id,
    orderStatus: r.status,
    programId: r.program_id,
    admissionSeason: r.admission_season,
  }));
}

/** The order keeps these programmes for the applicant (same transaction as the order or the swapped-in item). */
export async function insertHoldsIn(
  ex: Executor,
  orderId: string,
  applicantId: string,
  items: readonly CartItem[],
): Promise<void> {
  for (const i of items) {
    await sql`INSERT INTO commerce.order_hold (order_id, applicant_id, program_id, admission_season)
              VALUES (${orderId}::uuid, ${applicantId}::uuid, ${i.program_id}, ${i.admission_season})`.execute(
      ex,
    );
  }
}
