import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import {
  KyselyAlertThrottle,
  KyselyTicketAlertStore,
  TicketAlertDispatcher,
} from '../src/modules/ops/index.js';
import { openHarness, type Harness } from './support/core-it.js';

/**
 * [T6-M-C2b][ENG-T6 section 6 M1, architect C1 section 5.4 ITs][guardrails: SEC-05.3 ops alerts] the throttle over the real tables: eight P1 in one window
 * across two dispatchers page five times and send one digest; a P0 still pages; two P1 of one applicant within two hours page once; a failed send returns its quota.
 */
describe('[T6-M-C2b][M1] alert throttle over ops.alert_throttle_bucket', () => {
  let h: Harness;
  const applicant = randomUUID();
  const tag = randomUUID().slice(0, 8);
  const created: string[] = [];

  /** the Valkey cooldown the real wiring uses: exactly one caller wins a ticket */
  const claimed = new Set<string>();
  const dispatcher = (sent: string[], fail = false) =>
    new TicketAlertDispatcher({
      store: new KyselyTicketAlertStore(h.runtime.db),
      sink: { send: (t) => (fail ? Promise.reject(new Error('down')) : (sent.push(t), Promise.resolve())) },
      claim: (id) => Promise.resolve(!claimed.has(id) && (claimed.add(id), true)),
      release: (id) => (claimed.delete(id), Promise.resolve()),
      log: () => undefined,
      throttle: new KyselyAlertThrottle(h.runtime.db),
    });
  const ticket = (priority: 'P0' | 'P1', n: string, applicantId: string | null = null): string => {
    const id = randomUUID();
    created.push(id);
    adminSql(
      `INSERT INTO ops.discrepancy_ticket (id, priority, category, dedupe_key, applicant_id, summary_struct)
       VALUES ('${id}', '${priority}', 'THROTTLE_PROBE', 'throttle-${tag}-${n}', ${applicantId === null ? 'NULL' : `'${applicantId}'`}, '{}')`,
    );
    return id;
  };
  const reset = (): void => {
    adminSql(`UPDATE ops.discrepancy_ticket SET status = 'RESOLVED', resolved_at = now(), tg_alert_sent_at = coalesce(tg_alert_sent_at, now())
              WHERE status IN ('OPEN', 'IN_PROGRESS')`);
    adminSql('DELETE FROM ops.alert_throttle_bucket');
    claimed.clear();
  };

  beforeAll(async () => {
    h = await openHarness();
    adminSql(
      `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
         VALUES ('${applicant}', 'thr.${tag}@example.test', '${applicant.replaceAll('-', '')}${'c'.repeat(32)}', '${applicant.replaceAll('-', '')}${'d'.repeat(32)}')`,
    );
  });
  afterAll(async () => {
    reset();
    adminSql(`DELETE FROM ops.discrepancy_ticket WHERE dedupe_key LIKE 'throttle-${tag}-%'`);
    adminSql(`DELETE FROM identity.applicant WHERE id = '${applicant}'`);
    await h?.close();
  });

  it('eight P1 across two dispatchers page five times; the other three are stamped, counted, and summed into ONE digest once the window closes', async () => {
    reset();
    for (let n = 0; n < 8; n += 1) ticket('P1', `a${n}`);
    const a: string[] = [];
    const b: string[] = [];
    await Promise.all([dispatcher(a).run(), dispatcher(b).run()]);
    const pages = [...a, ...b].filter((t) => t.startsWith('[P1]'));
    expect(pages).toHaveLength(5);
    expect(
      adminSql(
        `SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key LIKE 'throttle-${tag}-a%' AND tg_alert_sent_at IS NULL`,
      ),
    ).toBe('0');
    expect(
      adminSql(
        `SELECT sent_count || '/' || suppressed_count FROM ops.alert_throttle_bucket WHERE scope = 'GLOBAL_NON_P0'`,
      ),
    ).toBe('5/3');
    // the window closes: its digest is due, goes out once, and a second sweep does not repeat it
    adminSql(
      `UPDATE ops.alert_throttle_bucket SET digest_due_at = now() - interval '1 second' WHERE scope = 'GLOBAL_NON_P0'`,
    );
    const digest: string[] = [];
    await dispatcher(digest).run();
    await dispatcher(digest).run();
    expect(digest.filter((t) => t.startsWith('[DIGEST] 3 alerts held back'))).toHaveLength(1);
  });

  it('a P0 is still paged when the window is full', async () => {
    reset();
    for (let n = 0; n < 6; n += 1) ticket('P1', `b${n}`);
    await dispatcher([]).run();
    ticket('P0', 'b-p0');
    const sent: string[] = [];
    await dispatcher(sent).run();
    expect(sent.filter((t) => t.startsWith('[P0]'))).toHaveLength(1);
  });

  it('two P1 of one applicant within two hours page once; CONTROL: two P1 of no applicant both page', async () => {
    reset();
    ticket('P1', 'c1', applicant);
    ticket('P1', 'c2', applicant);
    const sent: string[] = [];
    await dispatcher(sent).run();
    expect(sent.filter((t) => t.startsWith('[P1]'))).toHaveLength(1);
    reset();
    ticket('P1', 'c3');
    ticket('P1', 'c4');
    const control: string[] = [];
    await dispatcher(control).run();
    expect(control.filter((t) => t.startsWith('[P1]'))).toHaveLength(2);
  });

  it('a failed send returns its quota: the ticket is not stamped, the window count is back, and the next sweep pages it', async () => {
    reset();
    ticket('P1', 'd1', applicant);
    expect(await dispatcher([], true).run()).toEqual({ sent: 0, failed: 1 });
    expect(adminSql(`SELECT sent_count FROM ops.alert_throttle_bucket WHERE scope = 'GLOBAL_NON_P0'`)).toBe(
      '0',
    );
    expect(adminSql(`SELECT count(*) FROM ops.alert_throttle_bucket WHERE scope = 'APPLICANT'`)).toBe('0');
    const sent: string[] = [];
    expect(await dispatcher(sent).run()).toEqual({ sent: 1, failed: 0 });
  });
});
