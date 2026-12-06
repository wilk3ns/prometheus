import type { CachePort } from '@prometheus/infra-ports';
import { evaluateBlueprintEligibility, type BlueprintVerdict } from '../../matching/index.js';
import {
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
  BlueprintStorePort,
  BlueprintWikiPort,
  NoticePort,
  NoticeRequest,
} from './blueprint-ports.js';
import type { IneligibilityPort } from './ineligibility-port.js';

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
export interface DurableIo {
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sleep(ms: number): Promise<void>;
}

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
}

export const DEFAULT_BLUEPRINT_TUNING: BlueprintTuning = {
  pollMs: 15_000,
  stallAfterMs: 30 * 60_000,
  maxReRequests: 2,
  consolidateAfterMs: 3 * 60_000,
  cacheTtlSeconds: 3600,
};

export type BlueprintOutcome =
  | 'NOT_FOUND'
  | 'NOT_RESOLVING'
  | 'OPS_SNAPSHOT_MISSING'
  | 'OPS_NODE_MISSING'
  | 'OPS_QUARANTINED'
  | 'OPS_STALLED'
  | 'OPS_ITEM_NOT_ACTIVE'
  | 'OPS_PROFILE_DRIFT'
  | 'COLLECTING_DOCS'
  | 'READY_TO_SUBMIT'
  | 'INELIGIBLE_CHOICE_PENDING'
  | 'INELIGIBLE_ZERO_CASH';

type Log = (event: Record<string, unknown>) => void;

interface Compiled {
  readonly kind: 'COMPILED';
  readonly blueprintId: string;
  readonly verdict: BlueprintVerdict;
}
type CompileStep = Compiled | { readonly kind: 'RECHECK' };

export interface BlueprintResolverDeps {
  readonly wiki: BlueprintWikiPort;
  readonly store: BlueprintStorePort;
  readonly ineligibility: IneligibilityPort;
  readonly notices: NoticePort;
  readonly cache?: CachePort | undefined;
  readonly now: () => Date;
  readonly log: Log;
  readonly tuning?: BlueprintTuning;
}

/** One Wiki-cache key per composite key and node-version set (ENG-T5 4.1 step 3). */
export const blueprintCacheKey = (compositeKey: string, versionsHash: string): string =>
  `wiki_blueprint:${compositeKey}:${versionsHash}`;

interface CachedBlueprint {
  readonly payload: BlueprintPayload;
  readonly specId: string;
  readonly originRuleId: string;
}

export class BlueprintResolver {
  private readonly tuning: BlueprintTuning;

  constructor(private readonly d: BlueprintResolverDeps) {
    this.tuning = d.tuning ?? DEFAULT_BLUEPRINT_TUNING;
  }

  async resolve(io: DurableIo, applicationId: string): Promise<BlueprintOutcome> {
    const { store, log } = this.d;
    const facts = await io.step('load', () => store.loadFacts(applicationId));
    if (facts === null) {
      log({ event: 'BLUEPRINT_APPLICATION_NOT_FOUND', severity: 'P2', applicationId });
      return 'NOT_FOUND';
    }
    if (facts.status !== 'PAID_RESOLVING_REQ') return 'NOT_RESOLVING';
    if (facts.snapshot === null) return this.snapshotMissing(io, facts);

    const started = await io.step('t0', () => Promise.resolve(this.d.now().getTime()));
    const requested = new Map<string, Set<number>>();
    for (let round = 0; ; round += 1) {
      const resolved = await io.step(`resolve-${round}`, () => this.d.wiki.resolveRefs(facts));
      if (resolved.missing.length > 0) {
        return this.opsReview(io, facts, 'OPS_NODE_MISSING', `missing-${round}`, {
          event: 'BLUEPRINT_NODE_MISSING',
          severity: 'P1',
          applicationId,
          layers: resolved.missing,
        });
      }
      const quarantined = resolved.refs.find((r) => r.depth === 'QUARANTINED');
      if (quarantined !== undefined) {
        return this.opsReview(io, facts, 'OPS_QUARANTINED', `quarantined-${round}`, {
          event: 'WIKI_QUARANTINE_BLUEPRINT_BLOCKED',
          severity: 'P1',
          applicationId,
          layer: quarantined.layer,
          nodeKey: quarantined.nodeKey,
        });
      }
      const baseline = resolved.refs.filter((r) => r.depth === 'BASELINE');
      if (baseline.length === 0) {
        const compiled = await io.step(`compile-${round}`, () => this.compile(facts, resolved.refs));
        if (compiled.kind === 'COMPILED') return this.decide(io, facts, compiled);
        continue; // a node moved between the read and the compile: look again
      }
      // cold nodes: ask the curator (inbox), arm the consolidated notice, wait
      const fresh = baseline.filter((r) => {
        const seen = requested.get(`${r.layer}:${r.nodeKey}`) ?? new Set<number>();
        return !seen.has(r.version) && seen.size <= this.tuning.maxReRequests;
      });
      for (const r of fresh) {
        const key = `${r.layer}:${r.nodeKey}`;
        requested.set(key, (requested.get(key) ?? new Set<number>()).add(r.version));
      }
      await io.step(`request-${round}`, async () => {
        if (fresh.length > 0) await this.d.wiki.requestVerify(fresh, facts.admissionSeason);
        await this.d.store.scheduleConsolidatedNotice(
          facts.orderId,
          new Date(started + this.tuning.consolidateAfterMs),
        );
      });
      const now = await io.step(`clock-${round}`, () => Promise.resolve(this.d.now().getTime()));
      if (now - started >= this.tuning.stallAfterMs) {
        return this.opsReview(io, facts, 'OPS_STALLED', `stalled-${round}`, {
          event: 'WIKI_VERIFY_STALLED',
          severity: 'P1',
          applicationId,
          nodes: baseline.map((r) => `${r.layer}:${r.nodeKey}`),
        });
      }
      await io.sleep(Math.min(this.tuning.pollMs, 3_600_000, this.tuning.stallAfterMs - (now - started)));
    }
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
    const cacheKey = blueprintCacheKey(compositeKey, hash);
    let cached = await this.readCache(cacheKey);
    let artifactPayload: BlueprintPayload;
    let blueprintId: string;
    if (cached !== undefined) {
      artifactPayload = cached.payload;
      blueprintId = await this.d.store.persistBlueprint(
        { compositeKey, versionsJson: versions, versionsHash: hash, payload: cached.payload },
        cached.specId,
        cached.originRuleId,
      );
    } else {
      const stored = await this.d.store.findBlueprint(compositeKey, hash);
      if (stored !== null) {
        artifactPayload = stored.payload;
        blueprintId = stored.id;
      } else {
        const loaded = await this.d.wiki.loadSources(facts, refs);
        if (loaded === 'CHANGED') return { kind: 'RECHECK' };
        const artifact: BlueprintArtifact = compileBlueprint(loaded.sources);
        artifactPayload = artifact.payload;
        blueprintId = await this.d.store.persistBlueprint(artifact, loaded.specId, loaded.originRuleId);
        cached = { payload: artifact.payload, specId: loaded.specId, originRuleId: loaded.originRuleId };
        await this.writeCache(cacheKey, cached);
      }
    }
    return { kind: 'COMPILED', blueprintId, verdict: this.verdictOf(facts, artifactPayload) };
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
        equivalency_policy: payload.layers.origin.equivalency_policy,
        required_entrance_exams: program.required_entrance_exams,
      },
      facts.orderCreatedAt.getTime(),
    );
  }

  private async readCache(key: string): Promise<CachedBlueprint | undefined> {
    if (this.d.cache === undefined) return undefined;
    try {
      const raw = await this.d.cache.get(key);
      return raw === undefined ? undefined : (JSON.parse(raw) as CachedBlueprint);
    } catch {
      return undefined; // the cache is never authoritative: a miss or a corrupt entry falls through to the database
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

  private async decide(io: DurableIo, facts: ApplicationFacts, c: Compiled): Promise<BlueprintOutcome> {
    if (c.verdict.verdict !== 'INELIGIBLE') return this.eligible(io, facts, c.blueprintId, c.verdict);
    await io.step('link-blueprint', async () => {
      await this.d.store.linkBlueprint(facts.id, c.blueprintId);
      await this.d.store.recordIneligibleReasons(
        facts.id,
        c.verdict.verdict === 'INELIGIBLE' ? c.verdict.reasons : [],
      );
    });
    return this.enterScenarioA(io, facts);
  }

  private async eligible(
    io: DurableIo,
    facts: ApplicationFacts,
    blueprintId: string,
    verdict: Exclude<BlueprintVerdict, { verdict: 'INELIGIBLE' }>,
  ): Promise<BlueprintOutcome> {
    const applied = await io.step('apply', () =>
      this.d.store.applyEligible({
        applicationId: facts.id,
        blueprintId,
        verdict: verdict.verdict,
        conditions: verdict.conditions,
      }),
    );
    if (applied.kind === 'NOT_RESOLVING') return 'NOT_RESOLVING';
    await this.settleOrder(io, facts, true);
    return applied.status;
  }

  private async enterScenarioA(io: DurableIo, facts: ApplicationFacts): Promise<BlueprintOutcome> {
    let current = facts;
    for (let call = 1; call <= 2; call += 1) {
      const expected = current.pricedProfileVersion ?? current.snapshot?.profile_version ?? 0;
      const r = await io.step(`enter-${call}`, () =>
        this.d.ineligibility.enterScenarioA({ applicationId: facts.id, expectedProfileVersion: expected }),
      );
      switch (r.kind) {
        case 'CHOICE_PENDING':
          await this.settleOrder(io, facts, false);
          return 'INELIGIBLE_CHOICE_PENDING';
        case 'ZERO_CASH':
        case 'ALREADY_ENTERED':
          if (r.kind === 'ZERO_CASH' || r.zeroCash) {
            // started from the workflow body, not from a step (DBOS forbids it); the dedupe key is the workflow id
            await this.d.notices.send({
              kind: 'SCENARIO_A_GENERIC',
              dedupeKey: `notice:scenario-a:${r.itemId}`,
              orderItemId: r.itemId,
            });
            await this.settleOrder(io, facts, false);
            return 'INELIGIBLE_ZERO_CASH';
          }
          await this.settleOrder(io, facts, false);
          return 'INELIGIBLE_CHOICE_PENDING';
        case 'NOT_FOUND':
          this.d.log({ event: 'BLUEPRINT_APPLICATION_NOT_FOUND', severity: 'P2', applicationId: facts.id });
          return 'NOT_FOUND';
        case 'STALE':
          switch (r.reason) {
            case 'APP_NOT_RESOLVING':
              return 'NOT_RESOLVING';
            case 'ITEM_NOT_ACTIVE':
              return this.opsReview(io, facts, 'OPS_ITEM_NOT_ACTIVE', 'item-not-active', {
                event: 'INELIGIBLE_ITEM_NOT_ACTIVE',
                severity: 'P1',
                applicationId: facts.id,
              });
            case 'SNAPSHOT_MISSING':
              return this.snapshotMissing(io, facts);
            case 'PROFILE_DRIFT': {
              if (call === 2)
                return this.opsReview(io, facts, 'OPS_PROFILE_DRIFT', 'profile-drift', {
                  event: 'BLUEPRINT_PROFILE_DRIFT_INELIGIBLE',
                  severity: 'P1',
                  applicationId: facts.id,
                });
              // re-read the snapshot; recompile once if it moved, then ask the port again
              const fresh = await io.step('reload', () => this.d.store.loadFacts(facts.id));
              if (fresh === null || fresh.snapshot === null) return this.snapshotMissing(io, facts);
              if (fresh.snapshot.profile_version !== current.snapshot?.profile_version) {
                const again = await io.step('recompile', async () => {
                  const resolved = await this.d.wiki.resolveRefs(fresh);
                  return resolved.missing.length > 0 || resolved.refs.some((x) => x.depth !== 'DEEP_VERIFIED')
                    ? ({ kind: 'RECHECK' } as const)
                    : this.compile(fresh, resolved.refs);
                });
                if (again.kind === 'COMPILED' && again.verdict.verdict !== 'INELIGIBLE')
                  return this.eligible(io, fresh, again.blueprintId, again.verdict);
              }
              current = fresh;
              break;
            }
          }
      }
    }
    return this.opsReview(io, facts, 'OPS_PROFILE_DRIFT', 'profile-drift-final', {
      event: 'BLUEPRINT_PROFILE_DRIFT_INELIGIBLE',
      severity: 'P1',
      applicationId: facts.id,
    });
  }

  // ---- terminal helpers ---------------------------------------------------------------------------------------

  private async snapshotMissing(io: DurableIo, facts: ApplicationFacts): Promise<BlueprintOutcome> {
    return this.opsReview(io, facts, 'OPS_SNAPSHOT_MISSING', 'snapshot-missing', {
      event: 'BLUEPRINT_SNAPSHOT_MISSING',
      severity: 'P1',
      applicationId: facts.id,
    });
  }

  /** CAS to OPS_REVIEW_REQ (no model, no money decision) with exactly one P1, then the order-level notice check. */
  private async opsReview(
    io: DurableIo,
    facts: ApplicationFacts,
    outcome: BlueprintOutcome,
    stepKey: string,
    event: Record<string, unknown>,
  ): Promise<BlueprintOutcome> {
    const moved = await io.step(`ops-review-${stepKey}`, () => this.d.store.markOpsReview(facts.id));
    if (!moved) return 'NOT_RESOLVING';
    await io.step(`alert-${stepKey}`, () => {
      this.d.log(event);
      return Promise.resolve();
    });
    await this.settleOrder(io, facts, false);
    return outcome;
  }

  /**
   * Consolidated unlock notice (M1): when the last sibling application of the order has left WF-02, ONE notice for the
   * ready applications and the 3-minute timer is cancelled; once the timer already fired, a late application is told
   * individually. Dedupe keys `notice:blueprint:{order_id}` / `notice:blueprint:{application_id}` make a replay a no-op.
   */
  private async settleOrder(io: DurableIo, facts: ApplicationFacts, ready: boolean): Promise<void> {
    // the step reads and cancels (idempotent); the notice workflow is started from the workflow body, which DBOS requires
    const notice = await io.step('notify-plan', async (): Promise<NoticeRequest | null> => {
      const state = await this.d.store.siblings(facts.orderId);
      if (state.consolidatedTimerFired)
        return ready
          ? { kind: 'CHECKLIST_READY', dedupeKey: `notice:blueprint:${facts.id}`, applicationIds: [facts.id] }
          : null;
      if (state.settled < state.total) return null;
      await this.d.store.cancelConsolidatedNotice(facts.orderId);
      return state.ready.length > 0
        ? {
            kind: 'CHECKLIST_READY',
            dedupeKey: `notice:blueprint:${facts.orderId}`,
            applicationIds: state.ready,
          }
        : null;
    });
    if (notice !== null) await this.d.notices.send(notice);
  }
}
