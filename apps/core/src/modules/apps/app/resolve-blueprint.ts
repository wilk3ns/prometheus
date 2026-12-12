import type { CachePort } from '@prometheus/infra-ports';
import {
  toWikiNodeRef,
  WIKI_NODE_LAYERS,
  type WikiNodeLayer,
  type WikiNodeRef,
  type DurableIo,
  type DurableKey,
  type StepRetry,
  type Uuid,
} from '../../../durable/durable-types.js';
import { durableKey } from '../../../durable/keys.js';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import { evaluateBlueprintEligibility, type BlueprintVerdict } from '../../matching/index.js';
import {
  BLUEPRINT_COMPILER_VERSION,
  type BlueprintLayer,
  compileBlueprint,
  compositeKeyOf,
  versionsHashOf,
  versionsOf,
  type BlueprintArtifact,
  type BlueprintPayload,
  type NodeRef,
} from '../domain/blueprint.js';
import type {
  ApplicationFacts,
  BlueprintHead,
  BlueprintStorePort,
  BlueprintWikiPort,
  DurableNodeRef,
  NoticePort,
  NoticeRequest,
} from './blueprint-ports.js';
import { CachedBlueprintSchema, type CachedBlueprint } from '../domain/blueprint-schema.js';
import { materialChangeOf, type MaterialChange } from '../domain/material-change.js';
import type { IneligibilityPort } from './ineligibility-port.js';
import type { MaterialBaselinePort } from './material-change-port.js';
import type { ResolutionEventsPort } from './resolution-events-port.js';

/**
 * WF-02 `ResolveBlueprint` (ENG-T5 4.1, TECH_CONSULT-9 H4 / M1 / M12, TECH_CONSULT-11 Q3). The orchestration, free of
 * any workflow engine: every effect and every read that a decision depends on goes through `DurableIo.step`, so a
 * crash resumes after the last completed step and replays the same decisions (DBOS in production, an inline runner in
 * unit tests).
 *
 *   load -> (loop: resolve nodes -> QUARANTINED / missing => OPS_REVIEW_REQ; BASELINE => inbox request + consolidated
 *   timer + sleep; all DEEP_VERIFIED => compile) -> verdict -> ELIGIBLE: one apply transaction | INELIGIBLE: Scenario A
 *   through the money port, with the per-reason handling of TECH_CONSULT-11 Q3.
 *
 * Never compiles from a BASELINE node, never calls a model, never writes the wiki; the curator verifies, WF-02 waits.
 */
export type { DurableIo, StepRetry };

/**
 * Database-lane steps (WF-02): 8 attempts, waits 2 / 3.5 / 6.1 / 10.7 / 18.8 / 32.9 / 57.6 s (largest ~58 s, ~131 s in all):
 * a Postgres failover or a busy pool rides out; anything longer ends in the WF-21 dead-workflow sweep, never silently.
 */
export const DEFAULT_STEP_RETRY: StepRetry = { maxAttempts: 8, intervalSeconds: 2, backoffRate: 1.75 };
/** Mail-lane steps (WF-07): 10 attempts, waits 10 s growing x1.6 (largest ~7 min, ~19 min in all): a mail outage is minutes, not seconds. */
export const DEFAULT_NOTICE_RETRY: StepRetry = { maxAttempts: 10, intervalSeconds: 10, backoffRate: 1.6 };

export interface BlueprintTuning {
  /** Pause between wiki re-reads while a node is still BASELINE (never above 1 h: a single durable sleep). */
  readonly pollMs: number;
  /** Hard deadline for the wait loop: past it the application goes to ops review (P1 WIKI_VERIFY_STALLED). */
  readonly stallAfterMs: number;
  /** Extra inbox requests per node when it moved to a newer BASELINE version (<= 2). */
  readonly maxReRequests: number;
  /** `BLUEPRINT_CONSOLIDATE_3M` delay. */
  readonly consolidateAfterMs: number;
  /** Cache TTL of the merged payload. */
  readonly cacheTtlSeconds: number;
  /** Wiki re-reads that found a node moved between the poll and the compile before the application goes to ops review. */
  readonly maxRechecks: number;
  readonly stepRetry: StepRetry;
  readonly noticeRetry: StepRetry;
}

export const DEFAULT_BLUEPRINT_TUNING: BlueprintTuning = {
  pollMs: 15_000,
  stallAfterMs: 30 * 60_000,
  maxReRequests: 2,
  consolidateAfterMs: 3 * 60_000,
  cacheTtlSeconds: 3600,
  maxRechecks: 5,
  stepRetry: DEFAULT_STEP_RETRY,
  noticeRetry: DEFAULT_NOTICE_RETRY,
};

/** Test seam: a partial tuning (an IT shortening the wait loop) over the production defaults. */
export const withTuningDefaults = (partial?: Partial<BlueprintTuning>): BlueprintTuning => ({
  ...DEFAULT_BLUEPRINT_TUNING,
  ...partial,
});

export type BlueprintOutcome =
  | 'NOT_FOUND'
  | 'NOT_RESOLVING'
  | 'OPS_SNAPSHOT_MISSING'
  | 'OPS_NODE_MISSING'
  | 'OPS_QUARANTINED'
  | 'OPS_STALLED'
  | 'OPS_ITEM_NOT_ACTIVE'
  | 'OPS_PROFILE_DRIFT'
  | 'OPS_PRICED_VERSION_MISSING'
  | 'COLLECTING_DOCS'
  | 'READY_TO_SUBMIT'
  | 'INELIGIBLE_CHOICE_PENDING'
  | 'INELIGIBLE_ZERO_CASH';

type Log = (event: Record<string, unknown>) => void;

interface Compiled {
  readonly kind: 'COMPILED';
  readonly blueprintId: Uuid;
  /** The `profile_version` of the snapshot the blueprint was judged against (the drift loop compares it with a reload). */
  readonly profileVersion: number;
  readonly verdict: BlueprintVerdict;
  /** What the verified Wiki says now against the item's frozen baseline: enums and two public tuition figures, never the buyer's budget. */
  readonly material: MaterialChange;
}
/** `RECHECK`: a node moved between the poll and the compile. `GONE`: the application or its snapshot vanished (U-2). */
type CompileStep = Compiled | { readonly kind: 'RECHECK' } | { readonly kind: 'GONE' };

/** What a poll step returns: node handles only, never node keys (TECH_CONSULT-18 1.3). */
type DurableRefs =
  | {
      readonly kind: 'REFS';
      readonly missing: readonly BlueprintLayer[];
      readonly refs: readonly DurableNodeRef[];
    }
  | { readonly kind: 'GONE' };

/** The domain's layer list and the durable brand's must be the same set (a compile-time equality). */
const _layersMatch: [BlueprintLayer] extends [WikiNodeLayer]
  ? [WikiNodeLayer] extends [BlueprintLayer]
    ? true
    : false
  : false = true;
void _layersMatch;
void WIKI_NODE_LAYERS;

const durableRefOf = (ref: NodeRef): DurableNodeRef => ({
  layer: ref.layer,
  nodeId: toWikiNodeRef(ref.layer, ref.nodeId),
  version: ref.version,
  depth: ref.depth,
});

const sameDurableRefs = (a: readonly DurableNodeRef[], b: readonly DurableNodeRef[]): boolean =>
  a.length === b.length &&
  a.every((x) =>
    b.some(
      (y) => x.layer === y.layer && x.nodeId === y.nodeId && x.version === y.version && x.depth === y.depth,
    ),
  );

const noticeKey = (prefix: 'notice:blueprint' | 'notice:scenario-a', id: Uuid): DurableKey =>
  durableKey(prefix, id);

export interface BlueprintResolverDeps {
  readonly wiki: BlueprintWikiPort;
  readonly store: BlueprintStorePort;
  readonly ineligibility: IneligibilityPort;
  readonly notices: NoticePort;
  /** The baseline the paid item froze at checkout (commerce implements it): the material-change comparison reads it inside the compile step. */
  readonly baselines: MaterialBaselinePort;
  /** Told when a head leaves "unresolved" (best-effort: it only shortens a poll). */
  readonly events: ResolutionEventsPort;
  readonly incidents: IncidentSinkPort;
  readonly cache?: CachePort | undefined;
  /** The database's `ops.instance_epoch`, read once at boot: it prefixes every cache key, so a fresh database never reads another one's blueprints from a shared Valkey. */
  readonly cacheEpoch?: string | undefined;
  readonly now: () => Date;
  readonly log: Log;
  readonly tuning?: Partial<BlueprintTuning>;
}

/** One Wiki-cache key per database instance, composite key and node-version set (ENG-T5 4.1 step 3; TC-MA3B-C1: the epoch prefix). */
export const blueprintCacheKey = (
  epoch: string,
  compositeKey: string,
  versionsHash: string,
  compilerVersion: number,
): string => `wiki_blueprint:${epoch}:${compositeKey}:${versionsHash}:c${compilerVersion}`;

/** The ops-review step keys are code-authored (they name durable steps recorded in dbos_core): a closed set, plus a round counter. */
type OpsReviewStepKey =
  | `${'missing' | 'quarantined' | 'recheck' | 'stalled'}-${number}`
  | 'priced-version-missing'
  | 'item-not-active'
  | 'profile-drift'
  | 'profile-drift-final'
  | 'snapshot-missing';

export class BlueprintResolver {
  private readonly tuning: BlueprintTuning;

  constructor(private readonly d: BlueprintResolverDeps) {
    if (d.cache !== undefined && (d.cacheEpoch === undefined || d.cacheEpoch === ''))
      throw new Error('a blueprint cache needs the database instance epoch (ops.instance_epoch)');
    this.tuning = withTuningDefaults(d.tuning);
  }

  async resolve(io: DurableIo, applicationId: Uuid): Promise<BlueprintOutcome> {
    const { store, log } = this.d;
    const head = await io.step('load', () => store.loadHead(applicationId));
    if (head === null) {
      log({ event: 'BLUEPRINT_APPLICATION_NOT_FOUND', severity: 'P2', applicationId });
      return 'NOT_FOUND';
    }
    if (head.status !== 'PAID_RESOLVING_REQ') return 'NOT_RESOLVING';
    if (!head.hasSnapshot) return this.snapshotMissing(io, head);

    const started = await io.step('t0', () => Promise.resolve(this.d.now().getTime()));
    const requested = new Map<BlueprintLayer, Map<WikiNodeRef, Set<number>>>();
    let rechecks = 0;
    for (let round = 0; ; round += 1) {
      const resolved = await io.step(`resolve-${round}`, () => this.pollRefs(applicationId));
      if (resolved.kind === 'GONE') return this.gone(applicationId);
      if (resolved.missing.length > 0) {
        return this.opsReview(io, head, 'OPS_NODE_MISSING', `missing-${round}`, {
          event: 'BLUEPRINT_NODE_MISSING',
          severity: 'P1',
          applicationId,
          layers: resolved.missing,
        });
      }
      const quarantined = resolved.refs.find((r) => r.depth === 'QUARANTINED');
      if (quarantined !== undefined) {
        return this.opsReview(io, head, 'OPS_QUARANTINED', `quarantined-${round}`, {
          event: 'WIKI_QUARANTINE_BLUEPRINT_BLOCKED',
          severity: 'P1',
          applicationId,
          layer: quarantined.layer,
          nodeId: quarantined.nodeId,
        });
      }
      const baseline = resolved.refs.filter((r) => r.depth === 'BASELINE');
      if (baseline.length === 0) {
        const compiled = await io.step(`compile-${round}`, () =>
          this.compileStep(applicationId, resolved.refs),
        );
        if (compiled.kind === 'GONE') return this.gone(applicationId);
        if (compiled.kind === 'COMPILED') return this.decide(io, head, compiled);
        // a node moved between the poll and the compile: look again after a durable pause, never in a hot loop
        rechecks += 1;
        if (rechecks > this.tuning.maxRechecks)
          return this.opsReview(io, head, 'OPS_STALLED', `recheck-${round}`, {
            event: 'BLUEPRINT_RECHECK_EXHAUSTED',
            severity: 'P1',
            applicationId,
            rechecks,
          });
        await io.sleep(Math.min(this.tuning.pollMs, 3_600_000));
        continue;
      }
      // cold nodes: ask the curator (inbox), arm the consolidated notice, wait
      const seenOf = (r: DurableNodeRef): Set<number> =>
        requested.get(r.layer)?.get(r.nodeId) ?? new Set<number>();
      const fresh = baseline.filter(
        (r) => !seenOf(r).has(r.version) && seenOf(r).size <= this.tuning.maxReRequests,
      );
      for (const r of fresh) {
        const layer = requested.get(r.layer) ?? new Map<WikiNodeRef, Set<number>>();
        layer.set(r.nodeId, seenOf(r).add(r.version));
        requested.set(r.layer, layer);
      }
      const consolidateAt = started + this.tuning.consolidateAfterMs;
      await io.step(`request-${round}`, () =>
        this.requestStep(head, fresh, consolidateAt, started + this.tuning.stallAfterMs),
      );
      const now = await io.step(`clock-${round}`, () => Promise.resolve(this.d.now().getTime()));
      if (now - started >= this.tuning.stallAfterMs) {
        return this.opsReview(io, head, 'OPS_STALLED', `stalled-${round}`, {
          event: 'WIKI_VERIFY_STALLED',
          severity: 'P1',
          applicationId,
          nodes: baseline.map((r) => r.nodeId),
        });
      }
      await io.sleep(Math.min(this.tuning.pollMs, 3_600_000, this.tuning.stallAfterMs - (now - started)));
    }
  }

  // ---- steps: facts live in these closures only --------------------------------------------------------------

  private async factsWithSnapshot(applicationId: Uuid): Promise<ApplicationFacts | null> {
    const facts = await this.d.store.loadFacts(applicationId);
    return facts === null || facts.snapshot === null ? null : facts;
  }

  private async pollRefs(applicationId: Uuid): Promise<DurableRefs> {
    const facts = await this.factsWithSnapshot(applicationId);
    if (facts === null) return { kind: 'GONE' };
    const resolved = await this.d.wiki.resolveRefs(facts);
    return { kind: 'REFS', missing: resolved.missing, refs: resolved.refs.map(durableRefOf) };
  }

  /** Re-reads the nodes, refuses when they moved from the polled `expected` set, otherwise compiles. */
  private async compileStep(applicationId: Uuid, expected: readonly DurableNodeRef[]): Promise<CompileStep> {
    const facts = await this.factsWithSnapshot(applicationId);
    if (facts === null) return { kind: 'GONE' };
    const resolved = await this.d.wiki.resolveRefs(facts);
    if (resolved.missing.length > 0 || !sameDurableRefs(resolved.refs.map(durableRefOf), expected))
      return { kind: 'RECHECK' };
    return this.compile(facts, resolved.refs);
  }

  private async requestStep(
    head: BlueprintHead,
    fresh: readonly DurableNodeRef[],
    consolidateAt: number,
    stallAt: number,
  ): Promise<void> {
    if (fresh.length > 0) {
      const facts = await this.factsWithSnapshot(head.applicationId);
      if (facts !== null) await this.d.wiki.requestVerify(facts, fresh);
    }
    await this.d.store.scheduleConsolidatedNotice(head.orderId, new Date(consolidateAt));
    // WF-21: a cold wait that outlives the stall deadline pages P1 WIKI_COLD_STALL (a durable timer: it fires even if this run is dead)
    await this.d.store.scheduleColdEscalation(head.applicationId, new Date(stallAt));
  }

  /** The application (or its snapshot) vanished mid-run (U-2): nothing left to resolve. */
  private gone(applicationId: Uuid): BlueprintOutcome {
    this.d.log({ event: 'BLUEPRINT_APPLICATION_NOT_FOUND', severity: 'P2', applicationId });
    return 'NOT_FOUND';
  }

  // ---- compile ------------------------------------------------------------------------------------------------

  private async compile(facts: ApplicationFacts, refs: readonly NodeRef[]): Promise<CompileStep> {
    const snapshot = facts.snapshot;
    if (snapshot === null) throw new Error('unreachable: snapshot checked before the loop');
    const versions = versionsOf(refs);
    const hash = versionsHashOf(versions);
    const compositeKey = compositeKeyOf({
      season: facts.admissionSeason,
      programId: facts.programId,
      citizenship: snapshot.citizenship_country,
      diplomaOrigin: snapshot.diploma_country,
      diplomaType: snapshot.diploma_type,
    });
    const cacheKey = blueprintCacheKey(
      this.d.cacheEpoch ?? '',
      compositeKey,
      hash,
      BLUEPRINT_COMPILER_VERSION,
    );
    const cached = await this.readCache(cacheKey);
    let artifactPayload: BlueprintPayload;
    let blueprintId: Uuid;
    const fromCache =
      cached === undefined
        ? undefined
        : await this.persistCached(facts, refs, cacheKey, cached, {
            compositeKey,
            versionsJson: versions,
            versionsHash: hash,
            compilerVersion: BLUEPRINT_COMPILER_VERSION,
            payload: cached.payload,
          });
    if (fromCache !== undefined) {
      artifactPayload = fromCache.payload;
      blueprintId = fromCache.id;
    } else {
      const stored = await this.d.store.findBlueprint(compositeKey, hash, BLUEPRINT_COMPILER_VERSION);
      if (stored !== null) {
        artifactPayload = stored.payload;
        blueprintId = stored.id;
      } else {
        const loaded = await this.d.wiki.loadSources(facts, refs);
        if (loaded === 'CHANGED') return { kind: 'RECHECK' };
        const artifact: BlueprintArtifact = compileBlueprint(loaded.sources);
        artifactPayload = artifact.payload;
        blueprintId = await this.d.store.persistBlueprint(artifact, loaded.specId, loaded.originRuleId);
        await this.writeCache(cacheKey, {
          cache_version: BLUEPRINT_COMPILER_VERSION,
          payload: artifact.payload,
        });
      }
    }
    return {
      kind: 'COMPILED',
      blueprintId,
      profileVersion: snapshot.profile_version,
      verdict: this.verdictOf(facts, artifactPayload),
      material: materialChangeOf(await this.d.baselines.baselineOf(facts.orderItemId), {
        instructionLanguage: artifactPayload.layers.program.instruction_language,
        tuitionAnnualEur: artifactPayload.layers.program.tuition_annual_eur,
      }),
    };
  }

  /**
   * The cache-hit path (architect M-4): the spec id is the application's own (`facts.specId`) and the origin rule id is the origin node of THIS run's
   * refs, so no id is ever read from the cache. A hit is never trusted past the database: any failure to persist it (a restored database, a re-keyed
   * node) deletes the entry and answers `undefined`, and the caller recompiles from the Wiki. The cold-stall timer is armed here too, so a hit that
   * keeps failing downstream is still paged (WIKI_COLD_STALL) instead of retrying silently.
   */
  private async persistCached(
    facts: ApplicationFacts,
    refs: readonly NodeRef[],
    cacheKey: string,
    cached: CachedBlueprint,
    artifact: BlueprintArtifact,
  ): Promise<{ readonly id: Uuid; readonly payload: BlueprintPayload } | undefined> {
    const originRuleId = refs.find((r) => r.layer === 'ORIGIN_EQUIVALENCY')?.nodeId;
    try {
      await this.d.store.scheduleColdEscalation(
        facts.id,
        new Date(this.d.now().getTime() + this.tuning.stallAfterMs),
      );
      if (originRuleId === undefined) throw new RangeError('the run holds no origin node');
      const id = await this.d.store.persistBlueprint(artifact, facts.specId, originRuleId);
      return { id, payload: cached.payload };
    } catch (error) {
      this.d.log({
        event: 'BLUEPRINT_CACHE_HIT_REJECTED',
        severity: 'P2',
        applicationId: facts.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
      await this.dropCache(cacheKey);
      return undefined;
    }
  }

  private verdictOf(facts: ApplicationFacts, payload: BlueprintPayload): BlueprintVerdict {
    const snapshot = facts.snapshot;
    if (snapshot === null) throw new Error('unreachable: snapshot checked before the loop');
    const program = payload.layers.program;
    return evaluateBlueprintEligibility(
      snapshot,
      {
        degree_level: program.degree_level,
        app_window_close_at: program.app_window_close_at,
        min_gpa_100: program.min_gpa_100,
        accepted_prior_fields: program.accepted_prior_fields,
        schooling_11yr_override: program.schooling_11yr_override,
        predicted_grades_accepted: program.predicted_grades_accepted,
        equivalency_policy: payload.layers.origin.equivalency_policy,
        required_entrance_exams: program.required_entrance_exams,
      },
      (facts.pricedAt ?? facts.createdAt).getTime(),
    );
  }

  private async readCache(key: string): Promise<CachedBlueprint | undefined> {
    if (this.d.cache === undefined) return undefined;
    try {
      const raw = await this.d.cache.get(key);
      if (raw === undefined) return undefined;
      const parsed = CachedBlueprintSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
      this.d.log({ event: 'BLUEPRINT_CACHE_ENTRY_INVALID', severity: 'P2' });
      return undefined; // a payload of another shape or version is a miss: the cache is never authoritative
    } catch {
      return undefined; // an unreadable or corrupt entry falls through to the database
    }
  }

  private async dropCache(key: string): Promise<void> {
    if (this.d.cache === undefined) return;
    try {
      await this.d.cache.delete(key);
    } catch {
      this.d.log({ event: 'BLUEPRINT_CACHE_DELETE_FAILED', severity: 'P2' });
    }
  }

  private async writeCache(key: string, value: CachedBlueprint): Promise<void> {
    if (this.d.cache === undefined) return;
    try {
      await this.d.cache.set(key, JSON.stringify(value), this.tuning.cacheTtlSeconds);
    } catch {
      this.d.log({ event: 'BLUEPRINT_CACHE_WRITE_FAILED', severity: 'P2' });
    }
  }

  // ---- decisions ----------------------------------------------------------------------------------------------

  private async decide(io: DurableIo, head: BlueprintHead, c: Compiled): Promise<BlueprintOutcome> {
    const admitted = await this.admitOrDivert(io, head, c, 'link-blueprint');
    if (admitted !== undefined) return admitted;
    return this.enterScenarioA(io, head, c.profileVersion);
  }

  /**
   * The ONE place a compiled blueprint is judged (the first run and the drift recompile both come through here). INELIGIBLE wins; otherwise a
   * MATERIAL change against the item's frozen baseline diverts to Scenario A exactly like an ineligibility (a refund REQUEST, never an
   * automatic refund: FO-T6-1), recording its reason code so the verbatim COPY-U1 `scenario_a.reason.*` label reaches the applicant. Returns
   * the outcome when the application was admitted, `undefined` when the caller must enter Scenario A.
   */
  private async admitOrDivert(
    io: DurableIo,
    head: BlueprintHead,
    c: Compiled,
    linkStep: 'link-blueprint' | 'relink',
  ): Promise<BlueprintOutcome | undefined> {
    const v = c.verdict;
    if (v.verdict === 'INELIGIBLE') {
      await this.linkIneligible(io, head, c.blueprintId, v.reasons, linkStep);
      return undefined;
    }
    if (c.material.kind === 'MATERIAL') {
      await this.linkIneligible(io, head, c.blueprintId, c.material.reasons, linkStep);
      return undefined;
    }
    return this.eligible(io, head, c.blueprintId, v, c.material);
  }

  /** The admitted path's side effects of a material finding: no baseline / no tuition fact -> ONE P2 (no automatic outcome); a minor tuition move -> the applicant is told. */
  private async reportMaterial(
    io: DurableIo,
    head: BlueprintHead,
    blueprintId: Uuid,
    material: MaterialChange,
  ): Promise<void> {
    if (material.kind === 'BASELINE_MISSING' || material.kind === 'FACTS_MISSING') {
      await io.step('material-incident', async () => {
        const facts = await this.d.store.loadFacts(head.applicationId);
        if (facts === null) return;
        await this.d.incidents.raise({
          priority: 'P2',
          category: 'MATERIAL_CHANGE_BASELINE_MISSING',
          dedupeKey: incidentKey('material-baseline-missing', head.applicationId),
          applicantId: facts.applicantId,
          summary: { applicationId: head.applicationId, reason: material.kind },
        });
      });
    } else if (material.kind === 'MINOR') {
      await this.d.notices.send({
        kind: 'UNI_UPDATE',
        dedupeKey: durableKey('notice:uni-update', head.applicationId, blueprintId),
        applicationId: head.applicationId,
        fromTuitionEur: material.fromTuitionEur,
        toTuitionEur: material.toTuitionEur,
      });
    }
  }

  private linkIneligible(
    io: DurableIo,
    head: BlueprintHead,
    blueprintId: Uuid,
    reasons: readonly string[],
    stepName: 'link-blueprint' | 'relink',
  ): Promise<void> {
    return io.step(stepName, async () => {
      await this.d.store.linkBlueprint(head.applicationId, blueprintId);
      await this.d.store.recordIneligibleReasons(head.applicationId, reasons);
    });
  }

  /**
   * The immediate Scenario A notice (TECH_CONSULT-12 MEDIUM-2): started from the workflow body (DBOS forbids starting a workflow
   * from a step) under `notice:scenario-a:{item}`, so the first run, a replay and a second sender all join one send.
   */
  private noticeScenarioA(itemId: Uuid, zeroCash: boolean): Promise<void> {
    return this.d.notices.send({
      kind: 'SCENARIO_A_GENERIC',
      dedupeKey: noticeKey('notice:scenario-a', itemId),
      orderItemId: itemId,
      zeroCash,
    });
  }

  private async eligible(
    io: DurableIo,
    head: BlueprintHead,
    blueprintId: Uuid,
    verdict: Exclude<BlueprintVerdict, { verdict: 'INELIGIBLE' }>,
    material: MaterialChange,
  ): Promise<BlueprintOutcome> {
    const applied = await io.step('apply', () =>
      this.d.store.applyEligible({
        applicationId: head.applicationId,
        blueprintId,
        verdict: verdict.verdict,
        conditions: verdict.conditions,
      }),
    );
    if (applied.kind === 'NOT_RESOLVING') {
      // commit-then-crash replay: the first run committed COLLECTING_DOCS / READY_TO_SUBMIT and died before the notice. Only THIS
      // workflow produces those states from PAID_RESOLVING_REQ, so finish what it started; any other status is not ours.
      if (applied.status !== 'COLLECTING_DOCS' && applied.status !== 'READY_TO_SUBMIT')
        return 'NOT_RESOLVING';
      await this.reportMaterial(io, head, blueprintId, material);
      await this.settleOrder(io, head, true);
      await this.headResolved(io, head);
      return applied.status;
    }
    // only an admission THIS run applied is reported (L-2): an application another run moved on is not ours to announce
    await this.reportMaterial(io, head, blueprintId, material);
    await this.settleOrder(io, head, true);
    await this.headResolved(io, head);
    return applied.status;
  }

  /**
   * Tells the platform this application's head left "unresolved" (architect ruling 4): waiting reward-vest timers of its lineage are pulled
   * forward. Best-effort: a failure costs the poll interval, never the resolution.
   */
  private headResolved(io: DurableIo, head: BlueprintHead): Promise<void> {
    return io.step('head-resolved', async () => {
      try {
        await this.d.events.headResolved(head.orderItemId);
      } catch (error) {
        this.d.log({
          event: 'HEAD_RESOLVED_EVENT_FAILED',
          severity: 'P3',
          applicationId: head.applicationId,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    });
  }

  private async enterScenarioA(
    io: DurableIo,
    first: BlueprintHead,
    compiledProfileVersion: number,
  ): Promise<BlueprintOutcome> {
    let current = first;
    let currentProfileVersion = compiledProfileVersion;
    for (let call = 1; call <= 2; call += 1) {
      // M12 / TECH_CONSULT-12 MEDIUM-3: the version the buyer was matched and charged at. Without it the drift gate would compare the
      // snapshot with itself, so the verdict is never entered against money: an ops matter, no port call.
      const expected = current.pricedProfileVersion;
      if (expected === null)
        return this.opsReview(io, first, 'OPS_PRICED_VERSION_MISSING', 'priced-version-missing', {
          event: 'BLUEPRINT_PRICED_VERSION_MISSING',
          severity: 'P1',
          applicationId: first.applicationId,
          orderId: first.orderId,
        });
      const r = await io.step(`enter-${call}`, () =>
        this.d.ineligibility.enterScenarioA({
          applicationId: first.applicationId,
          expectedProfileVersion: expected,
        }),
      );
      switch (r.kind) {
        case 'CHOICE_PENDING':
          await this.noticeScenarioA(r.itemId, false);
          await this.settleOrder(io, first, false);
          await this.headResolved(io, first);
          return 'INELIGIBLE_CHOICE_PENDING';
        case 'ZERO_CASH':
        case 'ALREADY_ENTERED': {
          const zeroCash = r.kind === 'ZERO_CASH' || r.zeroCash;
          await this.noticeScenarioA(r.itemId, zeroCash);
          await this.settleOrder(io, first, false);
          await this.headResolved(io, first);
          return zeroCash ? 'INELIGIBLE_ZERO_CASH' : 'INELIGIBLE_CHOICE_PENDING';
        }
        case 'NOT_FOUND':
          return this.gone(first.applicationId);
        case 'STALE':
          switch (r.reason) {
            case 'APP_NOT_RESOLVING':
              return 'NOT_RESOLVING';
            case 'ITEM_NOT_ACTIVE':
              return this.opsReview(io, first, 'OPS_ITEM_NOT_ACTIVE', 'item-not-active', {
                event: 'INELIGIBLE_ITEM_NOT_ACTIVE',
                severity: 'P1',
                applicationId: first.applicationId,
              });
            case 'SNAPSHOT_MISSING':
              return this.snapshotMissing(io, first);
            case 'PROFILE_DRIFT': {
              if (call === 2)
                return this.opsReview(io, first, 'OPS_PROFILE_DRIFT', 'profile-drift', {
                  event: 'BLUEPRINT_PROFILE_DRIFT_INELIGIBLE',
                  severity: 'P1',
                  applicationId: first.applicationId,
                });
              // re-read the snapshot; recompile once if it moved, then ask the port again
              const fresh = await io.step('reload', () => this.d.store.loadHead(first.applicationId));
              if (fresh === null || !fresh.hasSnapshot) return this.snapshotMissing(io, first);
              if (fresh.profileVersion !== currentProfileVersion) {
                const again = await io.step('recompile', () => this.recompileStep(first.applicationId));
                if (again.kind === 'COMPILED') {
                  // admitted after all, or still diverted: the recompile may have found another blueprint and other reasons; record those, not the stale ones
                  const admitted = await this.admitOrDivert(io, fresh, again, 'relink');
                  if (admitted !== undefined) return admitted;
                }
              }
              current = fresh;
              currentProfileVersion = fresh.profileVersion ?? currentProfileVersion;
              break;
            }
          }
      }
    }
    return this.opsReview(io, first, 'OPS_PROFILE_DRIFT', 'profile-drift-final', {
      event: 'BLUEPRINT_PROFILE_DRIFT_INELIGIBLE',
      severity: 'P1',
      applicationId: first.applicationId,
    });
  }

  /** The drift recompile: only when every node is DEEP_VERIFIED right now, otherwise `RECHECK` (the caller keeps the old verdict). */
  private async recompileStep(applicationId: Uuid): Promise<CompileStep> {
    const facts = await this.factsWithSnapshot(applicationId);
    if (facts === null) return { kind: 'GONE' };
    const resolved = await this.d.wiki.resolveRefs(facts);
    return resolved.missing.length > 0 || resolved.refs.some((x) => x.depth !== 'DEEP_VERIFIED')
      ? { kind: 'RECHECK' }
      : this.compile(facts, resolved.refs);
  }

  // ---- terminal helpers ---------------------------------------------------------------------------------------

  private async snapshotMissing(io: DurableIo, head: BlueprintHead): Promise<BlueprintOutcome> {
    return this.opsReview(io, head, 'OPS_SNAPSHOT_MISSING', 'snapshot-missing', {
      event: 'BLUEPRINT_SNAPSHOT_MISSING',
      severity: 'P1',
      applicationId: head.applicationId,
    });
  }

  /** CAS to OPS_REVIEW_REQ (no model, no money decision) with exactly one P1, then the order-level notice check. */
  private async opsReview(
    io: DurableIo,
    head: BlueprintHead,
    outcome: BlueprintOutcome,
    stepKey: OpsReviewStepKey,
    event: Record<string, unknown>,
  ): Promise<BlueprintOutcome> {
    const move = await io.step(`ops-review-${stepKey}`, () => this.d.store.markOpsReview(head.applicationId));
    // commit-then-crash replay: the CAS committed and the answer was lost, so the status already IS `OPS_REVIEW_REQ`; the alert
    // and the order check still have to run once. Any other status means another actor decided: not ours to alert on.
    if (!move.moved && move.status !== 'OPS_REVIEW_REQ') return 'NOT_RESOLVING';
    await io.step(`alert-${stepKey}`, () => {
      this.d.log(event);
      return Promise.resolve();
    });
    await this.settleOrder(io, head, false);
    return outcome;
  }

  /**
   * Consolidated unlock notice (M1, TECH_CONSULT-12 MEDIUM-1): when the last sibling application of the order has left WF-02
   * the order's pending 3-minute timer is withdrawn by a compare-and-set that only an UNCLAIMED, unfired timer can lose to nobody:
   * won (or never armed) -> ONE consolidated notice for the ready applications; lost to a handler that already claimed it ->
   * that handler notifies the applications it saw and this one is told individually. Dedupe keys `notice:blueprint:{order_id}` /
   * `notice:blueprint:{application_id}` make a replay a no-op.
   */
  private async settleOrder(io: DurableIo, head: BlueprintHead, ready: boolean): Promise<void> {
    // the step reads and cancels (idempotent); the notice workflow is started from the workflow body, which DBOS requires
    const notice = await io.step('notify-plan', async (): Promise<NoticeRequest | null> => {
      const individual = (): NoticeRequest | null =>
        ready
          ? {
              kind: 'CHECKLIST_READY',
              dedupeKey: noticeKey('notice:blueprint', head.applicationId),
              applicationIds: [head.applicationId],
            }
          : null;
      const state = await this.d.store.siblings(head.orderId);
      if (state.consolidatedTimerFired) return individual();
      if (state.settled < state.total) return null;
      if ((await this.d.store.cancelConsolidatedNotice(head.orderId)) === 'LOST') return individual();
      return state.ready.length > 0
        ? {
            kind: 'CHECKLIST_READY',
            dedupeKey: noticeKey('notice:blueprint', head.orderId),
            applicationIds: state.ready,
          }
        : null;
    });
    if (notice !== null) await this.d.notices.send(notice);
  }
}
