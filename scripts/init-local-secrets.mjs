// Creates the local-only .secrets/ files (one file per secret name, read by FileSecretsAdapter). Idempotent: never
// overwrites existing files. DB / MinIO values are the dev-only defaults already public in the T1 migration and
// deploy/compose/compose.yaml; the T3 identity / webhook secrets are generated fresh (CSPRNG) per checkout.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './env.mjs';

if (process.env.INFRA_PROFILE && process.env.INFRA_PROFILE !== 'local') {
  console.error('init-local-secrets refuses to run outside INFRA_PROFILE=local');
  process.exit(1);
}

const secretsDir = join(REPO_ROOT, '.secrets');
const random = () => randomBytes(32).toString('base64url');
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
  s3_secret_access_key: () => 'minio-dev-secret',
  // ENG-T3 identity: HMAC peppers (email canonical / identity anchor / IP), ES256 access-token signing key
  identity_email_pepper: random,
  identity_anchor_pepper: random,
  identity_ip_pepper: random,
  jwt_es256_private_jwk: es256Jwk,
  // ENG-T3 voice: ElevenLabs post-call HMAC secret, server-tool shared secret
  voice_webhook_hmac_secret: random,
  voice_tool_shared_secret: random,
  // ENG-T4 commerce: stripe-fake webhook signing secret, compliance keyed-digest key, fraud-signal pepper
  stripe_webhook_secret: () => `whsec_local_${random()}`,
  compliance_digest_key: random,
  commerce_signal_pepper: random,
  // ENG-T5 M-C: passport fraud-signal pepper (TECH_CONSULT-9 M9), ES256 key that signs doc-sandbox jobs (L5)
  commerce_mrz_pepper: random,
  sandbox_job_signing_private_jwk: es256Jwk,
};

mkdirSync(secretsDir, { recursive: true });
for (const [name, value] of Object.entries(devSecrets)) {
  const file = join(secretsDir, name);
  if (!existsSync(file)) {
    writeFileSync(file, value(), { mode: 0o600 });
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

console.log(`local secrets ready in ${secretsDir}`);
