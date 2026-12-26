import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** A complete LIVE self-hosted environment with every capability on (the control of the composition tests); `over` replaces or, with `undefined`, removes keys. */
const abs = (name: string): string => resolve(tmpdir(), name);
/**
 * A throwaway self-signed certificate (its key was never kept) written to a temp file: the stack-CA path the composition tests give `PG_SSLROOTCERT`, `VALKEY_CA_PATH` and `S3_CA_PATH`. The
 * Valkey and S3 adapters read the file when they are built, so it must exist.
 */
const THROWAWAY_CA = `-----BEGIN CERTIFICATE-----
MIIBnTCCAUOgAwIBAgIUE7a+crPLHGoQAq+Zy/cXkHwvgxcwCgYIKoZIzj0EAwIw
IzEhMB8GA1UEAwwYcHJvbWV0aGV1cy10ZXN0LXN0YWNrLWNhMCAXDTI2MTIxNjEz
MzIyOFoYDzIxMjYxMTIyMTMzMjI4WjAjMSEwHwYDVQQDDBhwcm9tZXRoZXVzLXRl
c3Qtc3RhY2stY2EwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQZK7uRTWyIhZMW
jH9ujIQC4j/Ucoa/IkwQH+QkqMkpYZ8snai5XSmcWUg8bOeH6fOoT04iHLgjug2C
e3CLvtHNo1MwUTAdBgNVHQ4EFgQUNcEDw8uoiz3aUrYVqrZ/5O966VowHwYDVR0j
BBgwFoAUNcEDw8uoiz3aUrYVqrZ/5O966VowDwYDVR0TAQH/BAUwAwEB/zAKBggq
hkjOPQQDAgNIADBFAiARr6H+O7qzGEG47Y/Xgsl6rxRZ9bs0jDJo5Ht9uiKSsAIh
ALDd47TABHIbvg4aeZGyUjW5w3J1r5keF4LEEn96yXGD
-----END CERTIFICATE-----
`;
export const CA = ((): string => {
  const file = join(mkdtempSync(join(tmpdir(), 'prom-ca-')), 'stack-ca.pem');
  writeFileSync(file, THROWAWAY_CA);
  return file;
})();

export const liveSelfHostedEnv = (
  over: Readonly<Record<string, string | undefined>> = {},
): Record<string, string | undefined> => ({
  INFRA_PROFILE: 'self-hosted',
  PG_HOST: 'postgres',
  PG_PORT: '5432',
  PG_DATABASE: 'prometheus',
  PG_SSLMODE: 'verify-full',
  PG_SSLROOTCERT: CA,
  SECRETS_DIR: abs('secrets'),
  ERASURES_EXPORT_DIR: abs('erasures-export'),
  VALKEY_URL: 'rediss://valkey:6379',
  VALKEY_CA_PATH: CA,
  S3_ENDPOINT: 'https://blob.prometheusedu.eu',
  S3_INTERNAL_ENDPOINT: 'https://minio:9000',
  S3_SANDBOX_ENDPOINT: 'https://minio:9000',
  S3_CA_PATH: CA,
  S3_ACCESS_KEY_ID: 'app',
  PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
  APP_PUBLIC_ORIGIN: 'https://app.prometheusedu.eu',
  CLIENT_IP_HEADER: 'x-prom-client-ip',
  BREAKER_UAH_PER_EUR: '44.50',
  EDGE_MODE: 'acme',
  VENDOR_MODE: 'live',
  AI_MODE: 'live',
  OPENAI_PII_ALLOWED_HOSTS: '*.openai.azure.com',
  VERTEX_PII_ALLOWED_HOSTS: '*-aiplatform.googleapis.com,aiplatform.googleapis.com',
  TURNSTILE: 'enabled',
  TURNSTILE_HOSTNAMES: 'prometheusedu.eu,pay.prometheusedu.eu',
  MAIL_PROVIDER: 'resend',
  MAIL_FROM: 'Prometheus <no-reply@prometheusedu.eu>',
  GOOGLE_OIDC: 'enabled',
  GOOGLE_OIDC_CLIENT_IDS: 'web.apps.googleusercontent.com',
  APPLE_OIDC: 'enabled',
  APPLE_OIDC_CLIENT_IDS: 'app.prometheus.web',
  VOICE: 'elevenlabs',
  ELEVENLABS_AGENT_ID_NO_AUDIO: 'agent_no_audio',
  ELEVENLABS_AGENT_ID_NO_AUDIO_RETRY: 'agent_no_audio_retry',
  ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS: 'agent_no_audio_bonus',
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D: 'agent_qa_30d',
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D_RETRY: 'agent_qa_30d_retry',
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D_BONUS: 'agent_qa_30d_bonus',
  PAYMENTS: 'stripe',
  TELEGRAM: 'enabled',
  OPS_ALERTS: 'telegram',
  TELEGRAM_BOT_USERNAME: 'ExampleAdmissionsBot',
  // M-13 / M-14: explicit on a production profile
  PRICING_CATALOG: 'BETA_PRE_VAT',
  AZ_VAT_REGIME: 'PRE_STS_BETA',
  ACTIVE_SEASON: '2027-FALL',
  CAMPAIGNS_ENABLED: 'true',
  DOCUMENT_CHECKING: 'enabled',
  SANDBOX_URL: 'https://doc-sandbox:7100',
  IMPRINT_REGISTRY_CODE: '12345678',
  IMPRINT_REGISTERED_ADDRESS: 'Harju maakond, Tallinn, Estonia 10111',
  IMPRINT_VAT_NUMBER: 'NOT_VAT_REGISTERED',
  ...over,
});

/** Every capability off, rehearsal on a localhost edge (what a bare `selfhost:up` starts with). */
export const rehearsalSelfHostedEnv = (
  over: Readonly<Record<string, string | undefined>> = {},
): Record<string, string | undefined> =>
  liveSelfHostedEnv({
    VENDOR_MODE: 'rehearsal',
    EDGE_MODE: 'localhost',
    PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
    APP_PUBLIC_ORIGIN: 'https://app.prometheusedu.localhost',
    AI_MODE: 'replay',
    AI_CASSETTE_DIR: abs('cassettes'),
    TURNSTILE: 'disabled',
    TURNSTILE_HOSTNAMES: undefined,
    MAIL_PROVIDER: 'none',
    MAIL_FROM: undefined,
    GOOGLE_OIDC: 'disabled',
    GOOGLE_OIDC_CLIENT_IDS: undefined,
    APPLE_OIDC: 'disabled',
    APPLE_OIDC_CLIENT_IDS: undefined,
    VOICE: 'disabled',
    ELEVENLABS_AGENT_ID_NO_AUDIO: undefined,
    ELEVENLABS_AGENT_ID_NO_AUDIO_RETRY: undefined,
    ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS: undefined,
    ELEVENLABS_AGENT_ID_QA_AUDIO_30D: undefined,
    ELEVENLABS_AGENT_ID_QA_AUDIO_30D_RETRY: undefined,
    ELEVENLABS_AGENT_ID_QA_AUDIO_30D_BONUS: undefined,
    PAYMENTS: 'disabled',
    TELEGRAM: 'disabled',
    TELEGRAM_BOT_USERNAME: undefined,
    DOCUMENT_CHECKING: 'disabled',
    SANDBOX_URL: undefined,
    OPS_ALERTS: 'disabled',
    IMPRINT_REGISTRY_CODE: undefined,
    IMPRINT_REGISTERED_ADDRESS: undefined,
    IMPRINT_VAT_NUMBER: undefined,
    ...over,
  });
