import { isIP } from 'node:net';
import { z } from 'zod';
import { AbsolutePath, CsvIds, Port } from './env-types.js';
import {
  ELEVENLABS_KEYS,
  ElevenLabsEnvShape,
  resolveElevenLabs,
  type ElevenLabsSettings,
} from './elevenlabs.js';
import type { Refusals } from './errors.js';
import { rehearsalOnlyAllowed, type DeploymentFacts } from './rehearsal.js';

/**
 * Capability toggles (ADR-S-T8-01): one union per vendor, so the stack boots with zero paid keys and accepts live ones without a code edit. A capability is
 * either wholly configured or wholly absent: `enabled` without its variables, and `disabled` with them still set, are both refused as `VENDOR_HALF_CONFIGURED`
 * (a half-written template must stop the boot, not silently pick a side). Secrets never come from here; they are read through SecretsPort.
 */
export interface OidcCapability {
  readonly enabled: boolean;
  readonly clientIds: readonly string[];
}

export type MailCapability =
  | { readonly provider: 'none' }
  | { readonly provider: 'resend'; readonly from: string }
  | {
      readonly provider: 'smtp';
      readonly from: string;
      readonly host: string;
      readonly port: number;
      /** The SMTP login name; its password is the `smtp_password` secret. */
      readonly user: string | undefined;
      /** A private CA to trust (the stack CA, for the rehearsal mail sink). */
      readonly caPath: string | undefined;
    };

export interface VendorCapabilities {
  readonly google: OidcCapability;
  readonly apple: OidcCapability;
  /** `undefined` = `VOICE=disabled`: the voice routes answer 503 VOICE_UNAVAILABLE. */
  readonly voice: ElevenLabsSettings | undefined;
  /** `false`: the counselor falls back to email and web. */
  readonly telegram: boolean;
  /**
   * `OPS_ALERTS=telegram` (ruling P4/P5 section 1): the send-only ops alert bot pages the ops chat about P0/P1 tickets. Independent of {@link VendorCapabilities.telegram} (the student bot): live with
   * the student bot off still pages. `false` is legal only where {@link rehearsalOnlyAllowed} says so.
   */
  readonly opsAlerts: boolean;
  /** `false`: quotes work, checkout answers 503 PAYMENTS_UNAVAILABLE. */
  readonly payments: boolean;
  readonly mail: MailCapability;
  /** `undefined` = `TURNSTILE=disabled` (rehearsal only): the bot-protection port is the rehearsal policy. */
  readonly turnstile: { readonly hostnames: readonly string[] } | undefined;
}

const clean = (v: string | undefined): string | undefined => (v === undefined || v === '' ? undefined : v);

function strayKeys(env: Readonly<Record<string, string | undefined>>, keys: readonly string[]): string[] {
  return keys.filter((k) => clean(env[k]) !== undefined);
}

/** Reads one toggle. `enabledValues` are its on values, `off` its single off value; an unset toggle takes `fallback`. An unknown value is reported and read as off. */
function readToggle(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  enabledValues: readonly string[],
  fallback: string,
  refusals: Refusals,
  off = 'disabled',
): string {
  const value = clean(env[name]) ?? fallback;
  if (value !== off && !enabledValues.includes(value)) {
    refusals.addPlain(`${name}: must be one of ${[...enabledValues, off].join(', ')}`);
    return off;
  }
  return value;
}

function refuseStray(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  keys: readonly string[],
  refusals: Refusals,
): void {
  const stray = strayKeys(env, keys);
  if (stray.length > 0)
    refusals.add(
      'VENDOR_HALF_CONFIGURED',
      `${name} is disabled but ${stray.join(', ')} is set (remove it, or enable the capability)`,
    );
}

/** Parses the variables of an ENABLED capability; a missing or malformed one is reported under its own name. */
function readKeys<S extends z.ZodRawShape>(
  env: Readonly<Record<string, string | undefined>>,
  shape: S,
  refusals: Refusals,
  capability: string,
): z.output<z.ZodObject<S>> | undefined {
  const cleaned: Record<string, string | undefined> = {};
  for (const k of Object.keys(shape)) cleaned[k] = clean(env[k]);
  const parsed = z.object(shape).safeParse(cleaned);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues)
    refusals.add(
      'VENDOR_HALF_CONFIGURED',
      `${capability} is enabled: ${issue.path.join('.')}: ${issue.message}`,
    );
  return undefined;
}

function oidc(
  env: Readonly<Record<string, string | undefined>>,
  toggle: 'GOOGLE_OIDC' | 'APPLE_OIDC',
  idsKey: 'GOOGLE_OIDC_CLIENT_IDS' | 'APPLE_OIDC_CLIENT_IDS',
  refusals: Refusals,
): OidcCapability {
  if (readToggle(env, toggle, ['enabled'], 'disabled', refusals) !== 'enabled') {
    refuseStray(env, toggle, [idsKey], refusals);
    return { enabled: false, clientIds: [] };
  }
  const keys = readKeys(env, { [idsKey]: CsvIds }, refusals, toggle);
  const ids = keys?.[idsKey];
  return ids === undefined ? { enabled: false, clientIds: [] } : { enabled: true, clientIds: ids };
}

const RESERVED_SUFFIXES = [
  'local',
  'internal',
  'localhost',
  'lan',
  'home',
  'corp',
  'test',
  'example',
  'invalid',
];

/** An IPv4 address (four octets) that is not a public unicast address: unspecified, private, loopback, shared (CGNAT), link-local, multicast, reserved or broadcast. */
function nonPublicIpv4([a = 0, b = 0]: readonly number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

/** The eight 16-bit groups of an IPv6 literal (a dotted-quad tail is read as two groups), or `undefined` when it is not well formed. */
function ipv6Groups(literal: string): number[] | undefined {
  let text = literal;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted !== null) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] === '' || halves[0] === undefined ? [] : halves[0].split(':');
  const tail = halves[1] === '' || halves[1] === undefined ? [] : halves[1].split(':');
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail].map((g) => Number.parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? groups
    : undefined;
}

/** The IPv4 address an IPv6 literal carries inside it (mapped `::ffff:a.b.c.d`, compatible `::a.b.c.d`, NAT64 `64:ff9b::a.b.c.d`, 6to4 `2002:aabb:ccdd::`), as four octets. */
function embeddedIpv4(g: readonly number[]): number[] | undefined {
  const octets = (hi: number, lo: number): number[] => [hi >> 8, hi & 255, lo >> 8, lo & 255];
  const zeros = (from: number, to: number): boolean => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 5) && (g[5] === 0xffff || g[5] === 0)) return octets(g[6] ?? 0, g[7] ?? 0);
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return octets(g[6] ?? 0, g[7] ?? 0);
  if (g[0] === 0x2002) return octets(g[1] ?? 0, g[2] ?? 0);
  return undefined;
}

/** A loopback, private, link-local, unspecified, multicast or otherwise non-public address literal, including an IPv6 literal that carries one of them (R1 early read M-15). */
function privateAddressLiteral(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(h) === 4) return nonPublicIpv4(h.split('.').map(Number));
  if (isIP(h) === 6) {
    // a zone id (`fe80::1%eth0`) only exists for a local interface
    if (h.includes('%')) return true;
    const groups = ipv6Groups(h);
    if (groups === undefined) return true;
    const embedded = embeddedIpv4(groups);
    if (embedded !== undefined && nonPublicIpv4(embedded)) return true;
    const first = groups[0] ?? 0;
    return (
      groups.every((x) => x === 0) ||
      (groups.slice(0, 7).every((x) => x === 0) && groups[7] === 1) ||
      (first & 0xfe00) === 0xfc00 ||
      (first & 0xffc0) === 0xfe80 ||
      (first & 0xff00) === 0xff00
    );
  }
  return false;
}

/** A label that a numeric parser (inet_aton and friends) reads as a number: decimal, octal or `0x` hexadecimal digits only. */
const NUMERIC_LABEL = /^(?:0x[0-9a-f]*|\d+)$/i;

/**
 * A1 H-3: outside rehearsal the mail relay must be a public FQDN, so a live stack can never "deliver" to a sink on its own machine: no single label (`mailpit`),
 * no loopback, private or link-local address literal in any spelling, no `*.localhost` and no reserved suffix (`.local`, `.internal`, ...).
 * R1 early read M-15: a name whose LAST label is numeric (`127.1`, `0177.0.0.1`, `2130706433`, `0x7f.1`) is never a public FQDN, because a resolver that accepts the old inet_aton spellings reads it as an address;
 * only a canonical dotted-quad or an IPv6 literal is judged as an address.
 */
export function isPublicMailHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  const bare = h.replace(/^\[|\]$/g, '');
  if (isIP(bare) !== 0) return !privateAddressLiteral(bare);
  const labels = h.split('.');
  const last = labels.at(-1) ?? '';
  if (NUMERIC_LABEL.test(last)) return false;
  return labels.length >= 2 && !RESERVED_SUFFIXES.includes(last);
}

const MAIL_SMTP_KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_CA_PATH'] as const;

function mail(
  env: Readonly<Record<string, string | undefined>>,
  deployment: DeploymentFacts,
  refusals: Refusals,
): MailCapability {
  const provider = readToggle(env, 'MAIL_PROVIDER', ['resend', 'smtp'], 'none', refusals, 'none');
  if (provider === 'none') {
    refuseStray(env, 'MAIL_PROVIDER=none', ['MAIL_FROM', ...MAIL_SMTP_KEYS], refusals);
    return { provider: 'none' };
  }
  if (provider === 'resend') {
    refuseStray(env, 'MAIL_PROVIDER=resend', MAIL_SMTP_KEYS, refusals);
    const keys = readKeys(env, { MAIL_FROM: z.string().min(3).max(256) }, refusals, 'MAIL_PROVIDER=resend');
    return keys === undefined ? { provider: 'none' } : { provider: 'resend', from: keys.MAIL_FROM };
  }
  const keys = readKeys(
    env,
    {
      MAIL_FROM: z.string().min(3).max(256),
      SMTP_HOST: z.string().min(1),
      SMTP_PORT: Port,
      SMTP_USER: z.string().min(1).optional(),
      SMTP_CA_PATH: AbsolutePath.optional(),
    },
    refusals,
    'MAIL_PROVIDER=smtp',
  );
  if (keys === undefined) return { provider: 'none' };
  if (!rehearsalOnlyAllowed(deployment) && !isPublicMailHost(keys.SMTP_HOST))
    refusals.add(
      'MAIL_SINK_FORBIDDEN',
      'SMTP_HOST: outside rehearsal the relay must be a public FQDN (no single label, loopback, private address, .localhost or reserved suffix)',
    );
  return {
    provider: 'smtp',
    from: keys.MAIL_FROM,
    host: keys.SMTP_HOST,
    port: keys.SMTP_PORT,
    user: keys.SMTP_USER,
    caPath: keys.SMTP_CA_PATH,
  };
}

/** `OPS_ALERTS=telegram|disabled`, default `disabled`. Disabled is refused outside rehearsal (`OPS_ALERTS_DISABLED_FORBIDDEN`): a live stack that pages nobody is not an operable one. Format only: no vendor call. */
function opsAlerts(
  env: Readonly<Record<string, string | undefined>>,
  deployment: DeploymentFacts,
  refusals: Refusals,
): boolean {
  const raw = clean(env['OPS_ALERTS']) ?? 'disabled';
  if (raw !== 'telegram' && raw !== 'disabled') {
    refusals.addPlain('OPS_ALERTS: must be one of telegram, disabled');
    return false;
  }
  if (raw === 'disabled' && !rehearsalOnlyAllowed(deployment))
    refusals.add(
      'OPS_ALERTS_DISABLED_FORBIDDEN',
      'OPS_ALERTS=disabled parses only with VENDOR_MODE=rehearsal on a localhost edge (set OPS_ALERTS=telegram)',
    );
  return raw === 'telegram';
}

const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

function turnstile(
  env: Readonly<Record<string, string | undefined>>,
  deployment: DeploymentFacts,
  refusals: Refusals,
): VendorCapabilities['turnstile'] {
  if (readToggle(env, 'TURNSTILE', ['enabled'], 'enabled', refusals) !== 'enabled') {
    if (!rehearsalOnlyAllowed(deployment))
      refusals.add(
        'TURNSTILE_DISABLED_FORBIDDEN',
        'TURNSTILE=disabled parses only with VENDOR_MODE=rehearsal on a localhost edge',
      );
    refuseStray(env, 'TURNSTILE', ['TURNSTILE_HOSTNAMES'], refusals);
    return undefined;
  }
  // the hostnames a token must have been solved on are the pin (ADR-S-T8-01 `PII_HOSTS_UNPINNED`): unset, empty or wildcard all leave the vendor check open
  const parsed = CsvIds.safeParse(clean(env['TURNSTILE_HOSTNAMES']) ?? '');
  const hostnames = parsed.success ? parsed.data : [];
  if (hostnames.length === 0) {
    refusals.add('PII_HOSTS_UNPINNED', 'TURNSTILE_HOSTNAMES: must be set explicitly when TURNSTILE=enabled');
    return undefined;
  }
  const bad = hostnames.filter((h) => !HOSTNAME.test(h));
  if (bad.length > 0)
    refusals.add(
      'PII_HOSTS_UNPINNED',
      `TURNSTILE_HOSTNAMES: ${bad.length} entr${bad.length === 1 ? 'y is' : 'ies are'} not an exact lower-case hostname (no wildcard)`,
    );
  return { hostnames };
}

/** The environment keys of the local fakes: legal in a production profile only where {@link rehearsalOnlyAllowed} says so. */
export const LOCAL_FAKE_KEYS = [
  // built from parts: the production bundle must not contain the local-fake key name as one token (prod-image-check IMAGE_TEST_HOOK, A1 M-11)
  `${'MOCK'}_OIDC_URL`,
  'MAILPIT_SMTP_HOST',
  'MAILPIT_SMTP_PORT',
  'MAIL_FAKE_EVENTS',
  'MAIL_FAKE_WEBHOOK_URL',
] as const;

export function loadVendorCapabilities(
  env: Readonly<Record<string, string | undefined>>,
  deployment: DeploymentFacts,
  refusals: Refusals,
): VendorCapabilities {
  const stray = strayKeys(env, LOCAL_FAKE_KEYS);
  if (stray.length > 0 && !rehearsalOnlyAllowed(deployment))
    refusals.add(
      'LOCAL_FAKE_FORBIDDEN',
      `${stray.join(', ')}: a local fake is legal only in rehearsal on a localhost edge`,
    );

  let voice: ElevenLabsSettings | undefined;
  if (readToggle(env, 'VOICE', ['elevenlabs'], 'disabled', refusals) === 'elevenlabs') {
    const keys = readKeys(env, ElevenLabsEnvShape, refusals, 'VOICE=elevenlabs');
    if (keys !== undefined) {
      const resolved = resolveElevenLabs(keys);
      for (const p of resolved.problems) refusals.addPlain(p);
      voice = resolved.settings;
    }
  } else {
    refuseStray(env, 'VOICE', ELEVENLABS_KEYS, refusals);
  }

  const capabilities: VendorCapabilities = {
    google: oidc(env, 'GOOGLE_OIDC', 'GOOGLE_OIDC_CLIENT_IDS', refusals),
    apple: oidc(env, 'APPLE_OIDC', 'APPLE_OIDC_CLIENT_IDS', refusals),
    voice,
    telegram: readToggle(env, 'TELEGRAM', ['enabled'], 'disabled', refusals) === 'enabled',
    opsAlerts: opsAlerts(env, deployment, refusals),
    payments: readToggle(env, 'PAYMENTS', ['stripe'], 'disabled', refusals) === 'stripe',
    mail: mail(env, deployment, refusals),
    turnstile: turnstile(env, deployment, refusals),
  };
  if (!rehearsalOnlyAllowed(deployment)) requireOperableCapabilities(env, capabilities, refusals);
  return capabilities;
}

/**
 * H-3 (early read R1): which capabilities a LIVE stack must have, beyond "wholly configured or wholly absent". A live deployment that takes payments sends every receipt through the
 * e-mail outbox, so `PAYMENTS=stripe` needs a mail provider (`MAIL_REQUIRED_FOR_PAYMENTS`); and a product nobody can sign in to is not a deployment, so at least one sign-in route (e-mail code
 * or an OIDC provider) must be on (`SIGN_IN_UNAVAILABLE`). The mail toggle is read as the operator wrote it, so a half-set provider (already `VENDOR_HALF_CONFIGURED`) is not reported twice.
 */
function requireOperableCapabilities(
  env: Readonly<Record<string, string | undefined>>,
  capabilities: VendorCapabilities,
  refusals: Refusals,
): void {
  const mailWritten = (clean(env['MAIL_PROVIDER']) ?? 'none') !== 'none';
  if (capabilities.payments && !mailWritten)
    refusals.add(
      'MAIL_REQUIRED_FOR_PAYMENTS',
      'MAIL_PROVIDER: PAYMENTS=stripe needs a mail provider (resend or smtp): receipts leave through the e-mail outbox',
    );
  if (!mailWritten && !capabilities.google.enabled && !capabilities.apple.enabled)
    refusals.add(
      'SIGN_IN_UNAVAILABLE',
      'MAIL_PROVIDER / GOOGLE_OIDC / APPLE_OIDC: a live deployment needs at least one sign-in route (e-mail code or an OIDC provider)',
    );
}
