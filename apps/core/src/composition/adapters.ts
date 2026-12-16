import type { OidcProvider } from '@prometheus/contracts';
import type {
  BotProtectionPort,
  CachePort,
  CounterPort,
  EdgeContextPort,
  IdentityProviderPort,
  PaymentPort,
  RateLimitPort,
  StreamPort,
  SandboxClientPort,
  SecretsPort,
  VaultBlobStorePort,
  VaultObjectStreamPort,
  VaultBlobs,
  VoiceAgentPort,
} from '@prometheus/infra-ports';
import type { MailTransportPort } from '@prometheus/infra-ports/mail';
import type { TelegramPort } from '@prometheus/infra-ports/telegram';

/**
 * The external adapters apps/core needs (ENG-T3 §1, ENG-T4 §1). Two composition roots build them: `prod.ts` (real
 * Google / Apple OIDC, Cloudflare Turnstile + edge headers, SMTP / Resend, ElevenLabs, Stripe, TLS Valkey) and
 * `dev.ts` (mock-oidc, Mailpit, Turnstile test fake, in-process voice fake, stripe-fake, local edge headers). Everything downstream depends on these ports only.
 */
export interface CoreAdapters {
  readonly secrets: SecretsPort;
  readonly identityProviders: Readonly<Record<OidcProvider, IdentityProviderPort>>;
  readonly mail: MailTransportPort;
  /** The student bot (@PrometheusEduBot): replies, media-firewall deletes, callback answers. */
  readonly telegram: TelegramPort;
  /**
   * The SEPARATE send-only ops alert bot (a second bot, never webhooked): enum-rendered ticket alerts only. Present exactly when the Telegram capability is on (the production composition
   * builds both bots or neither): absent, no token is read and no ops alert is paged through Telegram.
   */
  readonly opsAlertBot?: TelegramPort;
  readonly bot: BotProtectionPort;
  readonly voice: VoiceAgentPort;
  readonly rateLimit: RateLimitPort;
  /** Valkey counters (the counselor's daily spend fast path; never authoritative). */
  readonly counter: CounterPort;
  readonly payments: PaymentPort;
  readonly edge: EdgeContextPort;
  /** The Valkey stream `telemetry:ingest` (ephemeral, never authoritative). Required: a composition without it does not compile and does not boot. */
  readonly telemetryStream: StreamPort;
  /** A short-TTL Valkey cache for opaque nonces (the parent `PTN`). Required, like the stream: no composition may lack it. */
  readonly nonceCache: CachePort;
  /** Valkey cache of compiled blueprints (non-authoritative; absent = every WF-02 compile reads the database). */
  readonly blueprintCache?: CachePort;
  /** The vault's object buckets, deletion side only (the blob-erasure outbox drainer). */
  readonly vaultBlobs: VaultBlobs;
  /** Presigned access to the vault buckets. Absent until the production object store is composed (T8): the document pipeline then answers 503. */
  readonly vaultStore?: VaultBlobStorePort;
  /** Streaming object access of the Stage 8 handover archive; composed with `vaultStore` (absent together: the archive answers 503). */
  readonly vaultStreams?: VaultObjectStreamPort;
  /** The air-gapped doc-sandbox client (ES256-signed jobs). Absent = no document pipeline. */
  readonly sandbox?: SandboxClientPort;
  close(): Promise<void>;
}
