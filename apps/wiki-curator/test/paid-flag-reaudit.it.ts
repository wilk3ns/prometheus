import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { openInboxIt, uniqueId, type InboxIt } from './support/inbox-it.js';
import {
  asMigrator,
  enrollAdmin,
  outcomeCount,
  outcomeOf,
  stageBreakerPaidFlag,
} from './support/ops-staging.js';

/**
 * [T7-M-0.2][CB-04 paid-flag, ENG-T7 ruling 5][guardrails: the kind is the breaker's alone (chk_wcr_source); a system run counts against no admin's cap; one outcome per request] the curator inbox over the REAL
 * tables as `wiki_writer`: the DDL admits the system kind only from the breaker, the bound target is found, a run with no admin is stored, and a request for a node the Wiki lacks ends with exactly one outcome.
 */
describe('[T7-M-0.2] curator inbox: PAID_FLAG_REAUDIT (CB-04 paid flag)', () => {
  let it$: InboxIt;
  const targets: string[] = [];
  const insert = (kind: string, source: string, admin: string): string => {
    const node = `k:${randomUUID()}`;
    return asMigrator(
      `INSERT INTO apps.wiki_curator_request (id, kind, source, layer, node_key, season, payload_json, payload_sha256, reason, dedupe_key, requested_by_admin_id)
       VALUES (gen_random_uuid(), '${kind}', '${source}', 'PROGRAM_SPEC', '${node}', '2027-FALL',
               '{"kind":"${kind}","layer":"PROGRAM_SPEC","node_key":"${node}","season":"2027-FALL"}'::jsonb, repeat('a', 64), 'it reason fixture', 'it:${randomUUID()}',
               ${admin === 'NULL' ? 'NULL' : `'${admin}'::uuid`})`,
    );
  };

  beforeAll(async () => {
    it$ = await openInboxIt();
  });
  afterAll(async () => {
    for (const t of targets)
      adminSql(
        `DELETE FROM wiki.crawl_run WHERE target_key = '${t}'; DELETE FROM wiki.crawl_target WHERE target_key = '${t}'`,
      );
    await it$?.close();
  });

  it('the DDL: PAID_FLAG_REAUDIT is accepted from the breaker with no admin; from a backoffice source, or with an admin, it is refused by chk_wcr_source (CONTROL: the breaker row above)', async () => {
    expect(() => insert('PAID_FLAG_REAUDIT', 'CB04_BREAKER', 'NULL')).not.toThrow();
    const admin = (await enrollAdmin('SUPER_ADMIN')).id;
    expect(() => insert('PAID_FLAG_REAUDIT', 'BACKOFFICE', admin)).toThrow(/chk_wcr_source|chk_wcr_step_up/);
    expect(() => insert('PAID_FLAG_REAUDIT', 'CB04_BREAKER', admin)).toThrow(/chk_wcr_source/);
    // the breaker still cannot file a kind that is not its own
    expect(() => insert('HUMAN_EDIT', 'CB04_BREAKER', 'NULL')).toThrow(/chk_wcr_source/);
  });

  it('findBoundCrawlTarget finds only an ACTIVE target bound to THAT node; insertCrawlRun stores a run with requested_by_admin_id NULL that counts against no admin cap, and a second run of the same target is the single-flight refusal', async () => {
    const node = `${uniqueId('pf')}:2027-FALL`;
    const key = uniqueId('pf-target');
    targets.push(key);
    const bind = (active: boolean, boundNode: string): void =>
      void adminSql(
        `INSERT INTO wiki.crawl_target (id, target_key, country_iso2, layer_hint, seed_urls_json, max_depth, max_pages, active, bound_layer, bound_node_key, season)
         VALUES (gen_random_uuid(), '${key}', 'PL', 'PROGRAM', '["https://www.pw.edu.pl/it"]', 1, 5, ${active}, 'PROGRAM_SPEC', '${boundNode}', '2027-FALL')
         ON CONFLICT (target_key) DO UPDATE SET active = EXCLUDED.active, bound_node_key = EXCLUDED.bound_node_key`,
      );
    const find = (n: string) => it$.store.transaction((tx) => tx.findBoundCrawlTarget('PROGRAM_SPEC', n));
    bind(false, node);
    expect(await find(node)).toBeUndefined(); // inactive
    bind(true, `${node}-other`);
    expect(await find(node)).toBeUndefined(); // bound to another node
    bind(true, node);
    expect(await find(node)).toEqual({ targetKey: key, countryIso2: 'PL' }); // CONTROL
    const requestId = stageBreakerPaidFlag({
      layer: 'PROGRAM_SPEC',
      node_key: node,
      season: '2027-FALL',
      reason: 'it paid flag fixture',
    });
    const first = await it$.store.transaction((tx) =>
      tx.insertCrawlRun({
        requestId,
        runKind: 'CRAWL_TARGET',
        mode: 'DEEP_VERIFY',
        targetKey: key,
        countryIso2: 'PL',
        season: '2027-FALL',
        adminId: null,
      }),
    );
    expect(first).toBe(true);
    expect(
      adminSql(
        `SELECT mode || ',' || status || ',' || (requested_by_admin_id IS NULL)::text FROM wiki.crawl_run WHERE request_id = '${requestId}'`,
      ),
    ).toBe('DEEP_VERIFY,QUEUED,true');
    const second = await it$.store.transaction((tx) =>
      tx.insertCrawlRun({
        requestId: randomUUID(),
        runKind: 'CRAWL_TARGET',
        mode: 'DEEP_VERIFY',
        targetKey: key,
        countryIso2: 'PL',
        season: '2027-FALL',
        adminId: null,
      }),
    );
    expect(second).toBe(false);
    // no admin cap is spent by a system run
    expect(await it$.store.transaction((tx) => tx.manualTriggersSince(new Date(Date.now() - 60_000)))).toBe(
      Number(
        adminSql(
          `SELECT count(*) FROM wiki.crawl_run WHERE run_kind = 'CRAWL_TARGET' AND requested_by_admin_id IS NOT NULL AND created_at >= now() - interval '60 seconds'`,
        ),
      ),
    );
  });

  it('end to end through the processor: a request for a node the Wiki does not hold ends with ONE outcome REJECTED_INVALID:NODE_NOT_FOUND, no receipt, no run', async () => {
    const node = `${uniqueId('pf-none')}:2027-FALL`;
    const id = stageBreakerPaidFlag({
      layer: 'PROGRAM_SPEC',
      node_key: node,
      season: '2027-FALL',
      reason: 'it paid flag fixture',
    });
    expect(await it$.processor.processOne(id)).toBe('REJECTED_INVALID');
    expect(outcomeOf(id)).toBe('REJECTED_INVALID:NODE_NOT_FOUND');
    expect(outcomeCount(id)).toBe(1);
    expect(adminSql(`SELECT count(*) FROM wiki.crawl_run WHERE request_id = '${id}'`)).toBe('0');
    expect(adminSql(`SELECT count(*) FROM wiki.human_edit_receipt WHERE request_id = '${id}'`)).toBe('0');
  });
});
