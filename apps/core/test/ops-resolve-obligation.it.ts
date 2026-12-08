import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { OpsRoleError, connectAsOps, isL0Held, pgErrorCode, runTx, type Database } from '@prometheus/db';
import { loadOpsConfig } from '@prometheus/config';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { itConnection } from '@prometheus/db/testing';
import {
  ObligationResolver,
  createResolutionStore,
  ObligationWriter,
  guardPaymentsAgainstL0,
  type SettleArgs,
} from '../src/modules/commerce/index.js';
import { parseResolveArgs } from '../src/cli/resolve-args.js';
import { openHarness, type Harness } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

const OPS_LOGIN = 'ops_it_login';
const OPS_PASSWORD = 'ops_it_login_pw';

/**
 * [T4-G2][P-ops] `ops:resolve-obligation` against real Postgres (consult item 3): the full two-step path as a LOGIN
 * role that is a member of `ops_admin`, every refusal rule (R-6 / R-7 / R-11 / M-s), the CAS that makes the
 * out-of-transaction Stripe read safe, and the failing controls (REVOKE of either SECURITY DEFINER helper, no broad
 * INSERT grant, helper without L0).
 */
describe('[T4-G2][P-ops] ops:resolve-obligation', () => {
  let h: Harness;
  let cat: Catalog;
  let ops: Database;
  let resolver: ObligationResolver;
  const logs: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    adminSql(
      `DO $b$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OPS_LOGIN}') THEN
         CREATE ROLE ${OPS_LOGIN} LOGIN PASSWORD '${OPS_PASSWORD}'; END IF; END $b$;
       GRANT ops_admin TO ${OPS_LOGIN} WITH INHERIT FALSE, SET TRUE;
       ALTER ROLE ${OPS_LOGIN} SET statement_timeout = '10s';
       ALTER ROLE ${OPS_LOGIN} SET idle_in_transaction_session_timeout = '15s'`,
    );
    const conn = itConnection('app_core');
    ops = await connectAsOps({ ...conn, user: OPS_LOGIN, password: OPS_PASSWORD, maxConnections: 3 });
    const ids = createUuidV7Generator(systemClock);
    const log = (e: Record<string, unknown>) => logs.push(e);
    const writer = new ObligationWriter(ids, log);
    resolver = new ObligationResolver({
      store: createResolutionStore({ db: ops, writer, ids, log }),
      payments: guardPaymentsAgainstL0(h.runtime.adapters.stripeFake),
      writer,
      ids,
      log,
    });
  });
  afterAll(async () => {
    await ops?.destroy();
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;

  /** A FAILED order whose refund the vendor failed: FULL_REFUND is MANUAL_PAYOUT_REQUIRED, credits stay RESERVED. */
  const manual = async (tag: string) => {
    const s = await c.buyer(tag);
    await c.earn(s.applicantId, 'SWAP_CREDIT', 2300);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    c.fake().tamper(intentId, { amountCents: 100n, pricedSha256: '0'.repeat(64) });
    c.fake().setNextRefundStatus('failed');
    try {
      await c.pay(intentId);
      await c.approveRefunds();
    } finally {
      c.fake().setNextRefundStatus('succeeded');
    }
    const ob = (await c.obligations(orderId)).find((o) => o.kind === 'FULL_REFUND');
    expect(ob?.status).toBe('MANUAL_PAYOUT_REQUIRED');
    return { s, orderId, intentId, obligationId: ob?.id ?? '' };
  };

  const settleArgs = (over: Partial<SettleArgs> = {}): SettleArgs => ({
    resolution: 'PAID_MANUALLY',
    externalRef: 'wise:123456789',
    noteCode: 'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
    ticketRef: 'OPS-42',
    payeeVerifiedSameAsPayer: true,
    ...over,
  });

  const obRow = (id: string) =>
    db()
      .selectFrom('commerce.settlement_obligation')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  const auditActions = async (id: string) =>
    (
      await db()
        .selectFrom('commerce.settlement_resolution_audit')
        .select('action')
        .where('obligation_id', '=', id)
        .orderBy('created_at')
        .execute()
    ).map((a) => a.action);

  it('[R-2][R-6] claim -> settle: audited, SUCCEEDED, credits released after the repaid FAILED order, mail delivered by the driver', async () => {
    const m = await manual('ops-full');
    const claimed = await resolver.claim(m.obligationId, 'finance.anna');
    expect(claimed).toEqual({ ok: true, action: 'CLAIM', creditsReleased: false });
    expect((await obRow(m.obligationId)).ops_resolution).toBe('CLAIM_IN_PROGRESS');
    expect((await obRow(m.obligationId)).status).toBe('MANUAL_PAYOUT_REQUIRED');
    // a claim does not release anything: the money has not moved yet
    expect((await c.heads(m.s.applicantId)).map((x) => x.status)).toEqual(['RESERVED']);

    const sendSpy = vi.spyOn(h.runtime.adapters.mail, 'send');
    try {
      const settled = await resolver.settle(m.obligationId, 'finance.anna', settleArgs());
      expect(settled).toEqual({ ok: true, action: 'SETTLE', creditsReleased: true });
      const row = await obRow(m.obligationId);
      expect([row.status, row.ops_resolution]).toEqual(['SUCCEEDED', 'PAID_MANUALLY']);
      expect((await c.heads(m.s.applicantId)).map((x) => x.status)).toEqual(['AVAILABLE']);
      expect(await auditActions(m.obligationId)).toEqual(['CLAIM', 'SETTLE']);
      // the failed-refund mail was enqueued through the SECURITY DEFINER helper and the driver understands its shape
      const mail = (await c.obligations(m.orderId)).find(
        (o) => o.dedupe_key === `mail:failed-refund:${m.obligationId}`,
      );
      expect(mail).toMatchObject({ kind: 'SEND_RECEIPT', reason_code: 'FAILED_REFUND', status: 'PENDING' });
      await c.makeDue();
      await c.settle();
      expect((await obRow(mail?.id ?? '')).status).toBe('SUCCEEDED');
      await c.flushMail();
      expect(sendSpy).toHaveBeenCalled();
    } finally {
      sendSpy.mockRestore();
    }
    // a second settle is refused: the resolved obligation is immutable (R-6)
    expect(await resolver.settle(m.obligationId, 'finance.anna', settleArgs())).toEqual({
      ok: false,
      refusal: 'ALREADY_RESOLVED',
    });
    // the late vendor success after a manual settlement is a P0, never a reopen
    expect(
      await db()
        .selectFrom('commerce.settlement_obligation')
        .select('ops_resolution')
        .where('id', '=', m.obligationId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ ops_resolution: 'PAID_MANUALLY' });
  });

  it('[R-7] a lost or open dispute and a covering refund block both the claim and PAID_MANUALLY; won and failed refunds do not', async () => {
    const lost = await manual('ops-lost');
    c.fake().seedDispute(lost.intentId, `dp_it_${randomUUID().slice(0, 12)}`, 'lost', 100n);
    expect(await resolver.claim(lost.obligationId, 'finance.anna')).toEqual({
      ok: false,
      refusal: 'BLOCKED_BY_DISPUTE',
    });
    const covered = await manual('ops-covered');
    c.fake().seedExternalRefund(covered.intentId, 100n, 'succeeded');
    expect(await resolver.claim(covered.obligationId, 'finance.anna')).toEqual({
      ok: false,
      refusal: 'BLOCKED_BY_COVERING_REFUND',
    });
    const won = await manual('ops-won');
    c.fake().seedDispute(won.intentId, `dp_it_${randomUUID().slice(0, 12)}`, 'won', 100n);
    expect((await resolver.claim(won.obligationId, 'finance.anna')).ok).toBe(true);
    // the same facts re-checked at --settle: a dispute that opened after the claim blocks the payout
    c.fake().seedDispute(won.intentId, `dp_it_${randomUUID().slice(0, 12)}`, 'needs_response', 100n);
    expect(await resolver.settle(won.obligationId, 'finance.anna', settleArgs())).toEqual({
      ok: false,
      refusal: 'BLOCKED_BY_DISPUTE',
    });
    expect((await obRow(won.obligationId)).ops_resolution).toBe('CLAIM_IN_PROGRESS');
    expect(await auditActions(lost.obligationId)).toEqual([]);
  });

  it('[R-11][M-s] payee verification, note/resolution pairing, ticket and external-ref formats (IBAN-shaped refs never reach the audit table)', async () => {
    const m = await manual('ops-rules');
    expect((await resolver.claim(m.obligationId, 'finance.anna')).ok).toBe(true);
    const refusal = async (over: Partial<SettleArgs>) => {
      const r = await resolver.settle(m.obligationId, 'finance.anna', settleArgs(over));
      return r.ok ? 'OK' : r.refusal;
    };
    expect(await refusal({ payeeVerifiedSameAsPayer: false })).toBe('PAYEE_NOT_VERIFIED');
    expect(await refusal({ externalRef: 'lhv:EE382200221020145685' })).toBe('EXTERNAL_REF_INVALID');
    expect(await refusal({ externalRef: 'EE382200221020145685' })).toBe('EXTERNAL_REF_INVALID');
    expect(await refusal({ ticketRef: 'JIRA-1' })).toBe('TICKET_REF_INVALID');
    expect(await refusal({ noteCode: 'CHARGEBACK_LOSS_ACCEPTED' })).toBe('NOTE_CODE_MISMATCH');
    expect(await refusal({ externalRef: 're_abcdefgh12' })).toBe('EXTERNAL_REF_PREFIX_MISMATCH');
    expect(
      await refusal({
        resolution: 'SETTLED_VIA_CHARGEBACK',
        noteCode: 'CHARGEBACK_LOSS_ACCEPTED',
        externalRef: 'dp_abcdefgh12',
      }),
    ).toBe('VENDOR_FACTS_MISMATCH');
    expect(
      await refusal({
        resolution: 'UNKNOWN_ORDER_REFUNDED',
        noteCode: 'DUPLICATE_OR_TEST_UNKNOWN_ORDER',
        externalRef: 're_abcdefgh12',
      }),
    ).toBe('RESOLUTION_REQUIRES_NO_ORDER');
    expect((await resolver.claim(m.obligationId, 'x')).ok).toBe(false); // operator too short
    // the database refuses the same IBAN-shaped value on its own (CHECK on the append-only audit table)
    await expect(
      runTx(
        ops,
        'DEFAULT',
        (trx) =>
          sql`INSERT INTO commerce.settlement_resolution_audit
                (obligation_id, action, operator_id, resolution, external_ref, note_code, payee_verified_same_as_payer)
              VALUES (${m.obligationId}::uuid, 'SETTLE', 'finance.anna', 'PAID_MANUALLY',
                      'lhv:EE382200221020145685', 'BANK_TRANSFER_CONFIRMED_BY_FINANCE', true)`.execute(trx),
        { localRole: 'ops_admin' },
      ),
    ).rejects.toMatchObject({ code: '23514' });
    expect(await auditActions(m.obligationId)).toEqual(['CLAIM']);
  });

  it('abort-claim releases the claim, is audited, and a new claim is possible; an unclaimed or foreign state is refused', async () => {
    const m = await manual('ops-abort');
    expect(await resolver.abortClaim(m.obligationId, 'finance.anna')).toEqual({
      ok: false,
      refusal: 'NOT_CLAIMED',
    });
    expect(await resolver.settle(m.obligationId, 'finance.anna', settleArgs())).toEqual({
      ok: false,
      refusal: 'NOT_CLAIMED',
    });
    expect((await resolver.claim(m.obligationId, 'finance.anna')).ok).toBe(true);
    expect(await resolver.claim(m.obligationId, 'finance.bob')).toEqual({
      ok: false,
      refusal: 'ALREADY_CLAIMED',
    });
    expect((await resolver.abortClaim(m.obligationId, 'finance.bob')).ok).toBe(true);
    expect((await obRow(m.obligationId)).ops_resolution).toBeNull();
    expect((await resolver.claim(m.obligationId, 'finance.bob')).ok).toBe(true);
    expect(await auditActions(m.obligationId)).toEqual(['CLAIM', 'ABORT_CLAIM', 'CLAIM']);
    // a pending (non-manual) obligation is not claimable
    const paidOrder = await c.buyer('ops-nonmanual');
    const { orderId } = await c.placeOrder(paidOrder, [cat.t2, cat.t3]);
    const close = await h.runtime.commerce.orders.requestClose(orderId, 'WINDOW_EXPIRED');
    expect(await resolver.claim(close ?? '', 'finance.anna')).toEqual({
      ok: false,
      refusal: 'NOT_MANUAL_PAYOUT_REQUIRED',
    });
  });

  it('[CAS] anything that moves the obligation between the Stripe read and the transaction makes the command refuse (STALE_SNAPSHOT)', async () => {
    const m = await manual('ops-cas');
    const list = vi.spyOn(h.runtime.adapters.stripeFake, 'listRefunds').mockImplementationOnce((pi) => {
      // the "Stripe call" takes long enough for the driver to touch the row
      adminSql(
        `UPDATE commerce.settlement_obligation SET updated_at = now() + interval '1 second' WHERE id = '${m.obligationId}'`,
      );
      return Promise.resolve([]).then(() => {
        void pi;
        return [];
      });
    });
    try {
      expect(await resolver.claim(m.obligationId, 'finance.anna')).toEqual({
        ok: false,
        refusal: 'STALE_SNAPSHOT',
      });
    } finally {
      list.mockRestore();
    }
    expect((await obRow(m.obligationId)).ops_resolution).toBeNull();
    expect(await auditActions(m.obligationId)).toEqual([]);
    expect((await resolver.claim(m.obligationId, 'finance.anna')).ok).toBe(true);
  });

  it('[consult 9.5] Stripe is called outside L0, never inside the transaction', async () => {
    const m = await manual('ops-no-l0');
    const seen: boolean[] = [];
    const a = vi.spyOn(h.runtime.adapters.stripeFake, 'listDisputes').mockImplementation(() => {
      seen.push(isL0Held());
      return Promise.resolve([]);
    });
    try {
      await resolver.claim(m.obligationId, 'finance.anna');
    } finally {
      a.mockRestore();
    }
    expect(seen).toEqual([false]);
  });

  it('[P-ops controls] REVOKE of either SECURITY DEFINER helper stops the path with 42501; no broad INSERT grant; the lock helper needs L0', async () => {
    const m = await manual('ops-revoke');
    const grantLock = 'commerce.ops_lock_applicant_for_obligation(uuid)';
    adminSql(`REVOKE EXECUTE ON FUNCTION ${grantLock} FROM ops_admin`);
    try {
      await expect(resolver.claim(m.obligationId, 'finance.anna')).rejects.toSatisfy(
        (e: unknown) => pgErrorCode(e) === '42501',
      );
    } finally {
      adminSql(`GRANT EXECUTE ON FUNCTION ${grantLock} TO ops_admin`);
    }
    expect((await resolver.claim(m.obligationId, 'finance.anna')).ok).toBe(true);
    adminSql('REVOKE EXECUTE ON FUNCTION commerce.ops_enqueue_mail(uuid, text) FROM ops_admin');
    try {
      await expect(resolver.settle(m.obligationId, 'finance.anna', settleArgs())).rejects.toSatisfy(
        (e: unknown) => pgErrorCode(e) === '42501',
      );
    } finally {
      adminSql('GRANT EXECUTE ON FUNCTION commerce.ops_enqueue_mail(uuid, text) TO ops_admin');
    }
    // the failed settle rolled back completely: still claimed, nothing released, no audit row for it
    expect((await obRow(m.obligationId)).ops_resolution).toBe('CLAIM_IN_PROGRESS');
    expect(await auditActions(m.obligationId)).toEqual(['CLAIM']);
    expect((await c.heads(m.s.applicantId)).map((x) => x.status)).toEqual(['RESERVED']);
    expect((await resolver.settle(m.obligationId, 'finance.anna', settleArgs())).ok).toBe(true);

    await expect(
      runTx(
        ops,
        'COMMERCE',
        (trx) =>
          sql`INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, reason_code)
              VALUES (gen_random_uuid(), ${`forged:${randomUUID()}`}, 'FULL_REFUND', 'FORGED')`.execute(trx),
        { localRole: 'ops_admin' },
      ),
    ).rejects.toSatisfy((e: unknown) => pgErrorCode(e) === '42501');

    await expect(
      runTx(
        ops,
        'DEFAULT',
        (trx) => sql`SELECT commerce.ops_lock_applicant_for_obligation(${m.obligationId}::uuid)`.execute(trx),
        { localRole: 'ops_admin' },
      ),
    ).rejects.toMatchObject({ code: '55000', message: expect.stringContaining('L0_NOT_HELD') as unknown });
  });

  it('[consult-3 Q1] any operator may settle after another operator claimed; both audit rows carry their own operator_id', async () => {
    const m = await manual('ops-two-ops');
    expect((await resolver.claim(m.obligationId, 'finance.alice')).ok).toBe(true);
    expect((await resolver.settle(m.obligationId, 'finance.bob', settleArgs())).ok).toBe(true);
    const rows = await db()
      .selectFrom('commerce.settlement_resolution_audit')
      .select(['action', 'operator_id'])
      .where('obligation_id', '=', m.obligationId)
      .orderBy('created_at')
      .execute();
    expect(rows).toEqual([
      { action: 'CLAIM', operator_id: 'finance.alice' },
      { action: 'SETTLE', operator_id: 'finance.bob' },
    ]);
  });

  it('[consult-3 Q6] the ops login holds ops_admin with INHERIT FALSE, SET TRUE: without the explicit SET LOCAL ROLE the helper is 42501', async () => {
    const m = await manual('ops-noinherit');
    expect(
      adminSql(
        `SELECT inherit_option::text || ',' || set_option::text FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE r.rolname = 'ops_admin' AND u.rolname = '${OPS_LOGIN}'`,
      ),
    ).toBe('false,true');
    // failing control: the same call without localRole (what the resolver would do if it forgot SET LOCAL ROLE)
    await expect(
      runTx(ops, 'COMMERCE', (trx) =>
        sql`SELECT commerce.ops_lock_applicant_for_obligation(${m.obligationId}::uuid)`.execute(trx),
      ),
    ).rejects.toSatisfy((e: unknown) => pgErrorCode(e) === '42501');
    expect((await resolver.claim(m.obligationId, 'finance.anna')).ok).toBe(true);
  });

  /** A scratch LOGIN role per case; always dropped, so no role leaks into the shared IT database. */
  const withLogin = async (name: string, grants: string, fn: () => Promise<void>): Promise<void> => {
    adminSql(`CREATE ROLE ${name} LOGIN PASSWORD '${OPS_PASSWORD}'`);
    try {
      adminSql(grants);
      await fn();
    } finally {
      adminSql(`DROP OWNED BY ${name}; DROP ROLE ${name}`);
    }
  };
  const loginAs = (name: string) =>
    connectAsOps({ ...itConnection('app_core'), user: name, password: OPS_PASSWORD, maxConnections: 1 });

  it('[consult-3 Q6][R-2] a login that INHERITs ops_admin, or can reach app_core / wiki_writer, is refused (and a correct one is accepted)', async () => {
    await withLogin(
      'ops_it_inherit',
      'GRANT ops_admin TO ops_it_inherit WITH INHERIT TRUE, SET TRUE',
      async () => {
        await expect(loginAs('ops_it_inherit')).rejects.toThrow(/inherits ops_admin/);
      },
    );
    await withLogin(
      'ops_it_noset',
      'GRANT ops_admin TO ops_it_noset WITH INHERIT FALSE, SET TRUE',
      async () => {
        const conn = await loginAs('ops_it_noset');
        await conn.destroy();
      },
    );
    for (const role of ['app_core', 'wiki_writer']) {
      const name = `ops_it_${role}`;
      await withLogin(
        name,
        `GRANT ops_admin TO ${name} WITH INHERIT FALSE, SET TRUE; GRANT ${role} TO ${name} WITH INHERIT FALSE, SET TRUE`,
        async () => {
          await expect(loginAs(name)).rejects.toThrow(/app_core or wiki_writer/);
        },
      );
    }
    await withLogin('ops_it_nogrant', 'SELECT 1', async () => {
      await expect(loginAs('ops_it_nogrant')).rejects.toThrow(/direct membership of ops_admin/);
    });
  });

  it('[R-2] the audit row records the database login (session_user), which the CLI cannot choose', async () => {
    const m = await manual('ops-login');
    expect((await resolver.claim(m.obligationId, 'finance.carol')).ok).toBe(true);
    const row = await db()
      .selectFrom('commerce.settlement_resolution_audit')
      .select(['operator_id', 'login_role'])
      .where('obligation_id', '=', m.obligationId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ operator_id: 'finance.carol', login_role: OPS_LOGIN });
    // failing control: naming the column is 42501 for ops_admin (no column-level INSERT privilege on it)
    await expect(
      runTx(
        ops,
        'COMMERCE',
        (trx) =>
          sql`INSERT INTO commerce.settlement_resolution_audit (obligation_id, action, operator_id, note_code, login_role)
              VALUES (${m.obligationId}::uuid, 'ABORT_CLAIM', 'finance.carol', 'CLAIM_RELEASED_BY_OPERATOR', 'someone_else')`.execute(
            trx,
          ),
        { localRole: 'ops_admin' },
      ),
    ).rejects.toSatisfy((e: unknown) => pgErrorCode(e) === '42501');
  });

  it('refuses the wrong login: app_core / non-members are never an ops connection, and the config refuses app_core', async () => {
    const conn = itConnection('app_core');
    await expect(connectAsOps({ ...conn, user: 'app_core' })).rejects.toBeInstanceOf(OpsRoleError);
    expect(() =>
      loadOpsConfig({
        INFRA_PROFILE: 'local',
        OPS_DATABASE_URL: 'postgres://app_core:x@localhost:5432/db',
        SECRETS_DIR: '/s',
      }),
    ).toThrow(/app_core/);
    expect(
      parseResolveArgs(['--claim', '--obligation', randomUUID(), '--operator', 'finance.anna']).action,
    ).toBe('CLAIM');
  });
});
