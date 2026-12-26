// The adapters that are real in production live in `file-secrets/`, `s3-vault/` and `smtp/`; the three re-exports below keep the dev stack's imports working for one tranche.
export { S3BlobStoreAdapter, S3BlobEraserAdapter, type S3BlobStoreOptions } from './s3-blob-store.js';
export { S3VaultBlobStore, type S3VaultStoreOptions } from './s3-vault-store.js';
export { FileSecretsAdapter } from './file-secrets.js';
export { mockOidcIdentityProvider, mockOidcIssuer } from './mock-oidc.js';
export { mailpitTransport } from './mailpit.js';
export {
  FAKE_BOUNCE_RECIPIENT,
  SigningMailFake,
  signedMailEvent,
  type MailEventTiming,
  type MailEventType,
  type SignedMailEvent,
} from './mail-event-fake.js';
export { SmtpMailTransport, type SmtpOptions } from './smtp-mail.js';
export { TurnstileTestFake, TURNSTILE_TEST_PASS_TOKEN } from './turnstile-test.js';
export { VoiceAgentFake, conversationIdFor, type VoiceFakeBehaviour } from './voice-fake.js';
export { StripeFake, type FakeConfirmation, type SignedStripeEvent } from './stripe-fake.js';
export { LocalEdgeContext } from './local-edge.js';
export { TelegramFake, type FakeSentMessage, type FakeTelegramLog } from './telegram-fake.js';
export { MemoryRateLimiter } from './memory-rate-limiter.js';
