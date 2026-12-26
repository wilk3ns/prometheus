import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { ExperimentGuard, KyselyExperimentHealth } from '../src/modules/tel/index.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { openRouteHarness, type RouteHarness } from './support/admin-route-it.js';

/**
 * [ENG-T8 ADR-S-T8-13][migration 0039] the experiment halt over the real database as `app_core`: the health counts, the compare-and-set, one P1 per experiment, and a halt no admin can undo.
 */
describe('[ENG-T8 P13] a RUNNING experiment is halted without a human', () => {
  let h: RouteHarness;
  let db: Database;
  const base = '/api/v1/admin/observatory/experiments';
  const q = (text: string): string => adminSql(text).trim();
  const run = randomUUID().replaceAll('-', '').slice(0, 8);
  let n = 0;

  beforeAll(async () => {
    h = await openRouteHarness();
    db = await connectAs('app_core', itConnection('app_core'));
  });
  const clean = () =>
    adminSql(`DELETE FROM tel.user_behavior_event WHERE event_name = 'it_p13_halt';
      DELETE FROM tel.product_experiment WHERE experiment_key LIKE 'it\\_halt\\_${run}\\_%';
      DELETE FROM ops.discrepancy_ticket WHERE dedupe_key LIKE 'experiment-halted:it\\_halt\\_${run}\\_%'`);
  afterEach(clean);
  afterAll(async () => {
    await db?.destroy();
    await h?.close();
  });

  const plant = (variants: readonly string[] = ['control', 'b'], status = 'RUNNING'): string => {
    const key = `it_halt_${run}_${(n += 1)}`;
    adminSql(
      `INSERT INTO tel.product_experiment (experiment_key, slot_key, variants_json, status, traffic_pct, created_by_admin_id, started_at)
       VALUES ('${key}', 'landing.hero_cta', '${JSON.stringify(variants)}', '${status}', 100, '${h.admin('OPS_MANAGER').id}', now())`,
    );
    return key;
  };
  /** `count` SESSION subjects of a variant, assigned `minutes` ago; the first `active` of them sent a client event a minute later. */
  const assign = (key: string, variant: string, count: number, minutes: number, active = 0): void => {
    adminSql(
      `WITH s AS (SELECT gen_random_uuid() AS id, g FROM generate_series(1, ${count}) g),
            a AS (INSERT INTO tel.experiment_assignment (experiment_key, subject_kind, subject_key, variant, assigned_at)
                  SELECT '${key}', 'SESSION', id, '${variant}', now() - interval '${minutes} minutes' FROM s)
       INSERT INTO tel.user_behavior_event (event_id, occurred_at, session_id, event_name, authority)
       SELECT gen_random_uuid(), now() - interval '${minutes - 1} minutes', id, 'it_p13_halt', 'CLIENT' FROM s WHERE g <= ${active}`,
    );
  };
  const store = () =>
    new KyselyExperimentHealth(db, new TicketIncidentSink(db, createUuidV7Generator(systemClock)));
  const guard = (red: readonly string[] = []) => new ExperimentGuard(store(), () => undefined).run(red);
  const state = (key: string): string =>
    q(
      `SELECT status || ',' || coalesce(halt_reason, '-') || ',' || (halted_at IS NOT NULL)::text FROM tel.product_experiment WHERE experiment_key = '${key}'`,
    );
  const tickets = (key: string): string =>
    q(
      `SELECT count(*) || ',' || coalesce(max(priority || ' ' || category), '-') FROM ops.discrepancy_ticket WHERE dedupe_key = 'experiment-halted:${key}'`,
    );

  it('experiment_health counts per variant: zeros for an unassigned one, a young subject is not judged, a later CLIENT event of the session is not abandoned', async () => {
    const key = plant(['control', 'b', 'c']);
    assign(key, 'control', 4, 60, 3);
    assign(key, 'control', 2, 5);
    assign(key, 'b', 3, 60);
    // an event BEFORE the assignment, and a server event after it, say nothing about the subject
    adminSql(`INSERT INTO tel.user_behavior_event (event_id, occurred_at, session_id, event_name, authority)
      SELECT gen_random_uuid(), now() - interval '2 hours', subject_key, 'it_p13_halt', 'CLIENT' FROM tel.experiment_assignment WHERE experiment_key = '${key}' AND variant = 'b'
      UNION ALL
      SELECT gen_random_uuid(), now() - interval '1 minute', subject_key, 'it_p13_halt', 'SERVER_AUTHORITATIVE' FROM tel.experiment_assignment WHERE experiment_key = '${key}' AND variant = 'b'`);
    expect(await store().health(key)).toEqual([
      { variant: 'control', subjects: 6, matured: 4, abandoned: 1 },
      { variant: 'b', subjects: 3, matured: 3, abandoned: 3 },
      { variant: 'c', subjects: 0, matured: 0, abandoned: 0 },
    ]);
  });

  it('a broken split is HALTED with its facts and pages one P1; a second pass and a second replica add nothing', async () => {
    const key = plant();
    const healthy = plant();
    assign(key, 'control', 200, 1);
    assign(healthy, 'control', 100, 1);
    assign(healthy, 'b', 100, 1);
    await Promise.all([guard(), guard()]);
    await guard();
    expect(state(key)).toBe('HALTED,SRM,true');
    expect(state(healthy)).toBe('RUNNING,-,false');
    expect(tickets(key)).toBe('1,P1 EXPERIMENT_HALTED');
    expect(tickets(healthy)).toBe('0,-');
    expect(
      q(
        `SELECT (halt_stats->>'subjects') || ',' || (halt_stats->>'chi_square') FROM tel.product_experiment WHERE experiment_key = '${key}'`,
      ),
    ).toBe('200,200');
  });

  it('abandonment 2 points above the control halts; a RED CB-06 halts a healthy one; DRAFT and STOPPED are never touched', async () => {
    const abandoned = plant();
    assign(abandoned, 'control', 50, 60, 40);
    assign(abandoned, 'b', 50, 60, 39);
    await guard();
    expect(state(abandoned)).toBe('HALTED,ABANDONMENT,true');
    const quiet = plant();
    const draft = plant(['control', 'b'], 'DRAFT');
    const stopped = plant(['control', 'b'], 'STOPPED');
    await guard(['CB-06']);
    expect([state(quiet), state(draft), state(stopped)]).toEqual([
      'HALTED,BREAKER,true',
      'DRAFT,-,false',
      'STOPPED,-,false',
    ]);
  });

  it('a halt is final: every patch is 409 EXPERIMENT_HALTED, the list shows why, and ops_api can neither leave nor set the state in SQL', async () => {
    const key = plant();
    await guard(['CB-01']);
    const res = await h.it$.request('PATCH', `${base}/${key}`, {
      token: h.token('OPS_MANAGER'),
      body: { status: 'RUNNING', reason: 'restart after the breaker cleared' },
    });
    expect([res.status, res.body['code']], JSON.stringify(res.body)).toEqual([409, 'STATE_CONFLICT']);
    expect(state(key)).toBe('HALTED,BREAKER,true');
    const list = await h.it$.request('GET', base, { token: h.token('OPS_MANAGER') });
    const shown = (list.body['experiments'] as Array<Record<string, unknown>>).find(
      (e) => e['experiment_key'] === key,
    );
    expect(shown).toMatchObject({
      status: 'HALTED',
      halt_reason: 'BREAKER',
      halt_stats: { breakers: ['CB-01'] },
    });
    const running = plant();
    for (const [id, to] of [
      [key, 'RUNNING'],
      [running, 'HALTED'],
    ])
      expect(() =>
        adminSql(
          `SET ROLE ops_api; UPDATE tel.product_experiment SET status = '${to}' WHERE experiment_key = '${id}'`,
        ),
      ).toThrow(/chk_experiment_halted/);
    expect(() =>
      adminSql(`SET ROLE ops_api; SELECT tel.experiment_auto_halt('${running}', 'SRM', '{}'::jsonb)`),
    ).toThrow(/permission denied/);
    expect(() => adminSql(`SET ROLE ops_api; SELECT * FROM tel.experiment_health('${running}')`)).toThrow(
      /permission denied/,
    );
  });
});
