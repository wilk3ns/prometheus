import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadCacheConfig, loadWikiCuratorConfig } from '@prometheus/config';
import { adminSql } from '@prometheus/db/testing';
import {
  openModelRouter,
  openRequestServer,
  openWikiServices,
  type CuratorRuntime,
  type RequestServer,
  type WikiServices,
} from '../src/bootstrap.js';
import { openRuntime } from '../src/composition/dev.js';
import { verifyWorkflowId } from '../src/curator/workflows.js';
import { serveRequestLoops, type ServeLoops } from '../src/ops/serve-loops.js';
import { CASSETTE_DIR, SEASON } from './support/curator-scenarios.js';
import { uniqueId } from './support/inbox-it.js';

/**
 * [ENG-T8 P17.2b][guardrails: ADR-S-T5-01 single writer, WF-03 before the Blueprint] what every serving curator runs (`openRequestServer` driven by `serveRequestLoops`, exactly as the
 * production entry does) answers the core's verification requests: a paid buyer's BASELINE node gets its WF-03 run without anybody typing a command.
 */
vi.setConfig({ testTimeout: 120_000 });

const PICKUP_MS = 15_000;

describe('[ENG-T8 P17.2b] the serving curator starts the verification a buyer waits on', () => {
  let runtime: CuratorRuntime;
  let services: WikiServices;
  let server: RequestServer;
  const nodeKey = uniqueId('PL-SERVE').toUpperCase();
  const runs = (): number =>
    Number(
      adminSql(
        `SELECT count(*) FROM dbos.workflow_status WHERE workflow_uuid = '${verifyWorkflowId({ layer: 'CITY', nodeKey, season: SEASON }, 1)}'`,
      ),
    );

  /** Serves with `loops` until the request has a run or 15 s are over; returns how long it took. */
  async function serve(loops: ServeLoops): Promise<number> {
    const stop = new AbortController();
    const done = serveRequestLoops({
      loops,
      settled: () => server.executor.settled(),
      signal: stop.signal,
      log: () => undefined,
    });
    const started = Date.now();
    while (runs() === 0 && Date.now() - started < PICKUP_MS) await new Promise((r) => setTimeout(r, 250));
    const took = Date.now() - started;
    stop.abort();
    await done;
    return took;
  }

  beforeAll(async () => {
    runtime = await openRuntime(loadWikiCuratorConfig(process.env));
    services = openWikiServices(runtime, loadCacheConfig(process.env));
    server = await openRequestServer(
      runtime,
      services,
      await openModelRouter(runtime, { mode: 'replay', cassetteDir: CASSETTE_DIR }),
    );
    // what earlier files left: the loops of this file would start it
    adminSql(
      `UPDATE wiki.crawl_run SET status = 'FAILED', error_code = 'IT_DRAINED' WHERE status IN ('QUEUED', 'RUNNING');
       DELETE FROM apps.wiki_verify_request`,
    );
    await services.layers.writeNode({
      layer: 'CITY',
      nodeKey,
      fields: {
        id: nodeKey,
        country_iso2: 'PL',
        city_name_en: 'Served City',
        monthly_living_min_eur: 700,
        monthly_living_max_eur: 1100,
        minor_consents_json: [],
        attributes_json: {},
      },
      depth: 'BASELINE',
      score: null,
      citations: [],
      slotCompleteness: {},
      wikiStatus: null,
      lockedPaths: [],
      expectedVersion: 0,
      actor: 'HUMAN',
      reason: 'P17.2b serving IT',
      verifiedAt: new Date(),
      evidenceBasis: 'VERIFIED_CITATIONS',
    });
    await runtime.repo.upsertSeed(
      [],
      [
        {
          id: runtime.ids.next(),
          target_key: nodeKey,
          country_iso2: 'PL',
          layer_hint: 'CITY',
          max_depth: 0,
          max_pages: 1,
          seed_urls: ['https://www.pw.edu.pl/served-city'],
        },
      ],
    );
    adminSql(
      `INSERT INTO apps.wiki_verify_request (layer, node_key, season, expected_version) VALUES ('CITY', '${nodeKey}', '${SEASON}', 1)`,
    );
  });

  afterAll(async () => {
    adminSql(
      `DELETE FROM apps.wiki_verify_request WHERE node_key = '${nodeKey}'; DELETE FROM wiki.crawl_target WHERE target_key = '${nodeKey}'`,
    );
    await server?.close();
    await services?.close();
    await runtime?.close();
  });

  it('CONTROL first: served by the inbox and crawl-run loops alone (what a564f601 served), the request has no run after 15 s', async () => {
    await serve({ ...server.loops, verify: { pass: () => Promise.resolve(), intervalMs: 10_000 } });
    expect(runs()).toBe(0);
  });

  it('served by the loops of `openRequestServer`, the same request has its one WF-03 run within 15 s', async () => {
    const took = await serve(server.loops);
    expect(runs()).toBe(1);
    expect(took).toBeLessThan(PICKUP_MS);
  });
});
