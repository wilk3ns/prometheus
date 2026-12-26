import { X509Certificate, createPrivateKey } from 'node:crypto';
import {
  EDGE_CLIENT_IP_HEADER,
  EDGE_COUNTRY_HEADER,
  EDGE_MODES,
  Refusals,
  loadDeployment,
  resolveImprint,
  type EdgeMode,
  type VendorMode,
} from '@prometheus/config';
import { MAX_UPLOAD_BYTES } from '@prometheus/contracts';
import { trustedProxiesFor } from '@prometheus/edge-render/trust.mjs';
import { servedHosts, type Vendors } from '@prometheus/edge-render/matrix.mjs';
import { EdgeConfigError } from '@prometheus/edge-render/errors.mjs';
import { parseRuntimeConfig, type RuntimeConfig } from '@prometheus/runtime-config';
import { Issues } from './errors.js';
import type { FileProbe } from './files.js';

type Env = Readonly<Record<string, string | undefined>>;

export type VoiceRegion = 'EU' | 'GLOBAL';

/** Everything the edge decided from its environment and files, before it touches a disk or starts a process. */
export interface EdgePlan {
  readonly profile: 'self-hosted' | 'azure';
  readonly mode: EdgeMode;
  readonly vendorMode: VendorMode;
  readonly domain: string;
  readonly publicPort: number;
  readonly tls: { readonly cert: string; readonly key: string } | undefined;
  readonly acmeEmail: string | undefined;
  readonly upstreamCa: string;
  readonly upstreams: {
    readonly core: string;
    readonly 'ops-api': string;
    readonly ssr: string;
    readonly blob: string;
  };
  readonly trustedProxies: readonly string[];
  readonly vendors: Vendors;
  readonly voiceRegion: VoiceRegion | undefined;
  readonly uploadMaxBytes: number;
  /** The object store of the profile, as the core composes it. */
  readonly blobStore: 's3' | 'azure-blob';
  readonly headers: { readonly clientIp: string; readonly country: string };
  /** The deployment's public config, validated: what `/runtime-config.js` carries. */
  readonly runtime: RuntimeConfig;
}

/** The defaults of the compose network names (ADR-S-T8-07); a deployment with other names sets the variables. */
export const DEFAULTS = Object.freeze({
  tlsCert: '/run/prometheus/secrets/edge_tls_cert.pem',
  tlsKey: '/run/prometheus/secrets/edge_tls_key.pem',
  upstreamCa: '/run/prometheus/pki/stack-ca.pem',
  core: 'https://core:8787',
  opsApi: 'https://ops-api:8788',
  ssr: 'https://web-ssr:7111',
  blob: 'https://minio:9000',
});

const clean = (v: string | undefined): string | undefined =>
  v === undefined || v.trim() === '' ? undefined : v.trim();
/** The key file of a certificate is read by the edge's own uid only (0400 or 0440, the secrets adapter's rule); not checked where the platform has no such modes. */
const KEY_MODES = [0o400, 0o440];
const WARN_DAYS = 30;
const AZURE_BLOB_UPSTREAM = /^https:\/\/[a-z0-9]{3,24}\.blob\.core\.windows\.net:443$/;

/** `NAME=on|disabled` as the core reads it; anything else is a refusal. */
function toggle(env: Env, name: string, on: string, fallback: 'on' | 'off', issues: Issues): boolean {
  const value = clean(env[name]);
  if (value === undefined) return fallback === 'on';
  if (value === on) return true;
  if (value === 'disabled') return false;
  issues.add('EDGE_CONFIG_INVALID', `${name}: must be ${on} or disabled`);
  return false;
}

/**
 * A public value that belongs to a capability: required when the capability is on, refused when it is off (`VENDOR_HALF_CONFIGURED`, as the core refuses a half-written toggle).
 * Its SHAPE is checked once, by the runtime-config validator; here only presence.
 */
function publicValue(
  env: Env,
  name: string,
  capability: string,
  enabled: boolean,
  issues: Issues,
): string | null {
  const value = clean(env[name]);
  if (enabled && value === undefined) {
    issues.add('VENDOR_HALF_CONFIGURED', `${capability} is enabled: ${name} is required`);
    return null;
  }
  if (!enabled && value !== undefined) {
    issues.add(
      'VENDOR_HALF_CONFIGURED',
      `${capability} is disabled but ${name} is set (remove it, or enable the capability)`,
    );
    return null;
  }
  return value ?? null;
}

function port(raw: string | undefined, issues: Issues): number {
  if (raw === undefined) return 443;
  const n = /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
  if (n < 1 || n > 65535) {
    issues.add('EDGE_PORT_INVALID', 'EDGE_PUBLIC_HTTPS_PORT: must be an integer from 1 to 65535');
    return 443;
  }
  return n;
}

/**
 * The static leaf certificate (A1 M-8): it must parse, be valid now, cover EVERY name the edge serves and match its key; the key file must not be readable by anyone but its owner.
 * Returns the days left, for the warning of the entry.
 */
export function checkTlsFiles(
  tls: { cert: string; key: string },
  domain: string,
  files: FileProbe,
  now: Date,
  issues: Issues,
  checkModes: boolean,
): number | undefined {
  const cert = files.read(tls.cert);
  const key = files.read(tls.key);
  const certInfo = files.inspect(tls.cert);
  const keyInfo = files.inspect(tls.key);
  if (certInfo?.isFile !== true || cert === undefined)
    issues.add('EDGE_TLS_FILE_MISSING', 'EDGE_TLS_CERT_FILE: not a readable file');
  if (keyInfo?.isFile !== true || key === undefined)
    issues.add('EDGE_TLS_FILE_MISSING', 'EDGE_TLS_KEY_FILE: not a readable file');
  if (cert === undefined || key === undefined || keyInfo === undefined) return undefined;
  if (checkModes && !KEY_MODES.includes(keyInfo.mode))
    issues.add('EDGE_TLS_KEY_MODE', 'EDGE_TLS_KEY_FILE: the mode must be 0400 or 0440');
  try {
    const leaf = new X509Certificate(cert);
    const missing = servedHosts(domain).filter((host) => leaf.checkHost(host) === undefined);
    if (missing.length > 0)
      issues.add(
        'EDGE_TLS_CERT_INVALID',
        `EDGE_TLS_CERT_FILE: the certificate does not cover ${missing.join(', ')}`,
      );
    if (now < new Date(leaf.validFrom) || now > new Date(leaf.validTo))
      issues.add('EDGE_TLS_CERT_INVALID', 'EDGE_TLS_CERT_FILE: the certificate is not valid now');
    if (!leaf.checkPrivateKey(createPrivateKey(key)))
      issues.add('EDGE_TLS_CERT_INVALID', 'EDGE_TLS_KEY_FILE: the key does not belong to the certificate');
    return Math.floor((new Date(leaf.validTo).getTime() - now.getTime()) / 86_400_000);
  } catch {
    issues.add(
      'EDGE_TLS_CERT_INVALID',
      'EDGE_TLS_CERT_FILE / EDGE_TLS_KEY_FILE: not a PEM certificate and key',
    );
    return undefined;
  }
}

export interface PlanResult {
  readonly plan: EdgePlan;
  /** Days until the static certificate expires (undefined for ACME). The entry warns below {@link WARN_DAYS}. */
  readonly certDaysLeft: number | undefined;
}

/**
 * Reads the whole environment of one start (ADR-S-T8-07, the architect rulings P4/P5 and GEO-AZURE) and refuses, with every code at once, anything wrong:
 * the deployment facts (`loadDeployment`: vendor mode, edge mode, rehearsal locks), the IMPRINT gate (`resolveImprint`, the core's own function), the TLS inputs, the upstreams,
 * the trusted proxies and the public values of the web apps. Pure over its inputs.
 */
export function readEdgePlan(
  env: Env,
  files: FileProbe,
  now: Date,
  options: { checkModes: boolean },
): PlanResult {
  const issues = new Issues();
  const profileRaw = clean(env['INFRA_PROFILE']);
  if (profileRaw !== 'self-hosted' && profileRaw !== 'azure')
    issues.add('EDGE_CONFIG_INVALID', 'INFRA_PROFILE: must be self-hosted or azure');
  const profile = profileRaw === 'azure' ? 'azure' : 'self-hosted';

  const refusals = new Refusals();
  const deployment = loadDeployment(env, profile, refusals, { edgeModeRequired: true });
  issues.absorb(() => refusals.throwIfAny());
  const mode = deployment.edgeMode;
  const domain = deployment.domain;
  if (mode === undefined || !EDGE_MODES.includes(mode) || domain === undefined) {
    if (domain === undefined) issues.add('EDGE_CONFIG_INVALID', 'PUBLIC_BASE_DOMAIN: required');
    issues.throwIfAny();
    throw new EdgeConfigError('EDGE_CONFIG_INVALID', 'EDGE_MODE or PUBLIC_BASE_DOMAIN is missing');
  }

  const imprintRefusals = new Refusals();
  resolveImprint(env, { edgeMode: mode, domain }, imprintRefusals);
  issues.absorb(() => imprintRefusals.throwIfAny());

  const publicPort = port(clean(env['EDGE_PUBLIC_HTTPS_PORT']), issues);
  const suffix = publicPort === 443 ? '' : `:${String(publicPort)}`;

  // TLS: a static certificate on `localhost` and `cloudflare`, the edge's own ACME account on `acme`
  const certPath = clean(env['EDGE_TLS_CERT_FILE']);
  const keyPath = clean(env['EDGE_TLS_KEY_FILE']);
  const acmeEmail = clean(env['ACME_EMAIL']);
  let tls: EdgePlan['tls'];
  let certDaysLeft: number | undefined;
  if (mode === 'acme') {
    if (acmeEmail === undefined)
      issues.add('EDGE_TLS_INPUT_INVALID', 'ACME_EMAIL: required when EDGE_MODE=acme');
    if (certPath !== undefined || keyPath !== undefined)
      issues.add(
        'EDGE_TLS_INPUT_INVALID',
        'EDGE_TLS_CERT_FILE / EDGE_TLS_KEY_FILE: EDGE_MODE=acme obtains its own certificates',
      );
  } else {
    if (acmeEmail !== undefined)
      issues.add('EDGE_TLS_INPUT_INVALID', `ACME_EMAIL: not an input of EDGE_MODE=${mode}`);
    tls = { cert: certPath ?? DEFAULTS.tlsCert, key: keyPath ?? DEFAULTS.tlsKey };
    certDaysLeft = checkTlsFiles(tls, domain, files, now, issues, options.checkModes);
  }

  const upstreamCa = clean(env['EDGE_UPSTREAM_CA_FILE']) ?? DEFAULTS.upstreamCa;
  const caText = files.read(upstreamCa);
  try {
    if (caText === undefined) throw new Error('missing');
    new X509Certificate(caText);
  } catch {
    issues.add(
      'EDGE_TLS_FILE_MISSING',
      'EDGE_UPSTREAM_CA_FILE: not a readable PEM certificate (the stack CA)',
    );
  }
  const upstreams = {
    core: clean(env['EDGE_UPSTREAM_CORE']) ?? DEFAULTS.core,
    'ops-api': clean(env['EDGE_UPSTREAM_OPS_API']) ?? DEFAULTS.opsApi,
    ssr: clean(env['EDGE_UPSTREAM_SSR']) ?? DEFAULTS.ssr,
    blob: clean(env['EDGE_UPSTREAM_BLOB']) ?? DEFAULTS.blob,
  };

  if (profile === 'azure' && !AZURE_BLOB_UPSTREAM.test(upstreams.blob))
    issues.add(
      'EDGE_UPSTREAM_INVALID',
      'EDGE_UPSTREAM_BLOB: must be https://<account>.blob.core.windows.net:443 when INFRA_PROFILE=azure',
    );

  let trustedProxies: readonly string[] = [];
  try {
    trustedProxies = trustedProxiesFor({ mode, profile, value: env['EDGE_TRUSTED_PROXY_CIDRS'] });
  } catch (error) {
    if (!(error instanceof EdgeConfigError)) throw error;
    issues.add(error.code, error.detail);
  }

  // the capabilities, with the same names and values the core reads (one shared environment block in compose)
  const stripe = toggle(env, 'PAYMENTS', 'stripe', 'off', issues);
  const turnstile = toggle(env, 'TURNSTILE', 'enabled', 'on', issues);
  const voice = toggle(env, 'VOICE', 'elevenlabs', 'off', issues);
  const telegram = toggle(env, 'TELEGRAM', 'enabled', 'off', issues);
  const google = toggle(env, 'GOOGLE_OIDC', 'enabled', 'off', issues);
  const apple = toggle(env, 'APPLE_OIDC', 'enabled', 'off', issues);
  const regionRaw = clean(env['VOICE_REGION']);
  let voiceRegion: VoiceRegion | undefined;
  if (voice) {
    if (regionRaw === 'EU' || regionRaw === 'GLOBAL') voiceRegion = regionRaw;
    else
      issues.add('VENDOR_HALF_CONFIGURED', 'VOICE=elevenlabs is enabled: VOICE_REGION must be EU or GLOBAL');
  } else if (regionRaw !== undefined) {
    issues.add(
      'VENDOR_HALF_CONFIGURED',
      'VOICE is disabled but VOICE_REGION is set (remove it, or enable the capability)',
    );
  }
  const values = {
    v: 1 as const,
    domain,
    origins: {
      site: `https://${domain}${suffix}`,
      app: `https://app.${domain}${suffix}`,
      pay: `https://pay.${domain}${suffix}`,
      ops: `https://ops.${domain}${suffix}`,
      blob: `https://blob.${domain}${suffix}`,
    },
    vendorMode: deployment.vendorMode,
    googleClientId: publicValue(env, 'GOOGLE_OIDC_WEB_CLIENT_ID', 'GOOGLE_OIDC', google, issues),
    appleClientId: publicValue(env, 'APPLE_OIDC_WEB_CLIENT_ID', 'APPLE_OIDC', apple, issues),
    turnstileSiteKey: publicValue(env, 'TURNSTILE_SITE_KEY', 'TURNSTILE', turnstile, issues),
    stripePublishableKey: publicValue(env, 'STRIPE_PUBLISHABLE_KEY', 'PAYMENTS', stripe, issues),
    voice,
    telegramBot: publicValue(env, 'TELEGRAM_BOT_USERNAME', 'TELEGRAM', telegram, issues),
  };
  let runtime: RuntimeConfig | undefined;
  try {
    runtime = parseRuntimeConfig(values);
  } catch (error) {
    issues.add('EDGE_RUNTIME_CONFIG_INVALID', error instanceof Error ? error.message : 'invalid');
  }

  issues.throwIfAny();
  if (runtime === undefined) throw new EdgeConfigError('EDGE_RUNTIME_CONFIG_INVALID', 'unreachable');
  return {
    certDaysLeft,
    plan: {
      profile,
      mode,
      vendorMode: deployment.vendorMode,
      domain,
      publicPort,
      tls,
      acmeEmail,
      upstreamCa,
      upstreams,
      trustedProxies,
      vendors: { stripe, turnstile, google, apple, voice },
      voiceRegion,
      uploadMaxBytes: MAX_UPLOAD_BYTES,
      blobStore: profile === 'azure' ? 'azure-blob' : 's3',
      headers: { clientIp: EDGE_CLIENT_IP_HEADER, country: EDGE_COUNTRY_HEADER },
      runtime,
    },
  };
}

export const CERT_WARN_DAYS = WARN_DAYS;
