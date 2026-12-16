import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { connectAs, pgErrorCode, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { openOpsApiIt, type OpsApiIt } from './support/ops-api-it.js';

/**
 * [T7 R1 MEDIUM][0026][guardrails: docs/11 AT-05.7 a student's own answer, G8/RT least privilege] `ops_api_server` INHERITS `app_core` and so its EXECUTE on `fb.fn_enrich_feedback`; the definer itself refuses
 * a session whose login is a member of `ops_api` (the pattern of the 0023 verdict guard), so a compromised ops-api cannot rewrite a student's reason codes. The core's own login is the control.
 */
describe('[T7-R1][0026] fb.fn_enrich_feedback refuses the ops-api login', () => {
  let ops: OpsApiIt;
  let core: Database;
  beforeAll(async () => {
    ops = await openOpsApiIt();
    core = await connectAs('app_core', itConnection('app_core'));
  });
  afterAll(async () => {
    await ops?.close();
    await core?.destroy();
  });
  const enrich = (db: Database) =>
    sql<{
      r: string;
    }>`SELECT fb.fn_enrich_feedback(${randomUUID()}::uuid, ${randomUUID()}::uuid, true, ARRAY['WRONG_WIKI_RULE']::text[], false, NULL) AS r`
      .execute(db)
      .then((res) => res.rows[0]?.r ?? 'none')
      .catch(
        (error: unknown) => `${pgErrorCode(error) ?? 'none'}: ${error instanceof Error ? error.message : ''}`,
      );

  it("T8 0034: the ops-api login no longer inherits EXECUTE on the enrichment definer (was: held, refused by the definer's own 42501 FEEDBACK_ENRICH_NOT_FOR_OPS_API); now refused by the missing grant, still 42501", async () => {
    const granted = await sql<{
      ok: boolean;
    }>`SELECT has_function_privilege('ops_api_server', 'fb.fn_enrich_feedback(uuid, uuid, boolean, text[], boolean, varchar)'::regprocedure, 'EXECUTE') AS ok`.execute(
      core,
    );
    expect(granted.rows[0]?.ok).toBe(false);
    const refused = await enrich(ops.db);
    expect(refused).toMatch(/^42501: /);
    expect(refused).toContain('permission denied for function fn_enrich_feedback');
  });

  it("[reviewer P2 M-3] LIVE PROOF of the definer's own refusal: with EXECUTE granted to ops_api for this test the login reaches the body and it answers 42501 FEEDBACK_ENRICH_NOT_FOR_OPS_API", async () => {
    const fn = 'fb.fn_enrich_feedback(uuid, uuid, boolean, text[], boolean, varchar)';
    adminSql(`GRANT EXECUTE ON FUNCTION ${fn} TO ops_api`);
    try {
      const refused = await enrich(ops.db);
      expect(refused).toMatch(/^42501: /);
      expect(refused).toContain('FEEDBACK_ENRICH_NOT_FOR_OPS_API');
    } finally {
      adminSql(`REVOKE EXECUTE ON FUNCTION ${fn} FROM ops_api`);
    }
    expect(
      adminSql(`SELECT has_function_privilege('ops_api_server', '${fn}'::regprocedure, 'EXECUTE')`),
    ).toBe('f');
  });

  it('CONTROL: the core login reaches the definer (an answer that is not there is the uniform NOT_FOUND)', async () => {
    expect(await enrich(core)).toMatch(/^NOT_FOUND/);
  });
});
