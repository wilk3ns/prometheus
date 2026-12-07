import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { KyselyVerifyRequestSource } from '../src/persistence/kysely-verify-request-source.js';
import {
  VerifyRequestServer,
  type VerifyRequestCursor,
  type VerifyRequestRow,
} from '../src/ops/verify-requests.js';

/**
 * [T5-M-B][TECH_CONSULT-12 HIGH-2] the verification inbox against the REAL table and the real `wiki_writer` role: the keyset
 * walk reaches a fresh request that sits behind more handled requests than one page holds, and the cursor is exact at the
 * microsecond ties a JS Date cannot represent. (The curator cannot delete a request it satisfied, so a fixed LIMIT starves.)
 */
describe('[T5-M-B][HIGH-2] apps.wiki_verify_request keyset source', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectAs('wiki_writer', itConnection('wiki_writer'));
    adminSql('DELETE FROM apps.wiki_verify_request');
  });
  afterAll(async () => {
    adminSql('DELETE FROM apps.wiki_verify_request');
    await db.destroy();
  });

  const insertDone = (n: number) =>
    adminSql(
      `INSERT INTO apps.wiki_verify_request (layer, node_key, season, expected_version, requested_at)
       SELECT 'PROGRAM_SPEC', 'done-' || lpad(i::text, 3, '0'), '2027-FALL', 1, now() - interval '3 hours' + (i || ' seconds')::interval
         FROM generate_series(1, ${n}) i`,
    );

  const walk = async (limit: number): Promise<VerifyRequestRow[]> => {
    const source = new KyselyVerifyRequestSource(db);
    const out: VerifyRequestRow[] = [];
    let cursor: VerifyRequestCursor | null = null;
    for (;;) {
      const rows = await source.page(cursor, limit);
      out.push(...rows);
      const last = rows.at(-1);
      if (last === undefined || rows.length < limit) return out;
      cursor = last;
    }
  };

  it('a fresh BASELINE request behind 25 handled ones is started by ONE tick; the 20-row page of the old code is not enough (control)', async () => {
    adminSql('DELETE FROM apps.wiki_verify_request');
    insertDone(25);
    adminSql(
      `INSERT INTO apps.wiki_verify_request (layer, node_key, season, expected_version) VALUES ('PROGRAM_SPEC', 'fresh-node', '2027-FALL', 1)`,
    );
    const run = async (bounds?: { page: number; maxExamined: number }) => {
      const started: string[] = [];
      const server = new VerifyRequestServer({
        source: new KyselyVerifyRequestSource(db),
        layers: {
          findNode: ((_l: string, k: string) =>
            Promise.resolve(
              k.startsWith('done-')
                ? { depth: 'DEEP_VERIFIED', version: 2 }
                : { depth: 'BASELINE', version: 1 },
            )) as never,
        },
        targets: { findTargetByKey: (k) => Promise.resolve({ targetKey: k, countryIso2: 'TR' } as never) },
        start: (t) => (started.push(t.nodeKey), Promise.resolve({ outcome: 'STARTED' as const })),
        log: () => undefined,
        ...(bounds === undefined ? {} : { bounds }),
      });
      await server.tick();
      return started;
    };
    expect(await run()).toEqual(['fresh-node']);
    expect(await run({ page: 20, maxExamined: 20 })).toEqual([]); // the former LIMIT 20
  });

  it('the cursor is exact across rows that tie at the millisecond (different microseconds and keys): each row exactly once, in order', async () => {
    adminSql('DELETE FROM apps.wiki_verify_request');
    adminSql(
      `INSERT INTO apps.wiki_verify_request (layer, node_key, season, expected_version, requested_at)
       SELECT 'CITY', 'tie-' || i, '2027-FALL', 1, now() - interval '1 hour' + (i || ' microseconds')::interval
         FROM generate_series(1, 7) i`,
    );
    for (const limit of [1, 2, 3, 50]) {
      const rows = await walk(limit);
      expect(rows.map((r) => r.nodeKey)).toEqual([1, 2, 3, 4, 5, 6, 7].map((i) => `tie-${i}`));
    }
  });

  it('rows older than 24 hours are outside the window', async () => {
    adminSql('DELETE FROM apps.wiki_verify_request');
    adminSql(
      `INSERT INTO apps.wiki_verify_request (layer, node_key, season, expected_version, requested_at)
       VALUES ('CITY', 'old', '2027-FALL', 1, now() - interval '25 hours'), ('CITY', 'new', '2027-FALL', 1, now())`,
    );
    expect((await walk(10)).map((r) => r.nodeKey)).toEqual(['new']);
  });

  it('[TC-13 MEDIUM-C] 60 ERROR requests (run exists) ahead of one fresh node: the fresh one starts in ONE tick over the real table; counting joins as starts (control) does not reach it', async () => {
    adminSql('DELETE FROM apps.wiki_verify_request');
    insertDone(60);
    adminSql(
      `INSERT INTO apps.wiki_verify_request (layer, node_key, season, expected_version) VALUES ('PROGRAM_SPEC', 'zz-fresh', '2027-FALL', 1)`,
    );
    const run = async (joinCounts: boolean) => {
      const started: string[] = [];
      const alerts: string[] = [];
      const server = new VerifyRequestServer({
        source: new KyselyVerifyRequestSource(db),
        layers: { findNode: (() => Promise.resolve({ depth: 'BASELINE', version: 1 })) as never },
        targets: { findTargetByKey: (k) => Promise.resolve({ targetKey: k, countryIso2: 'TR' } as never) },
        start: (t) => {
          started.push(t.nodeKey);
          return Promise.resolve(
            t.nodeKey === 'zz-fresh' || joinCounts
              ? ({ outcome: 'STARTED' } as const)
              : ({ outcome: 'EXISTS', status: 'ERROR' } as const),
          );
        },
        log: (e) => {
          if (e['event'] === 'WIKI_VERIFY_FAILED_PENDING') alerts.push(String(e['node_id']));
        },
      });
      await server.tick();
      return { started, alerts };
    };
    const fixed = await run(false);
    expect(fixed.started).toContain('zz-fresh');
    expect(fixed.alerts).toHaveLength(60);
    expect((await run(true)).started).not.toContain('zz-fresh');
  });
});
