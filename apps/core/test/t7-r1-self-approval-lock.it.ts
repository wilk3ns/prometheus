import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql, withSuperuserSessions, type SuperuserSession } from '@prometheus/db/testing';
import { asMigrator } from './support/migrator-sql.js';
import { Fixtures, hex64 } from './support/money-fixtures.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';

/**
 * [T7 R1 C2 MED-1][0025][guardrails: U-7 the DB is the backstop, independent of app correctness] two concurrent self-approvals of ONE order, each a raw-SQL transaction on its own session with NO app order
 * lock (no `lockApplicantAndOrder`): the database serialises them itself (`FOR UPDATE` of the order row in the cap trigger and in `refund_approve_core`), so the second sees the first and is refused.
 * FAILING CONTROL: the same race with both locks removed from the two definitions passes BOTH approvals (EUR 200 against a EUR 150 ceiling with no second approver); the definitions are restored in `finally`.
 */
const CORE_FN = 'commerce.refund_approve_core(uuid, uuid, bpchar, text, text)';
const TRIGGER_FN = 'commerce.guard_manual_refund_order_cap()';
const LOCK_MARK = '-- U-7 order lock';

const defOf = (fn: string): string => adminSql(`SELECT pg_get_functiondef('${fn}'::regprocedure)`);
const withoutLock = (def: string): string => {
  const out = def
    .split('\n')
    .map((line) =>
      line.includes(LOCK_MARK) ? line.replace(/ FOR UPDATE; -- U-7 order lock/, '; -- lock removed') : line,
    )
    .map((line) =>
      line.trimStart().startsWith('PERFORM 1 FROM commerce."order"') ? line.replace(/.*/, '') : line,
    )
    .join('\n');
  if (out === def) throw new Error('the definition carries no U-7 order lock to remove');
  return out;
};

describe('[T7 R1 C2 MED-1][U-7] the DB serialises the self-approvals of one order itself (no app lock)', () => {
  const fx = new Fixtures();
  const admin = randomUUID();
  let clock: string;
  let originals: { core: string; trigger: string };

  beforeAll(() => {
    clock = fileClock();
    adminSql(
      `INSERT INTO ops.admin_user (id, email, display_name, role, refund_cap_eur_cents)
       VALUES ('${admin}', 'lock.${admin.slice(0, 8)}@example.test', 'U-7 lock IT', 'OPS_MANAGER', 1000000)`,
    );
    originals = { core: defOf(CORE_FN), trigger: defOf(TRIGGER_FN) };
    // the migration under test carries the lock in both definitions
    expect(originals.core).toContain('FOR UPDATE; -- U-7 order lock');
    expect(originals.trigger).toContain('FOR UPDATE; -- U-7 order lock');
  });
  afterAll(() => {
    // whatever a control did, the migration's own definitions are back
    asMigrator(`${originals.core}; ${originals.trigger}`);
    retireStateSince(clock);
  });

  /** One raw transaction: the request, its leg, the in-transaction consumed challenge, then the self-approval; resolves APPROVED or REFUSED (the definer's 42501), the transaction left OPEN. */
  async function attempt(s: SuperuserSession, order: string): Promise<'APPROVED' | 'REFUSED'> {
    const rid = randomUUID();
    const sha = hex64();
    await s.query('BEGIN');
    await s.query(
      `INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents, created_by_admin_id)
       VALUES ('${rid}', 'ops:${rid}', 'OPS_MANUAL', '${order}', 10000, '${admin}')`,
    );
    await s.query(
      `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, amount_eur_cents, reason_code, status, refund_approval_request_id)
       SELECT '${randomUUID()}', 'refund:ops:${rid}', 'PARTIAL_REFUND', o.id, o.provider_payment_intent_id, 10000, 'GOODWILL_DELAY', 'AWAITING_APPROVAL', '${rid}'
         FROM commerce."order" o WHERE o.id = '${order}'`,
    );
    const payload = `encode(sha256(convert_to(format('{"amount_eur_cents":%s,"order_id":%s,"reason_code":%s,"request_id":%s}', 10000, to_json('${order}'::text)::text, to_json('GOODWILL_DELAY'::text)::text, to_json('${rid}'::text)::text), 'UTF8')), 'hex')`;
    await s.query('SET LOCAL ROLE migrator');
    await s.query(
      `INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
       VALUES ('${sha}', '${admin}', 'STEP_UP', 'MANUAL_REFUND_REQUEST', ${payload}, now() + interval '1 minute', now())`,
    );
    await s.query('RESET ROLE');
    try {
      await s.query(
        `SELECT * FROM commerce.api_self_approve_manual_refund('${rid}', '${admin}', '${sha}', 'GOODWILL_DELAY')`,
      );
      return 'APPROVED';
    } catch (error) {
      if ((error as { code?: string }).code !== '42501') throw error;
      return 'REFUSED';
    }
  }

  /** B starts while A's transaction is open and uncommitted; A commits once B is either blocked on a lock or finished. */
  async function race(
    order: string,
  ): Promise<{ a: string; b: string; approvedCents: number; blocked: boolean }> {
    return withSuperuserSessions(3, async ([a, b, monitor]) => {
      if (a === undefined || b === undefined || monitor === undefined) throw new Error('sessions');
      const first = await attempt(a, order);
      let finished = false;
      const second = attempt(b, order).finally(() => {
        finished = true;
      });
      let blocked = false;
      for (let i = 0; i < 400 && !finished && !blocked; i += 1) {
        const rows = await monitor.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity WHERE pid = ${b.pid} AND wait_event_type = 'Lock'`,
        );
        blocked = rows[0]?.n === '1';
        if (!blocked && !finished) await new Promise((r) => setTimeout(r, 25));
      }
      await a.query(first === 'APPROVED' ? 'COMMIT' : 'ROLLBACK');
      const secondResult = await second;
      await b.query(secondResult === 'APPROVED' ? 'COMMIT' : 'ROLLBACK');
      const total = adminSql(
        `SELECT coalesce(sum(amount_eur_cents), 0) FROM commerce.refund_approval_request WHERE order_id = '${order}' AND status = 'APPROVED'`,
      );
      return { a: first, b: secondResult, approvedCents: Number(total), blocked };
    });
  }

  it('both locks in place: the second approval WAITS for the first and is refused; exactly EUR 100 of the EUR 150 ceiling is approved', async () => {
    const out = await race(fx.order({ grossCents: 100_000 }));
    expect(out).toEqual({ a: 'APPROVED', b: 'REFUSED', approvedCents: 10_000, blocked: true });
  });

  it('each lock holds on its own: the cap trigger alone, and refund_approve_core alone, still admit exactly one', async () => {
    try {
      asMigrator(withoutLock(originals.core));
      const triggerOnly = await race(fx.order({ grossCents: 100_000 }));
      expect(triggerOnly).toMatchObject({ a: 'APPROVED', b: 'REFUSED', approvedCents: 10_000 });
    } finally {
      asMigrator(originals.core);
    }
    try {
      asMigrator(withoutLock(originals.trigger));
      const coreOnly = await race(fx.order({ grossCents: 100_000 }));
      expect(coreOnly).toMatchObject({ a: 'APPROVED', b: 'REFUSED', approvedCents: 10_000 });
    } finally {
      asMigrator(originals.trigger);
    }
  });

  it('FAILING CONTROL: with both locks removed the same two raw transactions BOTH self-approve (EUR 200 against the EUR 150 ceiling, no second approver)', async () => {
    try {
      asMigrator(`${withoutLock(originals.core)}; ${withoutLock(originals.trigger)}`);
      const out = await race(fx.order({ grossCents: 100_000 }));
      expect(out).toEqual({ a: 'APPROVED', b: 'APPROVED', approvedCents: 20_000, blocked: false });
    } finally {
      asMigrator(`${originals.core}; ${originals.trigger}`);
    }
    // restored: the race is serialised again
    expect(await race(fx.order({ grossCents: 100_000 }))).toMatchObject({
      b: 'REFUSED',
      approvedCents: 10_000,
    });
  });
});
