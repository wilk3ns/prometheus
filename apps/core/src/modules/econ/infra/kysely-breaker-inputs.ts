import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { RegistrationMarket, SpecSignal } from '../domain/breakers.js';
import { CB05 } from '../domain/breakers.js';
import type { BreakerInputsPort } from '../app/ports.js';

/** An order that was paid and has not been clawed back by a chargeback: it counts as a sale. */
const PAID_LIKE = sql`('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED')`;
const RETAINED = sql`('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')`;

const num = (v: unknown): number => Number(v ?? 0);

/**
 * The measured inputs of WF-15, read under the `app_core` grants (SELECT only). Every window is `now()` on the DATABASE clock, so replicas with skewed clocks agree.
 * Where the spec's wording leaves a choice, the choice is written beside the query and carried to the architect (see the part hand-back).
 */
export class KyselyBreakerInputs implements BreakerInputsPort {
  constructor(
    private readonly db: Database,
    /** The VAT registrations the deployment holds (`vat_tin.<ISO2>`), by market. */
    private readonly registeredMarkets: ReadonlySet<RegistrationMarket>,
  ) {}

  async cb01() {
    // Intake -> Paid: applicants whose intake COMPLETED in the window, and how many of them paid a CART in it.
    const r = (
      await sql<{
        v7: number;
        v24: number;
        carts: number;
        intakes: number;
        paid: number;
        seed: boolean;
      }>`
        WITH done AS (
          SELECT DISTINCT s.applicant_id FROM intake.intake_session s
           WHERE s.status = 'COMPLETED' AND s.created_at >= now() - interval '7 days')
        SELECT
          coalesce((SELECT sum(estimated_cost_usd) FROM econ.ai_usage_ledger
                     WHERE subsystem = 'VOICE' AND created_at >= now() - interval '7 days'), 0)::float8 AS v7,
          coalesce((SELECT sum(estimated_cost_usd) FROM econ.ai_usage_ledger
                     WHERE subsystem = 'VOICE' AND created_at >= now() - interval '24 hours'), 0)::float8 AS v24,
          (SELECT count(*) FROM commerce."order"
            WHERE order_kind = 'CART' AND status IN ${PAID_LIKE} AND paid_at >= now() - interval '7 days')::int AS carts,
          (SELECT count(*) FROM done)::int AS intakes,
          (SELECT count(DISTINCT o.applicant_id) FROM commerce."order" o JOIN done d ON d.applicant_id = o.applicant_id
            WHERE o.order_kind = 'CART' AND o.status IN ${PAID_LIKE} AND o.paid_at >= now() - interval '7 days')::int AS paid,
          coalesce((SELECT enabled FROM ops.system_feature_flag WHERE flag_key = 'seed_breaker_thresholds'), false) AS seed`.execute(
        this.db,
      )
    ).rows[0];
    return {
      voiceCostUsd7d: num(r?.v7),
      voiceCostUsd24h: num(r?.v24),
      paidCarts7d: num(r?.carts),
      intakeCompleted7d: num(r?.intakes),
      intakePaid7d: num(r?.paid),
      seedThresholds: r?.seed === true,
    };
  }

  async cb02() {
    // the FIRST payment attempt of an order made with an AZ-issued card (the card's issuing country is stored on the attempt)
    const totals = (
      await sql<{ attempts: number; approved: number }>`
        SELECT count(*)::int AS attempts, (count(*) FILTER (WHERE outcome = 'SUCCEEDED'))::int AS approved
          FROM commerce.payment_attempt_log
         WHERE attempt_seq = 1 AND card_bin_country = 'AZ' AND created_at >= now() - interval '72 hours'`.execute(
        this.db,
      )
    ).rows[0];
    const bins = (
      await sql<{ card_bin6: string }>`
        SELECT card_bin6 FROM commerce.payment_attempt_log
         WHERE attempt_seq = 1 AND card_bin_country = 'AZ' AND outcome = 'FAILED' AND card_bin6 IS NOT NULL
           AND created_at >= now() - interval '72 hours'
         GROUP BY card_bin6 ORDER BY count(*) DESC, card_bin6 LIMIT 5`.execute(this.db)
    ).rows;
    return {
      attempts72h: num(totals?.attempts),
      approved72h: num(totals?.approved),
      failingBins: bins.map((b) => b.card_bin6),
    };
  }

  async cb03() {
    // CAC of a channel = its entered spend / NEW paying customers whose attribution utm_source is one of the channel's sources (their first paid CART is in the window)
    const rows = (
      await sql<{ channel: string; s7: number; c7: number; s14: number; c14: number }>`
        WITH spend AS (
          SELECT channel, utm_source,
                 coalesce(sum(spend_usd_micros) FILTER (WHERE day >= (now() AT TIME ZONE 'UTC')::date - 6), 0) AS s7,
                 coalesce(sum(spend_usd_micros), 0) AS s14
            FROM econ.channel_spend_daily
           WHERE day >= (now() AT TIME ZONE 'UTC')::date - 13
           GROUP BY channel, utm_source),
        firsts AS (
          SELECT o.applicant_id, min(o.paid_at) AS first_paid FROM commerce."order" o
           WHERE o.order_kind = 'CART' AND o.status IN ${PAID_LIKE} AND o.paid_at IS NOT NULL AND o.applicant_id IS NOT NULL
           GROUP BY o.applicant_id HAVING min(o.paid_at) >= now() - interval '14 days'),
        cust AS (
          SELECT a.attribution_json ->> 'utm_source' AS utm_source,
                 (count(*) FILTER (WHERE f.first_paid >= now() - interval '7 days'))::int AS c7,
                 count(*)::int AS c14
            FROM firsts f JOIN identity.applicant a ON a.id = f.applicant_id
           GROUP BY 1)
        SELECT s.channel,
               (sum(s.s7)::float8 / 1000000) AS s7, coalesce(sum(c.c7), 0)::int AS c7,
               (sum(s.s14)::float8 / 1000000) AS s14, coalesce(sum(c.c14), 0)::int AS c14
          FROM spend s LEFT JOIN cust c ON c.utm_source = s.utm_source
         GROUP BY s.channel ORDER BY s.channel`.execute(this.db)
    ).rows;
    return {
      channels: rows.map((r) => ({
        channel: r.channel,
        spendUsd7d: num(r.s7),
        customers7d: num(r.c7),
        spendUsd14d: num(r.s14),
        customers14d: num(r.c14),
      })),
    };
  }

  async cb04() {
    // The spec is the unit: a refund rate or a Scenario A pattern says something about ONE Wiki node, and only a node can be quarantined.
    // Cash refund = the item has refunded cents; a credited (Scenario A choice) item is no cash refund. A sale = an item of an order paid in the window.
    const sold = (
      await sql<{ program_id: string; season: string; items: number; refunded: number }>`
        SELECT i.program_id, i.admission_season AS season, count(*)::int AS items,
               (count(*) FILTER (WHERE i.refunded_eur_cents > 0))::int AS refunded
          FROM commerce.order_item i JOIN commerce."order" o ON o.id = i.order_id
         WHERE o.paid_at >= now() - interval '30 days' AND o.status IN ${PAID_LIKE} AND i.item_status <> 'SWAPPED_PRE_PREFILL'
         GROUP BY i.program_id, i.admission_season`.execute(this.db)
    ).rows;
    // Scenario A on a spec, per distinct HOUSEHOLD (phone + card fingerprint); an applicant with neither is their own household
    const scenarioA = (
      await sql<{ program_id: string; season: string; households: number }>`
        SELECT i.program_id, i.admission_season AS season,
               count(DISTINCT CASE WHEN f.phone_hmac IS NULL AND f.card_fingerprint_hmac IS NULL THEN coalesce(o.applicant_id::text, o.id::text)
                                   ELSE coalesce(f.phone_hmac, '-') || ':' || coalesce(f.card_fingerprint_hmac, '-') END)::int AS households
          FROM commerce.refund_approval_request r
          JOIN commerce.order_item i ON i.id = r.order_item_id
          JOIN commerce."order" o ON o.id = i.order_id
          LEFT JOIN commerce.fraud_identity_signal f ON f.applicant_id = o.applicant_id
         WHERE r.category IN ('SCENARIO_A_BUYER', 'SCENARIO_A_AUTO_14D') AND r.created_at >= now() - interval '30 days'
         GROUP BY i.program_id, i.admission_season`.execute(this.db)
    ).rows;
    const bySpec = new Map<string, SpecSignal>();
    const key = (programId: string, season: string): string => `${programId}:${season}`;
    for (const s of sold)
      bySpec.set(key(s.program_id, s.season), {
        nodeKey: key(s.program_id, s.season),
        season: s.season,
        items30d: num(s.items),
        cashRefundedItems30d: num(s.refunded),
        scenarioAHouseholds30d: 0,
      });
    for (const a of scenarioA) {
      const k = key(a.program_id, a.season);
      const known = bySpec.get(k);
      bySpec.set(k, {
        nodeKey: k,
        season: a.season,
        items30d: known?.items30d ?? 0,
        cashRefundedItems30d: known?.cashRefundedItems30d ?? 0,
        scenarioAHouseholds30d: num(a.households),
      });
    }
    return { specs: [...bySpec.values()].sort((a, b) => (a.nodeKey < b.nodeKey ? -1 : 1)) };
  }

  async cb05() {
    // Retained gross of the UTC calendar year: the gross of orders still held (PAID / PARTIALLY_REFUNDED / REFUNDED) minus the cash refunded on their items;
    // a FAILED, CANCELLED, pending or DISPUTED order retains nothing.
    const gross = (
      await sql<{ market: string; cents: string }>`
        SELECT o.tax_jurisdiction AS market,
               sum(o.gross_eur_cents - coalesce(r.refunded, 0))::text AS cents
          FROM commerce."order" o
          LEFT JOIN (SELECT order_id, sum(refunded_eur_cents) AS refunded FROM commerce.order_item GROUP BY order_id) r ON r.order_id = o.id
         WHERE o.status IN ${RETAINED} AND o.tax_jurisdiction IN ('AZ', 'UA')
           AND o.paid_at >= (date_trunc('year', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
         GROUP BY o.tax_jurisdiction`.execute(this.db)
    ).rows;
    const live = (
      await sql<{ market: string }>`
        SELECT DISTINCT o.tax_jurisdiction AS market FROM commerce."order" o
         WHERE o.tax_jurisdiction IN ('KZ', 'GE', 'UZ') AND o.status NOT IN ('FAILED', 'CANCELLED')`.execute(
        this.db,
      )
    ).rows;
    const cents = (m: 'AZ' | 'UA'): number => Number(gross.find((g) => g.market === m)?.cents ?? 0);
    return {
      retainedGrossEurCents: { AZ: cents('AZ'), UA: cents('UA') },
      marketsWithoutVatTin: CB05.registrationMarkets.filter(
        (m) => live.some((l) => l.market === m) && !this.registeredMarkets.has(m),
      ),
    };
  }

  async cb06() {
    const r = (
      await sql<{ orders: number; chargebacks: number; lifetime: number }>`
        SELECT (SELECT count(*) FROM commerce."order" WHERE status IN ${PAID_LIKE} AND paid_at >= now() - interval '30 days')::int AS orders,
               (SELECT count(DISTINCT so.order_id) FROM commerce.settlement_obligation so
                 WHERE so.kind = 'DISPUTE' AND so.chargeback_activated_at >= now() - interval '30 days')::int AS chargebacks,
               (SELECT count(*) FROM commerce."order" WHERE status IN ${PAID_LIKE} AND paid_at IS NOT NULL)::int AS lifetime`.execute(
        this.db,
      )
    ).rows[0];
    return {
      orders30d: num(r?.orders),
      chargebacks30d: num(r?.chargebacks),
      paidOrdersLifetime: num(r?.lifetime),
    };
  }
}
