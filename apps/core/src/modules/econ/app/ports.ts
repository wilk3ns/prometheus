import type {
  BreakerEvaluation,
  BreakerId,
  BreakerState,
  Cb01Input,
  Cb02Input,
  Cb03Input,
  Cb04Input,
  Cb05Input,
  Cb06Input,
  PaidFlagSignal,
  SpecSignal,
} from '../domain/breakers.js';
import type { CallSpend } from '../domain/ai-spend-signals.js';

/** The measured inputs of the six breakers (read-only; every window is on the database clock). */
export interface BreakerInputsPort {
  cb01(): Promise<Cb01Input>;
  cb02(): Promise<Cb02Input>;
  cb03(): Promise<Cb03Input>;
  cb04(): Promise<Cb04Input>;
  /** The paid-flag branch of CB-04 (docs/11 R3): per spec, the distinct paid households that flagged it WRONG_WIKI_RULE in the window. A spec with no flag has no row. */
  cb04PaidFlags(): Promise<readonly PaidFlagSignal[]>;
  /** The UAH rate is configuration, not a measurement: the caller adds it. */
  cb05(): Promise<Omit<Cb05Input, 'uahPerEur'>>;
  cb06(): Promise<Cb06Input>;
}

/** `econ.breaker_state` and its only writer for the core: the definer `econ.record_breaker_evaluation` (RED sticky, own flags only, never a clear). */
export interface BreakerStatePort {
  current(): Promise<ReadonlyMap<BreakerId, BreakerState>>;
  record(evaluation: BreakerEvaluation): Promise<BreakerState>;
}

export interface QuarantineFiling {
  readonly requestId: string;
  readonly dedupeKey: string;
  /** `false` when a request for this spec and season was filed before (by this or another tick or replica). */
  readonly inserted: boolean;
}

/**
 * The CB-04 urgent quarantine of one spec: ONE request to the curator inbox and, only when this call filed it, the P0 `WIKI_DISCREPANCY_LOCK`, in one
 * transaction. The dedupe key is `cb04:<layer>:<node_key>:<season>`, so a second tick, a second replica or a restart files nothing and pages nothing.
 */
export interface Cb04QuarantinePort {
  file(spec: SpecSignal): Promise<QuarantineFiling>;
}

/**
 * The re-audit of a spec that paid households call wrong (CB-04 paid-flag branch). ONE request per spec while it is open (a second tick, replica or restart adds none). It escalates to a human and a verifier; it never quarantines and never changes a breaker state.
 */
export interface PaidFlagReauditPort {
  request(signal: PaidFlagSignal): Promise<void>;
}

/** The guard of the RUNNING product experiments (ENG-T8 ADR-S-T8-13), owned by the telemetry module: halts the unhealthy ones, told which breakers are RED. */
export interface ExperimentGuardPort {
  run(redBreakers: readonly BreakerId[]): Promise<{ readonly halted: number; readonly failed: number }>;
}

/**
 * The measured per-call spend of the last 24 hours (read-only; the database clock): every ledger key that has a budget row with its cap, and every voice key. The pure signals are
 * `overspentCalls` / `voiceCallBreaches`; this port only reads the facts they judge.
 */
export interface AiSpendInputsPort {
  budgetedCalls(): Promise<readonly CallSpend[]>;
  voiceCalls(): Promise<readonly CallSpend[]>;
}
