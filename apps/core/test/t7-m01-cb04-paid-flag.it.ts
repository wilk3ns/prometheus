import { randomUUID } from 'node:crypto';
import { sql, type Expression, type SqlBool } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminCleanupTx, adminSql, itConnection } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import {
  KyselyPaidFlagReaudit,
  KyselyBreakerInputs,
  KyselyBreakerState,
  KyselyCb04Quarantine,
  Wf15,
  type BreakerInputsPort,
} from '../src/modules/econ/index.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { allowAllLimiter } from './support/ops-api-it.js';
import { seedBlueprintCatalog, SEASON, type BlueprintCatalog } from './support/blueprint-it.js';
import { setBreakerGreen } from './support/global-state.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { QUIET_AI_SPEND, QUIET_EXPERIMENTS, QUIET_ONCE } from './support/ai-spend-fakes.js';

/**
 * [T7 M-0.1][plan ruling 5, docs/11 R3 L250 and L368][guardrails: CB-04 wiring, "free accounts have ZERO lock power", "paid sybil cards collapse to 1 household signal"] the paid-flag branch of CB-04 over the REAL
 * database as `app_core`: an applicant who PAID and thumbs a blueprint or a match result down as WRONG_WIKI_RULE is one flag on that program-season spec; THREE distinct card fingerprints inside 14 days
 * ask for a dual-pass re-audit (one P1 ticket per spec across ticks) and NEVER quarantine, lock or move the breaker out of GREEN. Every exclusion has its failing control.
 */
const tag = `it-t7-pf-${randomUUID().slice(0, 8)}`;
const hex = (n: number): string => randomUUID().replaceAll('-', '').repeat(2).slice(0, n);

const GREEN: BreakerInputsPort = {
  cb01: () =>
    Promise.resolve({
      voiceCostUsd7d: 0,
      paidCarts7d: 0,
      voiceCostUsd24h: 0,
      intakeCompleted7d: 0,
      intakePaid7d: 0,
      seedThresholds: false,
    }),
  cb02: () => Promise.resolve({ attempts72h: 0, approved72h: 0, failingBins: [] }),
  cb03: () => Promise.resolve({ channels: [] }),
  cb04: () => Promise.resolve({ specs: [] }),
  cb04PaidFlags: () => Promise.resolve([]),
  cb05: () => Promise.resolve({ retainedGrossEurCents: { AZ: 0, UA: 0 }, marketsWithoutVatTin: [] }),
  cb06: () => Promise.resolve({ orders30d: 0, chargebacks30d: 0, paidOrdersLifetime: 1000 }),
};

describe('[T7-M-0.1][CB-04 paid-flag] fb WRONG_WIKI_RULE -> program_season_spec -> re-audit, over the real database', () => {
  let db: Database;
  let cat: BlueprintCatalog;
  let clock: string;
  const ids = createUuidV7Generator(systemClock);
  const sink = () => new TicketIncidentSink(db, ids);
  const inputs = () => new KyselyBreakerInputs(db, new Set());
  const nodeKey = (): string => `${cat.item.program_id}:${SEASON}`;
  const created: { applicants: string[]; orders: string[]; matches: string[] } = {
    applicants: [],
    orders: [],
    matches: [],
  };

  beforeAll(async () => {
    clock = fileClock();
    // this file reads CB-04 and expects it GREEN: it sets its own start state and never relies on the file before it (R1 HIGH-3)
    setBreakerGreen('CB-04');
    db = await connectAs('app_core', itConnection('app_core'));
    cat = await seedBlueprintCatalog(`pf${randomUUID().slice(0, 6)}`);
  });
  afterAll(async () => {
    adminCleanupTx([
      `DELETE FROM fb.ai_feedback_event WHERE applicant_id = ANY ('{${created.applicants.join(',')}}'::uuid[])`,
      `DELETE FROM ops.discrepancy_ticket WHERE dedupe_key LIKE 'cb04-paid-flag:${tag}%' OR dedupe_key LIKE 'cb04-paid-flag:${cat?.item.program_id}%'`,
    ]);
    retireStateSince(clock);
    await db?.destroy();
  });

  /** One applicant with a card on file; `paid` adds a PAID order (the applicant is then a PAID_VERIFIED household of that card). */
  const applicant = (o: { card: string | null; paid: boolean }): string => {
    const id = randomUUID();
    const statements = [
      `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
         VALUES ('${id}', '${tag}-${id.slice(0, 8)}@it.invalid', '${hex(64)}', '${hex(64)}')`,
      `INSERT INTO commerce.fraud_identity_signal (applicant_id, email_canonical_hmac, card_fingerprint_hmac)
         VALUES ('${id}', '${hex(64)}', ${o.card === null ? 'NULL' : `'${o.card}'`})`,
    ];
    if (o.paid) {
      const orderId = randomUUID();
      created.orders.push(orderId);
      statements.push(
        `INSERT INTO commerce."order" (id, order_ref, applicant_id, season_code, catalog_used, price_set_id, priced_inputs_json, priced_sha256, status, tax_jurisdiction,
            az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, paid_at)
          VALUES ('${orderId}', '${tag}-${orderId.slice(0, 8)}', '${id}', '2027', 'BETA_PRE_VAT', (SELECT id FROM commerce.price_set WHERE catalog = 'BETA_PRE_VAT' AND source = 'SEED'), '{}', '${hex(64)}', 'PAID', 'AZ', 'PRE_STS_BETA',
                  5000, 5000, 5000, now() + interval '1 day', now())`,
      );
    }
    adminCleanupTx(statements);
    created.applicants.push(id);
    return id;
  };

  /** A match of the applicant on the spec (what a MATCH_RESULT flag points at). */
  const matchOf = (applicantId: string): string => {
    const id = randomUUID();
    adminCleanupTx([
      `INSERT INTO matching.eligibility_match (id, applicant_id, program_season_spec_id, profile_version, fit_tier, match_score)
         VALUES ('${id}', '${applicantId}', '${cat.specId}', 1, 'CONDITIONAL', 50)`,
    ]);
    created.matches.push(id);
    return id;
  };

  /** A blueprint of the applicant on the spec (what a BLUEPRINT flag points at): an order with one item and the application of it. */
  const applicationOf = (applicantId: string): string => {
    const orderId = randomUUID();
    const itemId = randomUUID();
    const appId = randomUUID();
    created.orders.push(orderId);
    adminCleanupTx([
      `INSERT INTO commerce."order" (id, order_ref, applicant_id, season_code, catalog_used, price_set_id, priced_inputs_json, priced_sha256, status, tax_jurisdiction,
          az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, paid_at)
        VALUES ('${orderId}', '${tag}-${orderId.slice(0, 8)}', '${applicantId}', '2027', 'BETA_PRE_VAT', (SELECT id FROM commerce.price_set WHERE catalog = 'BETA_PRE_VAT' AND source = 'SEED'), '{}', '${hex(64)}', 'PAID', 'AZ', 'PRE_STS_BETA',
                5000, 5000, 5000, now() + interval '1 day', now())`,
      `INSERT INTO commerce.order_item (id, order_id, program_id, program_season_spec_id, admission_season, pricing_tier_code, unit_price_eur_cents,
          effective_cash_eur_cents, entitled_value_eur_cents)
        VALUES ('${itemId}', '${orderId}', '${cat.item.program_id}', '${cat.specId}', '${SEASON}', 'T1', 5000, 5000, 5000)`,
      `INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season)
        VALUES ('${appId}', '${applicantId}', '${orderId}', '${itemId}', '${cat.item.program_id}', '${cat.specId}', '${SEASON}')`,
    ]);
    return appId;
  };

  const flag = (
    applicantId: string,
    o: {
      subject?: 'MATCH_RESULT' | 'BLUEPRINT';
      target?: string;
      sentiment?: 'UP' | 'DOWN';
      reasons?: string;
      daysAgo?: number;
      card: string | null;
    },
  ): void => {
    const subject = o.subject ?? 'MATCH_RESULT';
    const target =
      o.target ?? (subject === 'MATCH_RESULT' ? matchOf(applicantId) : applicationOf(applicantId));
    adminCleanupTx([
      `INSERT INTO fb.ai_feedback_event (id, applicant_id, respondent_role, subject_type, target_id, surface_code, sentiment, reason_codes, card_fingerprint_hmac, created_at)
         VALUES ('${randomUUID()}', '${applicantId}', 'APPLICANT', '${subject}', '${target}', 'it.t7.pf', '${o.sentiment ?? 'DOWN'}', '{${o.reasons ?? 'WRONG_WIKI_RULE'}}',
                 ${o.card === null ? 'NULL' : `'${o.card}'`}, now() - interval '${o.daysAgo ?? 0} days')`,
    ]);
  };
  const households = async (): Promise<number | undefined> =>
    (await inputs().cb04PaidFlags()).find((s) => s.nodeKey === nodeKey())?.households14d;
  const tickets = (): number =>
    Number(
      adminSql(
        `SELECT count(*) FROM ops.discrepancy_ticket WHERE category = 'WIKI_PAID_FLAG_REAUDIT' AND summary_struct ->> 'nodeKey' = '${nodeKey()}'`,
      ),
    );

  const pass = async () => {
    const wf = new Wf15({
      inputs: {
        ...GREEN,
        // only this test's spec: other files' flags are not this test's business
        cb04PaidFlags: async () => (await inputs().cb04PaidFlags()).filter((s) => s.nodeKey === nodeKey()),
      },
      breakers: new KyselyBreakerState(db),
      quarantine: new KyselyCb04Quarantine(db, ids, sink()),
      reaudit: new KyselyPaidFlagReaudit(db, ids, sink()),
      incidents: sink(),
      onceIncidents: QUIET_ONCE,
      aiSpend: QUIET_AI_SPEND,
      experiments: QUIET_EXPERIMENTS,
      rateLimit: allowAllLimiter,
      uahPerEur: null,
      now: () => new Date(),
      log: () => undefined,
    });
    return wf.run();
  };

  it('two distinct paid households (a MATCH_RESULT and a BLUEPRINT flag) are 2 and ask for nothing; a repeat by the same household and a second applicant on the SAME card still count once each', async () => {
    const [cardA, cardB] = [hex(64), hex(64)];
    const a = applicant({ card: cardA, paid: true });
    flag(a, { card: cardA });
    flag(a, { card: cardA, subject: 'BLUEPRINT' }); // the same household again, on the other subject type
    const b = applicant({ card: cardB, paid: true });
    flag(b, { card: cardB, subject: 'BLUEPRINT' });
    const sibling = applicant({ card: cardB, paid: true }); // a sybil on the same card: collapses into household B
    flag(sibling, { card: cardB });
    expect(await households()).toBe(2);
    const report = await pass();
    expect(report.ran).toBe(true);
    expect(tickets()).toBe(0);
  });

  it('what is NOT a paid household flag is not counted: no payment, no card, an UP answer, another reason, another subject type, a flag older than 14 days (each CONTROL against the third household below)', async () => {
    const before = await households();
    const free = applicant({ card: hex(64), paid: false }); // free accounts have zero weight
    flag(free, { card: null });
    const noCard = applicant({ card: null, paid: true });
    flag(noCard, { card: null });
    const c1 = hex(64);
    const up = applicant({ card: c1, paid: true });
    flag(up, { card: c1, sentiment: 'UP' });
    const c2 = hex(64);
    const other = applicant({ card: c2, paid: true });
    flag(other, { card: c2, reasons: 'OUTDATED_DEADLINE' });
    const c3 = hex(64);
    const old = applicant({ card: c3, paid: true });
    flag(old, { card: c3, daysAgo: 15 });
    const c4 = hex(64);
    const wrongSubject = applicant({ card: c4, paid: true });
    flag(wrongSubject, { card: c4, subject: 'MATCH_RESULT', target: randomUUID() }); // a target that is no match of this applicant
    expect(await households()).toBe(before);
    expect(tickets()).toBe(0);
  });

  it('the THIRD distinct paid household asks for the re-audit: ONE P1 ticket across two ticks, no quarantine row, no lock page, CB-04 stays GREEN', async () => {
    const card = hex(64);
    const c = applicant({ card, paid: true });
    flag(c, { card });
    expect(await households()).toBe(3);
    await pass();
    await pass();
    expect(tickets()).toBe(1);
    const [row] = (
      await db
        .selectFrom('ops.discrepancy_ticket')
        .select(['priority', 'category', 'summary_struct'])
        .where('category', '=', 'WIKI_PAID_FLAG_REAUDIT')
        .where(adminFilter(nodeKey()))
        .execute()
    ).slice(0, 1);
    expect(row).toMatchObject({ priority: 'P1', category: 'WIKI_PAID_FLAG_REAUDIT' });
    expect(row?.summary_struct).toMatchObject({
      layer: 'PROGRAM_SPEC',
      nodeKey: nodeKey(),
      households14d: 3,
    });
    expect(JSON.stringify(row?.summary_struct)).not.toMatch(/@|[0-9a-f]{40}/);
    // M-0.2: the same two ticks filed ONE dual-pass re-audit request (system source, no admin, no proof) and no quarantine
    expect(
      adminSql(
        `SELECT kind || ',' || source || ',' || (requested_by_admin_id IS NULL)::text || ',' || count(*) OVER ()
           FROM apps.wiki_curator_request WHERE node_key = '${nodeKey()}'`,
      ),
    ).toBe('PAID_FLAG_REAUDIT,CB04_BREAKER,true,1');
    expect(
      adminSql(
        `SELECT (payload_json ->> 'kind') || ',' || (payload_json ->> 'layer') || ',' || (payload_json ->> 'season')
           FROM apps.wiki_curator_request WHERE node_key = '${nodeKey()}'`,
      ),
    ).toBe(`PAID_FLAG_REAUDIT,PROGRAM_SPEC,${SEASON}`);
    expect(
      Number(
        adminSql(
          `SELECT count(*) FROM apps.wiki_curator_request WHERE node_key = '${nodeKey()}' AND kind = 'QUARANTINE_URGENT'`,
        ),
      ),
    ).toBe(0);
    expect(
      Number(
        adminSql(
          `SELECT count(*) FROM ops.discrepancy_ticket WHERE category = 'WIKI_DISCREPANCY_LOCK' AND summary_struct ->> 'nodeKey' = '${nodeKey()}'`,
        ),
      ),
    ).toBe(0);
    expect(adminSql(`SELECT state FROM econ.breaker_state WHERE breaker_id = 'CB-04'`)).toBe('GREEN');
  });
});

function adminFilter(key: string): Expression<SqlBool> {
  return sql<SqlBool>`summary_struct ->> 'nodeKey' = ${key}`;
}
