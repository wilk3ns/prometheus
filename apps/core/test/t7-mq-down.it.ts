import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * [T7-M-Q][migration 0029][guardrails: migrations reversible without loss of audit history] on a SCRATCH database: migrate through 0029 (the newest), then the real `down` of 0029 REFUSES (its DO guard, and the
 * `db.mjs rollback-check` preflight) while an order closed for ATTEMPTS_EXHAUSTED exists, runs once there is none and leaves EXACTLY the 0028 objects, and the up applies again. The up's backfill is read off a database
 * that already holds orders: the paid programme holds, the open one holds, a programme bought twice before the guard existed is guarded once and never aborts the migration.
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
/** The item an open paid-upgrade order of the backfill fixture says it upgrades from (no row needed: the fixture runs with triggers off). */
const SWAPPED_FROM_ITEM = '88888888-8888-4888-8888-888888888888';
const env = (name: string, fallback: string): string => process.env[name] ?? fallback;
const urlOf = (database: string): string =>
  `postgres://${encodeURIComponent(env('PG_ADMIN_USER', 'postgres'))}:${encodeURIComponent(env('PG_ADMIN_PASSWORD', 'postgres_dev'))}@${env('PG_HOST', 'localhost')}:${env('PG_PORT', '5432')}/${database}?sslmode=disable`;

describe('[T7-M-Q][0029] the down: guarded, exact, and re-appliable; the up backfills the holds', () => {
  const scratch = `${env('PG_DATABASE', 'prometheus_it')}_n9`;
  const dirs: string[] = [];
  const dbmate = (dir: string, ...args: string[]): { status: number; out: string } => {
    const r = spawnSync(
      process.execPath,
      [dbmateBin(), '--url', urlOf(scratch), '--migrations-dir', dir, '--no-dump-schema', '--wait', ...args],
      { encoding: 'utf8' },
    );
    return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  };
  const psql = (statement: string): string =>
    execFileSync(
      'docker',
      [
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
      ],
      { encoding: 'utf8' },
    ).trim();
  const migrationsBefore = (bound: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 't7mq-down-'));
    for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql') && n < bound))
      copyFileSync(join(MIGRATIONS, f), join(dir, f));
    dirs.push(dir);
    return dir;
  };
  const through0028 = (): string => migrationsBefore('2026121700029');
  const through0029 = (): string => migrationsBefore('2026121700030');

  /** Everything 0029 adds, re-bodies or grants, in one deterministic text. */
  const snapshot = (): string =>
    [
      "SELECT 'table ' || c.oid::regclass || ' ' || coalesce(c.relacl::text, 'NULL') FROM pg_class c WHERE c.relnamespace = 'commerce'::regnamespace AND c.relname = 'order_hold'",
      "SELECT 'column ' || attname || ' ' || format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid = to_regclass('commerce.order_hold') AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
      "SELECT 'function ' || p.oid::regprocedure::text || ' ' || coalesce(p.proacl::text, 'NULL') || ' ' || p.prosecdef::text FROM pg_proc p WHERE p.pronamespace = 'commerce'::regnamespace AND p.proname LIKE 'order\\_hold\\_%' ORDER BY 1",
      "SELECT 'trigger ' || tgname || ' ' || tgrelid::regclass FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'trg\\_order\\_hold\\_%' ORDER BY 1",
      "SELECT 'index ' || indexname || ' ' || indexdef FROM pg_indexes WHERE indexname IN ('uq_order_hold_applicant_program', 'idx_stripe_event_failed_by_intent') ORDER BY 1",
      "SELECT 'constraint ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'order_close_reason_check'",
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
  const preflight = (): { status: number; out: string } => {
    const r = spawnSync(process.execPath, [join(REPO, 'scripts', 'db.mjs'), 'rollback-check'], {
      encoding: 'utf8',
      env: { ...process.env, PG_DATABASE: scratch },
    });
    return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  };

  it('refuses while an order was closed for exhausted payment attempts (the down AND the db.mjs preflight); changes nothing; counts only', () => {
    const up = dbmate(through0029(), 'up');
    expect(up.status, up.out).toBe(0);
    const s0029 = snapshot();
    expect(preflight().status, 'nothing stands yet').toBe(0);
    const order = '77777777-7777-4777-8777-777777777777';
    psql(
      `INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, close_reason, closed_at, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at)
       VALUES ('${order}', 'PRM-2027-QQQQQQQQQQ', 's', 'OPTION_C_VAT_INCLUSIVE', '{}', '${'a'.repeat(64)}', 'CANCELLED', 'ATTEMPTS_EXHAUSTED', now(), 'AZ', 'POST_STS_INCLUSIVE', 100, 100, 100, now())`,
    );
    const refused = dbmate(through0029(), 'rollback');
    expect(refused.status, refused.out).not.toBe(0);
    expect(refused.out).toMatch(/0029_DOWN_BLOCKED_ATTEMPTS_EXHAUSTED_ORDERS/);
    const check = preflight();
    expect(check.status, check.out).toBe(1);
    expect(check.out).toMatch(/ROLLBACK_PREFLIGHT_0029_ATTEMPTS_EXHAUSTED_ORDERS_EXIST/);
    expect(check.out).toMatch(/ATTEMPTS_EXHAUSTED_ORDERS=1/);
    expect(check.out, 'counts only').not.toContain(order);
    expect(snapshot(), 'the refused down changed nothing').toBe(s0029);
    psql(`DELETE FROM commerce."order" WHERE id = '${order}'`);
    expect(preflight().status, 'the order is gone: nothing stands').toBe(0);
  }, 400_000);

  it('CONTROL: with nothing on record the down restores 0028 EXACTLY and the up applies again to the same objects', () => {
    dbmate(MIGRATIONS, 'drop');
    expect(dbmate(through0028(), 'up').status).toBe(0);
    const s0028 = snapshot();
    expect(dbmate(through0029(), 'up').status).toBe(0);
    const s0029 = snapshot();
    expect(s0029).not.toBe(s0028);
    expect(s0029).toContain('order_hold');
    expect(s0029).toContain('ATTEMPTS_EXHAUSTED');
    expect(s0028).not.toContain('order_hold');
    expect(s0028).not.toContain('ATTEMPTS_EXHAUSTED');
    const down = dbmate(through0029(), 'rollback');
    expect(down.status, down.out).toBe(0);
    expect(snapshot()).toBe(s0028);
    expect(dbmate(through0029(), 'up').status).toBe(0);
    expect(snapshot()).toBe(s0029);
  }, 400_000);

  it('the up writes the holds of the orders that exist: paid and open ones hold, a swapped-away or refunded item and a closed order do not, a programme already bought twice is held once (the migration does not abort)', () => {
    dbmate(MIGRATIONS, 'drop');
    expect(dbmate(through0028(), 'up').status).toBe(0);
    const applicant = '55555555-5555-4555-8555-555555555555';
    const ids = Array.from({ length: 6 }, (_, i) => `6666666${String(i)}-6666-4666-8666-666666666666`);
    const [paidOld, paidNew, open, closed, swapDelta, refunded] = ids as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const order = (id: string, ref: string, status: string, createdAt: string, extra = '') =>
      `INSERT INTO commerce."order" (id, order_ref, applicant_id, season_code, price_set_id, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, created_at ${extra === '' ? '' : ', order_kind, swap_from_order_item_id'})
       VALUES ('${id}', 'PRM-2027-${ref}', '${applicant}', 's', gen_random_uuid(), 'OPTION_C_VAT_INCLUSIVE', ${extra === '' ? "'{}'::jsonb" : `'{"kind":"SWAP_DELTA","items":[{"program_id":"p-swap","admission_season":"2027-FALL"}]}'::jsonb`}, '${'a'.repeat(64)}', '${status}', 'AZ', 'POST_STS_INCLUSIVE', 100, 100, 100, now() + interval '1 hour', '${createdAt}'${extra})`;
    const item = (orderId: string, program: string, status = 'ACTIVE') =>
      `INSERT INTO commerce.order_item (id, order_id, program_id, program_season_spec_id, admission_season, pricing_tier_code, unit_price_eur_cents, effective_cash_eur_cents, entitled_value_eur_cents, item_status)
       VALUES (gen_random_uuid(), '${orderId}', '${program}', gen_random_uuid(), '2027-FALL', 'T1', 4900, 4900, 4900, '${status}')`;
    psql(
      [
        'SET session_replication_role = replica',
        `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac) VALUES ('${applicant}', 'bf.q@example.test', '${'c'.repeat(64)}', '${'d'.repeat(64)}')`,
        order(paidOld, 'AAAAAAAAAA', 'PAID', '2026-11-01'),
        order(paidNew, 'BBBBBBBBBB', 'PAID', '2026-12-01'),
        order(open, 'CCCCCCCCCC', 'PENDING_PAYMENT', '2026-12-05'),
        order(closed, 'DDDDDDDDDD', 'CANCELLED', '2026-12-06'),
        order(refunded, 'FFFFFFFFFF', 'PARTIALLY_REFUNDED', '2026-12-07'),
        order(
          swapDelta,
          'EEEEEEEEEE',
          'PENDING_PARENT',
          '2026-12-08',
          `, 'SWAP_DELTA', '${SWAPPED_FROM_ITEM}'`,
        ),
        item(paidOld, 'p-dup'),
        item(paidNew, 'p-dup'),
        item(paidNew, 'p-paid'),
        item(open, 'p-open'),
        item(closed, 'p-closed'),
        item(refunded, 'p-refunded', 'REFUNDED'),
        item(refunded, 'p-kept'),
        item(refunded, 'p-credited', 'CREDITED_INELIGIBLE'),
      ].join('; '),
    );
    const up = dbmate(through0029(), 'up');
    expect(up.status, up.out).toBe(0);
    expect(
      psql(
        `SELECT string_agg(h.program_id || '@' || o.order_ref, ',' ORDER BY h.program_id) FROM commerce.order_hold h JOIN commerce."order" o ON o.id = h.order_id WHERE h.applicant_id = '${applicant}'`,
      ),
    ).toBe(
      'p-dup@PRM-2027-BBBBBBBBBB,p-kept@PRM-2027-FFFFFFFFFF,p-open@PRM-2027-CCCCCCCCCC,p-paid@PRM-2027-BBBBBBBBBB,p-swap@PRM-2027-EEEEEEEEEE',
    );
  }, 400_000);
});
