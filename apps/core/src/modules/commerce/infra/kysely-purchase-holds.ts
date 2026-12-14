import type { Database } from '@prometheus/db';
import { holdStateOf } from '../domain/purchase-holds.js';
import { readHoldsIn } from './order-holds.js';

/**
 * What the matching module asks of commerce (`PurchaseStatePort`, ENG-T7 M-Q): the programmes an applicant has in an open or paid order. The shape is matching's port, satisfied structurally, so
 * neither module imports the other's types.
 */
export class KyselyPurchaseHolds {
  constructor(private readonly db: Database) {}

  async holds(applicantId: string) {
    return (await readHoldsIn(this.db, applicantId)).map((h) => ({
      programId: h.programId,
      admissionSeason: h.admissionSeason,
      state: holdStateOf(h.orderStatus),
      orderId: h.orderId,
    }));
  }
}
