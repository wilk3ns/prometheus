import type { OutboxStore } from './ports.js';

/** T4 M-l parity: a VÕS § 55 receipt not handed to the provider after 60 s is a P1; one not delivered after 15 minutes is a P0. */
export const RECEIPT_P1_AGE_S = 60;
export const RECEIPT_P0_AGE_S = 15 * 60;

/** A stuck receipt: engineering is told, with ids and an age, never an address. */
export interface ReceiptAlarm {
  readonly level: 'P1' | 'P0';
  readonly code: 'RECEIPT_NOT_SENT' | 'RECEIPT_UNDELIVERED';
  readonly groupKey: string;
  readonly orderId: string;
  readonly ageS: number;
}

export interface ReceiptWatchDeps {
  readonly store: Pick<OutboxStore, 'staleReceiptGroups'>;
  readonly clock: { now(): Date };
  /** The composition raises the ticket; its dedupe key (`RECEIPT_AGE:<group>:<level>`) makes a repeat sweep a counter roll, not a second page. */
  readonly onAlarm: (alarm: ReceiptAlarm) => Promise<void>;
}

/**
 * The receipt-age alarm that settle-on-enqueue took away from SEND_RECEIPT (TC-26 architect F-1): the obligation is settled the moment the
 * receipt is enqueued, so "nothing was sent" is now a fact about msg's own groups. One alarm per stale group per sweep: P0 once the group
 * is 15 minutes old and still PENDING (whatever the provider has), else P1 when no row of it has reached the provider.
 */
export class ReceiptGroupWatch {
  constructor(private readonly d: ReceiptWatchDeps) {}

  async run(): Promise<{ readonly p1: number; readonly p0: number }> {
    const groups = await this.d.store.staleReceiptGroups(this.d.clock.now(), RECEIPT_P1_AGE_S);
    let p1 = 0;
    let p0 = 0;
    for (const g of groups) {
      if (g.ageS >= RECEIPT_P0_AGE_S) {
        await this.d.onAlarm({ level: 'P0', code: 'RECEIPT_UNDELIVERED', ...pick(g) });
        p0 += 1;
      } else if (!g.handedOver) {
        await this.d.onAlarm({ level: 'P1', code: 'RECEIPT_NOT_SENT', ...pick(g) });
        p1 += 1;
      }
    }
    return { p1, p0 };
  }
}

const pick = (g: { groupKey: string; orderId: string; ageS: number }) => ({
  groupKey: g.groupKey,
  orderId: g.orderId,
  ageS: g.ageS,
});
