import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import type { CrawlResult } from '../src/crawler/crawl-runner.js';
import { CrawlRunExecutor, type CrawlRunWork } from '../src/ops/crawl-run-executor.js';
import { serveLoops, serveRequestLoops } from '../src/ops/serve-loops.js';
import { KyselyCrawlRunStore } from '../src/persistence/kysely-crawl-run-store.js';
import {
  ensureOfficialHost,
  openInboxIt,
  SEASON,
  seedUniversity,
  uniqueId,
  type InboxIt,
} from './support/inbox-it.js';
import { asMigrator, outcomeOf, stageBreakerQuarantine } from './support/ops-staging.js';

/**
 * [T6-M-C2b][review C1 H-1][guardrails: CB-04 refund-signal quarantine is a safety path; G8] `serve-requests` runs the inbox and the crawl runs as INDEPENDENT
 * loops: while a crawl run is blocked (a season build lasts hours) a staged urgent quarantine is applied within one inbox pass. CONTROL: the sequential
 * composition the loop replaced (the runs awaited before the inbox) leaves the same request unapplied while the run is held.
 */
vi.setConfig({ testTimeout: 300_000 });

describe('[T6-M-C2b][H-1] the inbox is not held up by a running crawl run', () => {
  let it$: InboxIt;
  const keys: string[] = [];
  const setFlag = (key: string, on: boolean): void => {
    asMigrator(`UPDATE ops.system_feature_flag SET enabled = ${on} WHERE flag_key = '${key}'`);
  };
  let pausedBefore = 'f';

  const report = (key: string): CrawlResult => ({
    halted: false,
    targetKey: key,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    fetchedCount: 0,
    blockedProxyRequestsCount: 0,
    outcomes: [],
  });

  /** A queued crawl run whose crawl blocks until `release()`. */
  function blockedRun(): { executor: CrawlRunExecutor; id: string; release: () => void } {
    const key = `it:loops-${randomUUID().slice(0, 8)}:2027-fall`;
    keys.push(key);
    adminSql(
      `INSERT INTO wiki.crawl_target (id, target_key, country_iso2, layer_hint, seed_urls_json, max_depth, max_pages)
       VALUES ('${randomUUID()}', '${key}', 'PL', 'UNIVERSITY', '["https://example.edu.pl/"]', 1, 5)`,
    );
    const id = randomUUID();
    adminSql(
      `INSERT INTO wiki.crawl_run (id, run_kind, mode, target_key, status) VALUES ('${id}', 'CRAWL_TARGET', 'CRAWL_ONLY', '${key}', 'QUEUED')`,
    );
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const work: CrawlRunWork = {
      crawl: async (target) => {
        await held;
        return report(target.targetKey);
      },
      baseline: () => Promise.reject(new Error('not used')),
      verify: () => Promise.reject(new Error('not used')),
    };
    const executor = new CrawlRunExecutor({
      store: new KyselyCrawlRunStore(it$.db, it$.repo),
      work,
      now: () => new Date(),
      log: () => undefined,
    });
    return { executor, id, release };
  }
  const status = (id: string): string => adminSql(`SELECT status FROM wiki.crawl_run WHERE id = '${id}'`);
  const until = async (done: () => boolean, ms = 20_000): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    return done();
  };
  const stageQuarantine = async (): Promise<string> => {
    const node = uniqueId('it-loop');
    await seedUniversity(it$.layers, node);
    return stageBreakerQuarantine({
      layer: 'UNIVERSITY',
      node_key: node,
      season: SEASON,
      reason: 'CB-04 refund signal',
    });
  };

  beforeAll(async () => {
    it$ = await openInboxIt();
    ensureOfficialHost();
    pausedBefore = adminSql(`SELECT enabled FROM ops.system_feature_flag WHERE flag_key = 'crawler.paused'`);
    adminSql(
      `UPDATE wiki.crawl_run SET status = 'FAILED', error_code = 'IT_DRAINED' WHERE status IN ('QUEUED', 'RUNNING')`,
    );
    setFlag('crawler.paused', false);
  });
  afterAll(async () => {
    setFlag('crawler.paused', pausedBefore === 't');
    for (const k of keys)
      adminSql(
        `DELETE FROM wiki.crawl_run WHERE target_key = '${k}'; DELETE FROM wiki.crawl_target WHERE target_key = '${k}'`,
      );
    await it$?.close();
  });

  it('with a crawl run blocked, an urgent quarantine staged meanwhile reaches APPLIED within an inbox pass, and the run still finishes afterwards', async () => {
    const { executor, id, release } = blockedRun();
    const stop = new AbortController();
    const loops = serveRequestLoops({
      loops: serveLoops({
        processor: it$.processor,
        executor,
        verify: { tick: () => Promise.resolve() }, // proved in `serve-verification.it.ts`
      }),
      settled: () => executor.settled(),
      signal: stop.signal,
      log: () => undefined,
    });
    try {
      expect(await until(() => status(id) === 'RUNNING')).toBe(true);
      const request = await stageQuarantine();
      expect(await until(() => outcomeOf(request) === 'APPLIED:-')).toBe(true);
      expect(status(id)).toBe('RUNNING'); // the run is still blocked: the inbox did not wait for it
    } finally {
      release();
      stop.abort();
    }
    await loops;
    expect(status(id)).toBe('SUCCEEDED');
  });

  it('CONTROL: the sequential loop it replaced (runs awaited before the inbox) leaves the same request unapplied while the run is held', async () => {
    const { executor, id, release } = blockedRun();
    const request = await stageQuarantine();
    const sequential = (async () => {
      await executor.tick(); // the old `tick`: the runs are awaited ...
      await it$.processor.tick(); // ... before the inbox is read
    })();
    expect(await until(() => status(id) === 'RUNNING')).toBe(true);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(outcomeOf(request)).toBe(''); // still pending
    release();
    await sequential;
    expect(outcomeOf(request)).toBe('APPLIED:-');
  });
});
