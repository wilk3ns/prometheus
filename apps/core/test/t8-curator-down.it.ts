import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { toWikiNodeRef } from '../src/durable/durable-types.js';
import { KyselyBlueprintWiki, KyselyCuratorBacklog } from '../src/modules/apps/index.js';
import {
  CURATOR_DOWN_AFTER_MS,
  CuratorDownWatch,
  KyselyJobClaims,
  TicketIncidentSink,
} from '../src/modules/ops/index.js';
import { SEASON, seedBlueprintCatalog, type BlueprintCatalog } from './support/blueprint-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';

/**
 * [ENG-T8 P17.2, P17.2b][ADR-S-T8-16 Decision 3] The curator-down alarm on the two real queues of the curator, as `app_core`: what counts as pending, that the node keys are the ones the core itself writes,
 * that a back-office request is pending exactly while the curator's own query would pick it up, the ticket that opens and closes, and the silence while a curator serves.
 */
const JOB = 'curator-down-watch';
const CURATOR = fileURLToPath(new URL('../../wiki-curator/', import.meta.url));
const CITATIONS = JSON.stringify([
  {
    source_url: 'https://example.test/official',
    verbatim_quote: 'official requirement quote used by the integration seed',
    retrieved_at: '2026-12-01T00:00:00Z',
    field_path: 'x',
  },
]);
/** An outcome is append-only, so a request is never removed: it is answered. */
const ANSWER_EVERY_REQUEST = `INSERT INTO wiki.curator_request_outcome (request_id, outcome)
  SELECT r.id, 'NOOP_ALREADY' FROM apps.wiki_curator_request r
   WHERE NOT EXISTS (SELECT 1 FROM wiki.curator_request_outcome o WHERE o.request_id = r.id)`;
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
  const verification = async () => (await new KyselyCuratorBacklog(db).backlog()).verification;
  const inbox = async () => (await new KyselyCuratorBacklog(db).backlog()).inbox;
  const watch = () =>
    new CuratorDownWatch({
      source: new KyselyCuratorBacklog(db),
      incidents: new TicketIncidentSink(db, createUuidV7Generator(systemClock)),
      claims: new KyselyJobClaims(db),
    });
  const tickets = (): string =>
    adminSql(
      `SELECT coalesce(string_agg(priority || ' ' || dedupe_key || ' ' || (summary_struct ->> 'late'), ', '), 'none') FROM ops.discrepancy_ticket WHERE ${TICKET}`,
    );

  beforeAll(async () => {
    clock = fileClock();
    db = await connectAs('app_core', itConnection('app_core'));
    // what earlier files left: verification requests, back-office requests nobody will answer, crawl runs the curator process of the last test would start
    adminSql(
      `DELETE FROM apps.wiki_verify_request;
       ${ANSWER_EVERY_REQUEST};
       UPDATE wiki.crawl_run SET status = 'FAILED', error_code = 'IT_DRAINED' WHERE status IN ('QUEUED', 'RUNNING')`,
    );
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
      `DELETE FROM apps.wiki_verify_request; DELETE FROM ops.core_job_claim WHERE job LIKE '${JOB}:%';
       ${ANSWER_EVERY_REQUEST};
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
    expect((await verification()).pending).toBe(0);
    for (const [i, ref] of refs.entries()) {
      bind(ref.nodeKey);
      expect((await verification()).pending, ref.layer).toBe(i + 1);
    }
  });

  it('a request is answered when its node leaves BASELINE or moves to another version; the age is the one of the oldest that is left', async () => {
    age([cat.specKey], 40);
    age([cat.cityId], 20);
    expect((await verification()).oldestAgeS).toBeGreaterThanOrEqual(40 * 60);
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
      const left = await verification();
      expect(left.pending, answer).toBe(5);
      expect(left.oldestAgeS, answer).toBeGreaterThanOrEqual(20 * 60);
      expect(left.oldestAgeS, answer).toBeLessThan(21 * 60);
      setSpec(undo);
    }
    expect((await verification()).pending).toBe(6);
  });

  it('the page: ONE open P1 with the age, none more while it is claimed, closed by the core when the backlog is gone, and a new one at the next outage; CONTROL: a backlog younger than the limit raises none', async () => {
    const everyKey = [...targets];
    const limitMin = CURATOR_DOWN_AFTER_MS.verification / 60_000;
    age(everyKey, limitMin - 1);
    await watch().run();
    expect(tickets()).toBe('none');
    age(everyKey, limitMin + 1);
    await watch().run();
    await watch().run();
    expect(tickets()).toBe('P1 curator-down:P1 ["verification"]');
    expect(
      adminSql(
        `SELECT (summary_struct ->> 'verificationPending') || ' ' || ((summary_struct ->> 'verificationOldestAgeS')::int >= ${CURATOR_DOWN_AFTER_MS.verification / 1_000}) FROM ops.discrepancy_ticket WHERE ${TICKET}`,
      ),
    ).toBe('6 true');
    age(everyKey, 0);
    await watch().run();
    expect(tickets()).toBe('none');
    age(everyKey, limitMin + 1);
    await watch().run();
    expect(tickets()).toBe('P1 curator-down:P1 ["verification"]');
    age(everyKey, 0);
    await watch().run();
    expect(tickets()).toBe('none');
  });

  describe('[ENG-T8 P17.2b] the back-office inbox', () => {
    const request = (kind: 'QUARANTINE_URGENT' | 'PAID_FLAG_REAUDIT', minutes: number): string => {
      const id = randomUUID();
      const payload = JSON.stringify({ kind, layer: 'CITY', node_key: cat.cityId, season: SEASON });
      adminSql(
        `INSERT INTO apps.wiki_curator_request (id, kind, source, layer, node_key, season, payload_json, payload_sha256, reason, dedupe_key, created_at)
         VALUES ('${id}', '${kind}', 'CB04_BREAKER', 'CITY', '${cat.cityId}', '${SEASON}', '${payload}'::jsonb, repeat('a', 64), 'curator-down IT', 'curdown:${id}', now() - interval '${minutes} minutes')`,
      );
      return id;
    };
    const decide = (id: string, outcome: string): void =>
      void adminSql(
        `INSERT INTO wiki.curator_request_outcome (request_id, outcome) VALUES ('${id}', '${outcome}')`,
      );
    /** The curator's own query (`KyselyInboxStore.pendingIds`), taken from its source: the core may not import the curator. */
    const curatorPending = (): string[] => {
      const source = readFileSync(join(CURATOR, 'src/persistence/kysely-inbox-store.ts'), 'utf8');
      const query = /async pendingIds\([\s\S]*?sql<[^>]*>`([\s\S]*?)`/.exec(source)?.[1];
      if (query === undefined) throw new Error('pendingIds is no longer one SQL statement');
      return adminSql(query.replace('${limit}', '10000')).split('\n').filter(Boolean);
    };

    it('a request is pending exactly while the curator would still pick it up: every outcome, and none', async () => {
      expect([(await inbox()).pending, curatorPending()]).toEqual([0, []]);
      const open = request('PAID_FLAG_REAUDIT', 3);
      for (const outcome of [
        'APPLIED',
        'NOOP_ALREADY',
        'REJECTED_STEP_UP',
        'REJECTED_STALE_VERSION',
        'REJECTED_INVALID',
        'REJECTED_ROLE',
      ]) {
        const id = request('PAID_FLAG_REAUDIT', 9);
        expect(curatorPending().sort(), outcome).toEqual([open, id].sort());
        expect((await inbox()).pending, outcome).toBe(2);
        expect((await inbox()).oldestAgeS, outcome).toBeGreaterThanOrEqual(9 * 60);
        decide(id, outcome);
        expect(curatorPending(), outcome).toEqual([open]);
        expect((await inbox()).pending, outcome).toBe(1);
        expect((await inbox()).oldestAgeS, outcome).toBeLessThan(4 * 60);
      }
      decide(open, 'APPLIED');
    });

    it('pending for 6 minutes: one P1 that names the inbox; CONTROL: 4 minutes, and 6 minutes but applied or refused, raise nothing', async () => {
      const young = request('PAID_FLAG_REAUDIT', 4);
      decide(request('PAID_FLAG_REAUDIT', 6), 'APPLIED');
      decide(request('QUARANTINE_URGENT', 6), 'REJECTED_INVALID');
      await watch().run();
      expect(tickets()).toBe('none');
      const late = request('PAID_FLAG_REAUDIT', 6);
      await watch().run();
      await watch().run();
      expect(tickets()).toBe('P1 curator-down:P1 ["inbox"]');
      decide(late, 'APPLIED');
      await watch().run();
      expect(tickets()).toBe('none');
      decide(young, 'APPLIED');
    });

    it('an urgent quarantine pending for 6 minutes is a P0, also when a P1 is open for the verification: it takes the place of that ticket, and the P1 comes back when it is applied', async () => {
      age(targets, 20);
      await watch().run();
      expect(tickets()).toBe('P1 curator-down:P1 ["verification"]');
      const urgent = request('QUARANTINE_URGENT', 6);
      await watch().run();
      expect(tickets()).toBe('P0 curator-down:P0 ["verification", "inbox"]');
      decide(urgent, 'APPLIED');
      await watch().run();
      expect(tickets()).toBe('P1 curator-down:P1 ["verification"]');
      age(targets, 0);
      await watch().run();
      expect(tickets()).toBe('none');
    });

    it('[P17.2b-A] an urgent quarantine behind an older normal request counts by its own age: 6 minutes is a P0; CONTROL: 4 minutes is the P1 of the normal one, and an answered one is no age', async () => {
      const normal = request('PAID_FLAG_REAUDIT', 10);
      const young = request('QUARANTINE_URGENT', 4);
      await watch().run();
      expect(tickets()).toBe('P1 curator-down:P1 ["inbox"]');
      const late = request('QUARANTINE_URGENT', 6);
      const { oldestAgeS, oldestUrgentAgeS } = await inbox();
      expect(oldestAgeS).toBeGreaterThanOrEqual(10 * 60);
      expect(oldestUrgentAgeS).toBeGreaterThanOrEqual(6 * 60);
      expect(oldestUrgentAgeS).toBeLessThan(7 * 60);
      await watch().run();
      expect(tickets()).toBe('P0 curator-down:P0 ["inbox"]');
      decide(late, 'APPLIED');
      decide(young, 'APPLIED');
      expect((await inbox()).oldestUrgentAgeS).toBe(0);
      decide(normal, 'APPLIED');
      await watch().run();
      expect(tickets()).toBe('none');
    });
  });

  it('[ENG-T8 P17.2b] while a real `serve-requests` process serves, a fresh request of the core gets its run and no ticket is raised (its control is the younger backlog above)', async () => {
    adminSql(`DELETE FROM apps.wiki_verify_request WHERE node_key <> '${cat.cityId}'`);
    age([cat.cityId], 0);
    const run = (): string =>
      adminSql(
        `SELECT coalesce(max(status), 'none') FROM dbos.workflow_status WHERE workflow_uuid LIKE 'wiki-verify:CITY:${cat.cityId}:%'`,
      );
    expect(run()).toBe('none');
    const curator = spawn(
      process.execPath,
      ['--conditions=@prometheus/source', '--import', 'tsx', 'src/cli.ts', 'serve-requests'],
      { cwd: CURATOR, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    curator.stdout.on('data', (d: Buffer) => (output += d.toString()));
    curator.stderr.on('data', (d: Buffer) => (output += d.toString()));
    const ended = new Promise((resolve) => curator.once('exit', resolve));
    try {
      const deadline = Date.now() + 60_000;
      while (['none', 'PENDING'].includes(run()) && curator.exitCode === null && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 500));
      expect(run(), output).toBe('SUCCESS');
      await watch().run();
      expect(tickets()).toBe('none');
    } finally {
      curator.kill();
      await ended;
    }
  }, 90_000);
});
