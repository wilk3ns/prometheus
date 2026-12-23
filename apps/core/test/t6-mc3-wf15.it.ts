import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminCleanupTx, adminSql, itConnection } from '@prometheus/db/testing';
import { payloadSha256 } from '@prometheus/kernel';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { sql } from 'kysely';
import {
  KyselyBreakerInputs,
  KyselyBreakerState,
  KyselyPaidFlagReaudit,
  KyselyCb04Quarantine,
  Wf15,
  evaluateCb04,
  type BreakerInputsPort,
  type BreakerStatePort,
  type Cb04QuarantinePort,
  type SpecSignal,
} from '../src/modules/econ/index.js';
import { TicketIncidentSink, incidentKey } from '../src/modules/ops/index.js';
import { allowAllLimiter } from './support/ops-api-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { releaseOneSql } from './support/refund-release.js';
import { QUIET_AI_SPEND, QUIET_EXPERIMENTS, QUIET_ONCE } from './support/ai-spend-fakes.js';

/**
 * [T6-M-C3][P2 item 1][ENG-T6 section 6 M2/M6 WF-15, G8 "CB-04 via curator inbox"][guardrails: models never act; a breaker is arithmetic over measured rows; RED is sticky] WF-15 over the REAL
 * database as `app_core`: the input queries run against the real tables (a column typo fails here), CB-04 RED files ONE curator-inbox row and ONE P0 per spec across two ticks
 * (failing control: a random dedupe key files two), a household counts once, RED never returns to GREEN by itself while YELLOW does.
 */
const tag = `it-mc3-${randomUUID().slice(0, 8)}`;
const SEASON = '2027-FALL';
const hex = (n: number): string => randomUUID().replaceAll('-', '').repeat(2).slice(0, n);
const programId = (suffix: string): string => `${tag}-${suffix}`;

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

describe('[T6-M-C3][WF-15] breakers over the real database', () => {
  let db: Database;
  let clock: string;
  /** The id of the CONTROL page of another file (see the state-machine test). */
  let foreignPage: string | undefined;
  const ids = createUuidV7Generator(systemClock);
  /** `kept`: orders (and their applicants) that a Scenario A request points at. A refund request is append-only by design (the trigger is never loosened by a test), so what it references stays. */
  const seeded = {
    orders: [] as string[],
    applicants: [] as string[],
    kept: new Set<string>(),
    keptApplicants: new Set<string>(),
  };
  const sink = () => new TicketIncidentSink(db, ids);
  const inputs = (registered: ReadonlySet<'KZ' | 'GE' | 'UZ'> = new Set()) =>
    new KyselyBreakerInputs(db, registered);
  const q = (statement: string): string => adminSql(statement);

  /** One paid order with `items` items of the spec; the item `i` is refunded in cash when `refunded(i)`. Returns the item ids. */
  const seedOrder = (o: {
    applicant: string;
    program: string;
    items?: number;
    refundedItems?: number;
    market?: string;
    status?: string;
    grossCents?: number;
    paidDaysAgo?: number;
    kind?: 'CART' | 'SWAP_DELTA';
  }): { orderId: string; itemIds: string[] } => {
    const orderId = randomUUID();
    const items = o.items ?? 1;
    const gross = o.grossCents ?? 5000 * items;
    const statements = [
      `INSERT INTO commerce."order" (id, order_ref, applicant_id, season_code, catalog_used, price_set_id, priced_inputs_json, priced_sha256, status, tax_jurisdiction,
          az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, paid_at)
        VALUES ('${orderId}', '${tag}-${orderId.slice(0, 8)}', '${o.applicant}', '2027', 'BETA_PRE_VAT', (SELECT id FROM commerce.price_set WHERE catalog = 'BETA_PRE_VAT' AND source = 'SEED'), '{}', '${hex(64)}', '${o.status ?? 'PAID'}',
          '${o.market ?? 'AZ'}', 'PRE_STS_BETA', ${gross}, ${gross}, ${gross}, now() + interval '1 day',
          ${o.status === 'PENDING_PAYMENT' ? 'NULL' : `now() - interval '${o.paidDaysAgo ?? 0} days'`})`,
    ];
    const itemIds: string[] = [];
    for (let i = 0; i < items; i += 1) {
      const itemId = randomUUID();
      itemIds.push(itemId);
      const refunded = i < (o.refundedItems ?? 0) ? 5000 : 0;
      statements.push(
        `INSERT INTO commerce.order_item (id, order_id, program_id, program_season_spec_id, admission_season, pricing_tier_code, unit_price_eur_cents,
            effective_cash_eur_cents, entitled_value_eur_cents, refunded_eur_cents)
          VALUES ('${itemId}', '${orderId}', '${o.program}', '${randomUUID()}', '${SEASON}', 'T1', 5000, 5000, 5000, ${refunded})`,
      );
    }
    adminCleanupTx(statements);
    seeded.orders.push(orderId);
    return { orderId, itemIds };
  };
  const seedApplicant = (utm?: string): string => {
    const id = randomUUID();
    adminCleanupTx([
      `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac, attribution_json)
        VALUES ('${id}', '${tag}-${id.slice(0, 8)}@it.invalid', '${hex(64)}', '${hex(64)}', '${utm === undefined ? '{}' : `{"utm_source":"${utm}"}`}')`,
    ]);
    seeded.applicants.push(id);
    return id;
  };
  /** A Scenario A request on an item, from the household `household` (a phone fingerprint shared by its applicants): filed PENDING, then released through the product's own definer. */
  const seedScenarioA = (
    itemId: string,
    orderId: string,
    applicant: string,
    household: string,
    opts: { category?: string; groupKey?: string; ageDays?: number } = {},
  ): void => {
    adminCleanupTx([
      `INSERT INTO commerce.fraud_identity_signal (applicant_id, email_canonical_hmac, phone_hmac)
        VALUES ('${applicant}', '${hex(64)}', '${household}') ON CONFLICT (applicant_id) DO NOTHING`,
    ]);
    const requestId = randomUUID();
    const groupKey = opts.groupKey ?? `item:${itemId}`;
    adminSql(
      `INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, order_item_id, amount_eur_cents${opts.ageDays === undefined ? '' : ', created_at'})
        VALUES ('${requestId}', '${groupKey}', '${opts.category ?? 'SCENARIO_A_BUYER'}', '${orderId}', '${itemId}', 5000${
          opts.ageDays === undefined ? '' : `, now() - interval '${opts.ageDays} days'`
        })`,
    );
    if (opts.category === undefined && opts.groupKey === undefined && opts.ageDays === undefined)
      adminSql(releaseOneSql(requestId, groupKey, 5000n));
    seeded.kept.add(orderId);
    seeded.keptApplicants.add(applicant);
  };
  const scenarioASpec = async (program: string): Promise<SpecSignal | undefined> =>
    (await inputs().cb04()).specs.find((s) => s.nodeKey === `${program}:${SEASON}`);
  const inboxRows = (nodeKey: string): number =>
    Number(
      q(
        `SELECT count(*) FROM apps.wiki_curator_request WHERE source = 'CB04_BREAKER' AND node_key = '${nodeKey}'`,
      ),
    );
  const lockTickets = (nodeKey: string): number =>
    Number(
      q(
        `SELECT count(*) FROM ops.discrepancy_ticket WHERE category = 'WIKI_DISCREPANCY_LOCK' AND summary_struct ->> 'nodeKey' = '${nodeKey}'`,
      ),
    );
  const resetBreakers = (): void => {
    adminCleanupTx([
      `UPDATE econ.breaker_state SET state = 'GREEN', tripped_at = NULL, metrics_json = '{}', last_evaluated_at = NULL`,
      `DELETE FROM econ.breaker_event`,
      `UPDATE ops.system_feature_flag SET enabled = false, source = 'SEED' WHERE source = 'BREAKER'`,
    ]);
    // a breaker page an earlier file's sweep left open would absorb this file's page into its digest
    adminSql(
      `UPDATE ops.discrepancy_ticket SET status = 'RESOLVED', resolved_at = now() WHERE dedupe_key LIKE 'breaker:%' AND status IN ('OPEN', 'IN_PROGRESS')`,
    );
  };

  beforeAll(async () => {
    clock = fileClock();
    db = await connectAs('app_core', itConnection('app_core'));
    resetBreakers();
  });
  afterAll(async () => {
    resetBreakers();
    const orders = seeded.orders.filter((id) => !seeded.kept.has(id));
    const applicants = seeded.applicants.filter((id) => !seeded.keptApplicants.has(id));
    adminCleanupTx([
      `DELETE FROM commerce.payment_attempt_log WHERE order_id = ANY ('{${orders.join(',')}}'::uuid[])`,
      `DELETE FROM commerce.order_item WHERE order_id = ANY ('{${orders.join(',')}}'::uuid[])`,
      `DELETE FROM commerce."order" WHERE id = ANY ('{${orders.join(',')}}'::uuid[])`,
      `DELETE FROM commerce.fraud_identity_signal WHERE applicant_id = ANY ('{${applicants.join(',')}}'::uuid[])`,
      `DELETE FROM identity.applicant WHERE id = ANY ('{${applicants.join(',')}}'::uuid[])`,
      `DELETE FROM apps.wiki_curator_request WHERE node_key LIKE '${tag}-%'`,
      `DELETE FROM ops.discrepancy_ticket WHERE summary_struct::text LIKE '%${tag}-%' OR dedupe_key LIKE '%${tag}-%'`,
      `DELETE FROM econ.ai_usage_ledger WHERE idempotency_key LIKE '${tag}-%'`,
      `DELETE FROM econ.channel_spend_daily WHERE channel = 'itmc3'`,
    ]);
    retireStateSince(clock);
    if (foreignPage !== undefined) adminSql(`DELETE FROM ops.discrepancy_ticket WHERE id = '${foreignPage}'`);
    await db?.destroy();
  });

  describe('the input queries run against the real tables', () => {
    it('CB-01: voice cost over 7 days and 24 hours is read from the ledger', async () => {
      const before = await inputs().cb01();
      for (const [i, hoursAgo] of [1, 100].entries())
        adminCleanupTx([
          `INSERT INTO econ.ai_usage_ledger (id, idempotency_key, subsystem, route, provider, family, model_or_sku, prompt_id, prompt_version, prompt_hash, estimated_cost_usd, outcome, created_at)
            VALUES ('${randomUUID()}', '${tag}-voice-${i}', 'VOICE', 'voice', 'elevenlabs', 'elevenlabs', 'agent', 'p', '1', '${hex(64)}', 3.25, 'OK', now() - interval '${hoursAgo} hours')`,
        ]);
      const after = await inputs().cb01();
      expect(after.voiceCostUsd24h - before.voiceCostUsd24h).toBeCloseTo(3.25, 5);
      expect(after.voiceCostUsd7d - before.voiceCostUsd7d).toBeCloseTo(6.5, 5);
    });

    it('CB-01: paid CARTs of the week, not a SWAP_DELTA, not an unpaid order', async () => {
      const before = await inputs().cb01();
      const a = seedApplicant();
      seedOrder({ applicant: a, program: programId('c1') });
      seedOrder({ applicant: a, program: programId('c1'), status: 'PENDING_PAYMENT' });
      seedOrder({ applicant: a, program: programId('c1'), paidDaysAgo: 9 });
      expect((await inputs().cb01()).paidCarts7d - before.paidCarts7d).toBe(1);
    });

    it('CB-02: the first attempt of an order with an AZ card counts; a second attempt and a foreign card do not; failing BINs are listed', async () => {
      const before = await inputs().cb02();
      const a = seedApplicant();
      const attempt = (
        seq: number,
        outcome: 'SUCCEEDED' | 'FAILED',
        country: string,
        bin: string,
      ): string => {
        const { orderId } = seedOrder({ applicant: a, program: programId('c2') });
        return `INSERT INTO commerce.payment_attempt_log (id, order_id, attempt_seq, outcome, card_bin_country, card_bin6, stripe_event_id)
          VALUES ('${randomUUID()}', '${orderId}', ${seq}, '${outcome}', '${country}', '${bin}', '${tag}-${randomUUID()}')`;
      };
      adminCleanupTx([
        attempt(1, 'FAILED', 'AZ', '411111'),
        attempt(1, 'FAILED', 'AZ', '411111'),
        attempt(1, 'SUCCEEDED', 'AZ', '422222'),
        attempt(2, 'SUCCEEDED', 'AZ', '433333'),
        attempt(1, 'FAILED', 'TR', '455555'),
      ]);
      const after = await inputs().cb02();
      expect(after.attempts72h - before.attempts72h).toBe(3);
      expect(after.approved72h - before.approved72h).toBe(1);
      expect(after.failingBins).toContain('411111');
      expect(after.failingBins).not.toContain('455555');
    });

    it('CB-03 (dormant without a spend-entry route, built on seeded rows): spend of a channel over the customers whose first paid CART is in the window', async () => {
      const admin = randomUUID();
      adminCleanupTx([
        `INSERT INTO econ.channel_spend_daily (day, channel, utm_source, spend_usd_micros, entered_by_admin_id)
          VALUES ((now() AT TIME ZONE 'UTC')::date, 'itmc3', 'itmc3_src', 600000000, '${admin}'),
                 ((now() AT TIME ZONE 'UTC')::date - 10, 'itmc3', 'itmc3_src', 200000000, '${admin}')`,
      ]);
      const first = seedApplicant('itmc3_src');
      const returning = seedApplicant('itmc3_src');
      seedOrder({ applicant: first, program: programId('c3') });
      seedOrder({ applicant: returning, program: programId('c3'), paidDaysAgo: 40 }); // paid first long ago: not a new customer
      seedOrder({ applicant: returning, program: programId('c3') });
      const row = (await inputs().cb03()).channels.find((c) => c.channel === 'itmc3');
      expect(row).toEqual({
        channel: 'itmc3',
        spendUsd7d: 600,
        customers7d: 1,
        spendUsd14d: 800,
        customers14d: 1,
      });
    });

    it('CB-04: refunded items and Scenario A EVENTS (distinct order items) are counted per spec', async () => {
      const program = programId('c4');
      const first = seedApplicant();
      const second = seedApplicant();
      const o1 = seedOrder({ applicant: first, program, items: 3, refundedItems: 1 });
      const o2 = seedOrder({ applicant: second, program, items: 2 });
      seedScenarioA(o1.itemIds[0] ?? '', o1.orderId, first, hex(64));
      seedScenarioA(o1.itemIds[1] ?? '', o1.orderId, first, hex(64)); // the same applicant again: a second EVENT (a second item)
      seedScenarioA(o2.itemIds[0] ?? '', o2.orderId, second, hex(64));
      expect(await scenarioASpec(program)).toEqual({
        nodeKey: `${program}:${SEASON}`,
        season: SEASON,
        items30d: 5,
        cashRefundedItems30d: 1,
        scenarioAEvents30d: 3,
      });
    });

    it('CB-05: retained gross of the year nets the cash refunded; a KZ order without a registered vat_tin is named, a registered one is not', async () => {
      const before = await inputs().cb05();
      const a = seedApplicant();
      seedOrder({
        applicant: a,
        program: programId('c5'),
        items: 2,
        refundedItems: 1,
        market: 'AZ',
        grossCents: 10_000,
      });
      seedOrder({
        applicant: a,
        program: programId('c5'),
        market: 'AZ',
        status: 'FAILED',
        grossCents: 99_999,
      });
      seedOrder({ applicant: a, program: programId('c5'), market: 'KZ', grossCents: 5000 });
      const after = await inputs().cb05();
      expect(after.retainedGrossEurCents.AZ - before.retainedGrossEurCents.AZ).toBe(5000);
      expect(after.marketsWithoutVatTin).toContain('KZ');
      expect((await inputs(new Set(['KZ'])).cb05()).marketsWithoutVatTin).not.toContain('KZ');
    });

    it('CB-06: a chargeback is a dispute obligation that left the inquiry stage; an inquiry is not', async () => {
      const before = await inputs().cb06();
      const a = seedApplicant();
      const o1 = seedOrder({ applicant: a, program: programId('c6') });
      const o2 = seedOrder({ applicant: a, program: programId('c6') });
      const obligation = (orderId: string, activated: boolean): string =>
        `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, dispute_status, chargeback_activated_at)
          VALUES ('${randomUUID()}', '${tag}-dp-${orderId}', 'DISPUTE', '${orderId}', 'IT',
                  '${activated ? 'needs_response' : 'warning_needs_response'}', ${activated ? 'now()' : 'NULL'})`;
      adminSql(`${obligation(o1.orderId, true)}; ${obligation(o2.orderId, false)}`);
      seeded.kept.add(o1.orderId);
      seeded.kept.add(o2.orderId);
      const after = await inputs().cb06();
      expect(after.chargebacks30d - before.chargebacks30d).toBe(1);
      expect(after.orders30d - before.orders30d).toBe(2);
      expect(after.paidOrdersLifetime - before.paidOrdersLifetime).toBe(2);
    });
  });

  describe('CB-04 RED through the curator inbox', () => {
    const redSpec = async (program: string): Promise<SpecSignal> => {
      const applicants = [seedApplicant(), seedApplicant(), seedApplicant()];
      for (const [i, a] of applicants.entries()) {
        const o = seedOrder({ applicant: a, program });
        seedScenarioA(o.itemIds[0] ?? '', o.orderId, a, hex(64));
        expect(i).toBeLessThan(3);
      }
      const spec = await scenarioASpec(program);
      if (spec === undefined) throw new Error('the seeded spec is not read back');
      return spec;
    };
    const wf = (quarantine: Cb04QuarantinePort, program: string) =>
      new Wf15({
        inputs: {
          ...GREEN,
          // only the spec of this test: other files' sales are not this test's business
          cb04: async () => ({
            specs: (await inputs().cb04()).specs.filter((s) => s.nodeKey.startsWith(program)),
          }),
        },
        breakers: new KyselyBreakerState(db),
        quarantine,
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

    it('three Scenario A events on one spec are RED; two ticks file ONE inbox row and page ONE P0 WIKI_DISCREPANCY_LOCK', async () => {
      const program = programId('red');
      const spec = await redSpec(program);
      expect(evaluateCb04({ specs: [spec] }).state).toBe('RED');
      const job = wf(new KyselyCb04Quarantine(db, ids, sink()), program);
      await job.run();
      await job.run();
      const key = `${program}:${SEASON}`;
      expect(inboxRows(key)).toBe(1);
      expect(lockTickets(key)).toBe(1);
      const row = q(
        `SELECT kind || '|' || source || '|' || layer || '|' || season || '|' || coalesce(requested_by_admin_id::text, '') || '|' || dedupe_key || '|' || (payload_sha256 = '${payloadSha256(
          JSON.parse(
            q(`SELECT payload_json FROM apps.wiki_curator_request WHERE node_key = '${key}'`),
          ) as unknown,
        )}')
          FROM apps.wiki_curator_request WHERE node_key = '${key}'`,
      );
      expect(row).toBe(
        `QUARANTINE_URGENT|CB04_BREAKER|PROGRAM_SPEC|${SEASON}||cb04:PROGRAM_SPEC:${key}:${SEASON}|true`,
      );
      expect(
        q(
          `SELECT priority FROM ops.discrepancy_ticket WHERE category = 'WIKI_DISCREPANCY_LOCK' AND summary_struct ->> 'nodeKey' = '${key}'`,
        ),
      ).toBe('P0');
      expect(q(`SELECT state FROM econ.breaker_state WHERE breaker_id = 'CB-04'`)).toBe('RED');
    });

    it('[failing control] a quarantine keyed by a random value files TWO rows over two ticks: the assertion above is what catches it', async () => {
      const program = programId('ctl');
      await redSpec(program);
      const randomKey: Cb04QuarantinePort = {
        file: async (spec) => {
          const requestId = randomUUID();
          const payload = {
            request_id: requestId,
            kind: 'QUARANTINE_URGENT',
            layer: 'PROGRAM_SPEC',
            node_key: spec.nodeKey,
            season: spec.season,
            reason: 'control',
          };
          await sql`INSERT INTO apps.wiki_curator_request (id, kind, source, layer, node_key, season, payload_json, payload_sha256, reason, dedupe_key)
            VALUES (${requestId}::uuid, 'QUARANTINE_URGENT', 'CB04_BREAKER', 'PROGRAM_SPEC', ${spec.nodeKey}, ${spec.season},
                    ${JSON.stringify(payload)}::jsonb, ${payloadSha256(payload)}, 'control', ${`cb04:${randomUUID()}`})`.execute(
            db,
          );
          return { requestId, dedupeKey: 'random', inserted: true };
        },
      };
      const job = wf(randomKey, program);
      await job.run();
      await job.run();
      expect(inboxRows(`${program}:${SEASON}`)).toBe(2);
    });

    /** `n` Scenario A events (one order item each) of ONE household: the same applicant, the same phone. */
    const oneHousehold = (
      program: string,
      n: number,
    ): { itemId: string; orderId: string; applicant: string }[] => {
      const applicant = seedApplicant();
      const household = hex(64);
      return Array.from({ length: n }, () => {
        const o = seedOrder({ applicant, program });
        const itemId = o.itemIds[0] ?? '';
        seedScenarioA(itemId, o.orderId, applicant, household);
        return { itemId, orderId: o.orderId, applicant };
      });
    };
    const runCb04 = async (program: string) => {
      const spec = await scenarioASpec(program);
      const state = evaluateCb04({ specs: spec === undefined ? [] : [spec] }).state;
      await wf(new KyselyCb04Quarantine(db, ids, sink()), program).run();
      return { spec, state };
    };

    it('[M-3 f] FAILING CONTROL on the household counting: three Scenario A events of ONE household on one spec are RED (they were one signal and stayed GREEN / YELLOW before): one quarantine row and ONE P0 over two ticks', async () => {
      const program = programId('hh3');
      oneHousehold(program, 3);
      const spec = await scenarioASpec(program);
      expect(spec?.scenarioAEvents30d).toBe(3);
      const job = wf(new KyselyCb04Quarantine(db, ids, sink()), program);
      await job.run();
      await job.run();
      const key = `${program}:${SEASON}`;
      expect(evaluateCb04({ specs: spec === undefined ? [] : [spec] }).state).toBe('RED');
      expect(inboxRows(key)).toBe(1);
      expect(lockTickets(key)).toBe(1);
    });

    it('[M-3 g] two events of one household are YELLOW and file nothing', async () => {
      const program = programId('hh2');
      oneHousehold(program, 2);
      const { spec, state } = await runCb04(program);
      expect([spec?.scenarioAEvents30d, state]).toEqual([2, 'YELLOW']);
      expect(inboxRows(`${program}:${SEASON}`)).toBe(0);
    });

    it('[M-3 h] one event is GREEN', async () => {
      const program = programId('hh1');
      oneHousehold(program, 1);
      const { spec, state } = await runCb04(program);
      expect([spec?.scenarioAEvents30d, state]).toEqual([1, 'GREEN']);
    });

    it('[M-3 i] the two Scenario A categories count alike (one BUYER, one AUTO_14D on two items is 2, YELLOW), and one item can never carry two requests: the schema refuses the second (group_key item:<id> is unique), so an event is one item', async () => {
      const program = programId('dup');
      const [first] = oneHousehold(program, 1);
      if (first === undefined) throw new Error('seed');
      const applicant = seedApplicant();
      const o = seedOrder({ applicant, program });
      seedScenarioA(o.itemIds[0] ?? '', o.orderId, applicant, hex(64), { category: 'SCENARIO_A_AUTO_14D' });
      expect(() =>
        seedScenarioA(first.itemId, first.orderId, first.applicant, hex(64), {
          category: 'SCENARIO_A_AUTO_14D',
        }),
      ).toThrow(/refund_approval_request_group_key_key/);
      const { spec, state } = await runCb04(program);
      expect([spec?.scenarioAEvents30d, state]).toEqual([2, 'YELLOW']);
    });

    it('[M-3 j] an event older than 30 days is not counted: two recent events and one 40 days old are 2, YELLOW', async () => {
      const program = programId('old');
      const recent = oneHousehold(program, 2);
      const applicant = seedApplicant();
      const o = seedOrder({ applicant, program });
      seedScenarioA(o.itemIds[0] ?? '', o.orderId, applicant, hex(64), { ageDays: 40 });
      const { spec, state } = await runCb04(program);
      expect(recent).toHaveLength(2);
      expect([spec?.scenarioAEvents30d, state]).toEqual([2, 'YELLOW']);
    });

    it('[M-3 k] two fraud-signal rows and two items are 2 events, not 4: the count no longer joins the signal table', async () => {
      const program = programId('fan');
      for (const _ of [0, 1]) {
        const applicant = seedApplicant();
        const o = seedOrder({ applicant, program });
        seedScenarioA(o.itemIds[0] ?? '', o.orderId, applicant, hex(64));
      }
      const spec = await scenarioASpec(program);
      expect(spec?.scenarioAEvents30d).toBe(2);
    });
  });

  describe('the state machine under WF-15', () => {
    beforeEach(resetBreakers);
    const scripted = (state: 'RED' | 'YELLOW' | 'GREEN') => {
      const breakers: BreakerStatePort = new KyselyBreakerState(db);
      return new Wf15({
        inputs: {
          ...GREEN,
          cb06: () =>
            Promise.resolve(
              state === 'RED'
                ? { orders30d: 1000, chargebacks30d: 7, paidOrdersLifetime: 1000 }
                : state === 'YELLOW'
                  ? { orders30d: 1000, chargebacks30d: 4, paidOrdersLifetime: 1000 }
                  : { orders30d: 1000, chargebacks30d: 0, paidOrdersLifetime: 1000 },
            ),
        },
        breakers,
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
    };
    const cb06 = (): string => q(`SELECT state FROM econ.breaker_state WHERE breaker_id = 'CB-06'`);

    it('YELLOW returns to GREEN by itself; RED trips its flag, pages P0 once and then stays RED whatever the numbers say', async () => {
      // CONTROL: an earlier file's sweep left a RESOLVED page of this very key behind (a full run does: the core sweep of a harness that runs after the dispute ITs sees
      // CB-06 RED); the assertions below count only what THIS file raised
      foreignPage = randomUUID();
      adminSql(
        `INSERT INTO ops.discrepancy_ticket (id, priority, category, status, dedupe_key, summary_struct, created_at, resolved_at)
           VALUES ('${foreignPage}', 'P0', 'BREAKER_TRIPPED', 'RESOLVED', '${incidentKey('breaker', 'CB-06', 'RED')}', '{}'::jsonb, now() - interval '1 hour', now() - interval '59 minutes')`,
      );
      await scripted('YELLOW').run();
      expect(cb06()).toBe('YELLOW');
      await scripted('GREEN').run();
      expect(cb06()).toBe('GREEN');
      expect(q(`SELECT enabled FROM ops.system_feature_flag WHERE flag_key = 'scale_pause'`)).toBe('f');

      await scripted('RED').run();
      expect(cb06()).toBe('RED');
      expect(
        q(`SELECT enabled || '|' || source FROM ops.system_feature_flag WHERE flag_key = 'scale_pause'`),
      ).toBe('true|BREAKER');
      const pages = (): number =>
        Number(
          q(
            `SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = '${incidentKey('breaker', 'CB-06', 'RED')}' AND created_at >= '${clock}'::timestamptz`,
          ),
        );
      expect(pages()).toBe(1);
      expect(
        q(
          `SELECT priority FROM ops.discrepancy_ticket WHERE dedupe_key = '${incidentKey('breaker', 'CB-06', 'RED')}' AND created_at >= '${clock}'::timestamptz`,
        ),
      ).toBe('P0');
      adminSql(
        `UPDATE ops.discrepancy_ticket SET status = 'RESOLVED', resolved_at = now() WHERE dedupe_key = '${incidentKey('breaker', 'CB-06', 'RED')}'`,
      );

      await scripted('GREEN').run();
      expect(cb06()).toBe('RED'); // sticky: only the founder's step-up clears it
      expect(pages()).toBe(1); // the steady RED pages nothing more
      expect(
        q(`SELECT metrics_json ->> 'chargebacks_30d' FROM econ.breaker_state WHERE breaker_id = 'CB-06'`),
      ).toBe('0');
    });
  });
});
