import { randomUUID } from 'node:crypto';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DueTimerRunner,
  KyselyDueTimerStore,
  type DueTimer,
  type TimerHandler,
} from '../src/modules/apps/index.js';

/**
 * [T6-G3][TC-18 6.6] a timer that fires after its application moved on is suppressed before the handler runs: DEADLINE_72H on a
 * SUBMITTED application does nothing and is cancelled with `_suppressed`; the control (COLLECTING_DOCS) fires; a timer whose
 * application is gone (U-2) is suppressed too; a commerce timer is never subject to the table.
 */
let db: Database;
beforeAll(async () => {
  db = await connectAs('app_core', itConnection('app_core'));
});
afterAll(async () => {
  await db.destroy();
});

function seedApplication(status: string): string {
  const id = randomUUID();
  adminSql(`SET session_replication_role = replica;
    INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status)
    VALUES ('${id}', '${randomUUID()}', '${randomUUID()}', '${randomUUID()}', 'p', '${randomUUID()}', '2027', '${status}')`);
  return id;
}

function seedTimer(kind: string, targetId: string): string {
  const id = randomUUID();
  adminSql(
    `INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, run_at) VALUES ('${id}', '${kind}', 'stale-test:${id}', '${targetId}', now() - interval '1 minute')`,
  );
  return id;
}

function sweep(kinds: Record<string, TimerHandler>): {
  runner: DueTimerRunner;
  logs: Array<Record<string, unknown>>;
} {
  const logs: Array<Record<string, unknown>> = [];
  return { runner: new DueTimerRunner(new KyselyDueTimerStore(db), kinds, (e) => logs.push(e)), logs };
}

describe('[T6-G3][6.6] stale due-timer suppression', () => {
  it('DEADLINE_72H on a SUBMITTED application: handler NOT called, cancelled_at set, _suppressed recorded, P3 logged; control: COLLECTING_DOCS fires', async () => {
    const submitted = seedApplication('SUBMITTED');
    const collecting = seedApplication('COLLECTING_DOCS');
    const stale = seedTimer('DEADLINE_72H', submitted);
    const live = seedTimer('DEADLINE_72H', collecting);
    const seen: string[] = [];
    const { runner, logs } = sweep({ DEADLINE_72H: (t: DueTimer) => (seen.push(t.id), Promise.resolve()) });
    await runner.runDueTimersNow(new Date());
    expect(seen).toContain(live);
    expect(seen).not.toContain(stale);
    expect(
      adminSql(
        `SELECT (cancelled_at IS NOT NULL) || '/' || coalesce(payload_json->>'_suppressed','') || '/' || (fired_at IS NOT NULL) FROM apps.due_timer WHERE id = '${stale}'`,
      ),
    ).toBe('true/STALE_STATUS/false');
    expect(adminSql(`SELECT (fired_at IS NOT NULL) FROM apps.due_timer WHERE id = '${live}'`)).toBe('t');
    expect(logs).toContainEqual(
      expect.objectContaining({ event: 'DUE_TIMER_SUPPRESSED_STALE', severity: 'P3', timerId: stale }),
    );
  });

  it('a timer of an erased (missing) application is suppressed; PORTAL_CHECK_7D is live only while SUBMITTED', async () => {
    const gone = seedTimer('APP_DEADLINE', randomUUID());
    const collecting = seedTimer('PORTAL_CHECK_7D', seedApplication('COLLECTING_DOCS'));
    const submitted = seedTimer('PORTAL_CHECK_7D', seedApplication('SUBMITTED'));
    const seen: string[] = [];
    const h: TimerHandler = (t) => (seen.push(t.id), Promise.resolve());
    await sweep({ APP_DEADLINE: h, PORTAL_CHECK_7D: h }).runner.runDueTimersNow(new Date());
    expect(seen).toContain(submitted);
    expect(seen).not.toContain(gone);
    expect(seen).not.toContain(collecting);
  });
});
