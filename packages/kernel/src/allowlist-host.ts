import { domainToASCII } from 'node:url';
import { isIP } from 'node:net';

/**
 * The policy of a host that the founder puts on the official-domain allow-list (COMM-ARCH-T6-OPTION-B section 3.2 item 1). The allow-list is a security boundary:
 * the crawler fetches from it (SSRF reach of the curator and of the proxy egress) and the Counselor / Intake URL validators let a student see links to it
 * (phishing). So a host is accepted only when it is a REGISTRABLE name nobody else can mint a sibling of, and never one of ours.
 *
 * Pure and shared: the ops-api checks it before a challenge is stored, the wiki-curator checks it again before it writes the row (a compromised ops-api
 * cannot widen the policy), and both read this one function.
 */
export type AllowlistHostRefusal =
  | 'HOST_SYNTAX'
  | 'HOST_NOT_NORMALISED'
  | 'HOST_SINGLE_LABEL'
  | 'HOST_IP_LITERAL'
  | 'HOST_RESERVED_NAME'
  | 'HOST_PUBLIC_SUFFIX'
  | 'HOST_OWN_DOMAIN'
  | 'HOST_SHARED_HOSTING';

export type AllowlistHostVerdict =
  { readonly ok: true; readonly host: string } | { readonly ok: false; readonly code: AllowlistHostRefusal };

export interface AllowlistHostOptions {
  /** Our own domain (`publicBaseDomain`): neither it nor any subdomain of it may be allow-listed. */
  readonly publicBaseDomain: string;
  /** The local fixture hosts (`LOCAL_FIXTURE_HOSTS`, empty outside `INFRA_PROFILE=local` + `ALLOW_LOCAL_FIXTURE_HOSTS=true`): exact names that skip the registrable-name rules. */
  readonly fixtureHosts?: readonly string[];
}

/** Names that never resolve to a third party's public site. */
const RESERVED_TLDS: ReadonlySet<string> = new Set([
  'local',
  'internal',
  'localhost',
  'arpa',
  'onion',
  'invalid',
  'test',
  'example',
  'lan',
  'home',
  'corp',
]);

/** Shared hosting and CDN suffixes: any tenant can register a sibling, so neither the suffix nor a name under it can be an official domain. */
export const SHARED_HOSTING_SUFFIXES: readonly string[] = [
  'azurewebsites.net',
  'azurecontainerapps.io',
  'blob.core.windows.net',
  'workers.dev',
  'pages.dev',
  'github.io',
  's3.amazonaws.com',
  'cloudfront.net',
  'vercel.app',
  'netlify.app',
];

/** Second-level labels that are public suffixes under almost every country code (`edu.pl`, `com.tr`, `gov.it`). */
const GENERIC_SECOND_LEVEL: ReadonlySet<string> = new Set([
  'com',
  'net',
  'org',
  'edu',
  'gov',
  'mil',
  'co',
  'ac',
  'info',
  'biz',
  'gen',
  'k12',
  'web',
  'name',
  'tv',
  'av',
  'bel',
  'bbs',
  'dr',
  'kep',
  'pol',
  'tel',
  'priv',
  'tm',
  'sport',
  'city',
]);

const LABEL = /^(?:xn--)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A registrable name has a label of its own above the public suffix; `isPublicSuffix` is the embedded approximation of the PSL for the covered countries. */
function isPublicSuffix(labels: readonly string[]): boolean {
  if (labels.length === 1) return true;
  if (labels.length > 2) return false;
  const [first = '', tld = ''] = labels;
  if (tld.length !== 2) return false;
  // `edu.pl`, `com.tr`, `co.hu`; and the Italian province / region codes (`mi.it`, `roma` is longer and registrable)
  return GENERIC_SECOND_LEVEL.has(first) || (tld === 'it' && first.length === 2);
}

const under = (host: string, suffix: string): boolean => host === suffix || host.endsWith(`.${suffix}`);

export function validateAllowlistHost(raw: string, options: AllowlistHostOptions): AllowlistHostVerdict {
  const trimmed = raw.trim();
  if (trimmed === '' || /[\s/\\@:?#[\]]/.test(trimmed)) return { ok: false, code: 'HOST_SYNTAX' };
  const given = trimmed.replace(/\.$/, '');
  const ascii = domainToASCII(given);
  // domainToASCII returns '' for a name UTS #46 refuses; it also reads `0x7f.1` as the address 127.0.0.1, which is refused as what it is
  if (ascii === '') return { ok: false, code: 'HOST_SYNTAX' };
  if (isIP(ascii) !== 0 || /^[0-9.]+$/.test(ascii)) return { ok: false, code: 'HOST_IP_LITERAL' };
  // the caller sends the normalised form (the form the step-up hash is taken over): upper case or a Unicode label is not it
  if (ascii !== given) return { ok: false, code: 'HOST_NOT_NORMALISED' };
  if (options.fixtureHosts?.includes(ascii) === true) return { ok: true, host: ascii };
  const labels = ascii.split('.');
  if (labels.length < 2) return { ok: false, code: 'HOST_SINGLE_LABEL' };
  if (!labels.every((l) => LABEL.test(l))) return { ok: false, code: 'HOST_SYNTAX' };
  const tld = labels[labels.length - 1] ?? '';
  if (RESERVED_TLDS.has(tld)) return { ok: false, code: 'HOST_RESERVED_NAME' };
  if (!/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(tld)) return { ok: false, code: 'HOST_SYNTAX' };
  const own = options.publicBaseDomain.toLowerCase().replace(/\.$/, '');
  if (own !== '' && under(ascii, own)) return { ok: false, code: 'HOST_OWN_DOMAIN' };
  if (SHARED_HOSTING_SUFFIXES.some((s) => under(ascii, s))) return { ok: false, code: 'HOST_SHARED_HOSTING' };
  if (isPublicSuffix(labels)) return { ok: false, code: 'HOST_PUBLIC_SUFFIX' };
  return { ok: true, host: ascii };
}
