import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes as cryptoRandomBytes,
} from 'node:crypto';
import type { ProdCoreConfig } from '@prometheus/config';
import { isRedrawnSecret, minimumSecretChars } from '@prometheus/infra-adapters/file-secrets';
import { assertMsgKey, isMsgKeyName } from './msg-secrets.js';
import { coreSecretNames, LISTENER_TLS_SECRETS, OPS_API_SECRETS } from './prod-secrets.js';
import { WeakSecretError } from './weak-secret.js';

/**
 * The secret set `selfhost:init` writes (ruling P4/P5 correction 2 and 3): one entry for every name `coreSecretNames(config)` and `OPS_API_SECRETS` return, each in the format its real validator
 * reads (`readMsgSecrets`, `readPromptKey`, `Es256AccessTokens.fromPrivateJwk`, `FileSecretsAdapter`). It RETURNS values to its caller and prints and writes nothing: the init owns the files, their
 * modes and their owners. A name both processes read (`compliance_digest_key`, `msg_recipient_hmac_key`, `identity_email_pepper`, `valkey_password`) is ONE entry with ONE value and both services listed.
 *
 * `origin` tells the init what it may do with the entry:
 *   - `generated`: this stack owns the value; init writes it once and never overwrites a file that exists.
 *   - `external`: the value belongs to a vendor or to an operator (Stripe, Resend's webhook secret, bot tokens). Init NEVER overwrites it. Where a format-valid STARTER exists (`resend_webhook_secret`:
 *     the core reads it whatever the mail provider) `value` carries it, so a rehearsal boots; otherwise `value` is `undefined` and init writes nothing (`selfhost:status` shows it as missing).
 *
 * Not a runtime module: no production entry imports it, so it is not in the images.
 */
export type SecretConsumer = 'core' | 'ops-api';

export interface SecretSetEntry {
  readonly name: string;
  readonly origin: 'generated' | 'external';
  /** Absent for an external secret with no starter. Never a `dev_...` placeholder. */
  readonly value: string | undefined;
  readonly services: readonly SecretConsumer[];
}

export type RandomBytes = (size: number) => Buffer;

type Format = (random: RandomBytes) => string | undefined;

const base64url =
  (size: number): Format =>
  (random) =>
    random(size).toString('base64url');

/** An ES256 private JWK in the shape the token loaders read: kty EC, crv P-256, x, y, d, and a `kid`. */
const es256Jwk =
  (kidPrefix: string): Format =>
  (random) =>
    JSON.stringify({
      ...generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }),
      kid: `${kidPrefix}-${random(6).toString('hex')}`,
    });

const NO_VALUE: Format = () => undefined;

/** The format of every secret of the two processes. A name without an entry is a defect the tests catch (a secret added to an allow-list without a format). */
const GENERATED: Readonly<Record<string, Format>> = {
  app_core_db_password: base64url(24),
  dbos_sys_db_password: base64url(24),
  tel_ingest_login_db_password: base64url(24),
  ops_api_server_db_password: base64url(24),
  valkey_password: base64url(32),
  // MinIO secret keys are 8 to 40 characters: 24 bytes are 32 characters
  s3_secret_access_key: base64url(24),
  s3_ops_read_secret_access_key: base64url(24),
  identity_email_pepper: base64url(32),
  identity_anchor_pepper: base64url(32),
  identity_ip_pepper: base64url(32),
  compliance_digest_key: base64url(32),
  commerce_signal_pepper: base64url(32),
  commerce_mrz_pepper: base64url(32),
  feedback_prompt_hmac_key: base64url(32),
  msg_recipient_hmac_key: base64url(32),
  // exactly 32 bytes in hex: the AES-256-GCM sealing key of guardian and payer addresses
  msg_recipient_seal_key_1: (random) => random(32).toString('hex'),
  unsubscribe_token_key: base64url(32),
  reminder_mute_key: base64url(32),
  telegram_webhook_secret: base64url(32),
  telegram_callback_hmac_key: base64url(32),
  voice_tool_shared_secret: base64url(32),
  ops_audit_ip_hmac_key: base64url(32),
  erasures_export_passphrase: base64url(32),
  jwt_es256_private_jwk: es256Jwk('core'),
  ops_session_es256_private_jwk: es256Jwk('ops'),
  sandbox_job_signing_private_jwk: es256Jwk('sandbox'),
};

const EXTERNAL: Readonly<Record<string, Format>> = {
  // Resend shows `whsec_<base64>`; the core validates and reads it whatever the mail provider, so init starts it in the right format and `selfhost:secret set` replaces it
  resend_webhook_secret: (random) => `whsec_${random(32).toString('base64')}`,
  resend_api_key: NO_VALUE,
  smtp_password: NO_VALUE,
  turnstile_secret_key: NO_VALUE,
  elevenlabs_api_key: NO_VALUE,
  voice_webhook_hmac_secret: NO_VALUE,
  stripe_secret_key: NO_VALUE,
  stripe_webhook_secret: NO_VALUE,
  stripe_ops_read_key: NO_VALUE,
  telegram_bot_token: NO_VALUE,
  ops_alert_bot_token: NO_VALUE,
  ops_alert_chat_id: NO_VALUE,
  openai_api_key: NO_VALUE,
  gemini_api_key: NO_VALUE,
};

const MAX_ATTEMPTS = 8;

/**
 * The random source of one secret, with its answer checked: exactly the bytes asked for, and not one byte repeated (a zero buffer from a broken or stubbed source would otherwise become a key that
 * passes every format check). A caller-supplied `RandomBytes` is untrusted input like any other.
 */
function checkedRandom(name: string, random: RandomBytes): RandomBytes {
  return (size) => {
    const bytes = random(size);
    if (bytes.length !== size)
      throw new RangeError(
        `secret ${name}: the random source returned ${bytes.length} bytes, ${size} were asked for`,
      );
    if (size > 1 && bytes.every((b) => b === bytes[0]))
      throw new RangeError(`secret ${name}: the random source returned ${size} identical bytes`);
    return bytes;
  };
}

/**
 * Is this value drawn again? `FileSecretsAdapter` refuses one that starts `dev_`, `changeme` or `placeholder` (a random value does so about once in two million), a leading `-` reads as an option on a
 * command line, and the msg keys are also refused when they spell a placeholder word anywhere (about once in 400,000 keys), so those are read here by the msg module's own check.
 */
function isDrawnAgain(name: string, value: string): boolean {
  if (isRedrawnSecret(value)) return true;
  if (!isMsgKeyName(name)) return false;
  try {
    assertMsgKey(name, value);
    return false;
  } catch (error) {
    if (error instanceof WeakSecretError) return true;
    throw error;
  }
}

/** A generated value that no process refuses and no command line misreads: drawn again until it is one. */
function freshValue(name: string, format: Format, random: RandomBytes): string | undefined {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const value = format(checkedRandom(name, random));
    if (value === undefined || !isDrawnAgain(name, value)) {
      const minimum = minimumSecretChars(name);
      if (value !== undefined && minimum !== undefined && value.length < minimum)
        throw new RangeError(`secret ${name}: generated ${value.length} characters, the rule is ${minimum}`);
      return value;
    }
  }
  throw new RangeError(
    `secret ${name}: the random source keeps producing placeholder-looking values or a leading '-'`,
  );
}

export function generateSecretSet(
  config: ProdCoreConfig,
  random: RandomBytes = cryptoRandomBytes,
): readonly SecretSetEntry[] {
  const consumers = new Map<string, SecretConsumer[]>();
  // the listener leaves (`http_tls_cert_pem`, `http_tls_key_pem`) are issued by the stack PKI per service, not drawn from a random source: the init writes them from its CA, not from this set
  const issuedByPki: readonly string[] = LISTENER_TLS_SECRETS;
  const note = (names: readonly string[], who: SecretConsumer): void => {
    for (const name of names)
      if (!issuedByPki.includes(name)) consumers.set(name, [...(consumers.get(name) ?? []), who]);
  };
  note(coreSecretNames(config), 'core');
  note(OPS_API_SECRETS, 'ops-api');
  return [...consumers].map(([name, services]) => {
    const generated = GENERATED[name];
    const external = EXTERNAL[name];
    const format = generated ?? external;
    if (format === undefined) throw new RangeError(`secret ${name}: no format is defined for it`);
    return {
      name,
      origin: generated === undefined ? 'external' : 'generated',
      value: freshValue(name, format, random),
      services,
    };
  });
}

/**
 * The job keypair of the doc-sandbox (ADR-003, T8 P6-4). Only the core holds the private half (it signs every job); the sandbox gets the public half and nothing else. A deployment has the pair whether or
 * not document checking is on, because the sandbox service runs either way; `init` keeps a private key that exists and derives the public one from it.
 */
export function freshSandboxJobKey(random: RandomBytes = cryptoRandomBytes): string {
  const value = es256Jwk('sandbox')(random);
  if (value === undefined) throw new RangeError('no sandbox job key could be generated');
  return value;
}

/** A password or key of `bytes` random bytes in base64url, for a name the init draws itself (not one of {@link generateSecretSet}'s), under the same rule. */
export function drawToken(name: string, bytes: number, random: RandomBytes = cryptoRandomBytes): string {
  const value = freshValue(name, base64url(bytes), random);
  if (value === undefined) throw new RangeError(`secret ${name}: nothing was generated`);
  return value;
}

/** The public JWK of a private one (the private member `d` never leaves the input). */
export function publicJwkOf(privateJwk: string): string {
  const jwk = JSON.parse(privateJwk) as { kid?: string };
  const publicKey = createPublicKey(createPrivateKey({ key: jwk as object, format: 'jwk' }));
  return JSON.stringify({
    ...publicKey.export({ format: 'jwk' }),
    ...(jwk.kid === undefined ? {} : { kid: jwk.kid }),
  });
}
