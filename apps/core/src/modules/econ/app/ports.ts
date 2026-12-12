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
  SpecSignal,
} from '../domain/breakers.js';

/** The measured inputs of the six breakers (read-only; every window is on the database clock). */
export interface BreakerInputsPort {
  cb01(): Promise<Cb01Input>;
  cb02(): Promise<Cb02Input>;
  cb03(): Promise<Cb03Input>;
  cb04(): Promise<Cb04Input>;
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
