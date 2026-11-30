import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { sql } from 'kysely';
import { connectAs, type Database, type DB } from '@prometheus/db';
import type { Selectable } from 'kysely';
import { copySha256, type Locale } from '@prometheus/copy';
import type { CartItem, PricingTier } from '@prometheus/contracts';
import type { FakeConfirmation } from '@prometheus/infra-adapters/local';
import { itConnection } from '../../../../packages/db/test/it-env.js';
import { call, completedAccount, type CallResult, type Harness, type Session } from './core-it.js';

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
    };
  } finally {
    await writer.destroy();
  }
}

/** Test-only superuser SQL through the compose postgres container (the same path `scripts/db.mjs` uses). */
export function adminSql(statement: string): string {
  const compose = fileURLToPath(new URL('../../../../deploy/compose/compose.yaml', import.meta.url));
  return execFileSync(
    'docker',
    [
      'compose',
      '-f',
      compose,
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      process.env['PG_ADMIN_USER'] ?? 'postgres',
      '-d',
      process.env['PG_DATABASE'] ?? 'prometheus_it',
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      statement,
    ],
    { encoding: 'utf8' },
  ).trim();
}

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

  const quote = async (s: Session, items: readonly CartItem[], promo?: string): Promise<CallResult> =>
    call(h(), 'POST', '/api/v1/cart/quote', {
      token: s.accessToken,
      idem: true,
      body: { items, ...(promo === undefined ? {} : { promo_code: promo }) },
    });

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
      body: { quote_id: quoteId, attestations: attestations(), ...over },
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
    return webhook(fake().signedEvent('payment_intent.succeeded', intentId));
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

  const timeTravel = (hours: number) =>
    h().runtime.commerce.dueTimers.runDueTimersNow(new Date(Date.now() + hours * 3_600_000));

  return { buyer, quote, quoteOk, order, placeOrder, webhook, pay, orderRow, heads, earn, timeTravel, fake };
}
