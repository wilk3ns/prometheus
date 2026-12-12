import type { CallOutcome, ModelFamily, ModelTier } from '@prometheus/contracts';
import { randomUUID } from 'node:crypto';
import { sha256Hex } from '@prometheus/kernel';
import type { ModelAdapterPort } from './adapters/types.js';
import { cassetteMaterialFor, IMAGE_TOKENS_ESTIMATE } from './cassette-material.js';
import type {
  AttemptRecord,
  EmbedCall,
  EmbedResult,
  FailureOutcome,
  GenerateCall,
  ModelResult,
} from './call-types.js';
import { CATALOG, EMBEDDING_DIMENSIONS, costUsd, estimateTokens, type TierSpec } from './catalog.js';
import type { RaceClock } from './clock.js';
import type { EconomicsPort } from './econ/economics.js';
import { HedgedExecutor, type HedgedResult, type HedgeOptions, type LegOptions } from './hedge.js';
import { jsonSchemaOf, parseOutput } from './output.js';
import { assertVariables, loadPrompt, renderTemplate, type LoadedPrompt } from './prompts/registry.js';
import { ROUTES, type RouteSpec } from './routes.js';
import { cryptoNonce, renderUntrustedBlock, type NonceSource } from './untrusted.js';

export type {
  AttemptRecord,
  EmbedCall,
  EmbedResult,
  FailureOutcome,
  GenerateCall,
  ModelResult,
  Served,
} from './call-types.js';
export { cassetteMaterialFor, inputHashOf, IMAGE_TOKENS_ESTIMATE } from './cassette-material.js';

/**
 * Cross-family ModelRouter (ENG-T2 §3). The ONLY way any module talks to a model. Per call:
 *  1. policy: the data class must be allowed by the route; `deep_verify` requires `excludeFamily`;
 *     candidates (primary, then fallback) of the excluded family are rejected (POLICY_DENIED) and NEVER
 *     failed over to (GR-AI-009); APPLICANT_PII only reaches endpoints approved for it;
 *  2. prompt: versioned, hash-locked template; untrusted documents fenced with a fresh 128-bit nonce;
 *  3. budget: worst-case USD reserved atomically under the call key before the adapter is invoked, settled
 *     with the metered cost afterwards; a refused reservation is a BUDGET outcome (no model call);
 *  4. output: JSON-parsed and Zod-validated; one repair retry on schema failure; ERROR / DEADLINE fail over
 *     to the next permitted candidate;
 *  5. every attempt (including denials) writes one `econ.ai_usage_ledger` row.
 * The parsed value is still untrusted: callers run deterministic validators before anything is persisted.
 */

export interface ModelRouterDeps {
  /** Adapter per LOGICAL family (both point at the replay adapter in AI_MODE=replay). */
  readonly adapters: Readonly<Record<ModelFamily, ModelAdapterPort>>;
  readonly economics: EconomicsPort;
  readonly nonce?: NonceSource;
  /** The clock a hedged call races on (default real time; replay tests pass a `VirtualClock`). */
  readonly clock?: RaceClock;
  readonly nowMs?: () => number;
  /** Unique id per PHYSICAL attempt (ledger key suffix; MEDIUM-2). Defaults to a random UUID. */
  readonly attemptId?: () => string;
}

/** Repair retries per candidate after a schema-invalid output (ENG-T2 §3 "repair retry"). */
const MAX_REPAIRS = 1;

export class ModelRouter {
  private readonly nonce: NonceSource;
  private readonly nowMs: () => number;
  private readonly attemptId: () => string;
  private readonly hedged: HedgedExecutor;

  constructor(private readonly deps: ModelRouterDeps) {
    this.nonce = deps.nonce ?? cryptoNonce;
    this.nowMs = deps.nowMs ?? Date.now;
    this.attemptId = deps.attemptId ?? randomUUID;
    this.hedged = new HedgedExecutor({
      adapters: deps.adapters,
      economics: deps.economics,
      nonce: deps.nonce,
      clock: deps.clock,
      nowMs: deps.nowMs,
      attemptId: deps.attemptId,
    });
  }

  /**
   * A hedged route (RTE-counselor.answer): the primary leg, plus the other family's leg after `hedgeAfterMs` or at once on a failure; the
   * first schema-valid answer wins and the other leg is aborted. One call budget covers every leg (see `hedge.ts`).
   */
  callHedged<T>(call: GenerateCall<T>, opts: HedgeOptions): Promise<HedgedResult<T>> {
    return this.hedged.callHedged({ ...call, callKey: opts.budget.callKey }, opts);
  }

  /** One leg of a hedged route on its own: the repair attempt, on the primary model, against the same call budget. */
  callLeg<T>(call: GenerateCall<T>, opts: LegOptions): Promise<HedgedResult<T>> {
    return this.hedged.callLeg({ ...call, callKey: opts.budget.callKey }, opts);
  }

  /**
   * Settles one attempt and surfaces overspend loudly (MEDIUM-1): the ledger keeps the true metered cost, the
   * budget row stays within its CHECK, and any spend beyond the reservation or the cap is reported + logged.
   */
  private async settle(
    callKey: string,
    route: RouteSpec,
    reservedUsd: number,
    meteredUsd: number,
  ): Promise<number> {
    const { overCapUsd } = await this.deps.economics.settle(callKey, reservedUsd, meteredUsd);
    if (overCapUsd > 0 || meteredUsd > reservedUsd) {
      console.warn(
        JSON.stringify({
          event: 'AI_BUDGET_OVERSPEND',
          callKey,
          route: route.id,
          reservedUsd,
          meteredUsd,
          overCapUsd,
        }),
      );
    }
    return overCapUsd;
  }

  private candidates(route: RouteSpec): TierSpec[] {
    return [route.primary, route.fallback]
      .filter((t): t is ModelTier => t !== undefined)
      .map((t) => CATALOG[t]);
  }

  async generate<T>(call: GenerateCall<T>): Promise<ModelResult<T>> {
    const route = ROUTES[call.route];
    const attempts: AttemptRecord[] = [];
    let totalCost = 0;
    let overCapUsd = 0;
    const prompt: LoadedPrompt | undefined =
      route.promptId === undefined ? undefined : loadPrompt(route.promptId);
    const callKey = call.callKey ?? call.idempotencyKey;

    const record = async (
      spec: TierSpec,
      adapter: ModelAdapterPort,
      outcome: CallOutcome,
      detail: string,
      usage: { input: number; output: number; cost: number; latencyMs: number },
    ): Promise<void> => {
      attempts.push({ tier: spec.tier, family: spec.family, outcome, detail, costUsd: usage.cost });
      await this.deps.economics.record({
        // MEDIUM-2: one row per PHYSICAL attempt (a re-executed step is real spend and is never deduplicated)
        idempotencyKey: `${call.idempotencyKey}#${this.attemptId()}`,
        callKey,
        subsystem: route.subsystem,
        route: route.id,
        provider: adapter.provider,
        family: adapter.ledgerFamily,
        modelOrSku: adapter.ledgerFamily === 'replay' ? `replay:${spec.model}` : spec.model,
        promptId: prompt?.id ?? 'none',
        promptVersion: prompt?.version ?? '0',
        promptHash: prompt?.sha256 ?? sha256Hex('none'),
        inputTokens: usage.input,
        outputTokens: usage.output,
        estimatedCostUsd: usage.cost,
        latencyMs: usage.latencyMs,
        outcome,
      });
    };
    const fail = (outcome: FailureOutcome, detail: string): ModelResult<T> => ({
      ok: false,
      outcome,
      detail,
      costUsd: totalCost,
      overCapUsd,
      attempts,
    });
    const zero = { input: 0, output: 0, cost: 0, latencyMs: 0 };
    // MEDIUM-2: route-level refusals are ledgered too (against the route's primary candidate)
    const primary = CATALOG[route.primary];
    const deny = async (detail: string): Promise<ModelResult<T>> => {
      await record(primary, this.deps.adapters[primary.family], 'POLICY_DENIED', detail, zero);
      return fail('POLICY_DENIED', detail);
    };

    if (prompt === undefined) return deny(`${route.id} is not a generation route`);
    if (route.hedge !== undefined) return deny(`${route.id} is hedged: use callHedged`);
    if (!route.allowedDataClasses.includes(call.dataClass)) {
      return deny(`${call.dataClass} is not allowed on ${route.id}`);
    }
    if (route.requiresExcludeFamily && call.excludeFamily === undefined) {
      return deny(`${route.id} requires excludeFamily (GR-AI-009)`);
    }
    assertVariables(prompt, call.vars);

    let lastFailure: { outcome: FailureOutcome; detail: string } = {
      outcome: 'POLICY_DENIED',
      detail: 'no permitted candidate',
    };
    for (const spec of this.candidates(route)) {
      const adapter = this.deps.adapters[spec.family];
      if (call.excludeFamily === spec.family) {
        await record(spec, adapter, 'POLICY_DENIED', `family ${spec.family} excluded (GR-AI-009)`, zero);
        continue;
      }
      if (call.dataClass === 'APPLICANT_PII' && !adapter.piiApproved) {
        await record(
          spec,
          adapter,
          'POLICY_DENIED',
          `${adapter.provider} not approved for APPLICANT_PII`,
          zero,
        );
        continue;
      }

      let repair: string | null = null;
      for (let repairs = 0; ; repairs += 1) {
        const nonce = this.nonce();
        const untrusted = renderUntrustedBlock(call.untrusted ?? [], nonce);
        const system = renderTemplate(prompt.system, call.vars, { nonce, untrusted });
        const baseUser = renderTemplate(prompt.userTemplate, call.vars, { nonce, untrusted });
        const user =
          repair === null
            ? baseUser
            : `${baseUser}\n\nYOUR PREVIOUS OUTPUT FAILED SCHEMA VALIDATION: ${repair}\nReturn corrected JSON only.`;
        // the structured-output JSON Schema is sent with the request and billed as input (MEDIUM-1)
        const schemaText = JSON.stringify(jsonSchemaOf(call.schema));
        const reservation = costUsd(
          spec,
          estimateTokens(system + user + schemaText) + (call.images?.length ?? 0) * IMAGE_TOKENS_ESTIMATE,
          route.maxOutputTokens,
        );
        if (!(await this.deps.economics.reserve(callKey, route.id, route.costCapUsd, reservation))) {
          await record(
            spec,
            adapter,
            'BUDGET',
            `reservation ${reservation} USD exceeds cap on ${callKey}`,
            zero,
          );
          return fail('BUDGET', `call budget exhausted for ${callKey}`);
        }
        const started = this.nowMs();
        const response = await adapter.generate({
          model: spec.model,
          system,
          user,
          ...(call.images === undefined || call.images.length === 0 ? {} : { images: call.images }),
          jsonSchema: jsonSchemaOf(call.schema),
          schemaName: call.schemaName,
          maxOutputTokens: route.maxOutputTokens,
          signal: AbortSignal.timeout(route.timeoutMs),
          cassette: cassetteMaterialFor(call, spec.tier, repair),
        });
        const latencyMs = this.nowMs() - started;
        const metered =
          response.kind === 'OK' ? costUsd(spec, response.inputTokens, response.outputTokens) : 0;
        overCapUsd += await this.settle(callKey, route, reservation, metered);
        totalCost += metered;
        const usage = {
          input: response.kind === 'OK' ? response.inputTokens : 0,
          output: response.kind === 'OK' ? response.outputTokens : 0,
          cost: metered,
          latencyMs,
        };

        if (response.kind === 'REFUSED') {
          await record(spec, adapter, 'ABSTAIN', response.detail, usage);
          return fail('ABSTAIN', response.detail);
        }
        if (response.kind === 'TIMEOUT' || response.kind === 'ERROR') {
          const outcome = response.kind === 'TIMEOUT' ? 'DEADLINE' : 'ERROR';
          await record(spec, adapter, outcome, response.detail, usage);
          lastFailure = { outcome, detail: response.detail };
          break; // fail over to the next permitted candidate
        }
        const parsed = parseOutput(call.schema, response.text);
        if (parsed.ok) {
          await record(spec, adapter, 'OK', '', usage);
          return {
            ok: true,
            value: parsed.value,
            served: { family: spec.family, tier: spec.tier, model: spec.model, provider: adapter.provider },
            costUsd: totalCost,
            overCapUsd,
            attempts,
          };
        }
        await record(spec, adapter, 'SCHEMA_INVALID', parsed.error, usage);
        if (repairs >= MAX_REPAIRS) return fail('SCHEMA_INVALID', parsed.error);
        repair = parsed.error;
      }
    }
    return fail(lastFailure.outcome, lastFailure.detail);
  }

  async embed(call: EmbedCall): Promise<EmbedResult> {
    const route = ROUTES['RTE-matching.embed'];
    const spec = CATALOG[route.primary];
    const adapter = this.deps.adapters[spec.family];
    const promptHash = sha256Hex(`embed:${spec.model}:${EMBEDDING_DIMENSIONS}`);
    const base = {
      idempotencyKey: `${call.idempotencyKey}#${this.attemptId()}`,
      callKey: call.idempotencyKey,
      subsystem: route.subsystem,
      route: route.id,
      provider: adapter.provider,
      family: adapter.ledgerFamily,
      modelOrSku: adapter.ledgerFamily === 'replay' ? `replay:${spec.model}` : spec.model,
      promptId: 'embed.raw',
      promptVersion: '1',
      promptHash,
    } as const;
    const denial = !route.allowedDataClasses.includes(call.dataClass)
      ? `${call.dataClass} not allowed on ${route.id}`
      : call.dataClass === 'APPLICANT_PII' && !adapter.piiApproved
        ? `${adapter.provider} not approved for APPLICANT_PII`
        : undefined;
    if (denial !== undefined) {
      await this.deps.economics.record({
        ...base,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0,
        latencyMs: 0,
        outcome: 'POLICY_DENIED',
      });
      return { ok: false, outcome: 'POLICY_DENIED', detail: denial };
    }
    const reservation = costUsd(spec, estimateTokens(call.text), 0);
    if (!(await this.deps.economics.reserve(call.idempotencyKey, route.id, route.costCapUsd, reservation))) {
      await this.deps.economics.record({
        ...base,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0,
        latencyMs: 0,
        outcome: 'BUDGET',
      });
      return { ok: false, outcome: 'BUDGET', detail: 'embedding budget exhausted' };
    }
    const started = this.nowMs();
    const response = await adapter.embed({
      model: spec.model,
      input: call.text,
      dimensions: EMBEDDING_DIMENSIONS,
      signal: AbortSignal.timeout(route.timeoutMs),
      cassette: {
        route: route.id,
        promptHash,
        tier: spec.tier,
        excludeFamily: null,
        inputHash: sha256Hex(call.text),
      },
    });
    const metered = response.kind === 'OK' ? costUsd(spec, response.inputTokens, 0) : 0;
    await this.settle(call.idempotencyKey, route, reservation, metered);
    const usage = {
      ...base,
      inputTokens: response.kind === 'OK' ? response.inputTokens : 0,
      outputTokens: 0,
      estimatedCostUsd: metered,
      latencyMs: this.nowMs() - started,
    };
    if (response.kind === 'OK' && response.embedding.length === EMBEDDING_DIMENSIONS) {
      await this.deps.economics.record({ ...usage, outcome: 'OK' });
      return {
        ok: true,
        embedding: response.embedding,
        served: { family: spec.family, tier: spec.tier, model: spec.model, provider: adapter.provider },
        costUsd: metered,
      };
    }
    const outcome: FailureOutcome =
      response.kind === 'TIMEOUT' ? 'DEADLINE' : response.kind === 'OK' ? 'SCHEMA_INVALID' : 'ERROR';
    await this.deps.economics.record({ ...usage, outcome });
    return {
      ok: false,
      outcome,
      detail: response.kind === 'OK' ? `embedding has ${response.embedding.length} dims` : response.detail,
    };
  }
}
