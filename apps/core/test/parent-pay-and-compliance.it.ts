import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { pgErrorCode } from '@prometheus/db';
import {
  FieldDigester,
  KyselyComplianceStore,
  verifyComplianceChains,
} from '../src/modules/compliance/index.js';
import {
  call,
  completedAccount,
  minorAck,
  openHarness,
  randomIp,
  type Harness,
  type Session,
} from './support/core-it.js';
import { adminSql, attestations, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T4-G6] Parent payment APIs, live price re-validation and the WORM compliance chain (ENG-T4 §4.2, §2.5):
 *  - /pay/resolve: localized summary + `no-store` / `no-referrer` on an active link; `410 LINK_GONE` with zero personal
 *    data after consumption, revocation or the 24 h WF-18 expiry;
 *  - /pay/checkout: <18 guardian fields (422), EU IP + EU card -> 403 with a persisted REJECTED evidence row, and
 *    `409 PRICE_CHANGED` (reservations + PaymentIntent amount updated) when a reserved credit expired after the link
 *    was created, then success with the new `priced_sha256`;
 *  - app_core can never UPDATE / DELETE `compliance.*` (42501); `chain-verify` passes before AND after redaction;
 *    U-2 of a PAID account leaves 0 applicant PII, the tax totals and unbroken chains; an unpaid account 0 residue.
 */
describe('[T4-G6] parent pay, price re-validation and the compliance WORM chain', () => {
  let h: Harness;
  let cat: Catalog;
  let digester: FieldDigester;
  beforeAll(async () => {
    h = await openHarness({ STRIPE_WEBHOOK_AWAIT_MS: '15000' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    digester = new FieldDigester(
      readFileSync(join(process.env['SECRETS_DIR'] ?? '', 'compliance_digest_key'), 'utf8').trimEnd(),
    );
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);

  const chains = () => verifyComplianceChains(new KyselyComplianceStore(h.runtime.db, digester), digester);

  const parentLink = async (s: Session, items = [cat.t1, cat.t3]) => {
    const q = await c.quoteOk(s, items);
    const r = await call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: q['quote_id'] },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const url = String(r.body['share_url']);
    expect(url).toMatch(/^https:\/\/pay\.prometheusedu\.eu\/p\/#[A-Za-z0-9_-]{43}$/);
    return { orderId: String(r.body['order_id']), token: url.split('#')[1] ?? '', quote: q };
  };

  const resolve = (token: string, ip = randomIp()) =>
    call(h, 'POST', '/api/v1/pay/resolve', { body: { token }, ip });

  const checkout = (
    token: string,
    pricedSha256: unknown,
    over: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) =>
    call(h, 'POST', '/api/v1/pay/checkout', {
      body: {
        token,
        locale: 'en',
        priced_sha256: pricedSha256,
        attestations: attestations('en'),
        idempotency_key: randomUUID(),
        ...over,
      },
      headers: { 'x-test-ip-country': 'AZ', ...headers },
    });

  it('/pay/resolve: localized summary with no-store / no-referrer; 410 with zero PII after consume / revoke / expiry', async () => {
    const s = await completedAccount(h, 'pay-resolve');
    const link = await parentLink(s);
    const ok = await resolve(link.token);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(ok.headers.get('referrer-policy')).toBe('no-referrer');
    expect(ok.body).toMatchObject({
      student_full_name: 'Aysel Mammadova',
      priced_sha256: link.quote['priced_sha256'],
      requires_guardian: false,
      locale_default: 'en',
      vat_block_state: 'BETA_BANK_WITHHOLDING_NOTICE',
    });
    expect((ok.body['lines'] as unknown[]).length).toBe(2);

    // revocation (regenerate): the old token is gone, the new one resolves
    const regen = await call(h, 'POST', `/api/v1/orders/${link.orderId}/share-link/regenerate`, {
      token: s.accessToken,
      idem: true,
    });
    expect(regen.status).toBe(201);
    const gone = await resolve(link.token);
    expect(gone.status).toBe(410);
    expect(gone.body['code']).toBe('LINK_GONE');
    expect(gone.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify(gone.body)).not.toMatch(/Aysel|Mammadova|@|order_ref/);
    const fresh = String(regen.body['share_url']).split('#')[1] ?? '';
    expect((await resolve(fresh)).status).toBe(200);

    // consumption: pay -> the link is CONSUMED -> 410
    const ready = await checkout(fresh, link.quote['priced_sha256']);
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect(String(ready.body['payment_intent_client_secret'])).toMatch(/^pi_fake_/);
    const order = await c.orderRow(link.orderId);
    await c.pay(order.provider_payment_intent_id ?? '');
    expect((await c.orderRow(link.orderId)).status).toBe('PAID');
    const consumed = await resolve(fresh);
    expect(consumed.status).toBe(410);
    expect(JSON.stringify(consumed.body)).not.toMatch(/Aysel|Mammadova/);

    // 24 h WF-18 expiry (time travel)
    const t = await completedAccount(h, 'pay-expiry');
    const expiring = await parentLink(t);
    await c.timeTravel(25);
    expect((await resolve(expiring.token)).status).toBe(410);
    const expired = await c.orderRow(expiring.orderId);
    expect(expired.status).toBe('CANCELLED');
    expect(expired.close_reason).toBe('LINK_EXPIRED');
  });

  it('invalid tokens are tarpitted per IP (>= 5 misses / 10 min -> 429)', async () => {
    const ip = randomIp();
    for (let i = 0; i < 5; i += 1) expect((await resolve('A'.repeat(43), ip)).status).toBe(410);
    expect((await resolve('B'.repeat(43), ip)).status).toBe(429);
  });

  it('/pay/checkout: <18 needs guardian checkbox + name + email (422); EU IP + EU card -> 403 + REJECTED evidence', async () => {
    const minor = await completedAccount(h, 'pay-minor', {
      dob: '2010-02-15',
      minor_notice_ack: minorAck(),
    });
    const link = await parentLink(minor);
    expect((await resolve(link.token)).body['requires_guardian']).toBe(true);
    const missing = await checkout(link.token, link.quote['priced_sha256']);
    expect(missing.status).toBe(422);
    expect(missing.body['code']).toBe('ATTESTATION_MISSING');
    const noGuardian = await checkout(link.token, link.quote['priced_sha256'], {
      attestations: attestations('en', true),
    });
    expect(noGuardian.status).toBe(422);
    expect(noGuardian.body['code']).toBe('GUARDIAN_REQUIRED');
    const ok = await checkout(link.token, link.quote['priced_sha256'], {
      attestations: attestations('en', true),
      guardian: { name: 'Leyla Mammadova', email: 'leyla.guardian@example.test' },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const order = await c.orderRow(link.orderId);
    expect(order.requires_guardian).toBe(true);
    expect(order.guardian_email).toBe('leyla.guardian@example.test');

    // the payer tries an EU card (declined), then retries from an EU IP: refused + REJECTED evidence persisted
    c.fake().confirm(order.provider_payment_intent_id ?? '', { outcome: 'declined', cardCountry: 'DE' });
    const eu = await checkout(
      link.token,
      link.quote['priced_sha256'],
      {
        attestations: attestations('en', true),
        guardian: { name: 'Leyla Mammadova', email: 'leyla.guardian@example.test' },
      },
      { 'x-test-ip-country': 'DE' },
    );
    expect(eu.status).toBe(403);
    expect(eu.body['code']).toBe('EU_RESIDENCY_NOT_SUPPORTED');
    const rejected = await h.runtime.db
      .selectFrom('compliance.non_eu_vat_evidence')
      .select(['outcome', 'ip_country', 'card_bin_country', 'declared_residency'])
      .where('order_id', '=', link.orderId)
      .where('outcome', '=', 'REJECTED')
      .execute();
    expect(rejected).toEqual([
      { outcome: 'REJECTED', ip_country: 'DE', card_bin_country: 'DE', declared_residency: 'AZ' },
    ]);
  });

  it('[S-2b] the confirmed offer is honoured as frozen: a reserved credit expiring after link creation re-prices nothing', async () => {
    // S-2b replaces the 409 PRICE_CHANGED re-price of the parent checkout: the price, the catalog snapshot and the
    // credits the student confirmed are final; only the live catalog gate is re-checked
    const s = await completedAccount(h, 'pay-reprice');
    // a SWAP_CREDIT root that expires a few seconds from now (append-only ledger: created_at backdated by the migrator)
    const rootId = randomUUID();
    adminSql(`INSERT INTO commerce.credit_ledger (id, applicant_id, credit_type, status, amount_eur_cents, root_id, season_code,
      reason_code, created_at, expires_at) VALUES ('${rootId}', '${s.applicantId}', 'SWAP_CREDIT', 'AVAILABLE', 2000, '${rootId}',
      '2027-FALL', 'PRE_PREFILL_SWAP_CREDIT', now() - interval '12 months' + interval '8 seconds', now())`);
    const link = await parentLink(s);
    expect(link.quote['swap_credit_used_eur_cents']).toBe(2000);
    const first = await checkout(link.token, link.quote['priced_sha256']);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const intentId = (await c.orderRow(link.orderId)).provider_payment_intent_id ?? '';
    const before = await c.fake().retrievePaymentFacts(intentId);
    await new Promise((r) => setTimeout(r, 9_000));
    const again = await checkout(link.token, link.quote['priced_sha256']);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body['priced_sha256']).toBe(link.quote['priced_sha256']);
    const order = await c.orderRow(link.orderId);
    expect(order.priced_sha256).toBe(link.quote['priced_sha256']);
    expect(order.provider_payment_intent_id).toBe(intentId);
    expect(c.fake().status(intentId)).toBe('requires_payment_method');
    expect((await c.fake().retrievePaymentFacts(intentId)).amountCents).toBe(before.amountCents);
    // [M-3] while the payment is processing, nothing can be re-signed
    c.fake().confirm(intentId, { outcome: 'processing' });
    const busy = await checkout(link.token, link.quote['priced_sha256']);
    expect(busy.status).toBe(409);
    expect(busy.body['code']).toBe('PAYMENT_IN_PROGRESS'); // a stable code, not a detail prefix
    expect(busy.body['detail']).not.toContain('STATE_CONFLICT');
  });

  it('compliance.* is WORM for app_core (42501); chain-verify passes before and after redaction', async () => {
    const db = h.runtime.db;
    const code = async (work: () => Promise<unknown>) => {
      try {
        await work();
        return 'OK';
      } catch (error) {
        return pgErrorCode(error);
      }
    };
    expect(
      await code(() => sql`UPDATE compliance.checkout_attestation_log SET client_ip = NULL`.execute(db)),
    ).toBe('42501');
    expect(await code(() => sql`DELETE FROM compliance.checkout_attestation_log`.execute(db))).toBe('42501');
    expect(
      await code(() => sql`UPDATE compliance.non_eu_vat_evidence SET outcome = 'ACCEPTED'`.execute(db)),
    ).toBe('42501');
    expect(await code(() => sql`DELETE FROM compliance.non_eu_vat_evidence`.execute(db))).toBe('42501');
    expect(
      await code(() => sql`UPDATE compliance.chain_head SET record_sha256 = repeat('1', 64)`.execute(db)),
    ).toBe('42501');
    expect(await code(() => sql`TRUNCATE compliance.checkout_attestation_log`.execute(db))).toBe('42501');
    expect(await code(() => sql`SELECT * FROM compliance.privileged_redaction_guard`.execute(db))).toBe(
      '42501',
    );

    const before = await chains();
    expect(
      before.every((r) => r.ok),
      JSON.stringify(before),
    ).toBe(true);
    expect(before.map((r) => r.records).every((n) => n > 0)).toBe(true);
    // redact one order's PII through the SECURITY DEFINER function; the chains still verify
    const { orderId } = await c.placeOrder(await c.buyer('pay-redact'), [cat.t1, cat.t3]);
    // migration 0006: the application role may no longer call the redaction function (the U-2 cascade, M-C, is its
    // only application path); redaction is an ops / superuser act
    await expect(
      h.runtime.commerce.compliance.redactOrderPii(orderId, 'GDPR erasure request'),
    ).rejects.toMatchObject({ code: '42501' });
    expect(adminSql(`SELECT compliance.redact_order_pii('${orderId}'::uuid, 'GDPR erasure request')`)).toBe(
      '2',
    );
    const row = await db
      .selectFrom('compliance.checkout_attestation_log')
      .select(['client_ip', 'user_agent', 'redacted_at', 'redaction_reason'])
      .where('order_id', '=', orderId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      client_ip: null,
      user_agent: null,
      redaction_reason: 'GDPR erasure request',
    });
    const after = await chains();
    expect(
      after.every((r) => r.ok),
      JSON.stringify(after),
    ).toBe(true);
    expect(after.find((r) => r.table === 'checkout_attestation_log')?.redacted).toBeGreaterThanOrEqual(1);
  });

  it('[U-2 / M-C] a PAID account is erased: 0 plaintext PII, the accounting row and the unbroken chains stay; an open order is closed first', async () => {
    const email = `u2.paid.${randomUUID().slice(0, 8)}@example.test`;
    const s = await completedAccount(h, 'u2-paid', { full_name_latin: 'Rashad Quliyev' });
    await h.runtime.db
      .updateTable('identity.applicant')
      .set({ personal_email: email })
      .where('id', '=', s.applicantId)
      .execute();
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    await c.pay(intentId, { payerEmail: email });
    await c.settle();
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    const before = await c.orderRow(orderId);
    expect(before.payer_email).toBe(email);
    const del = await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } });
    expect(del.status, JSON.stringify(del.body)).toBe(204);
    const after = await c.orderRow(orderId);
    expect(after).toMatchObject({
      applicant_id: null,
      guardian_name: null,
      guardian_email: null,
      payer_email: null,
      status: 'PAID',
      gross_eur_cents: before.gross_eur_cents,
      vat_eur_cents: before.vat_eur_cents,
      net_eur_cents: before.net_eur_cents,
    });
    expect(await piiResidue([s.applicantId, email, 'Rashad', 'Quliyev'])).toEqual([]);
    const afterChains = await chains();
    expect(
      afterChains.every((r) => r.ok),
      JSON.stringify(afterChains),
    ).toBe(true);

    const u = await completedAccount(h, 'u2-unpaid', { full_name_latin: 'Nigar Aliyeva' });
    const open = await c.placeOrder(u, [cat.t1, cat.t3]);
    const del2 = await call(h, 'DELETE', '/api/v1/account', {
      token: u.accessToken,
      body: { confirm: true },
    });
    expect(del2.status, JSON.stringify(del2.body)).toBe(204);
    // D2 closed the open order (OPS) and cancelled its PaymentIntent before the erasure
    expect(await c.orderRow(open.orderId)).toMatchObject({
      status: 'CANCELLED',
      close_reason: 'OPS',
      applicant_id: null,
    });
    expect(c.fake().status(open.intentId)).toBe('canceled');
    expect(await piiResidue([u.applicantId, 'Nigar', 'Aliyeva'])).toEqual([]);

    // control: an account without any commerce row is still deleted
    const clean = await completedAccount(h, 'u2-clean', { full_name_latin: 'Tahmina Cavadzade' });
    expect(
      (await call(h, 'DELETE', '/api/v1/account', { token: clean.accessToken, body: { confirm: true } }))
        .status,
    ).toBe(204);
    expect(await piiResidue([clean.applicantId, 'Tahmina', 'Cavadzade'])).toEqual([]);
  });

  /** Every readable table of the app schemas (dbos_core included) searched for the needles. */
  async function piiResidue(needles: readonly string[]): Promise<string[]> {
    const tables = await sql<{ schema: string; name: string }>`
      SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
       WHERE table_type = 'BASE TABLE'
         AND table_schema IN ('identity', 'intake', 'matching', 'econ', 'commerce', 'compliance', 'apps', 'dbos_core')
         AND has_table_privilege(quote_ident(table_schema) || '.' || quote_ident(table_name), 'SELECT')`.execute(
      h.runtime.db,
    );
    const hits: string[] = [];
    for (const t of tables.rows) {
      for (const needle of needles) {
        const { rows } = await sql<{ n: string }>`
          SELECT count(*) AS n FROM ${sql.table(`${t.schema}.${t.name}`)} AS x
           WHERE strpos(lower(row_to_json(x)::text), lower(${needle})) > 0`.execute(h.runtime.db);
        if (Number(rows[0]?.n) > 0) hits.push(`${t.schema}.${t.name} <- ${needle}`);
      }
    }
    return hits;
  }
});
