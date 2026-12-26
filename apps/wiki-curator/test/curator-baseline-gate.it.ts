import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { loadCacheConfig, loadWikiCuratorConfig } from '@prometheus/config';
import {
  openCrawlRunGate,
  openDurableCurator,
  openModelRouter,
  openWikiServices,
  type CuratorRuntime,
  type DurableCurator,
  type WikiServices,
} from '../src/bootstrap.js';
import { openRuntime } from '../src/composition/dev.js';
import type { BaselineGate, BaselineHalt } from '../src/curator/workflows.js';
import { CASSETTE_DIR, SCENARIOS, SEASON, type Scenario } from './support/curator-scenarios.js';
import { seedScenarioContext, seedScenarioSnapshot } from './support/scenario-seed.js';
import { asMigrator } from './support/ops-staging.js';

/**
 * [T6-M-C2b][review C1 H-2][option-B memo section 3.2 item 3, G8] WF-19 asks the crawl-run gate (`crawler.paused`, `econ.wiki_spend_gate()`) BEFORE EVERY
 * TARGET's extraction, not once per run: the kill switch, the spend breaker and the Wiki's rolling spend cap flipped while a baseline is extracting stop it at
 * the next target, keeping what it had committed. The gate is the REAL one over the real flags and budgets; the test only flips them between two targets.
 * Every case has its control (no flip: both targets are built).
 */
vi.setConfig({ testTimeout: 300_000 });

describe('[T6-M-C2b][H-2] WF-19 stops at the next target when the gate closes', () => {
  let runtime: CuratorRuntime;
  let services: WikiServices;
  let durable: DurableCurator;
  /** Runs between the first and the second target's gate question: the test flips a switch here. */
  let between: () => void = () => undefined;
  let asked = 0;
  let pausedBefore = 'f';

  beforeAll(async () => {
    runtime = await openRuntime(loadWikiCuratorConfig(process.env));
    services = openWikiServices(runtime, loadCacheConfig(process.env));
    await seedScenarioContext(runtime, services);
    await seedScenarioSnapshot(runtime, SCENARIOS.baseok);
    pausedBefore = adminSql(`SELECT enabled FROM ops.system_feature_flag WHERE flag_key = 'crawler.paused'`);
    const real = openCrawlRunGate(runtime);
    const probe: BaselineGate = {
      halted: async (): Promise<BaselineHalt | null> => {
        asked += 1;
        if (asked === 2) between();
        return real.halted();
      },
    };
    const router = await openModelRouter(runtime, { mode: 'replay', cassetteDir: CASSETTE_DIR });
    durable = await openDurableCurator(runtime, services, router, { baselineGate: probe });
  });
  afterAll(async () => {
    adminSql(`DELETE FROM econ.call_budget WHERE call_key LIKE 'baseline:it-gate-cap:%'`);
    asMigrator(
      `UPDATE ops.system_feature_flag SET enabled = false WHERE flag_key = 'scale_pause';
       UPDATE ops.system_feature_flag SET enabled = ${pausedBefore === 't'} WHERE flag_key = 'crawler.paused'`,
    );
    await durable?.close();
    await services?.close();
    await runtime?.close();
  });

  const spec = (sc: Scenario) => ({
    targetKey: sc.targetKey,
    layer: sc.layer,
    nodeKey: sc.nodeKey,
    countryIso2: sc.countryIso2,
  });
  const batch = (): string => `it-gate-${randomUUID().slice(0, 8)}`;
  const run = async (flip: () => void) => {
    asked = 0;
    between = flip;
    // the same buildable node twice: a BASELINE node is extracted again (a DEEP_VERIFIED or QUARANTINED one is skipped BEFORE the gate is asked)
    return durable.workflows.baseline(SEASON, batch(), [spec(SCENARIOS.baseok), spec(SCENARIOS.baseok)]);
  };

  it('CONTROL: with nothing flipped both targets are extracted', async () => {
    const result = await run(() => undefined);
    expect(result.halted).toBeNull();
    expect(result.targets.map((t) => t.status)).toEqual(['BASELINE', 'BASELINE']);
  });

  it('crawler.paused flipped during the baseline stops it at the next target: CRAWLER_PAUSED, the first target kept, the second never extracted', async () => {
    try {
      const result = await run(() =>
        asMigrator(`UPDATE ops.system_feature_flag SET enabled = true WHERE flag_key = 'crawler.paused'`),
      );
      expect(result.halted).toBe('CRAWLER_PAUSED');
      expect(result.targets.map((t) => t.status)).toEqual(['BASELINE']);
    } finally {
      asMigrator(`UPDATE ops.system_feature_flag SET enabled = false WHERE flag_key = 'crawler.paused'`);
    }
  });

  it('scale_pause (the CB-06 actuator) during the baseline stops it at the next target: SCALE_PAUSED', async () => {
    try {
      const result = await run(() =>
        asMigrator(`UPDATE ops.system_feature_flag SET enabled = true WHERE flag_key = 'scale_pause'`),
      );
      expect(result.halted).toBe('SCALE_PAUSED');
      expect(result.targets).toHaveLength(1);
    } finally {
      asMigrator(`UPDATE ops.system_feature_flag SET enabled = false WHERE flag_key = 'scale_pause'`);
    }
  });

  it("the Wiki's rolling spend reaching the cap during the baseline stops it at the next target: WIKI_SPEND_CAP", async () => {
    try {
      const result = await run(() => {
        const room = Number(adminSql(`SELECT cap_usd - spent_usd FROM econ.wiki_spend_gate()`));
        adminSql(
          `INSERT INTO econ.call_budget (call_key, route, cap_usd, reserved_usd)
           VALUES ('baseline:it-gate-cap:${randomUUID()}', 'RTE-wiki.baseline_extract', ${room}, ${room})`,
        );
      });
      expect(result.halted).toBe('WIKI_SPEND_CAP');
      expect(result.targets).toHaveLength(1);
    } finally {
      adminSql(`DELETE FROM econ.call_budget WHERE call_key LIKE 'baseline:it-gate-cap:%'`);
    }
  });
});
