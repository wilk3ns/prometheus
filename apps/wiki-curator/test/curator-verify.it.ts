import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { z } from 'zod';
import { Citation } from '@prometheus/contracts';
import { loadCacheConfig, loadWikiCuratorConfig } from '@prometheus/config';
import {
  openDurableCurator,
  openModelRouter,
  openWikiServices,
  type CuratorRuntime,
  type DurableCurator,
  type WikiServices,
} from '../src/bootstrap.js';
import { openRuntime } from '../src/composition/dev.js';
import { DomainAllowlist } from '../src/crawler/allowlist.js';
import { DualPassCurator } from '../src/curator/pipeline.js';
import { KyselySnapshotReader } from '../src/persistence/kysely-wiki-layer-repository.js';
import { cardCacheKey } from '../src/curator/slice-cards.js';
import { verifyWorkflowId } from '../src/curator/workflows.js';
import {
  revalidateQuarantined,
  validateRevalidateRequest,
  type RevalidateDeps,
} from '../src/ops/revalidate-quarantined.js';
import { VerifyRequestServer } from '../src/ops/verify-requests.js';
import { KyselyVerifyRequestSource } from '../src/persistence/kysely-verify-request-source.js';
import {
  CASSETTE_DIR,
  CITY_ID,
  SCENARIOS,
  SEASON,
  UNIVERSITY_ID,
  gatheredOf,
  targetOf,
  type Scenario,
} from './support/curator-scenarios.js';
import { seedScenarioContext, seedScenarioSnapshot } from './support/scenario-seed.js';

/**
 * [T2-G5] Dual-pass curator on DBOS (WF-03) with replay cassettes, real Postgres (wiki_writer), MinIO and
 * Valkey. Agent A is served by google-gemini (deep_extract primary), so Agent B MUST be openai-gpt.
 */
describe('[T2-G5] WF-03 WikiDeepVerify: publish gate + seeded-error quarantine', () => {
  let runtime: CuratorRuntime;
  let services: WikiServices;
  let durable: DurableCurator;
  const valkey = loadCacheConfig(process.env);

  beforeAll(async () => {
    runtime = await openRuntime(loadWikiCuratorConfig(process.env));
    services = openWikiServices(runtime, valkey);
    await seedScenarioContext(runtime, services);
    for (const s of Object.values(SCENARIOS)) await seedScenarioSnapshot(runtime, s);
    const base = {
      score: null,
      citations: [],
      slotCompleteness: {},
      lockedPaths: [],
      expectedVersion: 0,
      actor: 'HUMAN' as const,
      reason: 'curator-verify.it context',
      verifiedAt: new Date(),
      evidenceBasis: 'VERIFIED_CITATIONS' as const,
    };
    const locked = SCENARIOS.locked;
    if (locked.existing === undefined) throw new Error('locked scenario needs an existing node');
    await services.layers.writeNode({
      ...base,
      layer: 'PROGRAM_SPEC',
      nodeKey: locked.targetKey,
      fields: locked.existing.fields,
      depth: 'BASELINE',
      wikiStatus: 'ACTIVE',
      lockedPaths: locked.existing.lockedPaths,
    });
    const router = await openModelRouter(runtime, { mode: 'replay', cassetteDir: CASSETTE_DIR });
    durable = await openDurableCurator(runtime, services, router);
  });

  afterAll(async () => {
    await durable?.close();
    await services?.close();
    await runtime?.close();
  });

  const spec = (programId: string) =>
    runtime.db
      .selectFrom('wiki.program_season_spec')
      .selectAll()
      .where('program_id', '=', programId)
      .where('admission_season', '=', SEASON)
      .executeTakeFirstOrThrow();

  const ledger = (s: Scenario, version: number) =>
    runtime.db
      .selectFrom('econ.ai_usage_ledger')
      .selectAll()
      .where('call_key', '=', `verify:PROGRAM_SPEC:${s.targetKey}:${verifyWorkflowId(targetOf(s), version)}`)
      .orderBy('created_at')
      .execute();

  it('step 1 gathers exactly the stored snapshot text the cassettes were synthesised from', async () => {
    const allowlist = new DomainAllowlist(await runtime.repo.loadAllowlist());
    const curator = new DualPassCurator({
      router: await openModelRouter(runtime, { mode: 'replay', cassetteDir: CASSETTE_DIR }),
      layers: services.layers,
      snapshots: new KyselySnapshotReader(runtime.db, runtime.blobs),
      isAllowlisted: (u) => allowlist.allows(u),
      materializer: services.materializer,
      clock: runtime.clock,
      useModelLinkHealer: false,
    });
    for (const s of Object.values(SCENARIOS))
      expect(await curator.gather(s.targetKey, 'it')).toEqual(gatheredOf(s));
  });

  it('valid snapshot + valid Agent A + passing cross-family Agent B -> DEEP_VERIFIED + revision + 4 Slice Cards in PG and Valkey', async () => {
    const s = SCENARIOS.good;
    // two concurrent requests for the same node version join ONE single-flight execution
    const [result, joined] = await Promise.all([
      durable.workflows.verify(targetOf(s), 0),
      durable.workflows.verify(targetOf(s), 0),
    ]);
    expect(joined).toEqual(result);
    expect(result).toMatchObject({
      status: 'DEEP_VERIFIED',
      version: 1,
      rounds: 1,
      agentA: { family: 'google-gemini', tier: 'gg.pro' },
      agentB: { family: 'openai-gpt', tier: 'oa.flagship' },
      agentBCalls: 1,
      validatorErrors: [],
    });
    const row = await spec(s.programId);
    expect(row).toMatchObject({
      verification_depth: 'DEEP_VERIFIED',
      wiki_status: 'ACTIVE',
      version: 1,
      tuition_annual_eur: 6000,
    });
    expect(Number(row.verification_score)).toBeCloseTo(0.97, 3);
    // P1: one validator-passing citation per required path, retrieved_at taken from the snapshot (LOW-3)
    expect(row.citations_json).toHaveLength(8);
    expect(
      z
        .array(Citation)
        .parse(row.citations_json)
        .every((c) => c.retrieved_at === s.fetchedAt.toISOString()),
    ).toBe(true);
    const revisions = await runtime.db
      .selectFrom('wiki.node_revision')
      .selectAll()
      .where('node_key', '=', s.targetKey)
      .execute();
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({ layer: 'PROGRAM_SPEC', version: 1, actor: 'AI_CURATOR' });

    expect(result.cards.map((c) => c.kind).sort()).toEqual(['city', 'docs', 'dorms', 'tuition_aid']);
    expect(row.agent_slice_card_json).not.toBeNull();
    const uni = await runtime.db
      .selectFrom('wiki.university')
      .select('agent_slice_card_json')
      .where('id', '=', UNIVERSITY_ID)
      .executeTakeFirstOrThrow();
    const city = await runtime.db
      .selectFrom('wiki.city_profile')
      .select('agent_slice_card_json')
      .where('id', '=', CITY_ID)
      .executeTakeFirstOrThrow();
    const dorm = await runtime.db
      .selectFrom('wiki.university_housing')
      .select('agent_slice_card_json')
      .where('university_id', '=', UNIVERSITY_ID)
      .executeTakeFirstOrThrow();
    for (const v of [uni, city, dorm]) expect(v.agent_slice_card_json).not.toBeNull();
    for (const card of result.cards) {
      expect(card.est_tokens).toBeLessThanOrEqual(350);
      const cached = await services.cards.get({ kind: card.kind, nodeId: card.node_id, season: card.season });
      expect(cached, cardCacheKey(card)).toEqual(card);
    }

    const rows = await ledger(s, 0);
    expect(rows.map((r) => `${r.route}:${r.outcome}`)).toEqual([
      'RTE-wiki.deep_extract:OK',
      'RTE-wiki.deep_verify:OK',
    ]);
    expect(rows.every((r) => r.family === 'replay')).toBe(true);
    const search = await runtime.db
      .selectFrom('wiki.program_embedding')
      .selectAll()
      .where('program_id', '=', s.programId)
      .executeTakeFirstOrThrow();
    expect(search.search_text).toContain('Computer Science');
    expect(search.embedding).toBeNull(); // pg_trgm fallback (no embed step configured)
  });

  it('seeded error #1 (hallucinated quote): deterministic validator rejects both rounds, 0 Agent B calls -> QUARANTINED', async () => {
    const s = SCENARIOS.halluc;
    const result = await durable.workflows.verify(targetOf(s), 0);
    expect(result).toMatchObject({ status: 'QUARANTINED', rounds: 2, agentBCalls: 0, agentB: null });
    expect(result.validatorErrors.map((e) => e.code)).toContain('QUOTE_NOT_FOUND');
    const row = await spec(s.programId);
    expect(row).toMatchObject({
      verification_depth: 'QUARANTINED',
      wiki_status: 'DRAFT',
      agent_slice_card_json: null,
    });
    const rows = await ledger(s, 0);
    expect(rows.map((r) => r.route)).toEqual(['RTE-wiki.deep_extract', 'RTE-wiki.deep_extract']);
  });

  it('seeded error #2 (Agent B flags EU_VS_NONEU deadline, score 0.70) -> QUARANTINED, never ACTIVE', async () => {
    const s = SCENARIOS.euvsnoneu;
    const result = await durable.workflows.verify(targetOf(s), 0);
    expect(result).toMatchObject({ status: 'QUARANTINED', rounds: 2, agentBCalls: 2 });
    expect(result.gate?.failures).toEqual(expect.arrayContaining(['DISCREPANCIES', 'SCORE_BELOW_THRESHOLD']));
    const row = await spec(s.programId);
    expect(row).toMatchObject({ verification_depth: 'QUARANTINED', wiki_status: 'DRAFT' });
    expect(Number(row.verification_score)).toBeCloseTo(0.7, 3);
  });

  it('seeded error #3 (LOCKED_BY_HUMAN tuition): pinned 4000 survives Agent A 9999, lockConflicts returned', async () => {
    const s = SCENARIOS.locked;
    const result = await durable.workflows.verify(targetOf(s), 1);
    expect(result).toMatchObject({ status: 'DEEP_VERIFIED', version: 2 });
    expect(result.lockConflicts).toEqual([{ path: 'tuition_annual_eur', pinned: 4000, proposed: 9999 }]);
    const row = await spec(s.programId);
    expect(row).toMatchObject({ tuition_annual_eur: 4000, verification_depth: 'DEEP_VERIFIED', version: 2 });
    expect(row.locked_fields_json).toEqual(['tuition_annual_eur']);
  });

  it('P2: a WF-03 re-run on a QUARANTINED node keeps it quarantined and spends nothing', async () => {
    const s = SCENARIOS.euvsnoneu;
    const before = (await ledger(s, 1)).length;
    const result = await durable.workflows.verify(targetOf(s), 1);
    expect(result).toMatchObject({ status: 'KEPT_QUARANTINED', agentA: null, costUsd: 0 });
    expect((await ledger(s, 1)).length).toBe(before);
    expect(await spec(s.programId)).toMatchObject({
      verification_depth: 'QUARANTINED',
      wiki_status: 'DRAFT',
    });
  });

  it('a stale version starts no work (single-flight is per node version)', async () => {
    const result = await durable.workflows.verify(targetOf(SCENARIOS.locked), 0);
    expect(result).toMatchObject({ status: 'ABORTED', abortReason: expect.stringContaining('version 2') });
  });

  describe('[T2-G5] WF-19 SeasonalBaselineBuild: P1 evidence bar, target-bound identity, sticky quarantine', () => {
    const spec19 = (sc: Scenario) => ({
      targetKey: sc.targetKey,
      layer: sc.layer,
      nodeKey: sc.nodeKey,
      countryIso2: sc.countryIso2,
    });

    it('every required path cited -> BASELINE + ACTIVE (matchable)', async () => {
      const r = await durable.workflows.baseline(SEASON, 'it-baseok', [spec19(SCENARIOS.baseok)]);
      expect(r.targets[0]).toMatchObject({ status: 'BASELINE', validatorErrors: [] });
      expect(await spec(SCENARIOS.baseok.programId)).toMatchObject({
        verification_depth: 'BASELINE',
        wiki_status: 'ACTIVE',
      });
    });

    it('reviewer probe: tuition 0 + one unrelated quote + parent-path abstain -> REQUIRED_PATH_UNCITED, never ACTIVE', async () => {
      const r = await durable.workflows.baseline(SEASON, 'it-baseabstain', [spec19(SCENARIOS.baseabstain)]);
      const t = r.targets[0];
      expect(t?.status).toBe('QUARANTINED');
      expect(t?.validatorErrors.filter((e) => e.code === 'REQUIRED_PATH_UNCITED').map((e) => e.path)).toEqual(
        expect.arrayContaining(['tuition_annual_eur', 'app_window_close_at', 'program.degree_level']),
      );
      expect(t?.gate?.abstainedRequired).toEqual(['program.degree_level', 'program.instruction_language']);
      expect(await spec(SCENARIOS.baseabstain.programId)).toMatchObject({
        verification_depth: 'QUARANTINED',
        wiki_status: 'DRAFT',
      });
    });

    it('reviewer probe: a foreign `PL:**:**:IB` proposal on an IT origin target is rejected and writes NO row', async () => {
      const sc = SCENARIOS.foreignorigin;
      const r = await durable.workflows.baseline(SEASON, 'it-foreign', [spec19(sc)]);
      const t = r.targets[0];
      expect(t?.status).toBe('REJECTED_IDENTITY');
      expect(t?.validatorErrors.map((e) => e.code)).toEqual(
        expect.arrayContaining(['NODE_KEY_MISMATCH', 'IDENTITY_MISMATCH', 'WILDCARD_FROM_MODEL']),
      );
      const rows = await runtime.db
        .selectFrom('wiki.origin_equivalency_rule')
        .select('id')
        .where((eb) =>
          eb.or([eb('citizenship_country', '=', '**'), eb('destination_country_iso2', '=', 'IT')]),
        )
        .execute();
      expect(rows).toEqual([]);
      const revisions = await runtime.db
        .selectFrom('wiki.node_revision')
        .select(['node_key', 'version'])
        .where('node_key', '=', sc.nodeKey)
        .execute();
      expect(revisions).toEqual([{ node_key: sc.nodeKey, version: 0 }]); // evidence of the rejection only
    });

    it('an unbound non-PROGRAM target is skipped: a model never chooses which node it writes', async () => {
      const r = await durable.workflows.baseline(SEASON, 'it-unbound', [
        { ...spec19(SCENARIOS.foreignorigin), nodeKey: null },
      ]);
      expect(r.targets[0]).toMatchObject({ status: 'UNBOUND_TARGET' });
    });

    it('P2: WF-19 never re-activates a node WF-03 quarantined (no extraction either)', async () => {
      const r = await durable.workflows.baseline(SEASON, 'it-sticky', [
        spec19(SCENARIOS.euvsnoneu),
        spec19(SCENARIOS.good),
      ]);
      expect(r.targets.map((t) => t.status)).toEqual(['KEPT_QUARANTINED', 'KEPT_DEEP_VERIFIED']);
      expect(await spec(SCENARIOS.euvsnoneu.programId)).toMatchObject({
        verification_depth: 'QUARANTINED',
        wiki_status: 'DRAFT',
      });
    });
  });

  /**
   * [T5-M-B][ENG-T5 4.2][TECH_CONSULT-9 H4] quarantine blast radius, the revalidation CLI and the verification inbox. These run
   * LAST: they re-quarantine, revalidate and demote the `good` node the tests above verified.
   */
  describe('[T5-M-B] blast radius, revalidate-quarantined and serve-verify-requests', () => {
    const good = SCENARIOS.good;
    const node = () => services.layers.findNode('PROGRAM_SPEC', good.nodeKey);
    const revisions = (key: string) =>
      runtime.db
        .selectFrom('wiki.node_revision')
        .select(['actor', 'version', 'reason', 'quarantine_reason_code'])
        .where('node_key', '=', key)
        .orderBy('created_at')
        .execute();
    const captureWarnings = () => {
      const events: Array<Record<string, unknown>> = [];
      const spy = vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
        if (typeof line !== 'string') return;
        try {
          const parsed: unknown = JSON.parse(line);
          if (typeof parsed === 'object' && parsed !== null) events.push(parsed as Record<string, unknown>);
        } catch {
          // not a structured event
        }
      });
      return {
        events,
        named: (n: string) => events.filter((e) => e['event'] === n),
        restore: () => spy.mockRestore(),
      };
    };

    it('every quarantine records its reason code on the node_revision (hallucinated quote -> QUOTE_MISSING, verifier discrepancy -> VERIFIER_DISCREPANCY)', async () => {
      const codes = async (s: Scenario) =>
        (await revisions(s.nodeKey)).map((r) => r.quarantine_reason_code).filter((c) => c !== null);
      expect(await codes(SCENARIOS.halluc)).toContain('QUOTE_MISSING');
      expect(await codes(SCENARIOS.euvsnoneu)).toContain('VERIFIER_DISCREPANCY');
      expect((await revisions(good.nodeKey)).every((r) => r.quarantine_reason_code === null)).toBe(true); // a pass has no code
    });

    it('countActiveSpecsHiddenBy: a spec hides itself, a university hides every ACTIVE spec of its programmes in the season', async () => {
      const own = await services.layers.transaction((st) =>
        st.countActiveSpecsHiddenBy('PROGRAM_SPEC', good.nodeKey, SEASON),
      );
      expect(own).toBe(1);
      const viaUniversity = await services.layers.transaction((st) =>
        st.countActiveSpecsHiddenBy('UNIVERSITY', UNIVERSITY_ID, SEASON),
      );
      const expected = Number(
        adminSql(
          `SELECT count(*) FROM wiki.program_season_spec s JOIN wiki.program p ON p.id = s.program_id
            WHERE p.university_id = '${UNIVERSITY_ID}' AND s.wiki_status = 'ACTIVE' AND s.admission_season = '${SEASON}'`,
        ),
      );
      expect(viaUniversity).toBe(expected);
      expect(viaUniversity).toBeGreaterThanOrEqual(own);
      expect(
        await services.layers.transaction((st) =>
          st.countActiveSpecsHiddenBy('UNIVERSITY', UNIVERSITY_ID, '2099-FALL'),
        ),
      ).toBe(0);
    });

    it('moving a node to QUARANTINED raises ONE P1 WIKI_QUARANTINE_BLAST_RADIUS {layer, node_id, quarantine_reason_code, hidden_active_programs_count} after the commit; re-quarantining a quarantined node raises none', async () => {
      const allowlist = new DomainAllowlist(await runtime.repo.loadAllowlist());
      const events = captureWarnings();
      try {
        const curator = new DualPassCurator({
          router: await openModelRouter(runtime, { mode: 'replay', cassetteDir: CASSETTE_DIR }),
          layers: services.layers,
          snapshots: new KyselySnapshotReader(runtime.db, runtime.blobs),
          isAllowlisted: (u) => allowlist.allows(u),
          materializer: services.materializer,
          clock: runtime.clock,
          useModelLinkHealer: false,
        });
        const before = await node();
        if (before === undefined) throw new Error('good node missing');
        const base = {
          target: targetOf(good),
          mode: 'QUARANTINE' as const,
          proposal: null,
          validated: null,
          report: null,
          gathered: gatheredOf(good),
          reason: 'T5 blast radius IT',
          reasonCode: 'QUOTE_MISSING' as const,
        };
        const out = await curator.commit({ ...base, expectedVersion: before.version });
        expect(out.status).toBe('QUARANTINED');
        expect(out.blastRadius).toEqual({
          layer: 'PROGRAM_SPEC',
          nodeKey: good.nodeKey,
          quarantineReasonCode: 'QUOTE_MISSING',
          hiddenActiveProgramsCount: 1,
        });
        expect(events.named('WIKI_QUARANTINE_BLAST_RADIUS')).toEqual([
          {
            service: 'wiki-curator',
            event: 'WIKI_QUARANTINE_BLAST_RADIUS',
            severity: 'P1',
            layer: 'PROGRAM_SPEC',
            node_id: good.nodeKey,
            quarantine_reason_code: 'QUOTE_MISSING',
            hidden_active_programs_count: 1,
          },
        ]);
        expect((await revisions(good.nodeKey)).at(-1)?.quarantine_reason_code).toBe('QUOTE_MISSING');
        const again = await curator.commit({ ...base, expectedVersion: before.version + 1 });
        expect(again.blastRadius).toBeUndefined();
        expect(events.named('WIKI_QUARANTINE_BLAST_RADIUS')).toHaveLength(1);
      } finally {
        events.restore();
      }
    });

    it('revalidate-quarantined: arguments are validated before anything runs; a dry run lists and writes nothing', async () => {
      expect(() => validateRevalidateRequest({ actor: 'ops-admin', reason: 'too short' })).toThrow(
        /at least 10/,
      );
      expect(() => validateRevalidateRequest({ actor: '!!', reason: 'long enough reason' })).toThrow(
        /admin handle/,
      );
      expect(() =>
        validateRevalidateRequest({ actor: 'ops-admin', reason: 'long enough reason' }),
      ).not.toThrow();
      const before = (await revisions(good.nodeKey)).length;
      const deps: RevalidateDeps = {
        layers: services.layers,
        targets: runtime.repo,
        verify: (t, v) => durable.workflows.verify(t, v),
        log: () => undefined,
      };
      const lines = await revalidateQuarantined(deps, {
        actor: 'ops-admin',
        reason: 'dry run of the revalidation',
        layer: 'PROGRAM_SPEC',
        nodeKey: good.nodeKey,
        dryRun: true,
      });
      expect(lines).toEqual([
        {
          layer: 'PROGRAM_SPEC',
          nodeKey: good.nodeKey,
          version: (await node())?.version,
          outcome: 'DRY_RUN',
        },
      ]);
      expect((await revisions(good.nodeKey)).length).toBe(before);
      expect((await node())?.depth).toBe('QUARANTINED');
    });

    it('revalidate-quarantined re-runs the FULL dual pass: a HUMAN receipt, then DEEP_VERIFIED + ACTIVE only because the gate passes again; a node whose proof still fails stays QUARANTINED', async () => {
      const deps: RevalidateDeps = {
        layers: services.layers,
        targets: runtime.repo,
        verify: (t, v) => durable.workflows.verify(t, v),
        log: () => undefined,
      };
      const lines = await revalidateQuarantined(deps, {
        actor: 'ops-admin',
        reason: 'sources re-checked by a human',
        layer: 'PROGRAM_SPEC',
        nodeKey: good.nodeKey,
        dryRun: false,
      });
      expect(lines[0]).toMatchObject({ outcome: 'RERUN', status: 'DEEP_VERIFIED' });
      const revs = await revisions(good.nodeKey);
      const receipt = revs.find((r) => r.actor === 'HUMAN');
      expect(receipt?.reason).toBe('[CLI:ops-admin] revalidate-quarantined: sources re-checked by a human');
      expect(await spec(good.programId)).toMatchObject({
        verification_depth: 'DEEP_VERIFIED',
        wiki_status: 'ACTIVE',
      });
      // control: the hallucinated-quote node is revalidated through the same path and the validators still refuse it
      const failed = await revalidateQuarantined(deps, {
        actor: 'ops-admin',
        reason: 'second look at the hallucination',
        layer: 'PROGRAM_SPEC',
        nodeKey: SCENARIOS.halluc.nodeKey,
        dryRun: false,
      });
      expect(failed[0]).toMatchObject({ outcome: 'RERUN', status: 'QUARANTINED' });
      expect(await spec(SCENARIOS.halluc.programId)).toMatchObject({
        verification_depth: 'QUARANTINED',
        wiki_status: 'DRAFT',
      });
      // without the revalidation marker WF-03 stays sticky (P2): the CLI is the only way out
      const sticky = await durable.workflows.verify(
        targetOf(SCENARIOS.halluc),
        (await services.layers.findNode('PROGRAM_SPEC', SCENARIOS.halluc.nodeKey))?.version ?? 0,
      );
      expect(sticky.status).toBe('KEPT_QUARANTINED');
    }, 60_000);

    it('[MEDIUM-6] two revalidations of one quarantined node version are TWO runs: the workflow id carries the HUMAN receipt id, each run has its own ledger rows', async () => {
      const deps: RevalidateDeps = {
        layers: services.layers,
        targets: runtime.repo,
        verify: (t, v) => durable.workflows.verify(t, v),
        log: () => undefined,
      };
      const key = SCENARIOS.halluc.nodeKey;
      const ids = (): string[] =>
        adminSql(
          `SELECT workflow_uuid FROM dbos.workflow_status WHERE workflow_uuid LIKE 'wiki-revalidate:PROGRAM_SPEC:${key}:%' ORDER BY workflow_uuid`,
        )
          .split(/\s+/)
          .filter((l) => l !== '');
      const before = ids().length;
      const request = {
        actor: 'ops-admin',
        reason: 'another look by a human',
        layer: 'PROGRAM_SPEC' as const,
        nodeKey: key,
        dryRun: false,
      };
      const first = await revalidateQuarantined(deps, request);
      const second = await revalidateQuarantined(deps, request);
      expect(first[0]).toMatchObject({ outcome: 'RERUN' });
      expect(second[0]).toMatchObject({ outcome: 'RERUN' });
      const created = ids().slice(before === 0 ? 0 : -2);
      expect(created).toHaveLength(2);
      expect(new Set(created).size).toBe(2);
      // the id ends in the revision id of the HUMAN receipt of ITS request: that suffix is what makes a repeat a new run
      const receiptIds = adminSql(
        `SELECT id FROM wiki.node_revision WHERE node_key = '${key}' AND actor = 'HUMAN'`,
      ).split(/\s+/);
      for (const id of created) expect(receiptIds).toContain(id.slice(id.lastIndexOf(':') + 1));
      for (const id of created) {
        const calls = await runtime.db
          .selectFrom('econ.ai_usage_ledger')
          .select('route')
          .where('call_key', '=', `verify:PROGRAM_SPEC:${key}:${id}`)
          .execute();
        expect(calls.length).toBeGreaterThan(0); // each run metered its own calls
      }
    }, 90_000);

    it('serve-verify-requests: ONE WF-03 per node version however many buyers asked, only for a node still BASELINE at the requested version, never an unbound target, P1 WIKI_VERIFY_UNBOUND once', async () => {
      // demote `good` to BASELINE (a cold node the core's compiler is waiting on)
      const current = await node();
      if (current === undefined) throw new Error('good node missing');
      await services.layers.writeNode({
        layer: 'PROGRAM_SPEC',
        nodeKey: good.nodeKey,
        fields: current.fields,
        depth: 'BASELINE',
        score: null,
        citations: current.citations,
        slotCompleteness: current.slotCompleteness,
        wikiStatus: 'ACTIVE',
        lockedPaths: current.lockedPaths,
        expectedVersion: current.version,
        actor: 'HUMAN',
        reason: 'T5 inbox IT: node demoted to BASELINE',
        verifiedAt: new Date(),
        evidenceBasis: 'HUMAN_CLEARANCE',
      });
      const cold = await node();
      if (cold === undefined) throw new Error('good node missing');
      // the inbox is shared with the core's ITs (nodes of catalogs no crawl target is bound to): start from an empty one
      adminSql('DELETE FROM apps.wiki_verify_request');
      const insert = (key: string, version: number, layer = 'PROGRAM_SPEC') =>
        adminSql(
          `INSERT INTO apps.wiki_verify_request (layer, node_key, season, expected_version) VALUES ('${layer}', '${key}', '${SEASON}', ${version}) ON CONFLICT DO NOTHING`,
        );
      insert(good.nodeKey, cold.version); // two buyers asked: the PRIMARY KEY makes it one row
      insert(good.nodeKey, cold.version);
      insert(good.nodeKey, cold.version - 1); // an older version: the node moved on, skipped
      // a BASELINE node no crawl target is bound to (a model never picks a target)
      if ((await services.layers.findNode('CITY', 'PL-NO-TARGET')) === undefined)
        await services.layers.writeNode({
          layer: 'CITY',
          nodeKey: 'PL-NO-TARGET',
          fields: {
            id: 'PL-NO-TARGET',
            country_iso2: 'PL',
            city_name_en: 'No target',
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
          reason: 'T5 inbox IT: unbound node',
          verifiedAt: new Date(),
          evidenceBasis: 'VERIFIED_CITATIONS',
        });
      insert('PL-NO-TARGET', 1, 'CITY');
      adminSql(`INSERT INTO apps.wiki_verify_request (layer, node_key, season, expected_version, requested_at)
                VALUES ('PROGRAM_SPEC', 'old:stale', '${SEASON}', 1, now() - interval '25 hours') ON CONFLICT DO NOTHING`);
      const events = captureWarnings();
      try {
        const server = new VerifyRequestServer({
          source: new KyselyVerifyRequestSource(runtime.db),
          layers: services.layers,
          targets: runtime.repo,
          start: (t, v) => durable.workflows.startVerify(t, v),
          log: (e) => console.warn(JSON.stringify({ service: 'wiki-curator', ...e })),
        });
        const first = await server.tick();
        const second = await server.tick();
        // TC-13 MEDIUM-C: the first tick CREATES the run, the second joins it (DBOS dedupe) and is not charged a start
        expect([first.started, first.joined]).toEqual([1, 0]);
        expect([second.started, second.joined]).toEqual([0, 1]);
        expect(first.unbound + second.unbound).toBe(2);
        await server.tick();
        expect(events.named('WIKI_VERIFY_UNBOUND')).toHaveLength(1); // reported once per node, not once per poll
        expect(events.named('WIKI_VERIFY_UNBOUND')[0]).toMatchObject({
          severity: 'P1',
          layer: 'CITY',
          node_id: 'PL-NO-TARGET',
        });
      } finally {
        events.restore();
      }
      const id = verifyWorkflowId(targetOf(good), cold.version);
      const rows = Number(
        adminSql(`SELECT count(*) FROM dbos.workflow_status WHERE workflow_uuid = '${id}'`),
      );
      expect(rows).toBe(1); // single-flight: one workflow row for the node version
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && (await node())?.depth !== 'DEEP_VERIFIED')
        await new Promise((r) => setTimeout(r, 200));
      expect((await node())?.depth).toBe('DEEP_VERIFIED');
      // one run's metering only: Agent A + Agent B once (not once per request)
      const calls = await runtime.db
        .selectFrom('econ.ai_usage_ledger')
        .select('route')
        .where('call_key', '=', `verify:PROGRAM_SPEC:${good.nodeKey}:${id}`)
        .execute();
      expect(calls.map((c) => c.route).sort()).toEqual(['RTE-wiki.deep_extract', 'RTE-wiki.deep_verify']);
      // a node that is no longer BASELINE is skipped on the next poll (the request outlives it for 24 h)
      const again = await new VerifyRequestServer({
        source: new KyselyVerifyRequestSource(runtime.db),
        layers: services.layers,
        targets: runtime.repo,
        start: () => Promise.reject(new Error('must not start')),
        log: () => undefined,
      }).tick();
      expect(again.started).toBe(0);
      expect(again.failed).toBe(0);
    }, 60_000);
  });
});
