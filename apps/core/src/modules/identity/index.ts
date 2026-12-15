/**
 * Public API of the `identity` module (ENG-T3 §3): sign-in (OIDC + email OTP / magic link), ES256 sessions with
 * refresh-family rotation, the 15s Profile Gate, consents, Telegram link and U-2 account deletion.
 * Infra adapters are exported for the composition root only.
 */
export { AuthService, type AuthServiceDeps, type RequestContext } from './app/auth-service.js';
export { ProfileService, type ProfileServiceDeps } from './app/profile-service.js';
export { IdentityCrypto, emailCanonicalHmac, type IdentityPeppers, sha256Hex } from './app/crypto.js';
export type {
  AccountCleanupHook,
  AccountEraser,
  ErasureParticipant,
  AccessTokenPort,
  IdentityStore,
  PendingDeletion,
  IdempotencyStore,
  IdempotencyBegin,
} from './app/ports.js';
export { isMinor, adultCutoffDate } from './domain/age.js';
export { canonicalEmail, firstName } from './domain/email.js';
export { KyselyIdentityStore, KyselyIdempotencyStore } from './infra/kysely-identity-store.js';
export {
  KyselyTelegramAccounts,
  type TelegramAccount,
  type TelegramLocale,
} from './infra/kysely-telegram-accounts.js';
export {
  withdrawMarketingConsentIn,
  ALL_MARKETING_KINDS,
  type MarketingKind,
} from './infra/consent-withdrawal.js';
export { appendHealthUploadConsentIn } from './infra/upload-consent.js';
export { markActiveApplicantIn } from './infra/applicant-status.js';
export { Es256AccessTokens, ACCESS_TOKEN_TTL_SECONDS } from './infra/jwt-es256.js';
export { identityRoutes, REFRESH_COOKIE, type SignedInHook } from './http/routes.js';
export { authenticate, optionalApplicant, requireCompletedProfile, idempotency } from './http/middleware.js';
export { PROFILE_GATE_EXEMPTIONS, isProfileGateExempt } from './http/profile-gate-exemptions.js';
export { KyselyProfileCorrection } from './infra/admin/profile-correction.js';
