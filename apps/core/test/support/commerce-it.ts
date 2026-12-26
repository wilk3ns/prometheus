import { toUuid } from '../../src/durable/durable-types.js';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { sql } from 'kysely';
import { connectAs, type Database, type DB } from '@prometheus/db';
import type { Selectable } from 'kysely';
import { copySha256, type Locale } from '@prometheus/copy';
import type { CartItem, PricingTier } from '@prometheus/contracts';
import type { FakeConfirmation } from '@prometheus/infra-adapters/local';
import { itConnection } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { FieldDigester } from '../../src/modules/compliance/index.js';
import { TicketIncidentSink } from '../../src/modules/ops/index.js';
import { ObligationWriter, SettlementStore, type Claimed } from '../../src/modules/commerce/index.js';
import { approvePendingRefunds } from './refund-approval.js';
import { PASS, call, completedAccount, type CallResult, type Harness, type Session } from './core-it.js';

/**
 * Shared harness of the T4 commerce ITs: a sellable catalog seeded through `wiki_writer` (one university per pricing
 * tier, Polish BSc programmes with a far deadline, plus out-of-catalog / near-deadline specs), and the student / payer
 * / Stripe steps driven through the HTTP API and the in-process stripe-fake.
 */
export interface Catalog {
  readonly t1: CartItem;
  readonly t2: CartItem;
  readonly t3: CartItem;
  readonly t3b: CartItem;
  readonly archived: CartItem;
  readonly closingSoon: CartItem;
  /** Four more sellable T3 items, so a cart can hold the contract maximum of 8 (the N+1 guard scales a cart from 2 to 8 items). */
  readonly more: readonly CartItem[];
}

const SEASON = '2027-FALL';

export async function seedCatalog(tag: string): Promise<Catalog> {
  const writer: Database = await connectAs('wiki_writer', itConnection('wiki_writer'));
  try {
    const city = `PL-C${tag.toUpperCase()}`;
    await writer
      .insertInto('wiki.city_profile')
      .values({
        id: city,
        country_iso2: 'PL',
        city_name_en: 'C',
        attributes_json: '{}',
        verification_depth: 'BASELINE',
      })
      .execute();
    const spec = async (
      key: string,
      tier: PricingTier,
      status: string,
      closeAt: string,
    ): Promise<CartItem> => {
      const uni = `u${tag}${key}`;
      await writer
        .insertInto('wiki.university')
        .values({
          id: uni,
          name_en: `Commerce IT University ${key}`,
          country_iso2: 'PL',
          city_id: city,
          institution_type: 'PUBLIC',
          official_domain: 'pw.edu.pl',
          primary_portal_type: 'IRK',
          pricing_tier_code: tier,
          credit_card_accepted: true,
          general_rules_json: '{}',
          verification_depth: 'BASELINE',
        })
        .execute();
      const program = `${uni}:bsc`;
      await writer
        .insertInto('wiki.program')
        .values({
          id: program,
          university_id: uni,
          name_en: `BSc ${key}`,
          degree_level: 'BACHELOR',
          field_code: 'CS_IT',
          instruction_language: 'en',
          duration_semesters: 7,
          official_program_url: 'https://www.pw.edu.pl/',
        })
        .execute();
      await writer
        .insertInto('wiki.program_season_spec')
        .values({
          id: randomUUID(),
          program_id: program,
          admission_season: SEASON,
          wiki_status: status,
          verification_depth: 'BASELINE',
          tuition_annual_eur: 4000,
          accepted_prior_fields_json: JSON.stringify({ exact: [], adjacent: [] }),
          predicted_grades_accepted: true,
          min_english_requirements_json: JSON.stringify({
            min_cefr: 'B2',
            accepted_tests: [],
            rejected_tests: [],
            other_accepted: [],
          }),
          app_window_close_at: closeAt,
          program_requirements_json: '{}',
          official_portal_fee_eur_cents: 8500,
        })
        .execute();
      return { program_id: program, admission_season: SEASON };
    };
    const far = '2027-07-15T21:59:00Z';
    return {
      t1: await spec('a', 'T1', 'ACTIVE', far),
      t2: await spec('b', 'T2', 'ACTIVE', far),
      t3: await spec('c', 'T3', 'ACTIVE', far),
      t3b: await spec('d', 'T3', 'ACTIVE', far),
      archived: await spec('e', 'T2', 'ARCHIVED', far),
      closingSoon: await spec('f', 'T2', 'ACTIVE', new Date(Date.now() + 24 * 3_600_000).toISOString()),
      more: [
        await spec('g', 'T3', 'ACTIVE', far),
        await spec('h', 'T3', 'ACTIVE', far),
        await spec('i', 'T3', 'ACTIVE', far),
        await spec('j', 'T3', 'ACTIVE', far),
      ],
    };
  } finally {
    await writer.destroy();
  }
}

export { adminSql, adminCleanupTx } from '@prometheus/db/testing';

export function attestations(locale: Locale = 'en', minor = false) {
  return [
    {
      copy_key: 'checkout.waiver.service_scope',
      copy_sha256: copySha256(locale, 'checkout.waiver.service_scope'),
    },
    {
      copy_key: 'checkout.waiver.immediate_delivery',
      copy_sha256: copySha256(locale, 'checkout.waiver.immediate_delivery'),
    },
    ...(minor
      ? [
          {
            copy_key: 'checkout.guardian.checkbox',
            copy_sha256: copySha256(locale, 'checkout.guardian.checkbox'),
          },
        ]
      : []),
  ];
}

export function commerceIt(harness: () => Harness) {
  const h = harness;
  const db = () => h().runtime.db;
  const fake = () => h().runtime.adapters.stripeFake;

  const buyer = (tag: string, over: Record<string, unknown> = {}): Promise<Session> =>
    completedAccount(h(), tag, over);

  /**
   * B17: a buyer can only buy what `matching.eligibility_match` holds for the CURRENT profile version. Seeds the
   * academic profile (if the account has none) and a match row per cart item; idempotent.
   */
  const eligible = async (applicantId: string, items: readonly CartItem[]): Promise<number> => {
    await sql`INSERT INTO intake.academic_profile
        (applicant_id, diploma_country, diploma_type, years_of_schooling, diploma_status, prior_instruction_language,
         prior_field_code, gpa_normalized_100, target_degree, target_season, annual_budget_eur, completeness_pct)
      VALUES (${applicantId}::uuid, 'AZ', 'CIS_11YR_ATTESTAT', 11, 'ISSUED', 'az', 'STEM_QRUP_1', 85, 'BACHELOR',
              '2027-FALL', 9000, 100)
      ON CONFLICT (applicant_id) DO NOTHING`.execute(db());
    const v = await sql<{ profile_version: number }>`
      SELECT profile_version FROM intake.academic_profile WHERE applicant_id = ${applicantId}::uuid`.execute(
      db(),
    );
    const version = v.rows[0]?.profile_version ?? 1;
    for (const i of items) {
      await sql`INSERT INTO matching.eligibility_match (id, applicant_id, program_season_spec_id, profile_version, fit_tier, match_score)
        SELECT gen_random_uuid(), ${applicantId}::uuid, s.id, ${version}, 'ELIGIBLE_NOW', 80
          FROM wiki.program_season_spec s WHERE s.program_id = ${i.program_id} AND s.admission_season = ${i.admission_season}
        ON CONFLICT (applicant_id, profile_version, program_season_spec_id) DO NOTHING`.execute(db());
    }
    return version;
  };

  const quote = async (s: Session, items: readonly CartItem[], promo?: string): Promise<CallResult> => {
    await eligible(s.applicantId, items);
    return call(h(), 'POST', '/api/v1/cart/quote', {
      token: s.accessToken,
      idem: true,
      body: { items, ...(promo === undefined ? {} : { promo_code: promo }) },
    });
  };

  const quoteOk = async (s: Session, items: readonly CartItem[], promo?: string) => {
    const q = await quote(s, items, promo);
    expect(q.status, JSON.stringify(q.body)).toBe(201);
    return q.body;
  };

  const order = (
    s: Session,
    quoteId: unknown,
    over: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) =>
    call(h(), 'POST', '/api/v1/orders', {
      token: s.accessToken,
      idem: true,
      // a campaign-priced quote needs a passed Turnstile check; harmless on any other
      body: { quote_id: quoteId, attestations: attestations(), turnstile_token: PASS, ...over },
      headers: { 'x-test-ip-country': 'AZ', ...headers },
    });

  /** Quote + self-checkout order; returns the order id and its PaymentIntent. */
  const placeOrder = async (s: Session, items: readonly CartItem[]) => {
    const q = await quoteOk(s, items);
    const o = await order(s, q['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const row = await db()
      .selectFrom('commerce.order')
      .select(['id', 'provider_payment_intent_id', 'gross_eur_cents', 'status'])
      .where('id', '=', String(o.body['order_id']))
      .executeTakeFirstOrThrow();
    return {
      orderId: row.id,
      intentId: row.provider_payment_intent_id ?? '',
      gross: BigInt(row.gross_eur_cents),
      body: o.body,
    };
  };

  const webhook = (signed: { rawBody: string; signature: string }) =>
    call(h(), 'POST', '/api/v1/webhooks/stripe', {
      rawBody: signed.rawBody,
      headers: { 'content-type': 'application/json', 'stripe-signature': signed.signature },
    });

  /** The payer confirms and Stripe sends `payment_intent.succeeded` (signed). */
  const pay = async (intentId: string, c: Partial<FakeConfirmation> = {}) => {
    fake().confirm(intentId, { outcome: 'succeeded', ...c });
    const res = await webhook(fake().signedEvent('payment_intent.succeeded', intentId));
    await h().runtime.commerce.driver.drainOnce();
    return res;
  };

  /** Pays an intent (confirm, webhook, drain) and returns the order status that resulted. */
  const payStatus = async (intentId: string, c: Partial<FakeConfirmation> = {}): Promise<string> => {
    await pay(intentId, c);
    const row = await db()
      .selectFrom('commerce.order')
      .select('status')
      .where('provider_payment_intent_id', '=', intentId)
      .executeTakeFirstOrThrow();
    return row.status;
  };

  const orderRow = (orderId: string): Promise<Selectable<DB['commerce.order']>> =>
    db().selectFrom('commerce.order').selectAll().where('id', '=', orderId).executeTakeFirstOrThrow();

  const heads = (
    applicantId: string,
  ): Promise<
    Array<
      Pick<
        Selectable<DB['commerce.credit_head']>,
        'id' | 'root_id' | 'status' | 'amount_eur_cents' | 'credit_type' | 'order_id' | 'reason_code'
      >
    >
  > =>
    db()
      .selectFrom('commerce.credit_head')
      .select(['id', 'root_id', 'status', 'amount_eur_cents', 'credit_type', 'order_id', 'reason_code'])
      .where('applicant_id', '=', applicantId)
      .execute();

  /** Issues an AVAILABLE credit root through the SECURITY DEFINER ledger API (as app_core). */
  const earn = async (
    applicantId: string,
    type: 'SWAP_CREDIT' | 'PROMO_CREDIT',
    cents: number,
    status = 'AVAILABLE',
  ) => {
    const id = randomUUID();
    await sql`SELECT commerce.credit_earn(${id}::uuid, ${applicantId}::uuid, ${type}, ${status}, ${cents}::bigint,
      '2027-FALL'::varchar, ${type === 'SWAP_CREDIT' ? 'PRE_PREFILL_SWAP_CREDIT' : 'REFERRAL_EARNED'})`.execute(
      db(),
    );
    return id;
  };

  /** Pulls every open COMMERCE_DRIVE timer to now (the driver clock is the database's, which a test cannot move). */
  const makeDue = async (obligationId?: string): Promise<void> => {
    await sql`UPDATE apps.due_timer SET run_at = now()
               WHERE kind = 'COMMERCE_DRIVE' AND fired_at IS NULL AND cancelled_at IS NULL
                 AND (${obligationId ?? null}::uuid IS NULL OR target_id = ${obligationId ?? null}::uuid)`.execute(
      db(),
    );
  };

  /** Runs every due obligation to completion (the production driver is not started in ITs). */
  const settle = (): Promise<number> => h().runtime.commerce.driver.drainOnce();

  /**
   * FO-T6-1: every refund waits for staff approval. Approves each pending request through the interim CLI function (as `ops_admin`), arms
   * its legs and drains the driver. Call it ONCE after the action that creates a refund; without it the leg stays AWAITING_APPROVAL and
   * the vendor fake records no call (every converted test keeps that as its failing control).
   */
  const approveRefunds = async (): Promise<readonly string[]> => {
    const ids = approvePendingRefunds();
    await settle();
    return ids;
  };

  /**
   * Runs the e-mail outbox dispatcher until nothing is due (the production timer is not started in ITs). The provider fake's signed events
   * arrive ~200 ms later, in process: wait for them with {@link until}.
   */
  const flushMail = async (): Promise<void> => {
    const { dispatcher } = h().runtime.msg;
    for (let i = 0; i < 20; i += 1) if ((await dispatcher.runOnce()).length === 0) return;
  };

  /** Polls `check` until it holds (a webhook-driven effect), failing loudly with the last observed state. */
  const until = async <T>(check: () => Promise<T | undefined>, timeoutMs = 8_000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await check();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  /** WF-21 as of `hours` from now: timer handlers enqueue (and kick) their obligations, then the driver drains. */
  const timeTravel = async (hours: number) => {
    const out = await h().runtime.commerce.dueTimers.runDueTimersNow(
      new Date(Date.now() + hours * 3_600_000),
    );
    await settle();
    return out;
  };

  /**
   * What WF-02 does for an application whose blueprint resolved (M-B): `PAID_RESOLVING_REQ -> COLLECTING_DOCS`. Until WF-02
   * exists the tests that need a RESOLVED order (CFO guard 2 re-arms the 72 h vest while any lineage is unresolved) call it.
   */
  const resolveApplications = async (applicantId: string): Promise<void> => {
    await sql`UPDATE apps.application SET status = 'COLLECTING_DOCS', updated_at = now()
               WHERE applicant_id = ${applicantId}::uuid AND status = 'PAID_RESOLVING_REQ'`.execute(db());
  };

  /**
   * What WF-02 does for an INELIGIBLE verdict (M-B): the `IneligibilityPort`, called with the profile version the
   * application froze at payment (what the compiler evaluated). `version` overrides it to simulate a drifted verdict.
   */
  const enterIneligible = async (applicationId: string, version?: number) => {
    const frozen = await db()
      .selectFrom('apps.application')
      .select(sql<number | null>`(matched_profile_snapshot_json ->> 'profile_version')::int`.as('v'))
      .where('id', '=', applicationId)
      .executeTakeFirstOrThrow();
    return h().runtime.commerce.ineligibility.enterScenarioA({
      applicationId: toUuid(applicationId),
      expectedProfileVersion: version ?? frozen.v ?? -1,
    });
  };

  const obligations = (orderId: string) =>
    db()
      .selectFrom('commerce.settlement_obligation')
      .selectAll()
      .where('order_id', '=', orderId)
      .orderBy('created_at')
      .execute();

  return {
    buyer,
    eligible,
    quote,
    quoteOk,
    order,
    placeOrder,
    webhook,
    pay,
    orderRow,
    heads,
    earn,
    timeTravel,
    fake,
    settle,
    approveRefunds,
    flushMail,
    until,
    makeDue,
    payStatus,
    obligations,
    resolveApplications,
    enterIneligible,
  };
}

/** The settlement store of a harness's database, built the way composition builds it (for tests that call it directly). */
export async function settlementStoreFor(h: Harness) {
  const ids = createUuidV7Generator(systemClock);
  const digester = new FieldDigester(await h.runtime.adapters.secrets.getSecret('compliance_digest_key'));
  const log = (): void => undefined;
  const writer = new ObligationWriter(ids, log);
  return {
    ids,
    digester,
    writer,
    store: new SettlementStore({
      db: h.runtime.db,
      ids,
      clock: systemClock,
      writer,
      digester,
      incidents: new TicketIncidentSink(h.runtime.db, ids),
      log,
    }),
  };
}

/** An open RECORD_VAT_EVIDENCE obligation on `orderId` and a function claiming it (lease expiry makes it claimable again). */
export async function openRveObligation(h: Harness, orderId: string) {
  const db = h.runtime.db;
  const id = randomUUID();
  await db
    .insertInto('commerce.settlement_obligation')
    .values({
      id,
      dedupe_key: `rve:${orderId}`,
      kind: 'RECORD_VAT_EVIDENCE',
      order_id: orderId,
      reason_code: 'ACCEPTED',
    })
    .execute();
  const claim = async (): Promise<Claimed> => {
    await sql`UPDATE apps.due_timer SET run_at = now() WHERE dedupe_key = ${`drive:${id}`}`.execute(db);
    await sql`INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, payload_json, run_at)
              VALUES (gen_random_uuid(), 'COMMERCE_DRIVE', ${`drive:${id}`}, ${id}::uuid, '{}', now())
              ON CONFLICT (dedupe_key) DO NOTHING`.execute(db);
    const got = await h.runtime.commerce.queue.claim({ priorityOnly: false, onlyId: id });
    if (got === undefined) throw new Error('claim failed');
    return got;
  };
  return { id, claim };
}

/**
 * The peer-referral code of `ownerId`: the CSPRNG `PRM-` code minted by their first paid CART order (ENG-T5 L3) when it
 * exists, else a test code is seeded (one active PEER_REFERRAL per owner: `uq_promo_code_peer_owner`).
 */
export async function ensurePeerCode(
  db: Pick<Database, 'selectFrom' | 'insertInto'>,
  ownerId: string,
  seed: string,
): Promise<string> {
  const existing = await db
    .selectFrom('commerce.promo_code')
    .select('code')
    .where('kind', '=', 'PEER_REFERRAL')
    .where('owner_applicant_id', '=', ownerId)
    .executeTakeFirst();
  if (existing !== undefined) return existing.code;
  await db
    .insertInto('commerce.promo_code')
    .values({ code: seed, kind: 'PEER_REFERRAL', owner_applicant_id: ownerId })
    .execute();
  return seed;
}
