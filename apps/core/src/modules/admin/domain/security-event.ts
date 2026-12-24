/**
 * Security events of the admin plane (reviewer M-C1 C1 M-3): a refused login, a refused step-up and a throttled mutation leave a ZERO-PII event
 * with a reason from a closed set. No address, no credential id, no token, no payload: the reason enum is the whole story. (A refused login has no
 * admin to attribute an audit row to; a refused step-up rolls its transaction back, and an audit row would go with it: so an event, not a row.)
 */
export const LOGIN_REFUSALS = [
  'MALFORMED_ASSERTION',
  'CHALLENGE_UNKNOWN_OR_SPENT',
  'CREDENTIAL_UNKNOWN',
  'CREDENTIAL_REVOKED',
  'ADMIN_SUSPENDED',
  'ASSERTION_INVALID',
  'COUNTER_REJECTED',
] as const;
export type LoginRefusal = (typeof LOGIN_REFUSALS)[number];

export const STEP_UP_REFUSALS = [
  'MALFORMED_ASSERTION',
  'CHALLENGE_UNKNOWN_OR_SPENT',
  'CHALLENGE_NOT_BOUND_TO_ACTION',
  'CREDENTIAL_NOT_USABLE',
  'CAPABILITY_NOT_GRANTED',
  'ASSERTION_INVALID',
  'COUNTER_REJECTED',
  /** The core did not confirm the assertion in time, or refused it: a run of these with no P0 means the core's step-up verifier is not running (T8 P13b). */
  'NOT_VERIFIED_BY_CORE',
] as const;
export type StepUpRefusal = (typeof STEP_UP_REFUSALS)[number];

/** The refusals the database's consume definer can give (a subset of the step-up refusals: the rest are the application's own checks). */
export type ConsumeRefusal = Extract<
  StepUpRefusal,
  | 'CHALLENGE_UNKNOWN_OR_SPENT'
  | 'CHALLENGE_NOT_BOUND_TO_ACTION'
  | 'CREDENTIAL_NOT_USABLE'
  | 'CAPABILITY_NOT_GRANTED'
  | 'COUNTER_REJECTED'
  | 'ASSERTION_INVALID'
  | 'NOT_VERIFIED_BY_CORE'
>;

/** What the database refuses about an assertion the application had ACCEPTED (the DB-TS disagreement: an adapter bug or a forged request that got past the verifier). */
export const DB_DISAGREEMENT_CODES = [
  'WEBAUTHN_CLIENT_DATA_INVALID',
  'WEBAUTHN_CHALLENGE_UNBOUND',
  'WEBAUTHN_AUTHENTICATOR_DATA_INVALID',
  'WEBAUTHN_CONSUME_ARGS_INVALID',
] as const;
export type DbDisagreementCode = (typeof DB_DISAGREEMENT_CODES)[number];

export type SecurityEvent =
  | { readonly kind: 'LOGIN_REFUSED'; readonly reason: LoginRefusal }
  | {
      readonly kind: 'STEP_UP_REFUSED';
      readonly reason: StepUpRefusal;
      /** The catalogue name of the action (a code, never a payload). */
      readonly action: string;
    }
  | { readonly kind: 'MUTATION_THROTTLED' }
  /** The database refused an assertion the application's verifier accepted (P1: the code is a closed enum, never a value of the assertion). */
  | { readonly kind: 'STEP_UP_DB_TS_DISAGREE'; readonly action: string; readonly code: DbDisagreementCode }
  /** A request for the raw export, which no role may have (L1): zero PII, no admin id. */
  | { readonly kind: 'RAW_EXPORT_REFUSED' }
  /**
   * A role outside SUPER_ADMIN / OPS_MANAGER asked for an Art. 9 medical document (lock L3): zero PII, no document id. The metric slot exists from M-C3 part 2; the
   * break-glass pipeline (M3, part 4) is what emits it.
   */
  | { readonly kind: 'BREAK_GLASS_ART9_DENIED' };

export interface SecurityEventSink {
  record(event: SecurityEvent): void;
}
