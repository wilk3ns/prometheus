import { isPlaceholderSecret, minimumSecretChars } from '@prometheus/secrets-file';
import { ownSecretVolumes } from '../service-table.mjs';
import { SelfhostError } from './errors.js';
import type { Mode } from './layout.js';

/**
 * Which files hold which secret, as data. ONE value per name lives in several volumes (each service reads only its own), so a change writes every one of them; the services to recreate are read from the
 * service table through the volumes written.
 */
export interface Carrier {
  readonly volume: string;
  readonly file: string;
  /** How the value is written: as it is, or as the line of Valkey's configuration. */
  readonly format: 'raw' | 'requirepass';
}

const raw = (volume: string, file: string): Carrier => ({ volume, file, format: 'raw' });
const login = (name: string, ...volumes: string[]): Carrier[] =>
  ['secrets_migrate', ...volumes].map((volume) => raw(volume, name));

/** Secrets the program drew itself: `rotate` draws a new one. */
const ROTATABLE: Readonly<Record<string, readonly Carrier[]>> = Object.freeze({
  app_core_db_password: login('app_core_db_password', 'secrets_core'),
  dbos_sys_db_password: login('dbos_sys_db_password', 'secrets_core'),
  tel_ingest_login_db_password: login('tel_ingest_login_db_password', 'secrets_core'),
  ops_api_server_db_password: login('ops_api_server_db_password', 'secrets_ops_api'),
  wiki_writer_db_password: login('wiki_writer_db_password', 'secrets_curator'),
  pg_admin_password: login('pg_admin_password', 'secrets_pg'),
  valkey_password: [
    raw('secrets_valkey', 'valkey_password'),
    { volume: 'secrets_valkey', file: 'valkey-auth.conf', format: 'requirepass' },
    raw('secrets_core', 'valkey_password'),
    raw('secrets_ops_api', 'valkey_password'),
    raw('secrets_curator', 'valkey_password'),
  ],
  s3_secret_access_key: [
    raw('secrets_core', 's3_secret_access_key'),
    raw('secrets_minio_init', 's3_app_secret_access_key'),
  ],
  s3_curator_secret_access_key: [
    raw('secrets_curator', 's3_curator_secret_access_key'),
    raw('secrets_minio_init', 's3_curator_secret_access_key'),
  ],
  s3_ops_read_secret_access_key: [
    raw('secrets_ops_api', 's3_ops_read_secret_access_key'),
    raw('secrets_minio_init', 's3_ops_read_secret_access_key'),
  ],
  minio_root_password: [raw('secrets_minio', 'root_password'), raw('secrets_minio_init', 'root_password')],
});

/** Secrets that come from outside: `set` writes the value the founder gives. */
export const EXTERNAL_NAMES = [
  'resend_webhook_secret',
  'resend_api_key',
  'smtp_password',
  'turnstile_secret_key',
  'elevenlabs_api_key',
  'voice_webhook_hmac_secret',
  'stripe_secret_key',
  'stripe_webhook_secret',
  'stripe_ops_read_key',
  'telegram_bot_token',
  'ops_alert_bot_token',
  'ops_alert_chat_id',
  'openai_api_key',
  'gemini_api_key',
] as const;
/** The curator of a LIVE deployment calls these two itself: it has its own copy. */
const CURATOR_MODEL_KEYS: ReadonlySet<string> = new Set(['openai_api_key', 'gemini_api_key']);

export const CERTIFICATES = 'certificates';
export const ROTATABLE_NAMES: readonly string[] = [...Object.keys(ROTATABLE), CERTIFICATES];

const isExternal = (name: string): boolean => (EXTERNAL_NAMES as readonly string[]).includes(name);

export function carriersOf(name: string, mode: Mode): readonly Carrier[] {
  const drawn = ROTATABLE[name];
  if (drawn !== undefined) return drawn;
  if (!isExternal(name))
    throw new SelfhostError(
      'SECRET_UNKNOWN',
      `There is no secret called ${name} that this command changes.`,
      `Rotate one of: ${ROTATABLE_NAMES.join(', ')}. Set one of: ${EXTERNAL_NAMES.join(', ')}.`,
    );
  const owner = name === 'stripe_ops_read_key' ? 'secrets_ops_api' : 'secrets_core';
  return [
    raw(owner, name),
    ...(mode === 'live' && CURATOR_MODEL_KEYS.has(name) ? [raw('secrets_curator', name)] : []),
  ];
}

export function assertAction(action: 'rotate' | 'set', name: string): void {
  if (action === 'rotate' && !ROTATABLE_NAMES.includes(name))
    throw new SelfhostError(
      'SECRET_NOT_ROTATABLE',
      `${name} is not drawn by the program, so it is not rotated here.`,
      isExternal(name)
        ? `Get the new value from the vendor and run pnpm selfhost:secret set ${name}.`
        : `Secrets that can be rotated: ${ROTATABLE_NAMES.join(', ')}. Others are part of the data they protect and stay.`,
    );
  if (action === 'set' && !isExternal(name))
    throw new SelfhostError(
      'SECRET_NOT_ROTATABLE',
      `${name} is not a value from outside, so it cannot be set.`,
      `Values that can be set: ${EXTERNAL_NAMES.join(', ')}.`,
    );
}

/** The rules the service itself applies when it reads the file: a value it would refuse is refused before anything is written. The message never holds the value. */
export function assertValue(name: string, value: string): void {
  const refuse = (why: string): never => {
    throw new SelfhostError(
      'SECRET_VALUE_REFUSED',
      `The value for ${name} ${why}.`,
      'Nothing was changed. Give the value as the vendor shows it.',
    );
  };
  if (value === '') refuse('is empty');
  if (/\s/.test(value)) refuse('holds a space or a line break');
  if (isPlaceholderSecret(value)) refuse('looks like a placeholder');
  const minimum = minimumSecretChars(name);
  if (minimum !== undefined && value.length < minimum)
    refuse(`is shorter than ${String(minimum)} characters`);
  if (name === 'stripe_ops_read_key' && !value.startsWith('rk_'))
    refuse('is not a restricted Stripe key (rk_...)');
}

/** The services that read one of these volumes. The database server reads its administrator password only when it creates the cluster, so it is not recreated for that. */
export function servicesToRecreate(name: string, carriers: readonly Carrier[]): string[] {
  const volumes = new Set(carriers.map((c) => c.volume));
  return Object.entries(ownSecretVolumes())
    .filter(
      ([service, volume]) =>
        (name === CERTIFICATES || volumes.has(volume)) &&
        !(name === 'pg_admin_password' && service === 'postgres'),
    )
    .map(([service]) => service);
}
