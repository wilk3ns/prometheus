import { loadProdCoreConfig, type ProdCuratorConfig } from '@prometheus/config';
import { secretStrength } from '@prometheus/secrets-file';
import { describe, expect, it } from 'vitest';
import { coreSecretNames, OPS_API_SECRETS } from '../../../apps/core/src/composition/prod-secrets.js';
import { liveSelfHostedEnv } from '../../../apps/core/test/support/prod-env.js';
import { LOGIN_SECRETS } from '../../../apps/migrate/src/roles.js';
import { curatorSecretNames } from '../../../apps/wiki-curator/src/composition/prod.js';
import { CERTIFICATES, EXTERNAL_NAMES, ROTATABLE_NAMES } from '../cli/secret-plan.js';

/**
 * [ENG-T8 P17.0][R1 M-3] every secret name has a decision about its strength. The rule is a list of names, so a new secret used to be readable at any length because nobody had thought about it; now a
 * name without a decision fails here. This folder may read every process' list (the command line spans them), so the one test sees them all.
 */
const liveCurator = { profile: 'self-hosted', ai: { mode: 'live' } } as unknown as ProdCuratorConfig;

/** The mail provider is one or the other, so the core's list is read once for each. */
const cores = [
  liveSelfHostedEnv({ SANDBOX_URL: 'https://sandbox:8443' }),
  liveSelfHostedEnv({
    SANDBOX_URL: 'https://sandbox:8443',
    MAIL_PROVIDER: 'smtp',
    SMTP_HOST: 'smtp.example.com',
    SMTP_PORT: '465',
    SMTP_USER: 'mailer',
  }),
].map((env) => coreSecretNames(loadProdCoreConfig(env)));

const registries: Readonly<Record<string, readonly string[]>> = {
  core: [...new Set(cores.flat())],
  'ops-api': OPS_API_SECRETS,
  curator: curatorSecretNames(liveCurator),
  migrate: ['pg_admin_password', ...Object.values(LOGIN_SECRETS)],
  // `certificates` is a name of the command line for a whole set of files, not a secret with a value
  'pnpm selfhost:secret': [...ROTATABLE_NAMES, ...EXTERNAL_NAMES].filter((name) => name !== CERTIFICATES),
};

const undecided = (names: readonly string[]): string[] =>
  names.filter((name) => secretStrength(name) === undefined);

describe('[ENG-T8 P17.0][R1 M-3] every secret name has a strength decision', () => {
  it.each(Object.entries(registries))('%s', (_process, names) => {
    expect(names.length).toBeGreaterThan(3);
    expect(undecided(names)).toEqual([]);
  });

  it('the lists read here hold every capability: both mail providers, voice, payments, the bots and the models', () => {
    expect(registries['core']).toEqual(
      expect.arrayContaining([
        'resend_api_key',
        'smtp_password',
        'elevenlabs_api_key',
        'stripe_secret_key',
        'telegram_bot_token',
        'ops_alert_chat_id',
        'openai_api_key',
        's3_secret_access_key',
      ]),
    );
  });

  it('CONTROL: a name nobody decided about is reported', () => {
    expect(undecided([...OPS_API_SECRETS, 'new_vendor_key'])).toEqual(['new_vendor_key']);
    expect(undecided(['constructor'])).toEqual(['constructor']);
  });
});
