import { randomUUID } from 'node:crypto';
import type { CallOutcome, ModelFamily, ModelTier } from '@prometheus/contracts';
import type { ModelAdapterPort } from './adapters/types.js';
import { CATALOG, estimateTokensUtf8, priceUsd, type TierSpec } from './catalog.js';
import { realClock, type RaceClock } from './clock.js';
import type { EconomicsPort, LegPrice } from './econ/economics.js';
import { jsonSchemaOf, parseOutput } from './output.js';
import { assertVariables, loadPrompt, renderTemplate } from './prompts/registry.js';
import { CONSUMER_GEMINI_PROVIDER, ROUTES } from './routes.js';
import { cassetteMaterialFor } from './cassette-material.js';
import type { AttemptRecord, FailureOutcome, GenerateCall, Served } from './call-types.js';
import { cryptoNonce, renderUntrustedBlock, type NonceSource } from './untrusted.js';

/**
 * Hedged generation (TC-19 F-12.7): `callHedged` races a primary leg against a hedge leg of the OTHER model family, and `callLeg` runs one
 * repair attempt on a single leg. Both spend ONE call budget (`econ.call_budget`, $0.003 on RTE-counselor.answer):
 *  - every leg reserves its pessimistic worst case (the input ceiling at the rate-card price + max output) BEFORE it is launched; a leg
 *    that cannot reserve does not run (BUDGET). Priority is primary > hedge > repair, so a tight budget drops the repair first;
 *  - the hedge launches `hedgeAfterMs` after the primary, or at once when the primary fails; the first schema-valid response wins and the
 *    loser is aborted. Every launched leg writes one ledger row; the aborted one is `HEDGE_CANCELLED` booked as a RESERVATION with the
 *    estimated input cost (the vendor may have billed the input it processed);
 *  - a leg only reaches an endpoint approved for applicant data (an EU-approved host; the consumer Gemini API is refused outright).
 */

export type { LegPrice };

export interface HedgeLeg {
  readonly tier: ModelTier;
  /** From `econ.rate_card` (the EU SKU), never from the catalog list price. */
  readonly price: LegPrice;
  /** The pessimistic input ceiling this leg reserves for, and the most it may be sent. */
  readonly maxInputTokens: number;
}

export interface CallBudget {
  readonly callKey: string;
  readonly capUsd: number;
}

export interface HedgeOptions {
  readonly primary: HedgeLeg;
  readonly hedge: HedgeLeg;
  readonly hedgeAfterMs: number;
  readonly budget: CallBudget;
  readonly signal?: AbortSignal;
}

export interface LegOptions {
  readonly leg: HedgeLeg;
  readonly budget: CallBudget;
  /** Closed codes of what failed, appended to the prompt of a repair attempt. */
  readonly repairNote?: string;
  readonly signal?: AbortSignal;
}

export type LegRole = 'PRIMARY' | 'HEDGE' | 'REPAIR';

export type HedgedResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly served: Served;
      readonly role: LegRole;
      readonly hedgeLaunched: boolean;
      readonly costUsd: number;
      readonly attempts: readonly AttemptRecord[];
    }
  | {
      readonly ok: false;
      readonly outcome: FailureOutcome;
      readonly detail: string;
      readonly hedgeLaunched: boolean;
      readonly costUsd: number;
      readonly attempts: readonly AttemptRecord[];
    };

export interface HedgeDeps {
  readonly adapters: Readonly<Record<ModelFamily, ModelAdapterPort>>;
  readonly economics: EconomicsPort;
  readonly nonce: NonceSource | undefined;
  readonly clock: RaceClock | undefined;
  readonly nowMs: (() => number) | undefined;
  readonly attemptId: (() => string) | undefined;
}

type LegResult<T> =
  | { readonly kind: 'VALID'; readonly value: T; readonly spec: TierSpec; readonly adapter: ModelAdapterPort }
  | { readonly kind: 'FAILED'; readonly outcome: FailureOutcome; readonly detail: string }
  | { readonly kind: 'CANCELLED' };

interface Running<T> {
  readonly role: LegRole;
  readonly controller: AbortController;
  readonly done: Promise<LegResult<T>>;
}

export class HedgedExecutor {
  private readonly nonce: NonceSource;
  private readonly clock: RaceClock;
  private readonly nowMs: () => number;
  private readonly attemptId: () => string;

  constructor(private readonly deps: HedgeDeps) {
    this.nonce = deps.nonce ?? cryptoNonce;
    this.clock = deps.clock ?? realClock;
    this.nowMs = deps.nowMs ?? Date.now;
    this.attemptId = deps.attemptId ?? randomUUID;
  }

  async callHedged<T>(call: GenerateCall<T>, opts: HedgeOptions): Promise<HedgedResult<T>> {
    const route = ROUTES[call.route];
    const attempts: AttemptRecord[] = [];
    const spend = { usd: 0 };
    const denial = this.routeDenial(call, opts.primary, opts.hedge);
    if (denial !== undefined) return this.denied(call, route.primary, denial, attempts, false);

    const primary = this.start(
      call,
      opts.primary,
      'PRIMARY',
      opts.budget,
      undefined,
      attempts,
      spend,
      opts.signal,
    );
    const timerStop = new AbortController();
    const first = await Promise.race([
      primary.done.then((result) => ({ from: 'PRIMARY' as const, result })),
      this.clock.sleep(opts.hedgeAfterMs, timerStop.signal).then(() => ({ from: 'TIMER' as const })),
    ]);
    timerStop.abort();
    if (first.from === 'PRIMARY' && first.result.kind === 'VALID')
      return this.won(first.result, 'PRIMARY', false, attempts, spend);

    // the primary is still running past the hedge deadline, or it has already failed: launch the hedge now
    const hedge = this.start(call, opts.hedge, 'HEDGE', opts.budget, undefined, attempts, spend, opts.signal);
    const settled = new Map<LegRole, LegResult<T>>();
    if (first.from === 'PRIMARY') settled.set('PRIMARY', first.result);
    const racing = [primary, hedge];
    for (;;) {
      for (const running of racing) {
        const result = settled.get(running.role);
        if (result?.kind !== 'VALID') continue;
        const loser = racing.find((r) => r.role !== running.role);
        if (loser !== undefined && !settled.has(loser.role)) {
          loser.controller.abort();
          settled.set(loser.role, await loser.done);
        }
        return this.won(result, running.role, true, attempts, spend);
      }
      const pending = racing.filter((r) => !settled.has(r.role));
      if (pending.length === 0) return this.lost(settled, true, attempts, spend);
      const next = await Promise.race(
        pending.map((r) => r.done.then((result) => ({ role: r.role, result }))),
      );
      settled.set(next.role, next.result);
    }
  }

  /** One leg alone (the repair attempt runs on the primary model). */
  async callLeg<T>(call: GenerateCall<T>, opts: LegOptions): Promise<HedgedResult<T>> {
    const route = ROUTES[call.route];
    const attempts: AttemptRecord[] = [];
    const spend = { usd: 0 };
    const denial = this.routeDenial(call, opts.leg, undefined);
    if (denial !== undefined) return this.denied(call, route.primary, denial, attempts, false);
    const running = this.start(
      call,
      opts.leg,
      'REPAIR',
      opts.budget,
      opts.repairNote,
      attempts,
      spend,
      opts.signal,
    );
    const result = await running.done;
    return result.kind === 'VALID'
      ? this.won(result, 'REPAIR', false, attempts, spend)
      : this.lost(new Map([['REPAIR', result]]), false, attempts, spend);
  }

  private routeDenial(
    call: GenerateCall<unknown>,
    primary: HedgeLeg,
    hedge: HedgeLeg | undefined,
  ): string | undefined {
    const route = ROUTES[call.route];
    if (route.hedge === undefined) return `${route.id} is not a hedged route`;
    if (!route.allowedDataClasses.includes(call.dataClass))
      return `${call.dataClass} is not allowed on ${route.id}`;
    if (primary.tier !== route.primary || (hedge !== undefined && hedge.tier !== route.hedge))
      return `legs must be the route's own tiers (${route.primary} / ${route.hedge})`;
    return undefined;
  }

  private async denied<T>(
    call: GenerateCall<T>,
    tier: ModelTier,
    detail: string,
    attempts: AttemptRecord[],
    hedgeLaunched: boolean,
  ): Promise<HedgedResult<T>> {
    const spec = CATALOG[tier];
    await this.record(
      call,
      spec,
      this.deps.adapters[spec.family],
      'POLICY_DENIED',
      detail,
      ZERO,
      'MEASURED',
      attempts,
    );
    return { ok: false, outcome: 'POLICY_DENIED', detail, hedgeLaunched, costUsd: 0, attempts };
  }

  private won<T>(
    result: Extract<LegResult<T>, { kind: 'VALID' }>,
    role: LegRole,
    hedgeLaunched: boolean,
    attempts: AttemptRecord[],
    spend: { usd: number },
  ): HedgedResult<T> {
    return {
      ok: true,
      value: result.value,
      served: {
        family: result.spec.family,
        tier: result.spec.tier,
        model: result.spec.model,
        provider: result.adapter.provider,
      },
      role,
      hedgeLaunched,
      costUsd: spend.usd,
      attempts,
    };
  }

  private lost<T>(
    settled: ReadonlyMap<LegRole, LegResult<T>>,
    hedgeLaunched: boolean,
    attempts: AttemptRecord[],
    spend: { usd: number },
  ): HedgedResult<T> {
    const failures = [...settled.values()].filter(
      (r): r is Extract<LegResult<T>, { kind: 'FAILED' }> => r.kind === 'FAILED',
    );
    // a budget refusal outranks the rest: the caller must not retry what the budget refused
    const worst = failures.find((f) => f.outcome === 'BUDGET') ?? failures[failures.length - 1];
    return {
      ok: false,
      outcome: worst?.outcome ?? 'ERROR',
      detail: worst?.detail ?? 'no leg produced an answer',
      hedgeLaunched,
      costUsd: spend.usd,
      attempts,
    };
  }

  private start<T>(
    call: GenerateCall<T>,
    leg: HedgeLeg,
    role: LegRole,
    budget: CallBudget,
    repairNote: string | undefined,
    attempts: AttemptRecord[],
    spend: { usd: number },
    parent: AbortSignal | undefined,
  ): Running<T> {
    const controller = new AbortController();
    const stopListening = new AbortController();
    parent?.addEventListener('abort', () => controller.abort(), { once: true, signal: stopListening.signal });
    if (parent?.aborted === true) controller.abort();
    return {
      role,
      controller,
      // an infrastructure failure inside a leg (the budget store, the ledger) is a typed ERROR of that leg, never an unhandled rejection of the race
      done: this.runLeg(call, leg, budget, repairNote, controller, attempts, spend)
        .catch((error: unknown): LegResult<T> => ({
          kind: 'FAILED',
          outcome: 'ERROR',
          detail: `leg failed: ${error instanceof Error ? error.name + ' ' + error.message : 'unknown'}`,
        }))
        .finally(() => {
          // the leg is over: the parent signal no longer holds a reference to it
          stopListening.abort();
        }),
    };
  }

  private async runLeg<T>(
    call: GenerateCall<T>,
    leg: HedgeLeg,
    budget: CallBudget,
    repairNote: string | undefined,
    controller: AbortController,
    attempts: AttemptRecord[],
    spend: { usd: number },
  ): Promise<LegResult<T>> {
    const route = ROUTES[call.route];
    const spec = CATALOG[leg.tier];
    const adapter = this.deps.adapters[spec.family];

    if (
      call.dataClass === 'APPLICANT_PII' &&
      (!adapter.piiApproved || adapter.provider === CONSUMER_GEMINI_PROVIDER)
    ) {
      const detail = `${adapter.provider} is not an approved endpoint for APPLICANT_PII`;
      await this.record(call, spec, adapter, 'POLICY_DENIED', detail, ZERO, 'MEASURED', attempts);
      return { kind: 'FAILED', outcome: 'POLICY_DENIED', detail };
    }

    const nonce = this.nonce();
    const { system, user, jsonSchema, inputTokens } = renderCall(call, nonce, repairNote);
    if (inputTokens > leg.maxInputTokens) {
      const detail = `input ${inputTokens} tokens exceeds the leg ceiling ${leg.maxInputTokens}`;
      await this.record(call, spec, adapter, 'POLICY_DENIED', detail, ZERO, 'MEASURED', attempts);
      return { kind: 'FAILED', outcome: 'POLICY_DENIED', detail };
    }

    const reservation = priceUsd(leg.price, leg.maxInputTokens, route.maxOutputTokens);
    if (!(await this.deps.economics.reserve(budget.callKey, route.id, budget.capUsd, reservation))) {
      const detail = `reservation ${reservation} USD does not fit the call budget ${budget.callKey}`;
      await this.record(call, spec, adapter, 'BUDGET', detail, ZERO, 'MEASURED', attempts);
      return { kind: 'FAILED', outcome: 'BUDGET', detail };
    }

    if (controller.signal.aborted) {
      // aborted while reserving (the race was decided, or the caller gave up): nothing is sent, nothing is spent
      await this.deps.economics.settle(budget.callKey, reservation, 0);
      await this.record(
        call,
        spec,
        adapter,
        'HEDGE_CANCELLED',
        'aborted before the call',
        ZERO,
        'MEASURED',
        attempts,
      );
      return { kind: 'CANCELLED' };
    }

    const started = this.nowMs();
    const response = await adapter.generate({
      model: spec.model,
      system,
      user,
      jsonSchema,
      schemaName: call.schemaName,
      maxOutputTokens: route.maxOutputTokens,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(route.timeoutMs)]),
      cassette: cassetteMaterialFor(call, leg.tier, repairNote ?? null),
    });
    const latencyMs = this.nowMs() - started;

    if (controller.signal.aborted) {
      // the loser: its output (if any) is discarded, and the input it processed is booked as a conservative estimate
      const estimate = priceUsd(leg.price, inputTokens, 0);
      await this.deps.economics.settle(budget.callKey, reservation, estimate);
      spend.usd += estimate;
      await this.record(
        call,
        spec,
        adapter,
        'HEDGE_CANCELLED',
        'lost the race',
        { input: inputTokens, output: 0, cost: estimate, latencyMs },
        'RESERVATION',
        attempts,
      );
      return { kind: 'CANCELLED' };
    }

    const ok = response.kind === 'OK';
    const metered = ok ? priceUsd(leg.price, response.inputTokens, response.outputTokens) : 0;
    await this.deps.economics.settle(budget.callKey, reservation, metered);
    spend.usd += metered;
    const usage = {
      input: ok ? response.inputTokens : 0,
      output: ok ? response.outputTokens : 0,
      cost: metered,
      latencyMs,
    };
    if (response.kind === 'REFUSED') {
      await this.record(call, spec, adapter, 'ABSTAIN', response.detail, usage, 'MEASURED', attempts);
      return { kind: 'FAILED', outcome: 'ABSTAIN', detail: response.detail };
    }
    if (response.kind === 'TIMEOUT' || response.kind === 'ERROR') {
      const outcome = response.kind === 'TIMEOUT' ? 'DEADLINE' : 'ERROR';
      await this.record(call, spec, adapter, outcome, response.detail, usage, 'MEASURED', attempts);
      return { kind: 'FAILED', outcome, detail: response.detail };
    }
    const parsed = parseOutput(call.schema, response.text);
    if (!parsed.ok) {
      await this.record(call, spec, adapter, 'SCHEMA_INVALID', parsed.error, usage, 'MEASURED', attempts);
      return { kind: 'FAILED', outcome: 'SCHEMA_INVALID', detail: parsed.error };
    }
    await this.record(call, spec, adapter, 'OK', '', usage, 'MEASURED', attempts);
    return { kind: 'VALID', value: parsed.value, spec, adapter };
  }

  private async record(
    call: GenerateCall<unknown>,
    spec: TierSpec,
    adapter: ModelAdapterPort,
    outcome: CallOutcome,
    detail: string,
    usage: { input: number; output: number; cost: number; latencyMs: number },
    costBasis: 'MEASURED' | 'RESERVATION',
    attempts: AttemptRecord[],
  ): Promise<void> {
    const route = ROUTES[call.route];
    const prompt = loadPrompt(route.promptId ?? '');
    attempts.push({ tier: spec.tier, family: spec.family, outcome, detail, costUsd: usage.cost });
    await this.deps.economics.record({
      idempotencyKey: `${call.idempotencyKey}#${this.attemptId()}`,
      callKey: call.callKey ?? call.idempotencyKey,
      subsystem: route.subsystem,
      route: route.id,
      provider: adapter.provider,
      family: adapter.ledgerFamily,
      modelOrSku: adapter.ledgerFamily === 'replay' ? `replay:${spec.model}` : spec.model,
      promptId: prompt.id,
      promptVersion: prompt.version,
      promptHash: prompt.sha256,
      inputTokens: usage.input,
      outputTokens: usage.output,
      estimatedCostUsd: usage.cost,
      latencyMs: usage.latencyMs,
      outcome,
      costBasis,
    });
  }
}

/** The prompt a leg would send for `call` with this nonce, and its pessimistic input size (`ceil(utf8Bytes / 3)`, schema included). */
function renderCall<T>(call: GenerateCall<T>, nonce: string, repairNote: string | undefined) {
  const route = ROUTES[call.route];
  const prompt = loadPrompt(route.promptId ?? '');
  assertVariables(prompt, call.vars);
  const untrusted = renderUntrustedBlock(call.untrusted ?? [], nonce);
  const system = renderTemplate(prompt.system, call.vars, { nonce, untrusted });
  const baseUser = renderTemplate(prompt.userTemplate, call.vars, { nonce, untrusted });
  const user =
    repairNote === undefined
      ? baseUser
      : `${baseUser}

YOUR PREVIOUS ANSWER WAS REFUSED BY THE SAFETY CHECKS (${repairNote}). Answer again, without that content. Return corrected JSON only.`;
  const jsonSchema = jsonSchemaOf(call.schema);
  return {
    system,
    user,
    jsonSchema,
    inputTokens: estimateTokensUtf8(system + user + JSON.stringify(jsonSchema)),
  };
}

const SIZING_NONCE = '0'.repeat(32);

/** What a leg of `call` would be sent, in tokens: the figure a caller trims its input against (a repair adds its closed-code note on top). */
export function estimateCallInputTokens<T>(call: GenerateCall<T>): number {
  return renderCall(call, SIZING_NONCE, undefined).inputTokens;
}

const ZERO = { input: 0, output: 0, cost: 0, latencyMs: 0 } as const;
