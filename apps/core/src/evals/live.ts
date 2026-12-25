import { KyselyEconomics, assertHedgedRoutesServable, buildAdapters, type AdapterMode } from '@prometheus/ai';
import type { Database } from '@prometheus/db';
import type { EvalReport } from '@prometheus/evals';
import type { SecretsPort } from '@prometheus/infra-ports';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { runEvalWithModels, type EvalName } from './index.js';

/**
 * The live variant of an eval (ENG-T8 A1 H-10: `EVAL_INTAKE_LIVE`, `EVAL_DOC_VLM_LIVE`, `EVAL_ESSAY_REVIEW_LIVE`). The cutover runner is
 * its only caller: there is no command for it, because it spends money at the real vendors. T8 wires it and never runs it. The corpora
 * hold no applicant data, but the calls keep the APPLICANT_PII class, so the endpoints are the ones applicants will be served by, and
 * every call is metered in `econ.ai_usage_ledger` like any other. The adapters pass the guard of the live boot (`bootstrap.ts`) before the
 * first call: an endpoint the product would refuse to start with is not one to measure, or to send an applicant-class call to.
 */
export async function runLiveEval(
  name: EvalName,
  deps: {
    readonly ai: Extract<AdapterMode, { mode: 'live' }>;
    readonly secrets: SecretsPort;
    readonly db: Database;
    /** Tests only: fakes in the place of the vendors. */
    readonly buildAdapters?: typeof buildAdapters;
  },
): Promise<EvalReport> {
  const adapters = await (deps.buildAdapters ?? buildAdapters)(deps.ai, deps.secrets);
  assertHedgedRoutesServable(adapters);
  return runEvalWithModels(name, {
    adapters,
    economics: new KyselyEconomics(deps.db, createUuidV7Generator(systemClock)),
  });
}
