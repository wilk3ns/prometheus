import { CounselorAnswer } from '@prometheus/contracts';
import {
  estimateCallInputTokens,
  loadPrompt,
  type GenerateCall,
  type HedgeLeg,
  type HedgedResult,
  type LegPrice,
  type ModelRouter,
} from '@prometheus/ai';
import type { CounselorModelPort, ModelOutcome } from '../app/ports.js';
import { untrustedDocuments, type TurnInput } from '../domain/turn-input.js';

/** The route's own limits (TC-19 F-12): one call budget of $0.003, the first leg and the hedge at <= 3,200 input tokens, a repair at <= 3,700. */
export const COUNSELOR_CALL_CAP_USD = 0.003;
export const HEDGE_AFTER_MS = 1_500;
export const LEG_INPUT_CEILING = 3_200;
export const REPAIR_INPUT_CEILING = 3_700;

export interface CounselorPrices {
  /** `vertex-ai-eu` / `gemini-2.5-flash-lite` of `econ.rate_card`. */
  readonly primary: LegPrice;
  /** `azure-openai-eu` / `gpt-4.1-mini` (Data Zone EU) of `econ.rate_card`. */
  readonly hedge: LegPrice;
}

/** The call one turn makes (also the material a replay cassette is keyed by: the smoke synthesizes its cassettes from this). */
export const counselorCallFor = (key: string, input: TurnInput): GenerateCall<CounselorAnswer> => ({
  route: 'RTE-counselor.answer',
  dataClass: 'APPLICANT_PII',
  idempotencyKey: key,
  vars: { language: input.language, facts: input.factsJson },
  untrusted: untrustedDocuments(input),
  schema: CounselorAnswer,
  schemaName: 'counselor_answer',
});

/**
 * The counselor's bridge to the ModelRouter: the hedged answer (primary on Vertex EU, hedge on Azure OpenAI EU) and one repair on the primary,
 * every leg priced from the EU rate card and reserved against the ONE `counselor:<applicant>:<turn>` call budget.
 */
export class RouterCounselorModel implements CounselorModelPort {
  private readonly primary: HedgeLeg;
  private readonly hedge: HedgeLeg;
  private readonly repairLeg: HedgeLeg;
  private readonly promptVersion = loadPrompt('counselor.answer').version;

  constructor(
    private readonly router: ModelRouter,
    prices: CounselorPrices,
  ) {
    this.primary = { tier: 'gg.lite', price: prices.primary, maxInputTokens: LEG_INPUT_CEILING };
    this.hedge = { tier: 'oa.mini', price: prices.hedge, maxInputTokens: LEG_INPUT_CEILING };
    this.repairLeg = { ...this.primary, maxInputTokens: REPAIR_INPUT_CEILING };
  }

  sizeOf(input: TurnInput): number {
    return estimateCallInputTokens(counselorCallFor('sizing', input));
  }

  async answer(turn: { readonly callKey: string; readonly input: TurnInput }): Promise<ModelOutcome> {
    const result = await this.router.callHedged(counselorCallFor(`${turn.callKey}:answer`, turn.input), {
      primary: this.primary,
      hedge: this.hedge,
      hedgeAfterMs: HEDGE_AFTER_MS,
      budget: { callKey: turn.callKey, capUsd: COUNSELOR_CALL_CAP_USD },
    });
    return this.outcomeOf(result);
  }

  async repair(turn: {
    readonly callKey: string;
    readonly input: TurnInput;
    readonly codes: readonly string[];
  }): Promise<ModelOutcome> {
    const result = await this.router.callLeg(counselorCallFor(`${turn.callKey}:repair`, turn.input), {
      leg: this.repairLeg,
      budget: { callKey: turn.callKey, capUsd: COUNSELOR_CALL_CAP_USD },
      repairNote: turn.codes.join(', '),
    });
    return this.outcomeOf(result);
  }

  private outcomeOf(result: HedgedResult<CounselorAnswer>): ModelOutcome {
    if (!result.ok) return { ok: false, costUsd: result.costUsd };
    return {
      ok: true,
      answer: result.value,
      served: {
        provider: result.served.provider,
        model: result.served.model,
        promptVersion: this.promptVersion,
      },
      costUsd: result.costUsd,
    };
  }
}
