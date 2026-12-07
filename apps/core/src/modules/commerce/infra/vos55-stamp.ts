import type { Locale } from '@prometheus/contracts';
import type { IdGen } from '@prometheus/kernel';
import { appendAttestationIn, type FieldDigester } from '../../compliance/index.js';
import type { Trx } from './commerce-runner.js';
import { lockOrder } from './locks.js';

export interface Vos55StampInput {
  readonly orderId: string;
  readonly orderRef: string;
  readonly grossEurCents: number;
  readonly locale: Locale;
  readonly recipients: number;
  readonly at: Date;
}

/**
 * `vos_55_email_delivered_at` and the chained `DELIVERY_PROOF` (VÕS § 55), exactly once per order (idempotent: a second call finds the
 * stamp and does nothing). Its only caller is `recordReceiptDeliveredIn`, run by the first verified DELIVERED webhook of a RECEIPT group
 * inside the webhook transaction (T6 M-A1, TC-19 F-19, TC-26). An erased account (U-2) still gets its legally required proof, chained WITHOUT personal data.
 */
export async function stampVos55In(
  trx: Trx,
  d: { readonly ids: IdGen; readonly digester: FieldDigester },
  input: Vos55StampInput,
): Promise<void> {
  await lockOrder(trx, input.orderId);
  const cur = await trx
    .selectFrom('commerce.order')
    .select(['vos_55_email_delivered_at', 'guardian_name', 'guardian_email', 'applicant_id', 'payer_email'])
    .where('id', '=', input.orderId)
    .executeTakeFirst();
  if (cur === undefined || cur.vos_55_email_delivered_at !== null) return;
  await trx
    .updateTable('commerce.order')
    .set({ vos_55_email_delivered_at: input.at })
    .where('id', '=', input.orderId)
    .execute();
  const erased = cur.applicant_id === null;
  await appendAttestationIn(trx, d.digester, {
    id: d.ids.next(),
    orderId: input.orderId,
    kind: 'DELIVERY_PROOF',
    items: [
      {
        copy_key: 'email.order_confirmed.body',
        order_ref: input.orderRef,
        gross_eur_cents: input.grossEurCents,
        recipients: input.recipients,
      },
    ],
    locale: input.locale,
    signedAtUtc: input.at,
    clientIp: null,
    userAgent: null,
    cardholderEmail: erased ? null : cur.payer_email,
    guardianName: erased ? null : cur.guardian_name,
    guardianEmail: erased ? null : cur.guardian_email,
    vos55EmailDeliveredAt: input.at,
  });
}

/** The msg module's hook into commerce: loads what the proof states and stamps, inside the webhook's transaction. */
export async function recordReceiptDeliveredIn(
  trx: Trx,
  d: { readonly ids: IdGen; readonly digester: FieldDigester },
  orderId: string,
  at: Date,
  recipients: number,
): Promise<void> {
  const order = await trx
    .selectFrom('commerce.order as o')
    .leftJoin('identity.applicant as a', 'a.id', 'o.applicant_id')
    .select(['o.order_ref', 'o.gross_eur_cents', 'o.receipt_snapshot_json', 'a.preferred_language'])
    .where('o.id', '=', orderId)
    .executeTakeFirst();
  if (order === undefined) return;
  const snapshot = order.receipt_snapshot_json as Record<string, unknown> | null;
  const raw = snapshot?.['locale'] ?? order.preferred_language;
  const locale: Locale = raw === 'az' || raw === 'ru' || raw === 'en' ? raw : 'en';
  await stampVos55In(trx, d, {
    orderId,
    orderRef: order.order_ref,
    grossEurCents: Number(order.gross_eur_cents),
    locale,
    recipients,
    at,
  });
}
