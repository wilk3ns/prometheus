import { domainToASCII } from 'node:url';
import { isIP } from 'node:net';
import { publicSuffixOf, type PublicSuffixLookup } from './psl/index.js';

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
  /** The public suffix lookup; the vendored Public Suffix List unless a test supplies its own. */
  readonly suffixLookup?: PublicSuffixLookup;
  /**
   * Only the syntax and the normalisation of the name are checked, not whether it may be ALLOW-LISTED. For the DEACTIVATION of a host that is already on the list:
   * the Public Suffix List is refreshed by reviewed diffs, so a host that was fine when it was added can later become a suffix or a shared-hosting name, and the
   * way to switch it off must not close with it.
   */
  readonly syntaxOnly?: boolean;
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

/** The floor of shared hosting and CDN suffixes (the ten of COMM-ARCH-T6-OPTION-B section 3.2), kept even if the list drops one: any tenant can register a sibling, so neither the suffix nor a name under it can be an official domain. */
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

const LABEL = /^(?:xn--)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const under = (host: string, suffix: string): boolean => host === suffix || host.endsWith(`.${suffix}`);

export function validateAllowlistHost(raw: string, options: AllowlistHostOptions): AllowlistHostVerdict {
  const trimmed = raw.trim();
  if (trimmed === '' || /[\s/\\@:?#[\]]/.test(trimmed)) return { ok: false, code: 'HOST_SYNTAX' };
  // a trailing dot is the same DNS name as without it, but a second spelling of it: the allow-list stores one form, so it is not the normalised one
  if (trimmed.endsWith('.')) return { ok: false, code: 'HOST_NOT_NORMALISED' };
  const ascii = domainToASCII(trimmed);
  // domainToASCII returns '' for a name UTS #46 refuses; it also reads `0x7f.1` as the address 127.0.0.1, which is refused as what it is
  if (ascii === '') return { ok: false, code: 'HOST_SYNTAX' };
  if (isIP(ascii) !== 0 || /^[0-9.]+$/.test(ascii)) return { ok: false, code: 'HOST_IP_LITERAL' };
  // the caller sends the normalised form (the form the step-up hash is taken over): upper case or a Unicode label is not it
  if (ascii !== trimmed) return { ok: false, code: 'HOST_NOT_NORMALISED' };
  if (options.fixtureHosts?.includes(ascii) === true) return { ok: true, host: ascii };
  const labels = ascii.split('.');
  if (!labels.every((l) => LABEL.test(l))) return { ok: false, code: 'HOST_SYNTAX' };
  if (options.syntaxOnly === true) return { ok: true, host: ascii };
  if (labels.length < 2) return { ok: false, code: 'HOST_SINGLE_LABEL' };
  const tld = labels[labels.length - 1] ?? '';
  if (RESERVED_TLDS.has(tld)) return { ok: false, code: 'HOST_RESERVED_NAME' };
  if (!/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(tld)) return { ok: false, code: 'HOST_SYNTAX' };
  const own = options.publicBaseDomain.toLowerCase().replace(/\.$/, '');
  if (own !== '' && under(ascii, own)) return { ok: false, code: 'HOST_OWN_DOMAIN' };
  if (SHARED_HOSTING_SUFFIXES.some((s) => under(ascii, s))) return { ok: false, code: 'HOST_SHARED_HOSTING' };
  // the Public Suffix List (ICANN + PRIVATE): the host is a suffix itself, or sits under one that a private party runs (any tenant can mint a sibling)
  const match = (options.suffixLookup ?? publicSuffixOf)(ascii);
  if (match.registrable === null) return { ok: false, code: 'HOST_PUBLIC_SUFFIX' };
  if (match.section === 'PRIVATE') return { ok: false, code: 'HOST_SHARED_HOSTING' };
  return { ok: true, host: ascii };
}
