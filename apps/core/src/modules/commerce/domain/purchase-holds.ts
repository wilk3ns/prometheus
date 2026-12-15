import type { CartItem, OrderStatus } from '@prometheus/contracts';
import { OPEN_ORDER_STATUSES } from './rules.js';

/**
 * ENG-T7 M-Q (R4c H-1): a programme + season an applicant already has in an order is not bought twice. The order that keeps a programme for the applicant is a HOLD (`commerce.order_hold`, one row per
 * programme of an open or paid order; it ends with the order, the refund, the swap or the ineligibility credit). Pure rules over the holds: which of them stop a new order, and which refusal names them.
 */
export type PurchaseState = 'NONE' | 'IN_OPEN_ORDER' | 'PURCHASED';
export type HoldState = Exclude<PurchaseState, 'NONE'>;

export interface ProgramHold {
  readonly orderId: string;
  readonly orderStatus: OrderStatus;
  readonly programId: string;
  readonly admissionSeason: string;
}

export interface HoldConflict {
  readonly programId: string;
  readonly admissionSeason: string;
  readonly orderId: string;
  readonly state: HoldState;
}

export const programKey = (programId: string, admissionSeason: string): string =>
  `${programId}|${admissionSeason}`;

/** A hold of an unpaid order is IN_OPEN_ORDER; every other held state (paid, partly refunded, disputed) is PURCHASED. */
export function holdStateOf(orderStatus: OrderStatus): HoldState {
  return OPEN_ORDER_STATUSES.includes(orderStatus) ? 'IN_OPEN_ORDER' : 'PURCHASED';
}

/**
 * The holds that stop `items` from being bought: a PURCHASED one always; an IN_OPEN_ORDER one unless its order is one the new order replaces (a cart edit closes the open order of the same kind
 * before it reserves anything, so its programmes are free again). Ordered as `items`, one entry per hold.
 */
export function holdConflicts(
  holds: readonly ProgramHold[],
  items: readonly CartItem[],
  replacedOrderIds: ReadonlySet<string>,
): HoldConflict[] {
  const wanted = new Set(items.map((i) => programKey(i.program_id, i.admission_season)));
  const out: HoldConflict[] = [];
  for (const h of holds) {
    if (!wanted.has(programKey(h.programId, h.admissionSeason))) continue;
    const state = holdStateOf(h.orderStatus);
    if (state === 'IN_OPEN_ORDER' && replacedOrderIds.has(h.orderId)) continue;
    out.push({ programId: h.programId, admissionSeason: h.admissionSeason, orderId: h.orderId, state });
  }
  return out.sort((a, b) =>
    programKey(a.programId, a.admissionSeason).localeCompare(programKey(b.programId, b.admissionSeason)),
  );
}

export type PurchaseRefusalCode = 'PROGRAM_ALREADY_PURCHASED' | 'PROGRAM_IN_OPEN_ORDER';

/** A purchased programme is the stronger fact: when both kinds are present the refusal says PURCHASED (the conflicts list still names every one). */
export function purchaseRefusalCode(conflicts: readonly HoldConflict[]): PurchaseRefusalCode {
  return conflicts.some((c) => c.state === 'PURCHASED')
    ? 'PROGRAM_ALREADY_PURCHASED'
    : 'PROGRAM_IN_OPEN_ORDER';
}
