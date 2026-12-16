import type { AiSpendInputsPort, CallSpend } from '../../src/modules/econ/index.js';

/** The measured per-call spend of WF-15's two spend signals, as a test hands it over; the default is a quiet ledger (nothing booked). */
export const aiSpendInputs = (
  over: { readonly budgeted?: readonly CallSpend[]; readonly voice?: readonly CallSpend[] } = {},
): AiSpendInputsPort => ({
  budgetedCalls: () => Promise.resolve(over.budgeted ?? []),
  voiceCalls: () => Promise.resolve(over.voice ?? []),
});

export const QUIET_AI_SPEND: AiSpendInputsPort = aiSpendInputs();
