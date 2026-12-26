// Creates the local-only .secrets/ files (one file per secret name, read by FileSecretsAdapter). Idempotent: never
// overwrites existing files. DB values are the dev-only defaults already public in the T1 migration; the T3 identity / webhook
// secrets and (TC-14 reviewer M-5) the MinIO credentials are generated fresh (CSPRNG) per checkout: the air-gapped doc-sandbox
// shares the object store's network, so MinIO must never accept a credential that is public in the repository.
import { generateKeyPairSync, randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './env.mjs';

if (process.env.INFRA_PROFILE && process.env.INFRA_PROFILE !== 'local') {
  console.error('init-local-secrets refuses to run outside INFRA_PROFILE=local');
  process.exit(1);
}

// the product's own draw: a value the boot would refuse as a placeholder is drawn again. Imported after the profile check; needs `--conditions=@prometheus/source --import tsx` (the package scripts pass it)
const { drawToken } = await import('../apps/core/src/composition/prod-secret-set.ts');

const secretsDir = join(REPO_ROOT, '.secrets');
const random = (name) => drawToken(name, 32);
const botToken = () => `${randomInt(100_000_000, 999_999_999)}:${randomBytes(26).toString('base64url')}`;
const es256Jwk = () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return JSON.stringify({
    ...privateKey.export({ format: 'jwk' }),
    kid: `local-${randomBytes(6).toString('hex')}`,
  });
};
const devSecrets = {
  wiki_writer_db_password: () => 'dev_wiki_writer',
  app_core_db_password: () => 'dev_app_core',
  dbos_sys_db_password: () => 'dev_dbos_sys',
  migrator_local_db_password: () => 'dev_migrator_local',
  // the SCOPED application user of MinIO (buckets only, no admin); its secret is also written to deploy/compose/.env for `minio-init`
  s3_secret_access_key: random,
  // ENG-T3 identity: HMAC peppers (email canonical / identity anchor / IP), ES256 access-token signing key
  identity_email_pepper: random,
  identity_anchor_pepper: random,
  identity_ip_pepper: random,
  jwt_es256_private_jwk: es256Jwk,
  // ENG-T3 voice: ElevenLabs post-call HMAC secret, server-tool shared secret
  voice_webhook_hmac_secret: random,
  voice_tool_shared_secret: random,
  // ENG-T4 commerce: stripe-fake webhook signing secret, compliance keyed-digest key, fraud-signal pepper
  stripe_webhook_secret: (name) => `whsec_local_${random(name)}`,
  // the ops-api's READ-ONLY vendor key (Disputes + Refunds read): a local placeholder in the shape of a restricted key; prod's is created in Stripe (T8) and never the full secret key
  stripe_ops_read_key: () => `rk_test_local_${randomBytes(24).toString('hex')}`,
  compliance_digest_key: random,
  commerce_signal_pepper: random,
  // ENG-T5 M-C: passport fraud-signal pepper (TECH_CONSULT-9 M9), ES256 key that signs doc-sandbox jobs (L5)
  commerce_mrz_pepper: random,
  sandbox_job_signing_private_jwk: es256Jwk,
  // ENG-T6 M-A1 msg: recipient HMAC key, 32-byte AES-GCM sealing key (hex), one-click unsubscribe token key, Svix secret of the Resend webhook
  msg_recipient_hmac_key: random,
  msg_recipient_seal_key_1: () => randomBytes(32).toString('hex'),
  unsubscribe_token_key: random,
  reminder_mute_key: random,
  resend_webhook_secret: () => `whsec_${randomBytes(24).toString('base64')}`,
  // ENG-T6 M-A2 Telegram: webhook secret token (A-Za-z0-9_-), applicant-bound callback HMAC key, and two DISTINCT bot tokens in the real
  // `<bot id>:<35 chars>` shape (the student bot and the send-only ops alert bot; the local fake never uses them, the boot validates them)
  telegram_webhook_secret: random,
  telegram_callback_hmac_key: random,
  telegram_bot_token: () => botToken(),
  ops_alert_bot_token: () => botToken(),
  // ENG-T6 M-B2: HMAC key of the signed `_feedback_prompt`; the telemetry drain's LOGIN role password (the dev default `db:dev-roles` also uses)
  feedback_prompt_hmac_key: random,
  tel_ingest_login_db_password: () => 'dev_tel_ingest_login',
  // ENG-T6 M-C1 ops-api: the `aud = 'ops'` session ES256 key (never the student key) and the HMAC key of the audit log's ip_hmac
  ops_session_es256_private_jwk: es256Jwk,
  ops_audit_ip_hmac_key: random,
  ops_alert_chat_id: () => `-100${randomInt(1_000_000_000, 9_999_999_999)}`,
};

mkdirSync(secretsDir, { recursive: true });
/** The value this secret had before it was generated: a checkout that still holds it is rotated once (it is public in the repo history). */
const LEGACY_PUBLIC = { s3_secret_access_key: 'minio-dev-secret' };
for (const [name, value] of Object.entries(devSecrets)) {
  const file = join(secretsDir, name);
  const legacy = LEGACY_PUBLIC[name];
  if (legacy !== undefined && existsSync(file) && readFileSync(file, 'utf8').trim() === legacy) {
    writeFileSync(file, value(name), { mode: 0o600 });
    console.log(`rotated .secrets/${name} (it held the public legacy default)`);
    continue;
  }
  if (!existsSync(file)) {
    writeFileSync(file, value(name), { mode: 0o600 });
    console.log(`created .secrets/${name}`);
  }
}

// the sandbox verifies jobs with the PUBLIC half only (mounted read-only into the container)
const privatePath = join(secretsDir, 'sandbox_job_signing_private_jwk');
const publicPath = join(secretsDir, 'sandbox_job_public_jwk');
if (!existsSync(publicPath)) {
  const { d: _d, ...publicJwk } = JSON.parse(readFileSync(privatePath, 'utf8'));
  writeFileSync(publicPath, JSON.stringify(publicJwk), { mode: 0o644 });
  console.log('created .secrets/sandbox_job_public_jwk');
}

// compose reads deploy/compose/.env: the MinIO ROOT credentials (random, held by nobody but the container and `minio-init`) and the
// scoped application user's secret, which must equal `.secrets/s3_secret_access_key`
const envFile = join(REPO_ROOT, 'deploy', 'compose', '.env');
const current = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
const envValue = (key) => new RegExp(`^${key}=(.+)$`, 'm').exec(current)?.[1];
const appSecret = readFileSync(join(secretsDir, 's3_secret_access_key'), 'utf8').trim();
const lines = [
  `MINIO_ROOT_USER=${envValue('MINIO_ROOT_USER') ?? `root-${randomBytes(6).toString('hex')}`}`,
  `MINIO_ROOT_PASSWORD=${envValue('MINIO_ROOT_PASSWORD') ?? random('minio_root_password')}`,
  'S3_APP_USER=minio-dev',
  `S3_APP_SECRET=${appSecret}`,
];
const wanted = lines.join('\n');
if (current.trim() !== wanted) {
  writeFileSync(envFile, `${wanted}\n`, { mode: 0o600 });
  console.log('wrote deploy/compose/.env (MinIO root + scoped application user)');
}

console.log(`local secrets ready in ${secretsDir}`);
