import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { toWikiNodeRef } from '../src/durable/durable-types.js';
import { KyselyBlueprintWiki, KyselyVerifyBacklog } from '../src/modules/apps/index.js';
import {
  CURATOR_DOWN_AFTER_MS,
  CuratorDownWatch,
  KyselyJobClaims,
  TicketIncidentSink,
} from '../src/modules/ops/index.js';
import { SEASON, seedBlueprintCatalog, type BlueprintCatalog } from './support/blueprint-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';

/**
 * [ENG-T8 P17.2][ADR-S-T8-16 Decision 3] The curator-down alarm on the real inbox, as `app_core`: what counts as pending, that the node keys are the ones the core itself writes into the inbox, and the
 * ticket that opens and closes.
 */
const JOB = 'curator-down-watch';
const CITATIONS = JSON.stringify([
  {
    source_url: 'https://example.test/official',
    verbatim_quote: 'official requirement quote used by the integration seed',
    retrieved_at: '2026-12-01T00:00:00Z',
    field_path: 'x',
  },
]);
const TICKET = `category = 'CURATOR_DOWN' AND status IN ('OPEN', 'IN_PROGRESS')`;

describe('[ENG-T8 P17.2] CURATOR_DOWN on the database', () => {
  let db: Database;
  let clock: string;
  let cat: BlueprintCatalog;
  const targets: string[] = [];

  /** The nodes of the TR catalogue that every catalogue shares; their depth is put back at the end. */
  const SHARED = [
    `wiki.destination_country_rule SET verification_depth = '%' WHERE country_iso2 = 'TR' AND admission_season = '${SEASON}'`,
    `wiki.origin_equivalency_rule SET verification_depth = '%' WHERE destination_country_iso2 = 'TR' AND citizenship_country = 'AZ' AND diploma_origin_country = 'GE' AND diploma_type = 'CIS_11YR_ATTESTAT' AND admission_season = '${SEASON}'`,
  ];
  const shareDepth = (depth: string): void =>
    SHARED.forEach((statement) => void adminSql(`UPDATE ${statement.replace('%', depth)}`));

  const wiki = () => new KyselyBlueprintWiki(db);
  const facts = () =>
    ({
      programId: cat.item.program_id,
      specId: cat.specId,
      admissionSeason: SEASON,
      snapshot: { citizenship_country: 'AZ', diploma_country: 'GE', diploma_type: 'CIS_11YR_ATTESTAT' },
    }) as unknown as Parameters<KyselyBlueprintWiki['requestVerify']>[0];
  const bind = (nodeKey: string): void => {
    targets.push(nodeKey);
    adminSql(
      `INSERT INTO wiki.crawl_target (id, target_key, country_iso2, layer_hint, seed_urls_json) VALUES ('${randomUUID()}', '${nodeKey}', 'TR', 'PROGRAM', '["https://example.edu.tr/"]') ON CONFLICT DO NOTHING`,
    );
  };
  const age = (nodeKeys: readonly string[], minutes: number): void =>
    void adminSql(
      `UPDATE apps.wiki_verify_request SET requested_at = now() - interval '${minutes} minutes' WHERE node_key IN (${nodeKeys.map((k) => `'${k}'`).join(', ')})`,
    );
  const backlog = () => new KyselyVerifyBacklog(db).backlog();

  beforeAll(async () => {
    clock = fileClock();
    db = await connectAs('app_core', itConnection('app_core'));
    adminSql('DELETE FROM apps.wiki_verify_request');
    cat = await seedBlueprintCatalog('curdown', {
      spec: 'BASELINE',
      university: 'BASELINE',
      city: 'BASELINE',
      housing: 'BASELINE',
    });
    shareDepth('BASELINE');
  });
  afterAll(async () => {
    shareDepth('DEEP_VERIFIED');
    adminSql(
      `DELETE FROM apps.wiki_verify_request; DELETE FROM ops.core_job_claim WHERE job = '${JOB}';
       DELETE FROM wiki.crawl_target WHERE target_key IN (${targets.map((t) => `'${t}'`).join(', ')})`,
    );
    retireStateSince(clock);
    await db?.destroy();
  });

  it('every layer: a request the core itself left counts once the node has a crawl target, and never without one (the curator refuses those by name)', async () => {
    const { refs } = await wiki().resolveRefs(facts());
    expect(refs.map((r) => `${r.layer} ${r.depth}`).sort()).toEqual(
      ['CITY', 'COUNTRY', 'HOUSING', 'ORIGIN_EQUIVALENCY', 'PROGRAM_SPEC', 'UNIVERSITY'].map(
        (l) => `${l} BASELINE`,
      ),
    );
    await wiki().requestVerify(
      facts(),
      refs.map((r) => ({
        layer: r.layer,
        nodeId: toWikiNodeRef(r.layer, r.nodeId),
        version: r.version,
        depth: r.depth,
      })),
    );
    expect(adminSql('SELECT count(*) FROM apps.wiki_verify_request')).toBe('6');
    expect((await backlog()).pending).toBe(0);
    for (const [i, ref] of refs.entries()) {
      bind(ref.nodeKey);
      expect((await backlog()).pending, ref.layer).toBe(i + 1);
    }
  });

  it('a request is answered when its node leaves BASELINE or moves to another version; the age is the one of the oldest that is left', async () => {
    age([cat.specKey], 40);
    age([cat.cityId], 20);
    expect((await backlog()).oldestAgeS).toBeGreaterThanOrEqual(40 * 60);
    const setSpec = (set: string) =>
      adminSql(`UPDATE wiki.program_season_spec SET ${set} WHERE id = '${cat.specId}'`);
    for (const [answer, undo] of [
      [
        `verification_depth = 'DEEP_VERIFIED', verification_score = 0.96, citations_json = '${CITATIONS}'`,
        `verification_depth = 'BASELINE'`,
      ],
      [`verification_depth = 'QUARANTINED'`, `verification_depth = 'BASELINE'`],
      ['version = version + 1', 'version = version - 1'],
    ] as const) {
      setSpec(answer);
      const left = await backlog();
      expect(left.pending, answer).toBe(5);
      expect(left.oldestAgeS, answer).toBeGreaterThanOrEqual(20 * 60);
      expect(left.oldestAgeS, answer).toBeLessThan(21 * 60);
      setSpec(undo);
    }
    expect((await backlog()).pending).toBe(6);
  });

  it('the page: ONE open P1 with the age, none more while it is claimed, closed by the core when the backlog is gone, and a new one at the next outage; CONTROL: a backlog younger than the limit raises none', async () => {
    const watch = new CuratorDownWatch({
      source: new KyselyVerifyBacklog(db),
      incidents: new TicketIncidentSink(db, createUuidV7Generator(systemClock)),
      claims: new KyselyJobClaims(db),
    });
    const open = (): string => adminSql(`SELECT count(*) FROM ops.discrepancy_ticket WHERE ${TICKET}`);
    const everyKey = [...targets];
    const limitMin = CURATOR_DOWN_AFTER_MS / 60_000;
    age(everyKey, limitMin - 1);
    await watch.run();
    expect(open()).toBe('0');
    age(everyKey, limitMin + 1);
    await watch.run();
    await watch.run();
    expect(
      adminSql(
        `SELECT priority || ' ' || dedupe_key || ' ' || (summary_struct ->> 'pending') || ' ' || ((summary_struct ->> 'oldestAgeS')::int >= ${CURATOR_DOWN_AFTER_MS / 1_000}) FROM ops.discrepancy_ticket WHERE ${TICKET}`,
      ),
    ).toBe('P1 curator-down:wiki-verification 6 true');
    age(everyKey, 0);
    await watch.run();
    expect(open()).toBe('0');
    age(everyKey, limitMin + 1);
    await watch.run();
    expect(open()).toBe('1');
  });
});
