import { z } from 'zod';
import { ConfigError, Refusals } from './errors.js';
import { AbsolutePath, CsvIds, HttpUrl, Port } from './env-types.js';
import { InfraProfileEnv, isProduction } from './profile.js';
import { resolvePgTls } from './pg.js';
import { removedKeyRefusals } from './removed-keys.js';
import { buildCommon, CommonShape, issues, type DevCoreConfig } from './core.js';

/**
 * The DEV-TEST loader of apps/core (`INFRA_PROFILE=dev-test`, or its legacy name `local`): the dev composition and its fakes (mock OIDC, Mailpit, the signing mail fake).
 * It lives in its own module, exported as `@prometheus/config/dev`, because no production image may contain it: the image build deletes `dist/dev-core.*`, so a production entry that imported it
 * would fail at start, and `prod-image-check` finds no local-fake key name in the production config bundle (A1 M-11).
 */
const DevEnv = z.object({
  INFRA_PROFILE: InfraProfileEnv,
  ...CommonShape,
  SECRETS_DIR: AbsolutePath,
  MOCK_OIDC_URL: z.url({ protocol: /^http$/ }),
  GOOGLE_OIDC_CLIENT_IDS: CsvIds,
  APPLE_OIDC_CLIENT_IDS: CsvIds,
  MAILPIT_SMTP_HOST: z.string().min(1).default('localhost'),
  MAILPIT_SMTP_PORT: Port.default(1025),
  /**
   * LOCAL provider fake (TC-26 section 3): `auto` answers every accepted message with a signed delivery event, `off` does not. The event target is
   * MAIL_FAKE_WEBHOOK_URL, or an in-process poster the composition injects (the IT harness), or the server's own port; `auto` with none of them fails at boot.
   */
  MAIL_FAKE_EVENTS: z.enum(['auto', 'off']).default('auto'),
  MAIL_FAKE_WEBHOOK_URL: HttpUrl.optional(),
});

/** The dev-test loader (`INFRA_PROFILE=dev-test`, or its legacy name `local`). A production profile is refused here: it has its own loader. */
export function loadCoreConfig(env: Readonly<Record<string, string | undefined>>): DevCoreConfig {
  const profile = InfraProfileEnv.safeParse(env['INFRA_PROFILE']);
  if (profile.success && isProduction(profile.data))
    throw new ConfigError([
      `INFRA_PROFILE: ${profile.data} is loaded by loadProdCoreConfig; this loader composes the dev-test profile only`,
    ]);
  const parsed = DevEnv.safeParse(env);
  if (!parsed.success) throw issues(parsed.error, 'INFRA_PROFILE');
  const e = parsed.data;
  const refusals = new Refusals();
  removedKeyRefusals(env, refusals);
  const tls = resolvePgTls('dev-test', { sslmode: e.PG_SSLMODE, sslrootcert: e.PG_SSLROOTCERT }, refusals);
  const common = buildCommon(e, 'dev-test', tls, undefined, refusals);
  refusals.throwIfAny();
  if (common === undefined)
    throw new ConfigError(['unreachable: a refusal is recorded whenever the common part is absent']);
  return {
    ...common,
    profile: 'dev-test',
    secretsDir: e.SECRETS_DIR,
    mockOidcUrl: e.MOCK_OIDC_URL,
    oidcClientIds: { GOOGLE: e.GOOGLE_OIDC_CLIENT_IDS, APPLE: e.APPLE_OIDC_CLIENT_IDS },
    mailpit: { host: e.MAILPIT_SMTP_HOST, port: e.MAILPIT_SMTP_PORT },
    mailFake: {
      events: e.MAIL_FAKE_EVENTS,
      webhookUrl: e.MAIL_FAKE_EVENTS === 'auto' ? e.MAIL_FAKE_WEBHOOK_URL : undefined,
    },
  };
}
