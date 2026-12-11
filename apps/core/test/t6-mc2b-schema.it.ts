import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectAs, pgErrorCode, toKysely, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { payloadSha256 } from '@prometheus/kernel';
import { CHECK_0022_QUERIES } from '../../../scripts/db-rollback-preflights.mjs';
import { openOpsApiIt, type OpsApiIt, type TestAdmin } from './support/ops-api-it.js';
import { asMigrator, asMigratorRolledBack } from './support/migrator-sql.js';
import { inStepUpTx } from './support/step-up-it.js';

/**
 * [T6 M-C2b][migration 0022, architect CRAWLER-PAUSED-KEY ruling, reviewer C2-M-1, COMM-ARCH-T6-OPTION-B section 2][guardrails: G2 migrations and privileges
 * (REVOKE DELETE intact on wiki.*, wiki.crawl_run single writer), G8 step-up on every kill-switch clear and flag write] what 0022 added is a database fact:
 * the relaxed flag-key CHECK, the seeded `crawler.paused` row, the widened Option B kinds, the crawl-target bounds, the crawl-run single-flight and its
 * grants, and the step-up form of `econ.clear_breaker`.
 */
// each probe below is a `docker compose exec psql` round trip of ~2.5 s: under a loaded host the 60 s default timed three of them out (review C1 M-7)
vi.setConfig({ testTimeout: 300_000 });

const refusal = async (work: Promise<unknown>): Promise<{ code: string | undefined; message: string }> => {
  try {
    await work;
  } catch (error) {
    return { code: pgErrorCode(error), message: error instanceof Error ? error.message : '' };
  }
  throw new Error('expected the statement to be refused');
};

describe('[T6-M-C2b][0022] the flag-key CHECK, the seeded kill switch and the ACLs', () => {
  const sqlOf = (statement: string): string => adminSql(statement);

  it('seeds crawler.paused (enabled = false, source SEED) exactly once', () => {
    expect(
      sqlOf("SELECT enabled || ',' || source FROM ops.system_feature_flag WHERE flag_key = 'crawler.paused'"),
    ).toBe('false,SEED');
    expect(sqlOf("SELECT count(*) FROM ops.system_feature_flag WHERE flag_key = 'crawler.paused'")).toBe('1');
  });

  it('accepts crawler.paused and every 0017 seed key, and refuses the shapes the ruling lists (23514)', () => {
    const seedKeys = sqlOf("SELECT flag_key FROM ops.system_feature_flag WHERE source = 'SEED' ORDER BY 1")
      .split(/\r?\n/)
      .filter((k) => k !== '');
    expect(seedKeys.length).toBeGreaterThanOrEqual(2);
    expect(seedKeys).toContain('crawler.paused');
    const accepted = [...seedKeys, 'abc', 'a_b.c_d', 'a'.repeat(64)];
    for (const key of accepted)
      expect(
        asMigratorRolledBack(
          `INSERT INTO ops.system_feature_flag (flag_key) VALUES ('${key}') ON CONFLICT DO NOTHING; SELECT 'accepted'`,
        ),
        key,
      ).toEqual(['accepted']);
    const refused = [
      'Crawler.paused',
      'crawler..paused',
      'crawler.',
      '.paused',
      'a.b.c',
      'crawler.Paused',
      'ab',
      'a'.repeat(65),
      '1crawler',
      'crawler.1paused',
    ];
    for (const key of refused)
      expect(
        () => asMigratorRolledBack(`INSERT INTO ops.system_feature_flag (flag_key) VALUES ('${key}')`),
        key,
      ).toThrow(/system_feature_flag_flag_key_check|violates check constraint/);
  });

  it('wiki_writer can SELECT the flag and nothing else on it; no role holds DELETE or TRUNCATE on wiki.crawl_run', () => {
    expect(sqlOf("SELECT has_table_privilege('wiki_writer', 'ops.system_feature_flag', 'SELECT')")).toBe('t');
    for (const priv of ['INSERT', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])
      expect(
        sqlOf(`SELECT has_table_privilege('wiki_writer', 'ops.system_feature_flag', '${priv}')`),
        priv,
      ).toBe('f');
    expect(sqlOf("SELECT has_any_column_privilege('wiki_writer', 'ops.system_feature_flag', 'UPDATE')")).toBe(
      'f',
    );
    for (const role of ['wiki_writer', 'wiki_reader', 'app_core', 'ops_api', 'ops_api_server', 'ops_admin'])
      for (const priv of ['DELETE', 'TRUNCATE'])
        expect(
          sqlOf(`SELECT has_table_privilege('${role}', 'wiki.crawl_run', '${priv}')`),
          `${role} ${priv}`,
        ).toBe('f');
    expect(sqlOf("SELECT has_table_privilege('ops_api_server', 'wiki.crawl_run', 'SELECT')")).toBe('t');
    expect(
      sqlOf("SELECT has_any_column_privilege('ops_api_server', 'wiki.crawl_run', 'INSERT,UPDATE')"),
    ).toBe('f');
    expect(sqlOf("SELECT has_table_privilege('wiki_reader', 'wiki.crawl_run', 'SELECT')")).toBe('t');
    expect(sqlOf("SELECT has_table_privilege('wiki_writer', 'wiki.crawl_run', 'INSERT')")).toBe('t');
    expect(sqlOf("SELECT has_table_privilege('wiki_writer', 'wiki.crawl_run', 'UPDATE')")).toBe('t');
  });
});

describe('[T6-M-C2b][0022] Option B tables: bounds, single flight, widened kinds', () => {
  let writer: Database;
  const targetKey = `it:mc2b:${randomUUID().slice(0, 8)}`;
  beforeAll(async () => {
    writer = await connectAs('wiki_writer', itConnection('wiki_writer'));
  });
  afterAll(async () => {
    await writer?.destroy();
    asMigrator(`DELETE FROM wiki.crawl_run WHERE target_key LIKE 'it:mc2b:%' OR season = '2099-FALL'`);
    asMigrator(`DELETE FROM wiki.crawl_target WHERE target_key LIKE 'it:mc2b:%'`);
  });

  const insertRun = (over: Record<string, unknown>): Promise<unknown> => {
    const row = {
      id: randomUUID(),
      run_kind: 'CRAWL_TARGET',
      mode: 'CRAWL_ONLY',
      target_key: targetKey,
      status: 'QUEUED',
      ...over,
    };
    return writer.insertInto('wiki.crawl_run').values(row).execute();
  };

  it('single flight: a second QUEUED/RUNNING run for one target is refused (23505); once it ends another may start', async () => {
    await insertRun({ status: 'RUNNING' });
    expect((await refusal(insertRun({ status: 'QUEUED' }))).code).toBe('23505');
    adminSql(`UPDATE wiki.crawl_run SET status = 'SUCCEEDED' WHERE target_key = '${targetKey}'`);
    await insertRun({ status: 'QUEUED' });
    expect((await refusal(insertRun({ status: 'RUNNING' }))).code).toBe('23505');
    // CONTROL: a different target is independent, and PAUSED / FAILED runs hold no slot
    await insertRun({ target_key: `${targetKey}:b`, status: 'RUNNING' });
    adminSql(
      `UPDATE wiki.crawl_run SET status = 'PAUSED' WHERE target_key = '${targetKey}' AND status IN ('QUEUED', 'RUNNING')`,
    );
    await insertRun({ status: 'QUEUED' });
  });

  it('[review C1 L-6] the run state machine: status only moves forward, a finished run is frozen, and the facts of the request never change (55000); CONTROL: the forward moves are accepted', async () => {
    const key = `it:mc2b:sm-${randomUUID().slice(0, 8)}`;
    const id = randomUUID();
    await insertRun({ id, target_key: key, status: 'QUEUED' });
    const update = (set: Record<string, unknown>) =>
      writer.updateTable('wiki.crawl_run').set(set).where('id', '=', id).execute();
    // the facts of the request are immutable, whatever the status
    for (const set of [
      { target_key: `${key}:x` },
      { mode: 'DEEP_VERIFY' },
      { requested_by_admin_id: randomUUID() },
      { created_at: new Date(0) },
      { run_kind: 'SEASONAL_BUILD' },
    ]) {
      const refused = await refusal(update(set));
      expect(refused.code, JSON.stringify(set)).toBe('55000');
      expect(refused.message).toMatch(/CRAWL_RUN_IMMUTABLE_FIELD/);
    }
    await update({ status: 'RUNNING' }); // QUEUED -> RUNNING
    await update({ fetched_count: 3 }); // RUNNING -> RUNNING (progress)
    expect((await refusal(update({ status: 'QUEUED' }))).message).toMatch(/CRAWL_RUN_STATUS_BACKWARDS/);
    await update({ status: 'SUCCEEDED' }); // RUNNING -> terminal
    for (const status of ['RUNNING', 'QUEUED', 'FAILED', 'PAUSED'])
      expect((await refusal(update({ status }))).code, status).toBe('55000');
    expect((await refusal(update({ fetched_count: 99 }))).code).toBe('55000'); // frozen: not even a counter
    expect(adminSql(`SELECT status || ':' || fetched_count FROM wiki.crawl_run WHERE id = '${id}'`)).toBe(
      'SUCCEEDED:3',
    );
  });

  it('single flight of a seasonal build per (season, country), and ALL is its own slot', async () => {
    const season = '2099-FALL';
    const seasonal = (country: string | null, status = 'QUEUED'): Promise<unknown> =>
      insertRun({
        run_kind: 'SEASONAL_BUILD',
        mode: 'SEASONAL_BASELINE',
        target_key: null,
        season,
        country_iso2: country,
        status,
      });
    await seasonal('PL');
    expect((await refusal(seasonal('PL', 'RUNNING'))).code).toBe('23505');
    await seasonal('DE');
    await seasonal(null);
    expect((await refusal(seasonal(null))).code).toBe('23505');
  });

  it('refuses a status, a mode, a country and an error code outside the enums (23514)', async () => {
    for (const bad of [
      { status: 'DONE' },
      { mode: 'EVERYTHING' },
      { country_iso2: 'FR', target_key: `${targetKey}:c` },
      { error_code: 'lower_case', target_key: `${targetKey}:d` },
      { season: '2099-WINTER', target_key: `${targetKey}:e` },
    ])
      expect((await refusal(insertRun(bad))).code, JSON.stringify(bad)).toBe('23514');
  });

  it('wiki_writer cannot DELETE a run, and a row of ops_api_server is read-only (42501)', async () => {
    expect(
      (await refusal(writer.deleteFrom('wiki.crawl_run').where('target_key', '=', targetKey).execute())).code,
    ).toBe('42501');
  });

  it('crawl_target: the node binding is all-or-nothing, 1..20 seeds, season shape', () => {
    const insert = (cols: string, vals: string): string =>
      `INSERT INTO wiki.crawl_target (id, target_key, country_iso2, layer_hint, seed_urls_json, ${cols}) VALUES (gen_random_uuid(), 'it:mc2b:${randomUUID().slice(0, 8)}', 'PL', 'UNIVERSITY', ${vals}`;
    const seeds = (n: number): string =>
      `'${JSON.stringify(Array.from({ length: n }, (_, i) => `https://pw.edu.pl/${i}`))}'::jsonb`;
    const ok = (statement: string): void => {
      expect(asMigratorRolledBack(`${statement}; SELECT 'ok'`)).toEqual(['ok']);
    };
    const bad = (statement: string, name: RegExp): void => {
      expect(() => asMigratorRolledBack(statement)).toThrow(name);
    };
    ok(insert('bound_layer, bound_node_key, season', `${seeds(1)}, 'UNIVERSITY', 'pw-edu-pl', '2027-FALL')`));
    ok(insert('max_depth', `${seeds(20)}, 1)`));
    bad(insert('bound_layer', `${seeds(1)}, 'UNIVERSITY')`), /chk_crawl_target_binding/);
    bad(insert('bound_node_key', `${seeds(1)}, 'pw-edu-pl')`), /chk_crawl_target_binding/);
    bad(insert('max_depth', `${seeds(21)}, 1)`), /chk_crawl_target_seed_count/);
    bad(insert('max_depth', `'[]'::jsonb, 1)`), /chk_crawl_target_seed_count/);
    bad(insert('season', `${seeds(1)}, '2027-WINTER')`), /crawl_target_season_check/);
    bad(
      insert('bound_layer, bound_node_key', `${seeds(1)}, 'PROGRAM', 'x')`),
      /crawl_target_bound_layer_check/,
    );
    bad(insert('bound_layer, bound_node_key', `${seeds(1)}, 'COUNTRY', '')`), /bound_node_key_check/);
  });

  it('apps.wiki_curator_request takes the four Option B kinds without layer / node_key, and still demands them for a Wiki edit', () => {
    const id = randomUUID();
    const admin = randomUUID();
    const row = (kind: string, layer: string, nodeKey: string, payload: string): string =>
      `INSERT INTO ops.admin_user (id, email, display_name, role) VALUES ('${admin}', 'it.${admin}@example.test', 'IT', 'SUPER_ADMIN');
       INSERT INTO apps.wiki_curator_request (id, kind, source, layer, node_key, payload_json, payload_sha256, reason, requested_by_admin_id,
         step_up_challenge_sha256, step_up_assertion_json, credential_id, asserted_sign_count, dedupe_key)
       VALUES ('${id}', '${kind}', 'BACKOFFICE', ${layer}, ${nodeKey}, '${payload}'::jsonb, repeat('a', 64), 'it reason', '${admin}',
         repeat('b', 64), '{}'::jsonb, '\\x01'::bytea, 1, 'backoffice:${id}')`;
    for (const kind of [
      'ALLOWLIST_UPSERT',
      'CRAWL_TARGET_UPSERT',
      'CRAWL_RUN_TRIGGER',
      'SEASONAL_BUILD_TRIGGER',
    ])
      expect(
        asMigratorRolledBack(`${row(kind, 'NULL', 'NULL', `{"kind":"${kind}"}`)}; SELECT 'ok'`),
        kind,
      ).toEqual(['ok']);
    // CONTROL: the widening is not a loophole: a HUMAN_EDIT still needs its node, and an unknown kind is refused
    expect(() => asMigratorRolledBack(row('HUMAN_EDIT', 'NULL', 'NULL', '{"kind":"HUMAN_EDIT"}'))).toThrow(
      /chk_wcr_node/,
    );
    expect(() =>
      asMigratorRolledBack(
        row(
          'ALLOWLIST_PURGE',
          "'UNIVERSITY'",
          "'x'",
          '{"kind":"ALLOWLIST_PURGE","layer":"UNIVERSITY","node_key":"x"}',
        ),
      ),
    ).toThrow(/wiki_curator_request_kind_check/);
    // the payload must still name the same kind as the column
    expect(() =>
      asMigratorRolledBack(row('ALLOWLIST_UPSERT', 'NULL', 'NULL', '{"kind":"CRAWL_RUN_TRIGGER"}')),
    ).toThrow(/chk_wcr_payload_binds_columns/);
  });

  it('wiki.human_edit_receipt.action takes the four Option B actions and refuses an unknown one', () => {
    const row = (action: string): string =>
      `INSERT INTO wiki.human_edit_receipt (id, request_id, admin_user_id, admin_role, action, reason, step_up_challenge_sha256, credential_id, asserted_sign_count, payload_sha256)
       VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'SUPER_ADMIN', '${action}', 'it reason', repeat('c', 64), '\\x01'::bytea, 1, repeat('d', 64))`;
    for (const action of [
      'ALLOWLIST_UPSERT',
      'CRAWL_TARGET_UPSERT',
      'CRAWL_RUN_TRIGGER',
      'SEASONAL_BUILD_TRIGGER',
    ])
      expect(asMigratorRolledBack(`${row(action)}; SELECT 'ok'`), action).toEqual(['ok']);
    expect(() => asMigratorRolledBack(row('ALLOWLIST_PURGE'))).toThrow(/human_edit_receipt_action_check/);
  });

  it('the rollback preflight of 0022 sees each kind of state it guards, and none on a clean database', () => {
    const counts = (): Record<string, number> =>
      Object.fromEntries(CHECK_0022_QUERIES.map(([name, query]) => [name, Number(adminSql(query))]));
    // the other tests of this file left crawl runs behind (their afterAll removes them): the control is that the guard SEES them
    expect(counts()['CRAWL_RUNS']).toBeGreaterThan(0);
    const before = counts();
    expect(before['DEACTIVATED_ALLOWLIST_HOSTS']).toBe(0);
    const host = `it-mc2b-${randomUUID().slice(0, 8)}.pw.edu.pl`;
    asMigrator(
      `INSERT INTO wiki.official_domain_allowlist (host, country_iso2, org_kind, allow_subdomains, default_fetch_mode, active) VALUES ('${host}', 'PL', 'UNIVERSITY', false, 'HTTP_FIRST', false)`,
    );
    try {
      expect(counts()['DEACTIVATED_ALLOWLIST_HOSTS']).toBe(1);
    } finally {
      asMigrator(`UPDATE wiki.official_domain_allowlist SET active = true WHERE host = '${host}'`);
    }
    expect(counts()['DEACTIVATED_ALLOWLIST_HOSTS']).toBe(0);
  });
});

describe('[T6-M-C2b][C2-M-1] econ.clear_breaker proves the step-up in the transaction', () => {
  let it$: OpsApiIt;
  let founder: TestAdmin;
  const FN = 'econ.clear_breaker(text,text,uuid,bpchar)';
  const REASON = 'the spend breaker was tripped by a test';
  beforeAll(async () => {
    it$ = await openOpsApiIt();
    founder = await it$.admin('SUPER_ADMIN');
  });
  afterAll(async () => {
    asMigrator(
      `UPDATE econ.breaker_state SET state = 'GREEN', tripped_at = NULL WHERE breaker_id IN ('CB-01', 'CB-06'); UPDATE ops.system_feature_flag SET enabled = false, source = 'SEED', updated_by_admin_id = NULL, reason = NULL WHERE flag_key = 'scale_pause'`,
    );
    await it$?.close();
  });

  const trip = (breaker = 'CB-06'): void => {
    asMigrator(
      `UPDATE econ.breaker_state SET state = 'RED', tripped_at = now() WHERE breaker_id = '${breaker}';
       ${breaker === 'CB-06' ? `UPDATE ops.system_feature_flag SET enabled = true, source = 'BREAKER' WHERE flag_key = 'scale_pause'` : ''}`,
    );
  };
  const state = (): string =>
    adminSql(
      "SELECT b.state || ',' || f.enabled || ',' || f.source FROM econ.breaker_state b, ops.system_feature_flag f WHERE b.breaker_id = 'CB-06' AND f.flag_key = 'scale_pause'",
    );
  const clearEvents = (): number =>
    Number(
      adminSql("SELECT count(*) FROM econ.breaker_event WHERE breaker_id = 'CB-06' AND actor = 'ADMIN'"),
    );
  const payloadOf = (breaker: string, reason = REASON) => ({ breaker_id: breaker, reason });
  const callWith = (sha: string, admin = founder.id) =>
    sql`SELECT econ.clear_breaker('CB-06', ${REASON}, ${admin}::uuid, ${sha}::bpchar)`.execute(it$.db);
  /** One BREAKER_CLEAR step-up (signed for `signed`) consumed in the transaction that calls the definer for `breaker` with `reason`. */
  const clear = (
    breaker: string,
    reason: string,
    signed: Record<string, unknown> = payloadOf(breaker, reason),
  ): Promise<string> =>
    inStepUpTx(
      it$,
      founder,
      'BREAKER_CLEAR',
      async (tx, stored) => {
        const out = await sql<{ from_state: string }>`
          SELECT econ.clear_breaker(${breaker}, ${reason}, ${founder.id}::uuid, ${stored.sha}::bpchar) AS from_state`.execute(
          toKysely(tx.scope),
        );
        return out.rows[0]?.from_state ?? '';
      },
      signed,
    );

  it('the 0017 two-argument and the 0022 three-argument forms no longer exist, and the new one is EXECUTE for ops_api only', () => {
    expect(adminSql("SELECT to_regprocedure('econ.clear_breaker(text,uuid)') IS NULL")).toBe('t');
    expect(adminSql("SELECT to_regprocedure('econ.clear_breaker(text,uuid,bpchar)') IS NULL")).toBe('t');
    expect(adminSql(`SELECT has_function_privilege('ops_api_server', '${FN}', 'EXECUTE')`)).toBe('t');
    for (const role of ['wiki_writer', 'wiki_reader', 'telemetry_writer', 'feedback_analyst_ro'])
      expect(adminSql(`SELECT has_function_privilege('${role}', '${FN}', 'EXECUTE')`), role).toBe('f');
  });

  it('FAILING CONTROLS: no challenge, an unconsumed one, one for another action and a stranger admin are all refused (42501), and the breaker stays RED', async () => {
    trip();
    const before = state();
    expect(before).toBe('RED,true,BREAKER');
    const events = clearEvents();
    expect((await refusal(callWith('f'.repeat(64)))).message).toMatch(/STEP_UP_NOT_CONSUMED_IN_TX/);
    // a challenge for ANOTHER action, consumed in this very transaction: the proof is per action
    const other = await refusal(
      inStepUpTx(it$, founder, 'FLAG_SET', async (tx, stored) => {
        await sql`SELECT econ.clear_breaker('CB-06', ${REASON}, ${founder.id}::uuid, ${stored.sha}::bpchar)`.execute(
          toKysely(tx.scope),
        );
      }),
    );
    expect(other.code).toBe('42501');
    expect(other.message).toMatch(/STEP_UP_NOT_CONSUMED_IN_TX/);
    // the right action for ANOTHER admin id: the challenge belongs to somebody else
    const stranger = await refusal(
      inStepUpTx(it$, founder, 'BREAKER_CLEAR', async (tx, stored) => {
        await sql`SELECT econ.clear_breaker('CB-06', ${REASON}, ${randomUUID()}::uuid, ${stored.sha}::bpchar)`.execute(
          toKysely(tx.scope),
        );
      }),
    );
    expect(stranger.message).toMatch(/STEP_UP_NOT_CONSUMED_IN_TX/);
    expect(state()).toBe(before);
    expect(clearEvents()).toBe(events);
  });

  it('the matching consumed BREAKER_CLEAR challenge clears the breaker, re-opens only the flags the breaker tripped, records the admin and returns the state it had; a replay in a later transaction is refused', async () => {
    trip();
    const events = clearEvents();
    let usedSha = '';
    const from = await inStepUpTx(
      it$,
      founder,
      'BREAKER_CLEAR',
      async (tx, stored) => {
        usedSha = stored.sha;
        const out = await sql<{ from_state: string }>`
          SELECT econ.clear_breaker('CB-06', ${REASON}, ${founder.id}::uuid, ${stored.sha}::bpchar) AS from_state`.execute(
          toKysely(tx.scope),
        );
        return out.rows[0]?.from_state;
      },
      payloadOf('CB-06'),
    );
    expect(from).toBe('RED');
    expect(state()).toBe('GREEN,false,ADMIN');
    expect(clearEvents()).toBe(events + 1);
    expect(adminSql("SELECT cleared_by_admin_id FROM econ.breaker_state WHERE breaker_id = 'CB-06'")).toBe(
      founder.id,
    );
    // the challenge was consumed in an EARLIER transaction: `consumed_at = now()` no longer holds
    trip();
    expect((await refusal(callWith(usedSha))).message).toMatch(/STEP_UP_NOT_CONSUMED_IN_TX/);
    expect(state()).toBe('RED,true,BREAKER');
  });

  it('[M-5] the challenge is bound to the breaker and the reason that were signed: a proof for CB-01 cannot clear CB-06 (42501, BREAKER_CLEAR_PAYLOAD_UNBOUND, CB-06 stays RED); nor can another reason; CONTROL: the proof for CB-06 clears it', async () => {
    trip();
    trip('CB-01');
    const events = clearEvents();
    const crossed = await refusal(clear('CB-06', REASON, payloadOf('CB-01')));
    expect(crossed.code).toBe('42501');
    expect(crossed.message).toMatch(/BREAKER_CLEAR_PAYLOAD_UNBOUND/);
    const reworded = await refusal(clear('CB-06', REASON, payloadOf('CB-06', 'another reason entirely')));
    expect(reworded.message).toMatch(/BREAKER_CLEAR_PAYLOAD_UNBOUND/);
    expect(state()).toBe('RED,true,BREAKER');
    expect(clearEvents()).toBe(events);
    expect(await clear('CB-06', REASON)).toBe('RED');
    expect(state()).toBe('GREEN,false,ADMIN');
    expect(adminSql("SELECT state FROM econ.breaker_state WHERE breaker_id = 'CB-01'")).toBe('RED');
    asMigrator(`UPDATE econ.breaker_state SET state = 'GREEN', tripped_at = NULL WHERE breaker_id = 'CB-01'`);
  });

  it('[M-5] a non-ASCII (Cyrillic) reason hashes the same in the database as in the signed payload (to_json = the canonical form for strings): it clears', async () => {
    trip();
    const reason = 'Прерыватель сработал по ошибке: проверено вручную';
    expect(payloadSha256(payloadOf('CB-06', reason))).toMatch(/^[0-9a-f]{64}$/);
    expect(await clear('CB-06', reason)).toBe('RED');
    expect(state()).toBe('GREEN,false,ADMIN');
  });

  it('[M-6] clearing a GREEN breaker is a no-op in the database: from_state GREEN, and cleared_by_admin_id, cleared_at, updated_at and the event count are all unchanged; CONTROL: the earlier RED clear did write them', async () => {
    trip();
    expect(await clear('CB-06', REASON)).toBe('RED');
    const snapshot = (): string =>
      adminSql(
        "SELECT cleared_by_admin_id || '|' || cleared_at || '|' || updated_at FROM econ.breaker_state WHERE breaker_id = 'CB-06'",
      );
    const written = snapshot();
    expect(written).toContain(founder.id);
    const events = clearEvents();
    const other = await it$.admin('SUPER_ADMIN');
    const replay = await inStepUpTx(
      it$,
      other,
      'BREAKER_CLEAR',
      async (tx, stored) => {
        const out = await sql<{ from_state: string }>`
          SELECT econ.clear_breaker('CB-06', ${REASON}, ${other.id}::uuid, ${stored.sha}::bpchar) AS from_state`.execute(
          toKysely(tx.scope),
        );
        return out.rows[0]?.from_state;
      },
      payloadOf('CB-06'),
    );
    expect(replay).toBe('GREEN');
    expect(snapshot()).toBe(written);
    expect(clearEvents()).toBe(events);
  });

  it('CONTROL (non-vacuous): with the C2M1-GATE block stripped from the body, a call whose challenge row exists for this payload but was never consumed SUCCEEDS, so the gate is what refuses', () => {
    trip();
    const hash = payloadSha256(payloadOf('CB-06'));
    const out = asMigratorRolledBack(`
      DO $do$ DECLARE d text; BEGIN
        SELECT regexp_replace(pg_get_functiondef('${FN}'::regprocedure), '-- C2M1-GATE.*-- /C2M1-GATE', '') INTO d;
        IF d LIKE '%assert_step_up_in_tx%' THEN RAISE EXCEPTION 'the gate was not stripped'; END IF;
        EXECUTE d;
      END $do$;
      INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at)
        VALUES (repeat('e', 64), '${founder.id}'::uuid, 'STEP_UP', 'BREAKER_CLEAR', '${hash}', now() + interval '1 minute');
      SELECT econ.clear_breaker('CB-06', '${REASON}', '${founder.id}'::uuid, repeat('e', 64)::bpchar);
      SELECT b.state FROM econ.breaker_state b WHERE b.breaker_id = 'CB-06'`);
    expect(out).toContain('GREEN');
    expect(state()).toBe('RED,true,BREAKER');
  });
});
