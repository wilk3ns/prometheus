import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import type { CrawlResult } from '../src/crawler/crawl-runner.js';
import type { BaselineResult, VerifyResult } from '../src/curator/workflows.js';
import { CrawlRunExecutor, type CrawlRunLimits, type CrawlRunWork } from '../src/ops/crawl-run-executor.js';
import { KyselyCrawlRunStore } from '../src/persistence/kysely-crawl-run-store.js';
import { KyselyWikiRepository } from '../src/persistence/kysely-wiki-repository.js';
import { asMigrator } from './support/ops-staging.js';

/**
 * [T6-M-C2b][option-B memo section 3.2 (throttles, kill switch, budget guards) and section 4 G8][guardrails: G8 `crawler.paused` halts a crawl run to PAUSED]
 * the crawl-run executor over the REAL `wiki.crawl_run` as `wiki_writer`, with a scripted crawl and baseline (no network, no model). Every limit has the failing
 * control that shows the assertion is not vacuous.
 */
vi.setConfig({ testTimeout: 300_000 });

/** A season no other test of this file (or of another: they use this century's) has bound a target to; a drawn one sometimes met the targets of an earlier test. */
let seasonYear = 3200;
const freshSeason = (term: 'FALL' | 'SPRING'): string => `${(seasonYear += 1)}-${term}`;

describe('[T6-M-C2b] crawl-run executor', () => {
  let db: Database;
  let store: KyselyCrawlRunStore;
  const created: string[] = [];
  const seasons: string[] = [];
  const keys: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const setFlag = (key: string, on: boolean): void => {
    asMigrator(`UPDATE ops.system_feature_flag SET enabled = ${on} WHERE flag_key = '${key}'`);
  };

  const report = (key: string, fetched = 1, halted = false): CrawlResult => ({
    halted,
    targetKey: key,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    fetchedCount: fetched,
    blockedProxyRequestsCount: 0,
    outcomes: Array.from({ length: fetched }, (_, i) => ({
      status: 'NOT_FETCHED' as const,
      url: `https://example.edu.pl/${i}`,
      depth: 0,
      reason: 'DISALLOWED_HOST' as const,
      detail: 'scripted',
    })),
  });

  class ScriptedWork implements CrawlRunWork {
    readonly crawled: string[] = [];
    readonly baselines: Array<{ season: string; batch: string; targets: number }> = [];
    crawlImpl: (key: string, shouldContinue: () => Promise<boolean>) => Promise<CrawlResult> = (key) =>
      Promise.resolve(report(key));
    crawl(target: { targetKey: string }, shouldContinue: () => Promise<boolean>): Promise<CrawlResult> {
      this.crawled.push(target.targetKey);
      return this.crawlImpl(target.targetKey, shouldContinue);
    }
    baselineImpl: (season: string, batch: string, specs: readonly unknown[]) => Promise<BaselineResult> = (
      season,
      batch,
    ) => Promise.resolve({ workflowId: batch, season, targets: [], halted: null });
    verifyImpl: () => Promise<VerifyResult> = () => Promise.reject(new Error('not used by this test'));
    baseline(season: string, batch: string, specs: readonly unknown[]) {
      this.baselines.push({ season, batch, targets: specs.length });
      return this.baselineImpl(season, batch, specs);
    }
    verify() {
      return this.verifyImpl();
    }
  }

  const executor = (work: CrawlRunWork, limits?: Partial<CrawlRunLimits>) =>
    new CrawlRunExecutor({
      store,
      work,
      now: () => new Date(),
      log: (e) => void logs.push(e),
      ...(limits === undefined ? {} : { limits }),
    });

  const target = (opts: { bound?: boolean; season?: string; country?: string } = {}): string => {
    const key = `it:${randomUUID().slice(0, 8)}:2027-fall`;
    keys.push(key);
    const bound = opts.bound ?? true;
    adminSql(
      `INSERT INTO wiki.crawl_target (id, target_key, country_iso2, layer_hint, seed_urls_json, max_depth, max_pages, bound_layer, bound_node_key, season)
       VALUES ('${randomUUID()}', '${key}', '${opts.country ?? 'PL'}', 'UNIVERSITY', '["https://example.edu.pl/"]', 1, 5,
               ${bound ? "'UNIVERSITY'" : 'NULL'}, ${bound ? `'node-${key}'` : 'NULL'}, ${opts.season === undefined ? 'NULL' : `'${opts.season}'`})`,
    );
    return key;
  };
  const queue = (
    over: {
      kind?: 'CRAWL_TARGET' | 'SEASONAL_BUILD';
      mode?: string;
      key?: string | null;
      season?: string | null;
      country?: string | null;
    } = {},
  ): string => {
    const id = randomUUID();
    created.push(id);
    const kind = over.kind ?? 'CRAWL_TARGET';
    adminSql(
      `INSERT INTO wiki.crawl_run (id, run_kind, mode, target_key, season, country_iso2, status)
       VALUES ('${id}', '${kind}', '${over.mode ?? (kind === 'SEASONAL_BUILD' ? 'SEASONAL_BASELINE' : 'CRAWL_ONLY')}',
               ${over.key === null || over.key === undefined ? 'NULL' : `'${over.key}'`}, ${over.season === undefined || over.season === null ? 'NULL' : `'${over.season}'`},
               ${over.country === undefined || over.country === null ? 'NULL' : `'${over.country}'`}, 'QUEUED')`,
    );
    return id;
  };
  const row = (id: string): string =>
    adminSql(
      `SELECT status || ':' || coalesce(error_code, '-') || ':' || (started_at IS NOT NULL) || ':' || (finished_at IS NOT NULL) FROM wiki.crawl_run WHERE id = '${id}'`,
    );
  const status = (id: string): string => adminSql(`SELECT status FROM wiki.crawl_run WHERE id = '${id}'`);
  let pausedBefore = 'f';

  beforeAll(async () => {
    pausedBefore = adminSql(`SELECT enabled FROM ops.system_feature_flag WHERE flag_key = 'crawler.paused'`);
    db = await connectAs('wiki_writer', itConnection('wiki_writer'));
    store = new KyselyCrawlRunStore(db, new KyselyWikiRepository(db));
    // drain what earlier files left queued: this file reasons about its own runs only
    adminSql(
      `UPDATE wiki.crawl_run SET status = 'FAILED', error_code = 'IT_DRAINED' WHERE status IN ('QUEUED', 'RUNNING')`,
    );
    setFlag('crawler.paused', false);
    setFlag('scale_pause', false);
  });
  afterAll(async () => {
    setFlag('crawler.paused', pausedBefore === 't');
    setFlag('scale_pause', false);
    // one round trip: the runs, the targets (named by key or by season) and the budgets this file made
    const list = (xs: readonly string[]): string =>
      xs.length === 0 ? "''" : xs.map((x) => `'${x}'`).join(', ');
    adminSql(
      `DELETE FROM wiki.crawl_run WHERE id IN (${list(created)}) OR target_key IN (${list(keys)}) OR season IN (${list(seasons)});
       DELETE FROM wiki.crawl_target WHERE target_key IN (${list(keys)}) OR season IN (${list(seasons)});
       DELETE FROM econ.call_budget WHERE call_key LIKE 'baseline:it:%'`,
    );
    await db?.destroy();
  }, 300_000);

  describe('states and the kill switch (G8)', () => {
    it('QUEUED -> RUNNING -> SUCCEEDED: the run is RUNNING while it crawls, then carries its counts and both timestamps', async () => {
      const key = target();
      const id = queue({ key });
      const work = new ScriptedWork();
      let during = '';
      work.crawlImpl = (k) => {
        during = status(id);
        return Promise.resolve(report(k, 3));
      };
      const out = await executor(work).tick();
      expect(out.started).toBe(1);
      expect(during).toBe('RUNNING');
      expect(row(id)).toBe('SUCCEEDED:-:true:true');
      expect(
        adminSql(
          `SELECT fetched_count || ',' || not_fetched_count || ',' || targets_processed FROM wiki.crawl_run WHERE id = '${id}'`,
        ),
      ).toBe('3,3,1');
    });

    it('[G8] crawler.paused set before the run starts ends it PAUSED / CRAWLER_PAUSED without a single fetch; CONTROL: the same run with the switch off succeeds', async () => {
      const key = target();
      const id = queue({ key });
      const work = new ScriptedWork();
      setFlag('crawler.paused', true);
      try {
        const out = await executor(work).tick();
        expect(out.paused).toBeGreaterThanOrEqual(1);
        expect(row(id)).toBe('PAUSED:CRAWLER_PAUSED:false:true');
        expect(work.crawled).not.toContain(key);
      } finally {
        setFlag('crawler.paused', false);
      }
      const control = queue({ key });
      await executor(work).tick();
      expect(row(control)).toBe('SUCCEEDED:-:true:true');
      expect(work.crawled).toContain(key);
    });

    it('[G8] crawler.paused flipped WHILE a run is crawling halts it to PAUSED between URLs, keeping what it had fetched; CONTROL: nobody flips it and the run succeeds', async () => {
      const key = target();
      const id = queue({ key });
      const work = new ScriptedWork();
      work.crawlImpl = async (k, shouldContinue) => {
        expect(await shouldContinue()).toBe(true); // URL 1: the switch is off
        setFlag('crawler.paused', true); // the founder pulls the switch
        const second = await shouldContinue(); // URL 2: the executor must see it
        return report(k, 1, !second);
      };
      try {
        await executor(work).tick();
        expect(row(id)).toBe('PAUSED:CRAWLER_PAUSED:true:true');
        expect(adminSql(`SELECT fetched_count FROM wiki.crawl_run WHERE id = '${id}'`)).toBe('1');
      } finally {
        setFlag('crawler.paused', false);
      }
      const control = queue({ key });
      const calm = new ScriptedWork();
      calm.crawlImpl = async (k, shouldContinue) => {
        expect(await shouldContinue()).toBe(true);
        expect(await shouldContinue()).toBe(true);
        return report(k, 2);
      };
      await executor(calm).tick();
      expect(row(control)).toBe('SUCCEEDED:-:true:true');
    });

    it('a run that crawls a target that is gone (or unknown) FAILS with TARGET_UNKNOWN and an error that throws FAILS with RUN_ERROR; neither leaves it RUNNING', async () => {
      const missing = queue({ key: 'it:no-such-target:2027-fall' });
      const key = target();
      const broken = queue({ key });
      const work = new ScriptedWork();
      work.crawlImpl = () => Promise.reject(new Error('boom'));
      await executor(work).tick();
      expect(row(missing)).toBe('FAILED:TARGET_UNKNOWN:true:true');
      expect(row(broken)).toBe('FAILED:RUN_ERROR:true:true');
    });

    it('a RUNNING run that has not moved for 30 minutes belongs to a dead process: FAILED / RUN_ABANDONED; CONTROL: a fresh RUNNING run is untouched', async () => {
      const stale = queue({ key: target() });
      const fresh = queue({ key: target() });
      adminSql(
        `UPDATE wiki.crawl_run SET status = 'RUNNING', started_at = now() - interval '31 minutes', updated_at = now() - interval '31 minutes' WHERE id = '${stale}'`,
      );
      adminSql(
        `UPDATE wiki.crawl_run SET status = 'RUNNING', started_at = now(), updated_at = now() WHERE id = '${fresh}'`,
      );
      const out = await executor(new ScriptedWork()).tick();
      expect(out.abandoned).toBe(1);
      expect(row(stale)).toBe('FAILED:RUN_ABANDONED:true:true');
      expect(status(fresh)).toBe('RUNNING');
      adminSql(`UPDATE wiki.crawl_run SET status = 'SUCCEEDED' WHERE id = '${fresh}'`);
    });
  });

  describe('concurrency limits (admitted in the database under an advisory lock)', () => {
    /** Queues `n` runs whose crawls block until released; returns what a tick sees while they are held. */
    async function held(
      n: number,
      kind: 'CRAWL_TARGET' | 'SEASONAL_BUILD',
      limits?: Partial<CrawlRunLimits>,
    ) {
      const ids: string[] = [];
      for (let i = 0; i < n; i += 1) {
        if (kind === 'CRAWL_TARGET') ids.push(queue({ key: target() }));
        else {
          const season = freshSeason('FALL');
          seasons.push(season);
          target({ season });
          ids.push(queue({ kind, season }));
        }
      }
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const work = new ScriptedWork();
      work.crawlImpl = async (k) => {
        await gate;
        return report(k);
      };
      const ticking = executor(work, limits).tick();
      const deadline = Date.now() + 15_000;
      while (ids.filter((id) => status(id) === 'RUNNING').length < Math.min(n, 3) && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 300));
      const running = ids.filter((id) => status(id) === 'RUNNING').length;
      const queued = ids.filter((id) => status(id) === 'QUEUED').length;
      release();
      await ticking;
      return { ids, running, queued };
    }

    it('at most 2 CRAWL_TARGET runs at once: of 3 queued, 2 run and 1 waits (and runs on the next tick); CONTROL: with the limit lifted to 3 all three run', async () => {
      const limited = await held(3, 'CRAWL_TARGET');
      expect([limited.running, limited.queued]).toEqual([2, 1]);
      await executor(new ScriptedWork()).tick();
      expect(limited.ids.map(status)).toEqual(['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED']);
      const lifted = await held(3, 'CRAWL_TARGET', { maxConcurrentCrawlTarget: 3 });
      expect([lifted.running, lifted.queued]).toEqual([3, 0]);
    });

    it('at most 1 SEASONAL_BUILD at once: of 2 queued, 1 runs and 1 waits; CONTROL: with the limit lifted to 2 both run', async () => {
      const limited = await held(2, 'SEASONAL_BUILD');
      expect([limited.running, limited.queued]).toEqual([1, 1]);
      await executor(new ScriptedWork()).tick();
      const lifted = await held(2, 'SEASONAL_BUILD', { maxConcurrentSeasonalBuild: 2 });
      expect([lifted.running, lifted.queued]).toEqual([2, 0]);
    });
  });

  describe('SEASONAL_BUILD from the database (zero CLI flags)', () => {
    const season = freshSeason('SPRING');
    const bulk = (n: number, s: string): void => {
      seasons.push(s);
      adminSql(
        `INSERT INTO wiki.crawl_target (id, target_key, country_iso2, layer_hint, seed_urls_json, max_depth, max_pages, bound_layer, bound_node_key, season)
         SELECT gen_random_uuid(), 'it:bulk-' || '${s}' || '-' || lpad(i::text, 3, '0') || ':2027-fall', 'PL', 'UNIVERSITY', '["https://example.edu.pl/"]', 1, 5, 'UNIVERSITY', 'bulk-node-' || i, '${s}'
           FROM generate_series(1, ${n}) i`,
      );
    };

    it('at most 100 targets per batch: 101 bound targets crawl 100, defer 1 and hand WF-19 exactly 100 specs; CONTROL: the same season with the batch lifted to 101 crawls all of them', async () => {
      bulk(101, season);
      const id = queue({ kind: 'SEASONAL_BUILD', season });
      const work = new ScriptedWork();
      await executor(work).tick();
      expect(status(id)).toBe('SUCCEEDED');
      expect(work.crawled).toHaveLength(100);
      expect(work.baselines).toEqual([{ season, batch: id, targets: 100 }]);
      expect(
        adminSql(
          `SELECT summary_json ->> 'targets_deferred' || ',' || targets_processed FROM wiki.crawl_run WHERE id = '${id}'`,
        ),
      ).toBe('1,100');
      const control = queue({ kind: 'SEASONAL_BUILD', season });
      const all = new ScriptedWork();
      await executor(all, { maxTargetsPerSeasonalBatch: 101 }).tick();
      expect(all.crawled).toHaveLength(101);
      expect(
        adminSql(`SELECT summary_json ->> 'targets_deferred' FROM wiki.crawl_run WHERE id = '${control}'`),
      ).toBe('0');
    });

    it('[G8] crawler.paused between targets halts the season build to PAUSED with the targets it finished; no baseline is started', async () => {
      const s = freshSeason('FALL');
      bulk(5, s);
      const id = queue({ kind: 'SEASONAL_BUILD', season: s });
      const work = new ScriptedWork();
      work.crawlImpl = (k) => {
        if (work.crawled.length === 2) setFlag('crawler.paused', true);
        return Promise.resolve(report(k));
      };
      try {
        await executor(work).tick();
      } finally {
        setFlag('crawler.paused', false);
      }
      expect(row(id)).toBe('PAUSED:CRAWLER_PAUSED:true:true');
      expect(adminSql(`SELECT targets_processed FROM wiki.crawl_run WHERE id = '${id}'`)).toBe('2');
      expect(work.crawled).toHaveLength(2);
      expect(work.baselines).toEqual([]);
    });

    it('a season with no bound target FAILS with NO_BOUND_TARGETS (a model never picks a node)', async () => {
      const s = freshSeason('SPRING');
      const id = queue({ kind: 'SEASONAL_BUILD', season: s });
      await executor(new ScriptedWork()).tick();
      expect(row(id)).toBe('FAILED:NO_BOUND_TARGETS:true:true');
    });
  });

  describe('the spend gate before any LLM mode (econ.wiki_spend_gate)', () => {
    const gateOf = () => store.spendGate().check();
    const breaker = (state: 'GREEN' | 'RED'): void => {
      adminSql(
        state === 'RED'
          ? `UPDATE econ.breaker_state SET state = 'RED', tripped_at = now() WHERE breaker_id = 'CB-06'`
          : `UPDATE econ.breaker_state SET state = 'GREEN', tripped_at = NULL WHERE breaker_id = 'CB-06'`,
      );
    };
    const reserve = (usd: number, ageHours = 0): void => {
      adminSql(
        `INSERT INTO econ.call_budget (call_key, route, cap_usd, reserved_usd, created_at)
         VALUES ('baseline:it-cap:${randomUUID()}', 'RTE-wiki.baseline_extract', ${Math.max(usd, 0.01)}, ${usd}, now() - interval '${ageHours} hours')`,
      );
    };
    const spent = (): number => Number(adminSql(`SELECT spent_usd FROM econ.wiki_spend_gate()`));
    const cap = (): number => Number(adminSql(`SELECT cap_usd FROM econ.wiki_spend_gate()`));
    const clean = (): void =>
      void adminSql(`DELETE FROM econ.call_budget WHERE call_key LIKE 'baseline:it-cap:%'`);

    it('BASELINE_EXTRACT is FAILED / SCALE_PAUSED while the spend breaker holds scale_pause, and nothing is fetched or extracted; CONTROL: crawl-only ignores it and the extract runs once it is lifted', async () => {
      const key = target();
      const season = '2027-FALL';
      const blocked = queue({ key, mode: 'BASELINE_EXTRACT', season });
      const crawlOnly = queue({ key: target() });
      const work = new ScriptedWork();
      setFlag('scale_pause', true);
      try {
        await executor(work).tick();
        expect(row(blocked)).toBe('FAILED:SCALE_PAUSED:true:true');
        expect(work.baselines).toEqual([]);
        expect(row(crawlOnly)).toBe('SUCCEEDED:-:true:true');
        expect(work.crawled).not.toContain(key);
      } finally {
        setFlag('scale_pause', false);
      }
      const ok = queue({ key, mode: 'BASELINE_EXTRACT', season });
      await executor(work).tick();
      expect(row(ok)).toBe('SUCCEEDED:-:true:true');
      expect(work.baselines).toEqual([{ season, batch: ok, targets: 1 }]);
    });

    it('the gate fails closed: a missing scale_pause flag row closes it (run FAILED / SCALE_PAUSED); CONTROL: the flag row present and false opens it', async () => {
      const key = target();
      const work = new ScriptedWork();
      asMigrator(`DELETE FROM ops.system_feature_flag WHERE flag_key = 'scale_pause'`);
      try {
        const closed = queue({ key, mode: 'BASELINE_EXTRACT', season: '2027-FALL' });
        await executor(work).tick();
        expect(row(closed)).toBe('FAILED:SCALE_PAUSED:true:true');
        expect(work.baselines).toEqual([]);
      } finally {
        asMigrator(
          `INSERT INTO ops.system_feature_flag (flag_key) VALUES ('scale_pause') ON CONFLICT DO NOTHING`,
        );
        setFlag('scale_pause', false);
      }
      const open = queue({ key, mode: 'BASELINE_EXTRACT', season: '2027-FALL' });
      await executor(work).tick();
      expect(row(open)).toBe('SUCCEEDED:-:true:true');
    });

    it('CB-06 and its flag are BOTH read: RED with the flag off, GREEN with the flag on and a missing CB-06 row are each closed (SCALE_PAUSED); only GREEN with the flag off is open', async () => {
      try {
        expect(await gateOf()).toEqual({ open: true });
        breaker('RED'); // a hand-cleared flag does not open a RED breaker
        expect(await gateOf()).toEqual({ open: false, reason: 'SCALE_PAUSED' });
        breaker('GREEN');
        setFlag('scale_pause', true);
        expect(await gateOf()).toEqual({ open: false, reason: 'SCALE_PAUSED' });
        setFlag('scale_pause', false);
        // an earlier file that tripped CB-06 left its `breaker_event` rows, which reference this one: the row is gone for this check only, so they stay
        adminSql(
          `SET session_replication_role = replica; DELETE FROM econ.breaker_state WHERE breaker_id = 'CB-06'`,
        );
        expect(await gateOf()).toEqual({ open: false, reason: 'SCALE_PAUSED' });
      } finally {
        adminSql(`INSERT INTO econ.breaker_state (breaker_id) VALUES ('CB-06') ON CONFLICT DO NOTHING`);
        breaker('GREEN');
        setFlag('scale_pause', false);
      }
      expect(await gateOf()).toEqual({ open: true });
    });

    it('the rolling Wiki spend cap: reservations 0.01 below the cap pass, AT the cap the gate is closed (WIKI_SPEND_CAP) and a run is FAILED / BUDGET_EXHAUSTED; a reservation older than 24 hours is ignored', async () => {
      clean();
      try {
        reserve(900, 25); // older than the window: counts for nothing
        expect(await gateOf()).toEqual({ open: true });
        const room = Math.round((cap() - spent() - 0.01) * 1e6) / 1e6;
        reserve(room);
        expect(await gateOf()).toEqual({ open: true }); // CONTROL: cap - 0.01
        const key = target();
        const work = new ScriptedWork();
        const okRun = queue({ key, mode: 'BASELINE_EXTRACT', season: '2027-FALL' });
        await executor(work).tick();
        expect(row(okRun)).toBe('SUCCEEDED:-:true:true');
        reserve(0.01);
        expect(await gateOf()).toEqual({ open: false, reason: 'WIKI_SPEND_CAP' });
        const refused = queue({ key, mode: 'BASELINE_EXTRACT', season: '2027-FALL' });
        const baselinesBefore = work.baselines.length;
        await executor(work).tick();
        expect(row(refused)).toBe('FAILED:BUDGET_EXHAUSTED:true:true');
        expect(work.baselines).toHaveLength(baselinesBefore);
      } finally {
        clean();
      }
    });

    it('a target whose budget an EARLIER run fully reserved is not blocked (the old per-key prefix check refused it forever); the window sum decides', async () => {
      clean();
      const key = target();
      adminSql(
        `INSERT INTO econ.call_budget (call_key, route, cap_usd, reserved_usd) VALUES ('baseline:${key}:wiki-baseline:earlier', 'RTE-wiki.baseline_extract', 0.5, 0.5)`,
      );
      try {
        const id = queue({ key, mode: 'BASELINE_EXTRACT', season: '2027-FALL' });
        const work = new ScriptedWork();
        await executor(work).tick();
        expect(row(id)).toBe('SUCCEEDED:-:true:true');
        expect(work.baselines).toHaveLength(1);
      } finally {
        adminSql(`DELETE FROM econ.call_budget WHERE call_key = 'baseline:${key}:wiki-baseline:earlier'`);
      }
    });

    it('an LLM mode on an unbound target is FAILED / TARGET_UNBOUND: the node is never chosen by a model', async () => {
      const key = target({ bound: false });
      const id = queue({ key, mode: 'BASELINE_EXTRACT', season: '2027-FALL' });
      const work = new ScriptedWork();
      await executor(work).tick();
      expect(row(id)).toBe('FAILED:TARGET_UNBOUND:true:true');
      expect(work.crawled).not.toContain(key);
    });
  });

  describe('[H-2] the kill switch and the spend gate on the LLM phase', () => {
    const verified = (status: VerifyResult['status']): VerifyResult => ({
      workflowId: 'wf',
      status,
      version: 1,
      rounds: 1,
      lockConflicts: [],
      validatorErrors: [],
      gate: null,
      agentA: null,
      agentB: null,
      agentBCalls: 0,
      costUsd: 0.1,
      abortReason: null,
      cards: [],
    });
    const baselined = (
      batch: string,
      season: string,
      statuses: ReadonlyArray<'BASELINE' | 'ABORTED'>,
      halted: BaselineResult['halted'],
    ): BaselineResult => ({
      workflowId: batch,
      season,
      halted,
      targets: statuses.map((st, i) => ({
        targetKey: `t${i}`,
        nodeKey: `n${i}`,
        status: st,
        validatorErrors: [],
        gate: null,
        abortReason: null,
        costUsd: 0.02,
      })),
    });
    const baselineCount = (id: string): number =>
      Number(
        adminSql(
          `SELECT jsonb_array_length(summary_json -> 'baseline') FROM wiki.crawl_run WHERE id = '${id}'`,
        ),
      );
    const summaryStatus = (id: string): string =>
      adminSql(`SELECT summary_json ->> 'status' FROM wiki.crawl_run WHERE id = '${id}'`);

    it.each([
      ['CRAWLER_PAUSED', 'PAUSED:CRAWLER_PAUSED:true:true'],
      ['SCALE_PAUSED', 'FAILED:SCALE_PAUSED:true:true'],
      ['WIKI_SPEND_CAP', 'FAILED:BUDGET_EXHAUSTED:true:true'],
    ] as const)(
      'a baseline that the gate stopped (%s) ends the run as %s and keeps the targets it finished; CONTROL: not stopped it SUCCEEDS',
      async (halt, expected) => {
        const s = freshSeason('FALL');
        seasons.push(s);
        adminSql(
          `INSERT INTO wiki.crawl_target (id, target_key, country_iso2, layer_hint, seed_urls_json, max_depth, max_pages, bound_layer, bound_node_key, season)
           SELECT gen_random_uuid(), 'it:gate-${halt.toLowerCase()}-' || '${s}' || '-' || i || ':2027-fall', 'PL', 'UNIVERSITY', '["https://example.edu.pl/"]', 1, 5, 'UNIVERSITY', 'gate-node-' || i, '${s}'
             FROM generate_series(1, 3) i`,
        );
        const stopped = queue({ kind: 'SEASONAL_BUILD', season: s });
        const work = new ScriptedWork();
        work.baselineImpl = (season, batch) => Promise.resolve(baselined(batch, season, ['BASELINE'], halt));
        await executor(work).tick();
        expect(row(stopped)).toBe(expected);
        expect(baselineCount(stopped)).toBe(1);
        const control = queue({ kind: 'SEASONAL_BUILD', season: s });
        const calm = new ScriptedWork();
        calm.baselineImpl = (season, batch) =>
          Promise.resolve(baselined(batch, season, ['BASELINE', 'BASELINE', 'BASELINE'], null));
        await executor(calm).tick();
        expect(row(control)).toBe('SUCCEEDED:-:true:true');
        expect(baselineCount(control)).toBe(3);
      },
    );

    it('[M-C3 P2] a baseline build writes what its extractions cost into crawl_run.cost_usd_micros (a seasonal build: the sum of its targets; a single BASELINE_EXTRACT: its one target; a halted build: what it spent before the halt)', async () => {
      const s = freshSeason('FALL');
      seasons.push(s);
      adminSql(
        `INSERT INTO wiki.crawl_target (id, target_key, country_iso2, layer_hint, seed_urls_json, max_depth, max_pages, bound_layer, bound_node_key, season)
         SELECT gen_random_uuid(), 'it:cost-' || '${s}' || '-' || i || ':2027-fall', 'PL', 'UNIVERSITY', '["https://example.edu.pl/"]', 1, 5, 'UNIVERSITY', 'cost-node-' || i, '${s}'
           FROM generate_series(1, 3) i`,
      );
      const cost = (id: string): string =>
        adminSql(`SELECT cost_usd_micros FROM wiki.crawl_run WHERE id = '${id}'`);
      const seasonal = queue({ kind: 'SEASONAL_BUILD', season: s });
      const work = new ScriptedWork();
      work.baselineImpl = (season, batch) =>
        Promise.resolve(baselined(batch, season, ['BASELINE', 'BASELINE', 'ABORTED'], null));
      await executor(work).tick();
      expect(cost(seasonal)).toBe('60000');
      const halted = queue({ kind: 'SEASONAL_BUILD', season: s });
      const stopped = new ScriptedWork();
      stopped.baselineImpl = (season, batch) =>
        Promise.resolve(baselined(batch, season, ['BASELINE'], 'WIKI_SPEND_CAP'));
      await executor(stopped).tick();
      expect(cost(halted)).toBe('20000');
      const key = target();
      const single = queue({ key, mode: 'BASELINE_EXTRACT', season: '2027-FALL' });
      const one = new ScriptedWork();
      one.baselineImpl = (season, batch) => Promise.resolve(baselined(batch, season, ['BASELINE'], null));
      await executor(one).tick();
      expect(cost(single)).toBe('20000');
    });

    it('scale_pause raised while the targets are crawled stops a SEASONAL_BUILD before its baseline starts (FAILED / SCALE_PAUSED, the crawled targets counted); CONTROL: without it the baseline starts', async () => {
      const s = freshSeason('SPRING');
      seasons.push(s);
      adminSql(
        `INSERT INTO wiki.crawl_target (id, target_key, country_iso2, layer_hint, seed_urls_json, max_depth, max_pages, bound_layer, bound_node_key, season)
         SELECT gen_random_uuid(), 'it:gate-s-' || '${s}' || '-' || i || ':2027-fall', 'PL', 'UNIVERSITY', '["https://example.edu.pl/"]', 1, 5, 'UNIVERSITY', 'gs-node-' || i, '${s}'
           FROM generate_series(1, 3) i`,
      );
      const id = queue({ kind: 'SEASONAL_BUILD', season: s });
      const work = new ScriptedWork();
      work.crawlImpl = (k) => {
        if (work.crawled.length === 3) setFlag('scale_pause', true);
        return Promise.resolve(report(k));
      };
      try {
        await executor(work).tick();
      } finally {
        setFlag('scale_pause', false);
      }
      expect(row(id)).toBe('FAILED:SCALE_PAUSED:true:true');
      expect(adminSql(`SELECT targets_processed FROM wiki.crawl_run WHERE id = '${id}'`)).toBe('3');
      expect(work.baselines).toEqual([]);
      const control = queue({ kind: 'SEASONAL_BUILD', season: s });
      const calm = new ScriptedWork();
      await executor(calm).tick();
      expect(row(control)).toBe('SUCCEEDED:-:true:true');
      expect(calm.baselines).toHaveLength(1);
    });

    it('DEEP_VERIFY: scale_pause raised during the crawl means the verification never starts (FAILED / SCALE_PAUSED); CONTROL: otherwise it runs once', async () => {
      const key = target();
      const work = new ScriptedWork();
      let verifications = 0;
      work.verifyImpl = () => ((verifications += 1), Promise.resolve(verified('DEEP_VERIFIED')));
      work.crawlImpl = (k) => {
        setFlag('scale_pause', true);
        return Promise.resolve(report(k));
      };
      const stopped = queue({ key, mode: 'DEEP_VERIFY', season: '2027-FALL' });
      try {
        await executor(work).tick();
      } finally {
        setFlag('scale_pause', false);
      }
      expect(row(stopped)).toBe('FAILED:SCALE_PAUSED:true:true');
      expect(verifications).toBe(0);
      work.crawlImpl = (k) => Promise.resolve(report(k));
      const control = queue({ key, mode: 'DEEP_VERIFY', season: '2027-FALL' });
      await executor(work).tick();
      expect(row(control)).toBe('SUCCEEDED:-:true:true');
      expect(verifications).toBe(1);
    });

    it('a model router that ends without an answer FAILS the run with MODEL_CALL_ABORTED (it neither stays RUNNING for the 30-minute sweep nor passes as a success); CONTROL: a verified answer succeeds', async () => {
      const key = target();
      const work = new ScriptedWork();
      work.verifyImpl = () => Promise.resolve(verified('ABORTED'));
      const aborted = queue({ key, mode: 'DEEP_VERIFY', season: '2027-FALL' });
      await executor(work).tick();
      expect(row(aborted)).toBe('FAILED:MODEL_CALL_ABORTED:true:true');
      expect(summaryStatus(aborted)).toBe('ABORTED');
      const baseline = queue({ key, mode: 'BASELINE_EXTRACT', season: '2027-FALL' });
      work.baselineImpl = (season, batch) => Promise.resolve(baselined(batch, season, ['ABORTED'], null));
      await executor(work).tick();
      expect(row(baseline)).toBe('FAILED:MODEL_CALL_ABORTED:true:true');
      work.verifyImpl = () => Promise.resolve(verified('DEEP_VERIFIED'));
      const control = queue({ key, mode: 'DEEP_VERIFY', season: '2027-FALL' });
      await executor(work).tick();
      expect(row(control)).toBe('SUCCEEDED:-:true:true');
    });
  });

  describe('[M-4] the heartbeat of a run in its LLM phase', () => {
    /** A run whose baseline takes `holdMs`; another executor (a second replica) sweeps for abandoned runs while it is held. */
    async function heldBaseline(heartbeatMs: number): Promise<string> {
      const key = target();
      const id = queue({ key, mode: 'BASELINE_EXTRACT', season: '2027-FALL' });
      const work = new ScriptedWork();
      work.baselineImpl = async (season, batch) => {
        await new Promise((r) => setTimeout(r, 1_500));
        return { workflowId: batch, season, targets: [], halted: null };
      };
      const limits = { abandonedAfterMs: 600, heartbeatMs };
      const owner = executor(work, limits).tick();
      await new Promise((r) => setTimeout(r, 1_000));
      await executor(new ScriptedWork(), limits).tick(); // the other replica's sweep
      const midway = status(id);
      await owner;
      return `${midway}>${status(id)}`;
    }

    it('a RUNNING run in its baseline keeps moving, so a second replica does not abandon it; CONTROL: with no heartbeat the same sweep fails it as RUN_ABANDONED', async () => {
      expect(await heldBaseline(100)).toBe('RUNNING>SUCCEEDED');
      const silent = await heldBaseline(3_600_000);
      expect(silent.startsWith('FAILED>')).toBe(true);
    });
  });
});
