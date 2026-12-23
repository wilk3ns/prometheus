import type { RateLimitPort } from '@prometheus/infra-ports';
import type { IncidentOncePort, IncidentSinkPort } from '../../ops/index.js';
import { incidentKey } from '../../ops/index.js';
import {
  overspentCalls,
  spendPaging,
  voiceCallBreaches,
  type SpendSignal,
} from '../domain/ai-spend-signals.js';
import {
  BREAKER_IDS,
  evaluateCb01,
  evaluateCb02,
  evaluateCb03,
  evaluateCb04,
  evaluateCb05,
  evaluateCb06,
  isEscalation,
  paidFlagReaudits,
  ticketPriority,
  type BreakerEvaluation,
  type BreakerId,
  type BreakerState,
  type Cb04Evaluation,
} from '../domain/breakers.js';
import type {
  AiSpendInputsPort,
  BreakerInputsPort,
  BreakerStatePort,
  Cb04QuarantinePort,
  ExperimentGuardPort,
  PaidFlagReauditPort,
} from './ports.js';

/** WF-15 runs every five minutes (ENG-T6 section 6 M2/M6). */
export const WF15_PERIOD_MS = 5 * 60_000;
const COOLDOWN_KEY = 'wf15:breakers';

export interface Wf15Deps {
  readonly inputs: BreakerInputsPort;
  readonly breakers: BreakerStatePort;
  readonly quarantine: Cb04QuarantinePort;
  /** CB-04's paid-flag branch: the re-audit request of a spec that 3 paid households called wrong. */
  readonly reaudit: PaidFlagReauditPort;
  readonly incidents: IncidentSinkPort;
  /** The once-ever page of the spend signals (`ops.raise_ticket_once`). */
  readonly onceIncidents: IncidentOncePort;
  /** The measured per-call spend that `AI_BUDGET_OVERSPEND` and `VOICE_CALL_BUDGET_BREACH` judge. */
  readonly aiSpend: AiSpendInputsPort;
  /** The halts of the RUNNING experiments, decided after the breakers of the same pass. */
  readonly experiments: ExperimentGuardPort;
  /** The cluster-wide claim of one pass (`SET NX PX`): N replicas evaluate once per period. */
  readonly rateLimit: RateLimitPort;
  /** UAH per EUR for the CB-05 UA line; `null` when none is configured (the line then reports itself unmeasurable). */
  readonly uahPerEur: number | null;
  /** Names the UTC day of a flood summary's key (M-7). */
  readonly now: () => Date;
  readonly log: (event: Record<string, unknown>) => void;
}

export interface Wf15Report {
  readonly ran: boolean;
  readonly states: Readonly<Partial<Record<BreakerId, BreakerState>>>;
  readonly failed: readonly BreakerId[];
  /** How many calls breached each per-call spend signal in this pass's window (not how many pages: M-7 caps those). */
  readonly aiSpend: { readonly overspend: number; readonly voiceBreach: number } | 'FAILED';
  /** How many RUNNING experiments this pass halted. */
  readonly experimentsHalted: number | 'FAILED';
}

/**
 * WF-15 (ENG-T6 section 6 M2/M6): evaluates the six breakers, pages the spec's priority when a state gets WORSE, files the CB-04 quarantines and hands every
 * evaluation to the database definer. The model is not involved anywhere: a breaker is arithmetic over measured rows, and RED is cleared only by a founder's step-up.
 *
 * Order per breaker: page, file, then record. Each step is idempotent (ticket dedupe key, inbox dedupe key, the definer's own rules), so a crash between two of them
 * is repaired by the next pass. One breaker's failure never stops the others (`WF15_BREAKER_FAILED`, P1) and gives the claim back so the next sweep retries.
 */
export class Wf15 {
  constructor(private readonly d: Wf15Deps) {}

  async run(): Promise<Wf15Report> {
    if (!(await this.d.rateLimit.startCooldown(COOLDOWN_KEY, WF15_PERIOD_MS)))
      return {
        ran: false,
        states: {},
        failed: [],
        aiSpend: { overspend: 0, voiceBreach: 0 },
        experimentsHalted: 0,
      };
    const before = await this.d.breakers.current();
    const states: Partial<Record<BreakerId, BreakerState>> = {};
    const failed: BreakerId[] = [];
    for (const id of BREAKER_IDS) {
      try {
        states[id] = await this.pass(id, before.get(id) ?? 'GREEN');
      } catch (error) {
        failed.push(id);
        this.d.log({
          event: 'WF15_BREAKER_FAILED',
          severity: 'P1',
          breaker: id,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    const aiSpend = await this.watchAiSpend();
    // a breaker that failed in this pass counts with its last recorded state: a RED is never forgotten because a read failed
    const experimentsHalted = await this.guardExperiments(
      BREAKER_IDS.filter((id) => (states[id] ?? before.get(id)) === 'RED'),
    );
    if (failed.length > 0 || aiSpend === 'FAILED' || experimentsHalted === 'FAILED')
      await this.d.rateLimit.endCooldown(COOLDOWN_KEY);
    return { ran: true, states, failed, aiSpend, experimentsHalted };
  }

  /** The experiment guard (T8 P13). A failing experiment is logged by the guard itself; any failure gives the claim back, exactly like a failing breaker. */
  private async guardExperiments(red: readonly BreakerId[]): Promise<Wf15Report['experimentsHalted']> {
    try {
      const { halted, failed } = await this.d.experiments.run(red);
      return failed > 0 ? 'FAILED' : halted;
    } catch (error) {
      this.d.log({
        event: 'WF15_EXPERIMENT_GUARD_FAILED',
        severity: 'P1',
        error: error instanceof Error ? error.name : 'unknown',
      });
      return 'FAILED';
    }
  }

  /**
   * The two per-call spend signals (T8 P8a): `AI_BUDGET_OVERSPEND` and `VOICE_CALL_BUDGET_BREACH`. They are facts over the ledger, not breaker states: no flag trips and no state is recorded, a human
   * reads the page. The pages are capped (M-7, `spendPaging`) and the counts are logged every pass. One failing read gives the claim back, exactly like a failing breaker.
   */
  private async watchAiSpend(): Promise<Wf15Report['aiSpend']> {
    try {
      const overspent = overspentCalls(await this.d.aiSpend.budgetedCalls());
      const breached = voiceCallBreaches(await this.d.aiSpend.voiceCalls());
      this.d.log({
        event: 'WF15_AI_SPEND_BREACHES',
        overspend: overspent.length,
        voiceBreach: breached.length,
      });
      await this.pageSpend('AI_BUDGET_OVERSPEND', 'ai-overspend', overspent);
      await this.pageSpend('VOICE_CALL_BUDGET_BREACH', 'voice-call-breach', breached);
      return { overspend: overspent.length, voiceBreach: breached.length };
    } catch (error) {
      this.d.log({
        event: 'WF15_AI_SPEND_WATCH_FAILED',
        severity: 'P1',
        error: error instanceof Error ? error.name : 'unknown',
      });
      return 'FAILED';
    }
  }

  private async pageSpend(
    category: 'AI_BUDGET_OVERSPEND' | 'VOICE_CALL_BUDGET_BREACH',
    kind: 'ai-overspend' | 'voice-call-breach',
    signals: readonly SpendSignal[],
  ): Promise<void> {
    const paging = spendPaging(signals);
    if (paging.kind === 'per-call') {
      for (const s of paging.signals)
        await this.d.onceIncidents.raiseOnce({
          priority: 'P1',
          category,
          dedupeKey: incidentKey(kind, s.callKey),
          summary: { callKey: s.callKey, bookedUsd: s.bookedUsd, limitUsd: s.limitUsd },
        });
      return;
    }
    const { calls, excessUsd, worstCallKeys, step } = paging.flood;
    await this.d.onceIncidents.raiseOnce({
      priority: 'P1',
      category,
      dedupeKey: incidentKey(`${kind}-flood`, this.d.now().toISOString().slice(0, 10), `over-${step}`),
      summary: { calls, excessUsd, worstCallKeys },
    });
  }

  private async evaluate(id: BreakerId): Promise<BreakerEvaluation | Cb04Evaluation> {
    switch (id) {
      case 'CB-01':
        return evaluateCb01(await this.d.inputs.cb01());
      case 'CB-02':
        return evaluateCb02(await this.d.inputs.cb02());
      case 'CB-03':
        return evaluateCb03(await this.d.inputs.cb03());
      case 'CB-04':
        return evaluateCb04(await this.d.inputs.cb04());
      case 'CB-05':
        return evaluateCb05({ ...(await this.d.inputs.cb05()), uahPerEur: this.d.uahPerEur });
      case 'CB-06':
        return evaluateCb06(await this.d.inputs.cb06());
    }
  }

  private async pass(id: BreakerId, previous: BreakerState): Promise<BreakerState> {
    const evaluation = await this.evaluate(id);
    const priority = ticketPriority(id, evaluation.state);
    if (priority !== null && evaluation.state !== 'GREEN' && isEscalation(previous, evaluation.state))
      await this.d.incidents.raise({
        priority,
        category: 'BREAKER_TRIPPED',
        dedupeKey: incidentKey('breaker', id, evaluation.state),
        summary: {
          breakerId: id,
          state: evaluation.state,
          failingBins: asStrings(evaluation.metrics['failing_bins']),
          markets: asStrings(evaluation.metrics['markets_without_vat_tin']),
        },
      });
    if ('redSpecs' in evaluation) for (const spec of evaluation.redSpecs) await this.d.quarantine.file(spec);
    // CB-04's paid-flag branch is a SEPARATE signal: it asks for a re-audit and a human, and never feeds the state recorded below (docs/11 R3: never RED alone)
    if (id === 'CB-04')
      for (const flagged of paidFlagReaudits(await this.d.inputs.cb04PaidFlags()))
        await this.d.reaudit.request(flagged);
    return this.d.breakers.record(evaluation);
  }
}

const asStrings = (value: BreakerEvaluation['metrics'][string] | undefined): readonly string[] =>
  Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
