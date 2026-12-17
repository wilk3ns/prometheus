import { EDGE_CLIENT_IP_HEADER } from '@prometheus/contracts';
import { isIP } from 'node:net';
import { z } from 'zod';
import { ConfigError, type Refusals } from './errors.js';
import { isProduction, type InfraProfile } from './profile.js';

export { EDGE_CLIENT_IP_HEADER, EDGE_COUNTRY_HEADER } from '@prometheus/contracts';

/**
 * ADR-S-T8-07: how the edge terminates TLS and learns the client address. `localhost` is the founder's workstation (the stack's own CA, `*.localhost` names, socket
 * address, no country); `acme` a public domain with automatic certificates; `cloudflare` an origin locked behind Cloudflare.
 */
export const EDGE_MODES = ['localhost', 'acme', 'cloudflare'] as const;
export type EdgeMode = (typeof EDGE_MODES)[number];

export const EdgeModeEnv = z.enum(EDGE_MODES);

/**
 * Does this edge tell the core which country a client address belongs to (`x-prom-country`)? Only a Cloudflare-fronted origin does: `localhost` has no country and `acme` has no
 * trustworthy source (ARCHITECT-GEO-AZURE-RULING s1; Azure runs the same Caddy image with `cloudflare` and Cloudflare in front).
 */
export function edgeSuppliesCountry(mode: EdgeMode): boolean {
  return mode === 'cloudflare';
}

const TEST_STRIPE_KEY = /^(?:sk|rk)_test_/;

/**
 * GEO_SOURCE_REQUIRED_FOR_PAYMENTS: the EU-IP leg of the checkout Non-EU gate (security/01 4.3(b), GR-LEG-001 / GR-TAX-023) needs a country source before a PaymentIntent. A deployment that takes
 * payments, whose edge supplies no country and whose Stripe key is not a test key (`sk_test_` / `rk_test_`; an unknown prefix counts as LIVE) is refused at boot, after the secrets are read.
 * Test keys on a localhost edge stay legal, and so does `acme` with payments off. The key is never put in the message.
 */
export function assertGeoSourceForPayments(
  facts: { readonly payments: boolean; readonly edgeMode: EdgeMode },
  stripeKey: string,
): void {
  if (!facts.payments || edgeSuppliesCountry(facts.edgeMode) || TEST_STRIPE_KEY.test(stripeKey.trim()))
    return;
  throw new ConfigError(
    [
      `EDGE_MODE=${facts.edgeMode}: PAYMENTS=stripe with a live Stripe key needs an edge that supplies the client country (EDGE_MODE=cloudflare); a test key or PAYMENTS=disabled boots without one`,
    ],
    ['GEO_SOURCE_REQUIRED_FOR_PAYMENTS'],
  );
}

/** `*.localhost` (RFC 6761): resolves to loopback in every browser and can never be a public name. */
export function isLocalhostDomain(domain: string): boolean {
  return domain === 'localhost' || domain.endsWith('.localhost');
}

export interface Imprint {
  readonly registryCode: string;
  readonly registeredAddress: string;
  readonly vatNumber: string;
}

const REGISTRY_CODE = /^\d{8}$/;
const VAT_NUMBER = /^(?:NOT_VAT_REGISTERED|EE\d{9})$/;
const PLACEHOLDER_ADDRESS = /\[|XXXX|TODO|placeholder/i;

export const IMPRINT_KEYS = [
  'IMPRINT_REGISTRY_CODE',
  'IMPRINT_REGISTERED_ADDRESS',
  'IMPRINT_VAT_NUMBER',
] as const;

/** Why each of the three values is not valid (an unset value is "not valid" too). Pure and shared by the core and the edge entry script (A1 H-9). */
export function imprintProblems(env: Readonly<Record<string, string | undefined>>): string[] {
  const code = env['IMPRINT_REGISTRY_CODE']?.trim() ?? '';
  const address = env['IMPRINT_REGISTERED_ADDRESS']?.trim() ?? '';
  const vat = env['IMPRINT_VAT_NUMBER']?.trim() ?? '';
  const problems: string[] = [];
  if (!REGISTRY_CODE.test(code)) problems.push('IMPRINT_REGISTRY_CODE: must be 8 digits');
  if (address.length < 10 || PLACEHOLDER_ADDRESS.test(address))
    problems.push('IMPRINT_REGISTERED_ADDRESS: at least 10 characters and no placeholder text');
  if (!VAT_NUMBER.test(vat))
    problems.push('IMPRINT_VAT_NUMBER: NOT_VAT_REGISTERED or EE followed by 9 digits');
  return problems;
}

/**
 * A1 H-9: a public domain (EDGE_MODE other than `localhost`, or a name outside `.localhost`) must carry a valid imprint, otherwise
 * `IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN`. On the founder's workstation unset values are allowed (the pages render the localized "Corporate Registration
 * Pending" line); a value that IS set must still be valid, so a half-typed address is never printed. Returns the imprint, or `undefined` when none is set.
 */
export function resolveImprint(
  env: Readonly<Record<string, string | undefined>>,
  where: { readonly edgeMode: EdgeMode | undefined; readonly domain: string },
  refusals: Refusals,
): Imprint | undefined {
  const publicDomain = where.edgeMode !== 'localhost' || !isLocalhostDomain(where.domain);
  const problems = imprintProblems(env);
  const anySet = IMPRINT_KEYS.some((k) => (env[k]?.trim() ?? '') !== '');
  if (publicDomain) {
    for (const p of problems) refusals.add('IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN', p);
  } else if (anySet) {
    for (const p of problems) {
      const key = p.slice(0, p.indexOf(':'));
      if ((env[key]?.trim() ?? '') !== '') refusals.addPlain(p);
    }
  }
  return problems.length === 0
    ? {
        registryCode: env['IMPRINT_REGISTRY_CODE']?.trim() ?? '',
        registeredAddress: env['IMPRINT_REGISTERED_ADDRESS']?.trim() ?? '',
        vatNumber: env['IMPRINT_VAT_NUMBER']?.trim() ?? '',
      }
    : undefined;
}

/**
 * H-2 (early read R1): on every production profile the core and the ops-api name the header the edge writes, and it is the one header of the contract (`x-prom-client-ip`, ruling GEO-AZURE s2).
 * Unset would mean the socket address: every student behind the edge would share one rate-limit bucket and one identity IP hash. Any other name is a header a client could send (the edge
 * writes only its own two). The dev-test profile keeps its free choice (its ITs send `cf-connecting-ip`).
 */
export function checkClientIpHeader(
  profile: InfraProfile,
  header: string | undefined,
  refusals: Refusals,
): void {
  if (!isProduction(profile)) return;
  if (header === undefined)
    refusals.add(
      'CLIENT_IP_HEADER_REQUIRED',
      `CLIENT_IP_HEADER: required when INFRA_PROFILE=${profile} (set it to ${EDGE_CLIENT_IP_HEADER})`,
    );
  else if (header.toLowerCase() !== EDGE_CLIENT_IP_HEADER)
    refusals.add(
      'CLIENT_IP_HEADER_INVALID',
      `CLIENT_IP_HEADER: must be ${EDGE_CLIENT_IP_HEADER} when INFRA_PROFILE=${profile}`,
    );
}

/** Why a required address was refused: no value, more than one value, or one that is no IP literal. */
export type ClientAddressFault = 'missing' | 'multiple' | 'invalid';

/** An IP literal is at most 45 characters (IPv6 with an embedded IPv4); a longer value is no address, never a truncated one. */
const MAX_ADDRESS_LENGTH = 64;

/**
 * Exactly one IP literal after trimming (`node:net` `isIP`). The edge REPLACES the header with one value, so a list means something else wrote it: it is refused,
 * the rightmost entry is not taken. A port, a name and an over-long value are no IP literal. The rule looks at nothing else: no country, no range, no reputation
 * (a private address passes; founder directive of 2026-12-17: anyone anywhere can pay).
 */
export function strictClientAddress(raw: string | undefined): {
  readonly address?: string;
  readonly fault?: ClientAddressFault;
} {
  const value = raw?.trim();
  if (value === undefined || value === '') return { fault: 'missing' };
  if (value.includes(',')) return { fault: 'multiple' };
  if (value.length > MAX_ADDRESS_LENGTH || isIP(value) === 0) return { fault: 'invalid' };
  return { address: value };
}
