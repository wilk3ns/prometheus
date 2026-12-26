/** The economics module's surface for other modules (they reach it through this file only). */
export { KyselyBreakerClear } from './infra/kysely-breaker-clear.js';
export { KyselyChannelSpend } from './infra/kysely-channel-spend.js';
export { KyselyBreakerInputs } from './infra/kysely-breaker-inputs.js';
export { KyselyAiSpendInputs } from './infra/kysely-ai-spend-inputs.js';
export {
  VOICE_CALL_CEILING_USD,
  overspentCalls,
  voiceCallBreaches,
  spendPaging,
  SPEND_PAGE_CAP,
  type CallSpend,
  type SpendFlood,
  type SpendPaging,
  type SpendSignal,
} from './domain/ai-spend-signals.js';
export { KyselyBreakerState } from './infra/kysely-breaker-state.js';
export { KyselyCb04Quarantine } from './infra/kysely-cb04-quarantine.js';
export { KyselyPaidFlagReaudit } from './infra/kysely-paid-flag-reaudit.js';
export { Wf15, WF15_PERIOD_MS, type Wf15Deps, type Wf15Report } from './app/wf15.js';
export type {
  AiSpendInputsPort,
  BreakerInputsPort,
  BreakerStatePort,
  Cb04QuarantinePort,
  ExperimentGuardPort,
  PaidFlagReauditPort,
  QuarantineFiling,
} from './app/ports.js';
export * from './domain/breakers.js';
