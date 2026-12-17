/**
 * A capability that is switched off in this deployment (ADR-S-T8-01 toggles): the `unavailable` adapters throw this, and the HTTP layer answers it as
 * `503 <code>`. It is a refusal and nothing else: no call is made, nothing is recorded, nothing is pretended.
 */
export type UnavailableCapability =
  | 'VOICE_UNAVAILABLE'
  | 'PAYMENTS_UNAVAILABLE'
  | 'EMAIL_UNAVAILABLE'
  | 'TELEGRAM_UNAVAILABLE'
  | 'IDENTITY_PROVIDER_UNAVAILABLE';

export class CapabilityUnavailableError extends Error {
  override readonly name = 'CapabilityUnavailableError';
  constructor(
    readonly code: UnavailableCapability,
    readonly operation: string,
  ) {
    super(`${code}: ${operation} is not available in this deployment`);
  }
}
