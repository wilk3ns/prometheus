import type { DeadRowResult, MsgIncident, TemplateCatalog } from './ports.js';

export interface DeadRowReporter {
  readonly templates: TemplateCatalog;
  readonly log: (event: Record<string, unknown>) => void;
  readonly onFallback: (group: { readonly groupKey: string; readonly recipients: number }) => Promise<void>;
  /** The typed ticket behind each P1 log line below (TC-26 C-2): the log stays for the structured-log reader, the incident is what pages. */
  readonly onIncident: (incident: MsgIncident) => Promise<void>;
}

/**
 * What a row that can no longer reach its recipient triggers, ONE definition for the dispatcher and the webhooks (TC-26 section 1):
 * a dead critical group falls back to the portal (P1 ticket); a dead row inside a RECEIPT group that already holds a delivery is a recipient that never got
 * the VÕS § 55 receipt (P1 log, roles only); a hard bounce of an order-bound mail the portal cannot replace is a P1 (T4 parity).
 */
export async function reportDeadRow(d: DeadRowReporter, result: DeadRowResult): Promise<void> {
  if (result.fallbackGroup !== null) await d.onFallback(result.fallbackGroup);
  const dead = result.deadRow;
  if (dead === null) return;
  if (result.fallbackGroup === null && dead.groupKind === 'RECEIPT' && dead.groupDelivered) {
    d.log({
      event: 'RECEIPT_RECIPIENT_UNDELIVERED',
      severity: 'P1',
      orderId: dead.orderId,
      roles: [dead.role],
    });
    if (dead.orderId !== null)
      await d.onIncident({
        code: 'RECEIPT_RECIPIENT_UNDELIVERED',
        orderId: dead.orderId,
        roles: [dead.role],
      });
  }
  if (
    dead.cause === 'BOUNCED' &&
    d.templates.rendererFor(dead.templateKey)?.p1OnBounce.includes(dead.templateKey)
  ) {
    d.log({ event: 'ORDER_MAIL_BOUNCED', severity: 'P1', kind: dead.templateKey, orderId: dead.orderId });
    if (dead.orderId !== null)
      await d.onIncident({
        code: 'ORDER_MAIL_BOUNCED',
        orderId: dead.orderId,
        templateKey: dead.templateKey,
      });
  }
}
