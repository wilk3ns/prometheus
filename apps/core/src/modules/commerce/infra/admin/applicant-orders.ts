import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import { refundableCents, refundLegCents } from '../../domain/refundable.js';

export interface ApplicantOrderItemRow {
  readonly id: string;
  readonly programmeName: string;
  readonly universityName: string;
  readonly status: string;
}

export interface ApplicantOrderRefundRow {
  readonly kind: string;
  readonly status: string;
  readonly amountCents: number;
  readonly createdAt: Date;
  readonly settledAt: Date | null;
}

export interface ApplicantOrderRow {
  readonly id: string;
  readonly ref: string;
  readonly status: string;
  readonly createdAt: Date;
  readonly paidAt: Date | null;
  readonly grossCents: number;
  readonly paidCents: number;
  readonly refundableCents: number;
  readonly items: readonly ApplicantOrderItemRow[];
  readonly refunds: readonly ApplicantOrderRefundRow[];
}

/** An order list is one student's: a page this long is every order they have. */
const MAX_ORDERS = 100;

/**
 * The orders of ONE student as support may see them (ENG-T8 H-11): what was bought, what was paid and what came back. The statement names no card, VAT, promo, campaign, payer or guardian column, so there is
 * nothing to forget to remove; reads only, no lock.
 */
export class KyselyApplicantOrders {
  async ordersOf(tx: TxScope, applicantId: string): Promise<readonly ApplicantOrderRow[]> {
    const { rows } = await sql<{
      id: string;
      order_ref: string;
      status: string;
      created_at: Date;
      paid_at: Date | null;
      gross_eur_cents: string;
      has_intent: boolean;
      items: ReadonlyArray<{ id: string; programme_name: string; university_name: string; status: string }>;
      refunds: ReadonlyArray<{
        kind: string;
        status: string;
        amount: string | null;
        created_at: string;
        settled_at: string | null;
      }>;
    }>`
      SELECT o.id, o.order_ref, o.status, o.created_at, o.paid_at, o.gross_eur_cents, (o.provider_payment_intent_id IS NOT NULL) AS has_intent,
             coalesce((SELECT json_agg(json_build_object('id', i.id, 'programme_name', p.name_en, 'university_name', u.name_en, 'status', i.item_status) ORDER BY i.created_at, i.id)
                         FROM commerce.order_item i JOIN wiki.program p ON p.id = i.program_id JOIN wiki.university u ON u.id = p.university_id
                        WHERE i.order_id = o.id), '[]'::json) AS items,
             coalesce((SELECT json_agg(json_build_object('kind', s.kind, 'status', s.status, 'amount', s.amount_eur_cents::text, 'created_at', s.created_at,
                                                         'settled_at', coalesce(s.first_succeeded_at, (SELECT max(a.created_at) FROM commerce.settlement_resolution_audit a
                                                                                                        WHERE a.obligation_id = s.id AND a.action = 'SETTLE')))
                                       ORDER BY s.created_at, s.id)
                         FROM commerce.settlement_obligation s
                        WHERE s.order_id = o.id AND s.kind IN ('FULL_REFUND', 'PARTIAL_REFUND')), '[]'::json) AS refunds
        FROM commerce."order" o
       WHERE o.applicant_id = ${applicantId}::uuid
       ORDER BY o.created_at DESC, o.id
       LIMIT ${MAX_ORDERS}`.execute(toKysely(tx));
    return rows.map((r) => {
      const gross = BigInt(r.gross_eur_cents);
      const legs = r.refunds.map((x) => ({
        ...x,
        amountCents: x.amount === null ? null : BigInt(x.amount),
      }));
      const left = refundableCents(
        { status: r.status, grossCents: gross, hasPaymentIntent: r.has_intent },
        legs,
      );
      return {
        id: r.id,
        ref: r.order_ref,
        status: r.status,
        createdAt: r.created_at,
        paidAt: r.paid_at,
        grossCents: Number(gross),
        paidCents: r.paid_at === null ? 0 : Number(gross),
        refundableCents: left > 0n ? Number(left) : 0,
        items: r.items.map((i) => ({
          id: i.id,
          programmeName: i.programme_name,
          universityName: i.university_name,
          status: i.status,
        })),
        refunds: legs.map((x) => ({
          kind: x.kind,
          status: x.status,
          amountCents: Number(refundLegCents(x, gross)),
          createdAt: new Date(x.created_at),
          settledAt: x.settled_at === null ? null : new Date(x.settled_at),
        })),
      };
    });
  }
}
