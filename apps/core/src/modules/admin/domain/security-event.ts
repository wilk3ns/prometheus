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
  'ASSERTION_INVALID',
  'COUNTER_REJECTED',
] as const;
export type StepUpRefusal = (typeof STEP_UP_REFUSALS)[number];

export type SecurityEvent =
  | { readonly kind: 'LOGIN_REFUSED'; readonly reason: LoginRefusal }
  | {
      readonly kind: 'STEP_UP_REFUSED';
      readonly reason: StepUpRefusal;
      /** The catalogue name of the action (a code, never a payload). */
      readonly action: string;
    }
  | { readonly kind: 'MUTATION_THROTTLED' };

export interface SecurityEventSink {
  record(event: SecurityEvent): void;
}
