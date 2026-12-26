import type { Incident, IncidentOncePort } from '../../src/modules/ops/index.js';
import type { AiSpendInputsPort, CallSpend, ExperimentGuardPort } from '../../src/modules/econ/index.js';

/** The measured per-call spend of WF-15's two spend signals, as a test hands it over; the default is a quiet ledger (nothing booked). */
export const aiSpendInputs = (
  over: { readonly budgeted?: readonly CallSpend[]; readonly voice?: readonly CallSpend[] } = {},
): AiSpendInputsPort => ({
  budgetedCalls: () => Promise.resolve(over.budgeted ?? []),
  voiceCalls: () => Promise.resolve(over.voice ?? []),
});

export const QUIET_AI_SPEND: AiSpendInputsPort = aiSpendInputs();

/** The once-ever page of the spend signals, recorded (a test reads what was paged). */
export const onceIncidents = (): { raised: Incident[]; port: IncidentOncePort } => {
  const raised: Incident[] = [];
  return { raised, port: { raiseOnce: (i) => (raised.push(i), Promise.resolve()) } };
};

export const QUIET_ONCE: IncidentOncePort = onceIncidents().port;

/** WF-15 with no running experiment. */
export const QUIET_EXPERIMENTS: ExperimentGuardPort = {
  run: () => Promise.resolve({ halted: 0, failed: 0 }),
};
