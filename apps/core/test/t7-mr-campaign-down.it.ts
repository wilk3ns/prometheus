import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FOUNDING_BETA_SEED } from './fixtures/campaign-seed.js';

/**
 * [ADR-S-T7-23b R2][finance/02 3.2 Founding Beta, first 50 paid students][Stripe idempotency: an open order keeps its pi-create key][migrations reversible without loss of audit history] migration 0032 (the
 * campaign table, the order's frozen terms, the bridge to the old flag) on a SCRATCH database: orders written in the pre-0032 shape migrate with their hash, intent and receipt BYTE-EQUAL; the seed row is the one
 * the unit tests use; every constraint has its failing control; the down is refused over campaign state, exact otherwise, and the up applies again.
 */
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const MIGRATIONS = join(REPO, 'db', 'migrations');
const COMPOSE = join(REPO, 'deploy', 'compose', 'compose.yaml');
const requireFromRoot = createRequire(`${REPO}package.json`);
const dbmateBin = (): string => {
  const manifest = requireFromRoot.resolve('dbmate/package.json');
  const bin =
    (JSON.parse(readFileSync(manifest, 'utf8')) as { bin: Record<string, string> }).bin['dbmate'] ?? '';
  return join(dirname(manifest), bin);
};
const env = (name: string, fallback: string): string => process.env[name] ?? fallback;
const urlOf = (database: string): string =>
  `postgres://${encodeURIComponent(env('PG_ADMIN_USER', 'postgres'))}:${encodeURIComponent(env('PG_ADMIN_PASSWORD', 'postgres_dev'))}@${env('PG_HOST', 'localhost')}:${env('PG_PORT', '5432')}/${database}?sslmode=disable`;

const SEED = FOUNDING_BETA_SEED.id;
const OTHER = '6e6e6e6e-6e6e-4e6e-8e6e-6e6e6e6e6e6e';
const [PAID, OPEN, CANCELLED, PLAIN, REFUNDED] = [1, 2, 3, 4, 5].map(
  (n) => `abababab-0000-4000-8000-00000000000${String(n)}`,
) as [string, string, string, string, string];

describe('[ADR-S-T7-23b R2][0032] the campaign schema: backfill, bridge, seed, controls, guarded down', () => {
  const scratch = `${env('PG_DATABASE', 'prometheus_it')}_n10`;
  const dirs: string[] = [];
  const dbmate = (dir: string, ...args: string[]): { status: number; out: string } => {
    const r = spawnSync(
      process.execPath,
      [dbmateBin(), '--url', urlOf(scratch), '--migrations-dir', dir, '--no-dump-schema', '--wait', ...args],
      { encoding: 'utf8' },
    );
    return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  };
  const psqlArgs = (statement: string): string[] => [
    ...(process.env['PG_CONTAINER']
      ? ['exec', '-i', process.env['PG_CONTAINER']]
      : ['compose', '-f', COMPOSE, 'exec', '-T', 'postgres']),
    'psql',
    '-U',
    env('PG_ADMIN_USER', 'postgres'),
    '-d',
    scratch,
    '-At',
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    statement,
  ];
  const psql = (statement: string): string =>
    execFileSync('docker', psqlArgs(statement), { encoding: 'utf8' }).trim();
  /** A statement that must be refused: its stderr, never a silent pass. */
  const refused = (statement: string): string => {
    const r = spawnSync('docker', psqlArgs(statement), { encoding: 'utf8' });
    expect(r.status, `expected a refusal of: ${statement}`).not.toBe(0);
    return `${r.stdout}${r.stderr}`;
  };
  /** The order-freeze trigger switched off BY NAME for one statement (the scratch database's admin SQL; the roles never can). A refused statement rolls the whole string back, so the trigger is on again. */
  const unfrozen = (statement: string): string =>
    `ALTER TABLE commerce."order" DISABLE TRIGGER trg_order_campaign_freeze; ${statement}; ALTER TABLE commerce."order" ENABLE TRIGGER trg_order_campaign_freeze`;
  const migrationsBefore = (bound: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 't7mr-campaign-'));
    for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql') && n < bound))
      copyFileSync(join(MIGRATIONS, f), join(dir, f));
    dirs.push(dir);
    return dir;
  };
  const through0031 = (): string => migrationsBefore('2026121800032');
  const through0032 = (): string => migrationsBefore('2026121800033');
  /** The 0033 contract is the NEWEST migration of this test: 0034 (T8 P2, the ops-api grants) is not part of the scenario and is never applied here. */
  const through0033 = (): string => migrationsBefore('2026121900034');
  const preflight = (): { status: number; out: string } => {
    const r = spawnSync(process.execPath, [join(REPO, 'scripts', 'db.mjs'), 'rollback-check'], {
      encoding: 'utf8',
      env: { ...process.env, PG_DATABASE: scratch },
    });
    return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  };

  const orderInsert = (
    id: string,
    ref: string,
    over: {
      status: string;
      paid: boolean;
      beta: boolean;
      intent: string | null;
      hash: string;
      receipt: string | null;
      campaign?: boolean;
    },
  ): string =>
    `INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, paid_at, provider_payment_intent_id, receipt_snapshot_json, founding_beta_applied${over.campaign === true ? ', campaign_id, campaign_pct' : ''}, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at)
     VALUES ('${id}', '${ref}', 's', 'BETA_PRE_VAT', '{}', '${over.hash.repeat(64)}', '${over.status}', ${over.paid ? 'now()' : 'NULL'}, ${over.intent === null ? 'NULL' : `'${over.intent}'`}, ${over.receipt === null ? 'NULL' : `'${over.receipt}'::jsonb`}, ${String(over.beta)}${over.campaign === true ? `, '${SEED}', 30` : ''}, 'AZ', 'PRE_STS_BETA', 100, 70, 70, now());`;
  const seedOldOrders = (): void => {
    psql(
      [
        orderInsert(PAID, 'PRM-2027-AAAAAAAAA1', {
          status: 'PAID',
          paid: true,
          beta: true,
          intent: 'pi_paid',
          hash: 'a',
          receipt: '{"lines":[1]}',
        }),
        orderInsert(OPEN, 'PRM-2027-AAAAAAAAA2', {
          status: 'PENDING_PAYMENT',
          paid: false,
          beta: true,
          intent: 'pi_open',
          hash: 'b',
          receipt: null,
        }),
        orderInsert(CANCELLED, 'PRM-2027-AAAAAAAAA3', {
          status: 'CANCELLED',
          paid: false,
          beta: true,
          intent: null,
          hash: 'c',
          receipt: null,
        }),
        orderInsert(PLAIN, 'PRM-2027-AAAAAAAAA4', {
          status: 'PENDING_PAYMENT',
          paid: false,
          beta: false,
          intent: 'pi_plain',
          hash: 'd',
          receipt: null,
        }),
        orderInsert(REFUNDED, 'PRM-2027-AAAAAAAAA5', {
          status: 'REFUNDED',
          paid: true,
          beta: true,
          intent: 'pi_refunded',
          hash: 'e',
          receipt: '{"lines":[2]}',
        }),
      ].join('\n'),
    );
  };
  /** The columns 0032 must not touch, per order, in one text. */
  const untouched = (): string =>
    psql(
      `SELECT id || '|' || priced_sha256 || '|' || coalesce(provider_payment_intent_id, '-') || '|' || coalesce(receipt_snapshot_json::text, '-') || '|' || coalesce(quote_id::text, '-') || '|' || status || '|' || founding_beta_applied
         FROM commerce."order" WHERE id IN ('${PAID}', '${OPEN}', '${CANCELLED}', '${PLAIN}', '${REFUNDED}') ORDER BY id`,
    );
  /** Everything 0032 adds, in one deterministic text. */
  const snapshot = (): string =>
    [
      "SELECT 'column ' || attname FROM pg_attribute WHERE attrelid = 'commerce.\"order\"'::regclass AND attnum > 0 AND NOT attisdropped AND attname LIKE 'campaign\\_%' ORDER BY 1",
      "SELECT 'table ' || relname || ' ' || coalesce(relacl::text, 'NULL') FROM pg_class WHERE relnamespace = 'commerce'::regnamespace AND relname = 'price_campaign'",
      "SELECT 'function ' || p.oid::regprocedure::text || ' ' || coalesce(p.proacl::text, 'NULL') FROM pg_proc p WHERE p.pronamespace = 'commerce'::regnamespace AND (p.proname LIKE '%campaign%') ORDER BY 1",
      "SELECT 'constraint ' || conname FROM pg_constraint WHERE conname LIKE '%campaign%' OR conname IN ('ex_pc_one_at_a_time') ORDER BY 1",
      "SELECT 'index ' || indexname FROM pg_indexes WHERE indexname = 'idx_order_campaign'",
    ]
      .map(psql)
      .join('\n----\n');

  beforeAll(() => {
    dbmate(MIGRATIONS, 'drop');
  });
  afterAll(() => {
    dbmate(MIGRATIONS, 'drop');
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it('orders written in the pre-0032 shape migrate: the Beta ones carry the seed id and 30, the others nothing, and hash, intent, receipt and status are BYTE-EQUAL', () => {
    const before = dbmate(through0031(), 'up');
    expect(before.status, before.out).toBe(0);
    seedOldOrders();
    const old = untouched();
    expect(old).toContain('pi_open');
    const up = dbmate(through0032(), 'up');
    expect(up.status, up.out).toBe(0);
    expect(untouched(), 'hash, intent, receipt, quote and status are not touched by the migration').toBe(old);
    expect(
      psql(
        `SELECT id || '|' || coalesce(campaign_id::text, '-') || '|' || coalesce(campaign_pct::text, '-') FROM commerce."order" WHERE id IN ('${PAID}', '${OPEN}', '${CANCELLED}', '${PLAIN}', '${REFUNDED}') ORDER BY id`,
      ),
    ).toBe(
      [PAID, OPEN, CANCELLED, PLAIN, REFUNDED]
        .map((id) => `${id}|${id === PLAIN ? '-|-' : `${SEED}|30`}`)
        .join('\n'),
    );
  }, 400_000);

  it('the seed row is exactly the unit tests campaign; one campaign is in force; the seats are paid or open orders (a refunded one keeps its seat, a cancelled unpaid one frees it)', () => {
    expect(
      psql(
        `SELECT id, code, label_key, catalog, pct, coalesce(seat_cap::text, ''), coalesce(ends_at::text, ''), status, source FROM commerce.price_campaign`,
      ),
    ).toBe(
      [
        FOUNDING_BETA_SEED.id,
        FOUNDING_BETA_SEED.code,
        FOUNDING_BETA_SEED.labelKey,
        FOUNDING_BETA_SEED.catalog,
        String(FOUNDING_BETA_SEED.pct),
        String(FOUNDING_BETA_SEED.seatCap),
        '',
        'SCHEDULED',
        'SEED',
      ].join('|'),
    );
    expect(psql('SELECT id FROM commerce.active_campaign()')).toBe(SEED);
    expect(psql(`SELECT commerce.campaign_seats_taken('${SEED}')`)).toBe('3'); // paid, open, refunded
    expect(psql(`SELECT commerce.campaign_seats_taken('${OTHER}')`)).toBe('0');
  });

  it('CONTROLS: the bridge refuses a write that sets only one representation; the pair and the percent range are enforced', () => {
    const noCampaign = `INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, founding_beta_applied, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at)
       VALUES (gen_random_uuid(), 'PRM-2027-AAAAAAAAB1', 's', 'BETA_PRE_VAT', '{}', repeat('f', 64), 'PENDING_PAYMENT', true, 'AZ', 'PRE_STS_BETA', 1, 1, 1, now())`;
    expect(refused(noCampaign)).toContain('chk_order_campaign_bridge');
    expect(
      refused(
        unfrozen(`UPDATE commerce."order" SET campaign_id = NULL, campaign_pct = NULL WHERE id = '${PAID}'`),
      ),
    ).toContain('chk_order_campaign_bridge');
    expect(
      refused(unfrozen(`UPDATE commerce."order" SET founding_beta_applied = true WHERE id = '${PLAIN}'`)),
    ).toContain('chk_order_campaign_bridge');
    expect(
      refused(unfrozen(`UPDATE commerce."order" SET campaign_pct = NULL WHERE id = '${PAID}'`)),
    ).toContain('chk_order_campaign_pair');
    expect(refused(unfrozen(`UPDATE commerce."order" SET campaign_pct = 91 WHERE id = '${PAID}'`))).toContain(
      'chk_order_campaign_pct',
    );
    expect(refused(unfrozen(`UPDATE commerce."order" SET campaign_pct = 0 WHERE id = '${PAID}'`))).toContain(
      'chk_order_campaign_pct',
    );
    expect(
      refused(
        unfrozen(
          `UPDATE commerce."order" SET campaign_id = '${OTHER}', campaign_pct = 30 WHERE id = '${PAID}'`,
        ),
      ),
    ).toContain('violates foreign key');
    expect(untouched().split('\n').length, 'nothing changed').toBe(5);
    expect(psql(`SELECT campaign_id, campaign_pct FROM commerce."order" WHERE id = '${PAID}'`)).toBe(
      `${SEED}|30`,
    );
  });

  it('CONTROLS: a campaign bounded by neither a window nor a seat cap, a percent outside 1..90 and a window that ends before it starts are refused; the core may read the table and may not write it', () => {
    const row = (over: string): string =>
      `INSERT INTO commerce.price_campaign (id, code, label_key, catalog, pct, starts_at, ends_at, seat_cap, status, source, reason_code, payload_sha256) VALUES ${over}`;
    expect(
      refused(
        row(
          `('${OTHER}', 'SALE_OPEN', 'campaign.sale', 'OPTION_C_VAT_INCLUSIVE', 20, '2030-02-01', NULL, NULL, 'PROPOSED', 'SEED', 'SEASONAL_SALE', repeat('0', 64))`,
        ),
      ),
    ).toContain('chk_pc_bounded');
    expect(
      refused(
        row(
          `('${OTHER}', 'SALE_PCT', 'campaign.sale', 'OPTION_C_VAT_INCLUSIVE', 91, '2030-02-01', '2030-03-01', NULL, 'PROPOSED', 'SEED', 'SEASONAL_SALE', repeat('0', 64))`,
        ),
      ),
    ).toContain('violates check constraint');
    expect(
      refused(
        row(
          `('${OTHER}', 'SALE_ZERO', 'campaign.sale', 'OPTION_C_VAT_INCLUSIVE', 0, '2030-02-01', '2030-03-01', NULL, 'PROPOSED', 'SEED', 'SEASONAL_SALE', repeat('0', 64))`,
        ),
      ),
    ).toContain('violates check constraint');
    expect(
      refused(
        row(
          `('${OTHER}', 'SALE_BACKWARDS', 'campaign.sale', 'OPTION_C_VAT_INCLUSIVE', 20, '2030-03-01', '2030-02-01', NULL, 'PROPOSED', 'SEED', 'SEASONAL_SALE', repeat('0', 64))`,
        ),
      ),
    ).toContain('chk_pc_window');
    expect(
      refused(
        row(
          `('${OTHER}', 'SALE_OVERLAP', 'campaign.sale', 'OPTION_C_VAT_INCLUSIVE', 20, '2027-02-01', '2027-03-01', NULL, 'SCHEDULED', 'SEED', 'SEASONAL_SALE', repeat('0', 64))`,
        ),
      ),
    ).toContain('ex_pc_one_at_a_time');
    expect(psql('SELECT count(*) FROM commerce.price_campaign')).toBe('1');
    expect(psql(`SET ROLE app_core; SELECT code FROM commerce.price_campaign`)).toContain('FOUNDING_BETA');
    expect(refused(`SET ROLE app_core; UPDATE commerce.price_campaign SET status = 'ENDED'`)).toContain(
      'permission denied',
    );
    expect(refused(`SET ROLE app_core; DELETE FROM commerce.price_campaign`)).toContain('permission denied');
  }, 120_000);

  it('[review M-3] the order freeze: no role can change campaign_id, campaign_pct or founding_beta_applied after the row exists (admin and app_core alike); other columns still update', () => {
    for (const stmt of [
      `UPDATE commerce."order" SET campaign_pct = 31 WHERE id = '${PAID}'`,
      `UPDATE commerce."order" SET campaign_id = NULL, campaign_pct = NULL, founding_beta_applied = false WHERE id = '${PAID}'`,
      `UPDATE commerce."order" SET founding_beta_applied = true WHERE id = '${PLAIN}'`,
    ])
      expect(refused(stmt), stmt).toContain('ORDER_CAMPAIGN_FROZEN');
    expect(
      refused(`SET ROLE app_core; UPDATE commerce."order" SET campaign_pct = 90 WHERE id = '${PAID}'`),
    ).toContain('ORDER_CAMPAIGN_FROZEN');
    expect(psql(`UPDATE commerce."order" SET promo_code = NULL WHERE id = '${PAID}' RETURNING id`)).toContain(
      PAID,
    );
    expect(psql(`SELECT campaign_pct FROM commerce."order" WHERE id = '${PAID}'`)).toBe('30');
  }, 120_000);

  it('the row is immutable but for the decision: no delete, no change of terms, no skipped status; ending the seed frees the instant for the next campaign (the exclusion follows the end) and removes it from active_campaign()', () => {
    expect(refused(`DELETE FROM commerce.price_campaign`)).toContain('PRICE_CAMPAIGN_IMMUTABLE');
    expect(refused(`UPDATE commerce.price_campaign SET pct = 31`)).toContain('PRICE_CAMPAIGN_IMMUTABLE');
    expect(refused(`UPDATE commerce.price_campaign SET seat_cap = 51`)).toContain('PRICE_CAMPAIGN_IMMUTABLE');
    expect(refused(`UPDATE commerce.price_campaign SET status = 'PROPOSED'`)).toContain(
      'PRICE_CAMPAIGN_STATUS_TRANSITION',
    );
    expect(refused(`UPDATE commerce.price_campaign SET status = 'ENDED'`)).toContain('chk_pc_ended'); // an end without its instant
    expect(psql('SELECT id FROM commerce.active_campaign()')).toBe(SEED);
    psql(`UPDATE commerce.price_campaign SET status = 'ENDED', ended_at = now()`);
    expect(psql('SELECT count(*) FROM commerce.active_campaign()'), 'an ended campaign is not in force').toBe(
      '0',
    );
    // [review M-2] an ended campaign is not revived by a later end instant, and nothing is edited within a status
    expect(refused(`UPDATE commerce.price_campaign SET ended_at = now() + interval '30 days'`)).toContain(
      'PRICE_CAMPAIGN_IMMUTABLE',
    );
    expect(refused(`UPDATE commerce.price_campaign SET closed_at = now()`)).toContain(
      'PRICE_CAMPAIGN_IMMUTABLE',
    );
    expect(
      refused(
        `UPDATE commerce.price_campaign SET decided_at = now(), decided_by_admin_id = '88888888-8888-4888-8888-888888888888'`,
      ),
    ).toMatch(/PRICE_CAMPAIGN_IMMUTABLE|violates foreign key/);
    psql(
      `INSERT INTO commerce.price_campaign (id, code, label_key, catalog, pct, starts_at, ends_at, status, source, reason_code, payload_sha256)
       VALUES ('${OTHER}', 'SALE_AFTER', 'campaign.sale', 'OPTION_C_VAT_INCLUSIVE', 20, now() + interval '1 hour', now() + interval '2 days', 'SCHEDULED', 'SEED', 'SEASONAL_SALE', repeat('0', 64))`,
    );
    expect(psql('SELECT count(*) FROM commerce.active_campaign()'), 'the next one is not yet in force').toBe(
      '0',
    );
  }, 120_000);

  it('the down is REFUSED while a back-office campaign or an order under another campaign exists (the down AND the db.mjs preflight; counts only; nothing changes), and RUNS once none is left', () => {
    dbmate(MIGRATIONS, 'drop');
    expect(dbmate(through0031(), 'up').status).toBe(0);
    const s0031 = snapshot();
    expect(dbmate(through0032(), 'up').status).toBe(0);
    const s0032 = snapshot();
    expect(s0032).not.toBe(s0031);
    expect(s0032).toContain('price_campaign');
    expect(preflight().status, 'nothing stands yet').toBe(0);

    const admin = '88888888-8888-4888-8888-888888888888';
    psql(
      `INSERT INTO ops.admin_user (id, email, display_name, role) VALUES ('${admin}', 'down.it0032@example.test', 'Down IT', 'SUPER_ADMIN')`,
    );
    psql(
      `INSERT INTO commerce.price_campaign (id, code, label_key, catalog, pct, starts_at, ends_at, status, source, reason_code, proposed_by_admin_id, payload_sha256)
       VALUES ('${OTHER}', 'SALE_PROP', 'campaign.sale', 'OPTION_C_VAT_INCLUSIVE', 20, now() + interval '3 days', now() + interval '5 days', 'PROPOSED', 'BACKOFFICE', 'SEASONAL_SALE', '${admin}', repeat('c', 64))`,
    );
    const history = dbmate(MIGRATIONS, 'rollback');
    expect(history.status, history.out).not.toBe(0);
    expect(history.out).toMatch(/0032_DOWN_BLOCKED_CAMPAIGN_HISTORY/);
    const check = preflight();
    expect(check.status, check.out).toBe(1);
    expect(check.out).toMatch(/ROLLBACK_PREFLIGHT_0032_CAMPAIGN_STATE_EXISTS/);
    expect(check.out).toMatch(/BACKOFFICE_CAMPAIGNS=1/);
    expect(check.out, 'counts only').not.toContain(OTHER);
    expect(snapshot(), 'the refused down changed nothing').toBe(s0032);
    // the proposal is immutable history, so the second case is built on a fresh database; the guard trigger is switched off only to plant a campaign other than the seed
    dbmate(MIGRATIONS, 'drop');
    expect(dbmate(through0032(), 'up').status).toBe(0);
    psql(`ALTER TABLE commerce.price_campaign DISABLE TRIGGER trg_price_campaign_guard`);
    psql(
      `INSERT INTO commerce.price_campaign (id, code, label_key, catalog, pct, starts_at, ends_at, status, source, reason_code, payload_sha256)
       VALUES ('${OTHER}', 'SALE_LIVE', 'campaign.sale', 'OPTION_C_VAT_INCLUSIVE', 20, '2025-01-01', '2025-02-01', 'SCHEDULED', 'SEED', 'SEASONAL_SALE', repeat('0', 64))`,
    );
    psql(`ALTER TABLE commerce.price_campaign ENABLE TRIGGER trg_price_campaign_guard`);
    psql(
      orderInsert(OPEN, 'PRM-2027-AAAAAAAAC2', {
        status: 'PENDING_PAYMENT',
        paid: false,
        beta: false,
        intent: 'pi_x',
        hash: '1',
        receipt: null,
      }),
    );
    psql(
      unfrozen(
        `UPDATE commerce."order" SET founding_beta_applied = true, campaign_id = '${OTHER}', campaign_pct = 20 WHERE id = '${OPEN}'`,
      ),
    );
    const orders = dbmate(MIGRATIONS, 'rollback');
    expect(orders.status, orders.out).not.toBe(0);
    expect(orders.out).toMatch(/0032_DOWN_BLOCKED_CAMPAIGN_ORDERS/);
    expect(preflight().out).toMatch(/ORDERS_UNDER_OTHER_CAMPAIGNS=1/);
  }, 600_000);

  it('[review M-4] the down is REFUSED once the seed itself has been ended (re-applying the up would reopen the Founding Beta at 30 %): the down AND the db.mjs preflight; counts only', () => {
    dbmate(MIGRATIONS, 'drop');
    expect(dbmate(through0032(), 'up').status).toBe(0);
    expect(preflight().status, 'the seed as shipped').toBe(0);
    psql(`UPDATE commerce.price_campaign SET status = 'ENDED', ended_at = now()`);
    const refusedDown = dbmate(MIGRATIONS, 'rollback');
    expect(refusedDown.status, refusedDown.out).not.toBe(0);
    expect(refusedDown.out).toMatch(/0032_DOWN_BLOCKED_SEED_STATE/);
    const check = preflight();
    expect(check.status, check.out).toBe(1);
    expect(check.out).toMatch(/SEED_STATE_MOVED=1/);
    expect(check.out).not.toContain(SEED);
  }, 600_000);

  it('CONTROL: with only the seed on record the down restores 0031 EXACTLY, the seed orders keep founding_beta_applied (their terms need no column), and the up applies again to the same objects', () => {
    dbmate(MIGRATIONS, 'drop');
    expect(dbmate(through0031(), 'up').status).toBe(0);
    const s0031 = snapshot();
    seedOldOrders();
    const old = untouched();
    expect(dbmate(through0032(), 'up').status).toBe(0);
    const s0032 = snapshot();
    expect(preflight().status).toBe(0);
    const down = dbmate(through0032(), 'rollback');
    expect(down.status, down.out).toBe(0);
    expect(snapshot()).toBe(s0031);
    expect(untouched(), 'the down loses nothing the old shape had').toBe(old);
    expect(dbmate(through0032(), 'up').status).toBe(0);
    expect(snapshot()).toBe(s0032);
    expect(
      psql(`SELECT count(*) FROM commerce."order" WHERE campaign_id = '${SEED}'`),
      'the up backfills again',
    ).toBe('4');
  }, 600_000);

  it('[ADR-S-T7-23b R4][0033] the contract: the flag, its bridge and its index are gone with the order bytes untouched; the freeze holds on the two columns; the down is REFUSED over another campaign and exact for the seed', () => {
    dbmate(MIGRATIONS, 'drop');
    expect(dbmate(through0031(), 'up').status).toBe(0);
    seedOldOrders();
    const bytes = (): string =>
      psql(
        `SELECT id || '|' || priced_sha256 || '|' || coalesce(provider_payment_intent_id, '-') || '|' || coalesce(receipt_snapshot_json::text, '-') || '|' || coalesce(quote_id::text, '-') || '|' || status
           FROM commerce."order" WHERE id IN ('${PAID}', '${OPEN}', '${CANCELLED}', '${PLAIN}', '${REFUNDED}') ORDER BY id`,
      );
    const terms = (): string =>
      psql(
        `SELECT id || '|' || coalesce(campaign_id::text, '-') || '|' || coalesce(campaign_pct::text, '-') FROM commerce."order" WHERE id IN ('${PAID}', '${OPEN}', '${CANCELLED}', '${PLAIN}', '${REFUNDED}') ORDER BY id`,
      );
    const flag = (): string =>
      psql(
        `SELECT id || '|' || founding_beta_applied FROM commerce."order" WHERE id IN ('${PAID}', '${OPEN}', '${CANCELLED}', '${PLAIN}', '${REFUNDED}') ORDER BY id`,
      );
    const objects = (): string =>
      psql(
        `SELECT (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'commerce' AND table_name = 'order' AND column_name = 'founding_beta_applied') || '/' || (SELECT count(*) FROM pg_constraint WHERE conname = 'chk_order_campaign_bridge') || '/' || (SELECT count(*) FROM pg_indexes WHERE indexname = 'idx_order_beta_active')`,
      );
    const bytes0 = bytes();
    expect(dbmate(through0032(), 'up').status).toBe(0);
    const terms0 = terms();
    expect(objects()).toBe('1/1/1');
    const up = dbmate(through0033(), 'up');
    expect(up.status, up.out).toBe(0);
    expect(objects(), 'the column, the bridge and the index are gone').toBe('0/0/0');
    expect(bytes(), 'hash, intent, receipt, quote and status are not touched by the contract').toBe(bytes0);
    expect(terms(), 'the frozen terms are not touched either').toBe(terms0);
    for (const rule of ['order_check1', 'chk_order_swap_delta_shape'])
      expect(
        psql(`SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = '${rule}'`),
        `${rule} reads campaign_id`,
      ).toContain('campaign_id IS NULL');
    expect(refused(`UPDATE commerce."order" SET campaign_pct = 31 WHERE id = '${PAID}'`)).toContain(
      'ORDER_CAMPAIGN_FROZEN',
    );
    expect(
      refused(`UPDATE commerce."order" SET campaign_id = NULL, campaign_pct = NULL WHERE id = '${PAID}'`),
    ).toContain('ORDER_CAMPAIGN_FROZEN');
    psql(`UPDATE commerce."order" SET promo_code = NULL WHERE id = '${PAID}'`);

    // the down is refused over an order under another campaign (the down AND the preflight; counts only)
    psql(`ALTER TABLE commerce.price_campaign DISABLE TRIGGER trg_price_campaign_guard`);
    psql(
      `INSERT INTO commerce.price_campaign (id, code, label_key, catalog, pct, starts_at, ends_at, status, source, reason_code, payload_sha256)
       VALUES ('${OTHER}', 'SALE_LIVE', 'campaign.sale', 'OPTION_C_VAT_INCLUSIVE', 20, '2025-01-01', '2025-02-01', 'SCHEDULED', 'SEED', 'SEASONAL_SALE', repeat('0', 64))`,
    );
    psql(`ALTER TABLE commerce.price_campaign ENABLE TRIGGER trg_price_campaign_guard`);
    psql(
      unfrozen(
        `UPDATE commerce."order" SET campaign_id = '${OTHER}', campaign_pct = 20 WHERE id = '${OPEN}'`,
      ),
    );
    const refusedDown = dbmate(through0033(), 'rollback');
    expect(refusedDown.status, refusedDown.out).not.toBe(0);
    expect(refusedDown.out).toMatch(/0033_DOWN_BLOCKED_CAMPAIGN_ORDERS/);
    const check = preflight();
    expect(check.status, check.out).toBe(1);
    expect(check.out).toMatch(/ROLLBACK_PREFLIGHT_0033_CAMPAIGN_ORDERS_EXIST/);
    expect(check.out).toMatch(/ORDERS_UNDER_OTHER_CAMPAIGNS=1/);
    expect(check.out, 'counts only').not.toContain(OTHER);
    expect(objects(), 'the refused down changed nothing').toBe('0/0/0');

    // with only the seed on record the down restores the flag from the terms, and the up applies again to the same state
    psql(
      unfrozen(`UPDATE commerce."order" SET campaign_id = '${SEED}', campaign_pct = 30 WHERE id = '${OPEN}'`),
    );
    expect(preflight().status).toBe(0);
    const down = dbmate(through0033(), 'rollback');
    expect(down.status, down.out).toBe(0);
    expect(objects()).toBe('1/1/1');
    expect(flag()).toBe(
      [PAID, OPEN, CANCELLED, PLAIN, REFUNDED]
        .map((id) => `${id}|${id === PLAIN ? 'false' : 'true'}`)
        .join('\n'),
    );
    expect(bytes(), 'the down changed no order byte').toBe(bytes0);
    expect(dbmate(through0033(), 'up').status).toBe(0);
    expect(objects()).toBe('0/0/0');
    expect(terms(), 'the up keeps the terms').toBe(terms0);
  }, 900_000);
});
