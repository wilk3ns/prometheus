import { KyselyEconomics, buildAdapters, type AdapterMode } from '@prometheus/ai';
import type { Database } from '@prometheus/db';
import type { EvalReport } from '@prometheus/evals';
import type { SecretsPort } from '@prometheus/infra-ports';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { runEvalWithModels, type EvalName } from './index.js';

/**
 * The live variant of an eval (ENG-T8 A1 H-10: `EVAL_INTAKE_LIVE`, `EVAL_DOC_VLM_LIVE`, `EVAL_ESSAY_REVIEW_LIVE`). The cutover runner is
 * its only caller: there is no command for it, because it spends money at the real vendors. T8 wires it and never runs it. The corpora
 * hold no applicant data, but the calls keep the APPLICANT_PII class, so the endpoints are the ones applicants will be served by, and
 * every call is metered in `econ.ai_usage_ledger` like any other.
 */
export async function runLiveEval(
  name: EvalName,
  deps: {
    readonly ai: Extract<AdapterMode, { mode: 'live' }>;
    readonly secrets: SecretsPort;
    readonly db: Database;
  },
): Promise<EvalReport> {
  return runEvalWithModels(name, {
    adapters: await buildAdapters(deps.ai, deps.secrets),
    economics: new KyselyEconomics(deps.db, createUuidV7Generator(systemClock)),
  });
}
