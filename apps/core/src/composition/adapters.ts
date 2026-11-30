import type { OidcProvider } from '@prometheus/contracts';
import type {
  BotProtectionPort,
  IdentityProviderPort,
  MailTransportPort,
  RateLimitPort,
  SecretsPort,
  VoiceAgentPort,
} from '@prometheus/infra-ports';

/**
 * The external adapters apps/core needs (ENG-T3 §1). Two composition roots build them: `prod.ts` (real Google /
 * Apple OIDC, Cloudflare Turnstile, SMTP / Resend, ElevenLabs, TLS Valkey) and `dev.ts` (mock-oidc, Mailpit,
 * Turnstile test fake, in-process voice fake). Everything downstream depends on these ports only.
 */
export interface CoreAdapters {
  readonly secrets: SecretsPort;
  readonly identityProviders: Readonly<Record<OidcProvider, IdentityProviderPort>>;
  readonly mail: MailTransportPort;
  readonly bot: BotProtectionPort;
  readonly voice: VoiceAgentPort;
  readonly rateLimit: RateLimitPort;
  close(): Promise<void>;
}
