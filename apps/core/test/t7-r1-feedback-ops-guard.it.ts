import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { connectAs, pgErrorCode, type Database } from '@prometheus/db';
import { itConnection } from '@prometheus/db/testing';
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
      .catch((error: unknown) => pgErrorCode(error));

  it('the ops-api login is 42501 (FEEDBACK_ENRICH_NOT_FOR_OPS_API) even with the inherited EXECUTE', async () => {
    expect(await enrich(ops.db)).toBe('42501');
  });

  it('CONTROL: the core login reaches the definer (an answer that is not there is the uniform NOT_FOUND)', async () => {
    expect(await enrich(core)).toBe('NOT_FOUND');
  });
});
