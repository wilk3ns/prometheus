import { domainToASCII } from 'node:url';
import { isIP } from 'node:net';
import { PINNED_TLDS } from './tlds.js';
import type { Finding } from './types.js';

/** Any `scheme://` token and the schemes that carry a payload without `//`. */
const SCHEME_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`\])}]+/giu;
const OPAQUE_SCHEME =
  /(?<![\p{L}\p{N}])(?:javascript|data|vbscript|file|mailto|tel|sms|intent|blob|ftp):[^\s<>"'`]*/giu;
/** A protocol-relative link: `//evil.example/path`. */
const PROTOCOL_RELATIVE = /(?<![\p{L}\p{N}:/])\/\/[^\s<>"'`/][^\s<>"'`]*/gu;
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;
const IPV4 = /(?<![\p{L}\p{N}.])(?:\d{1,3}\.){3}\d{1,3}(?![\p{L}\p{N}])/gu;
/**
 * F-13 token regex (ASCII labels; punycode TLDs included), plus a Unicode-label variant for IDN hosts. Only `@` (an address, judged by the e-mail
 * rule) and letters or digits bound a token: a Markdown `_evil.com_`, a `-evil.com` and a `.evil.com` are judged too (`_` is a space to the scan).
 */
const BARE_ASCII =
  /(?<![\p{L}\p{N}@])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:xn--[a-z0-9-]{2,59}|[a-z]{2,63}))(?![\p{L}\p{N}])/gu;
const BARE_UNICODE =
  /(?<![\p{L}\p{N}@])((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}]{2,63})(?![\p{L}\p{N}])/gu;
const DEFANGED_DOT = /\s?[[({]\s?(?:\.|dot)\s?[\])}]\s?/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"]+$/;

const NO_HOSTS: ReadonlySet<string> = new Set();

/**
 * The verdict of the MOST SPECIFIC entry for `host`, walking from the host itself up its parents: a deactivated host (`denyHosts`) denies itself and everything under
 * it; an exact allow entry admits itself; a `*.suffix` entry admits every subdomain below it. The first entry met decides, so disabling `irk.pw.edu.pl`
 * blocks it while `*.pw.edu.pl` stays allowed (Option B: most-specific-host denial). `undefined` = no entry names the host.
 */
function mostSpecificVerdict(
  host: string,
  allowHosts: ReadonlySet<string>,
  denyHosts: ReadonlySet<string>,
): boolean | undefined {
  const labels = host.split('.');
  for (let i = 0; i < labels.length; i += 1) {
    const candidate = labels.slice(i).join('.');
    if (denyHosts.has(candidate)) return false;
    if (i === 0 ? allowHosts.has(candidate) : allowHosts.has(`*.${candidate}`)) return true;
  }
  return undefined;
}

function hostAllowed(host: string, allowHosts: ReadonlySet<string>, denyHosts: ReadonlySet<string>): boolean {
  if (mostSpecificVerdict(host, allowHosts, denyHosts) === true) return true;
  // an exact entry `polimi.it` also admits `www.polimi.it`; a deactivated `polimi.it` already denied it above
  if (host.startsWith('www.') && mostSpecificVerdict(host.slice(4), allowHosts, denyHosts) === true)
    return true;
  return false;
}

function checkUrl(
  raw: string,
  allowHosts: ReadonlySet<string>,
  denyHosts: ReadonlySet<string>,
): Finding | undefined {
  const candidate = raw.replace(TRAILING_PUNCTUATION, '');
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { kind: 'URL', code: 'UNPARSEABLE' };
  }
  if (url.protocol !== 'https:') return { kind: 'URL', code: 'NOT_HTTPS' };
  if (url.username !== '' || url.password !== '') return { kind: 'URL', code: 'USERINFO' };
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname) !== 0) return { kind: 'URL', code: 'IP_LITERAL' };
  const host = domainToASCII(hostname.replace(/\.$/, ''));
  if (host === '') return { kind: 'URL', code: 'UNPARSEABLE' };
  return hostAllowed(host, allowHosts, denyHosts) ? undefined : { kind: 'URL', code: 'HOST_NOT_ALLOWED' };
}

function checkBareHost(
  label: string,
  allowHosts: ReadonlySet<string>,
  denyHosts: ReadonlySet<string>,
): Finding | undefined {
  const host = domainToASCII(label.replace(/\.$/, ''));
  if (host === '') return undefined;
  const tld = host.slice(host.lastIndexOf('.') + 1);
  // not a domain unless its TLD is a real one (this is what keeps "3.5", "e.g." and "node.js-style" prose out; "file.zip" fails closed by design)
  if (!PINNED_TLDS.has(tld)) return undefined;
  return hostAllowed(host, allowHosts, denyHosts) ? undefined : { kind: 'URL', code: 'HOST_NOT_ALLOWED' };
}

/**
 * Every link-shaped thing of a (normalised) reply is parsed and judged: absolute URLs and Markdown link targets (WHATWG `URL`; https only, no
 * userinfo, no IP literal, host through Punycode `domainToASCII` in the allowlist), protocol-relative links, opaque schemes, e-mail addresses,
 * dotted IPs and bare domains (`example.com`, with a pinned TLD list). The first finding of each kind of thing is enough to withhold.
 */
export function findUrlFindings(
  normalized: string,
  allowHosts: ReadonlySet<string>,
  denyHosts: ReadonlySet<string> = NO_HOSTS,
): Finding[] {
  const lower = normalized.toLowerCase();
  const findings: Finding[] = [];
  const push = (f: Finding | undefined): void => {
    if (f !== undefined && !findings.some((x) => x.code === f.code && x.kind === f.kind)) findings.push(f);
  };
  // the host of an absolute URL is judged once, by the URL parser; its text is then blanked so the bare-domain pass does not judge it twice
  let rest = lower.replace(SCHEME_URL, (match) => {
    push(checkUrl(match, allowHosts, denyHosts));
    return ' ';
  });
  rest = rest.replace(OPAQUE_SCHEME, () => {
    push({ kind: 'URL', code: 'OPAQUE_SCHEME' });
    return ' ';
  });
  rest = rest.replace(PROTOCOL_RELATIVE, () => {
    push({ kind: 'URL', code: 'PROTOCOL_RELATIVE' });
    return ' ';
  });
  rest = rest.replace(EMAIL, () => {
    push({ kind: 'URL', code: 'EMAIL_ADDRESS' });
    return ' ';
  });
  rest = rest.replace(IPV4, () => {
    push({ kind: 'URL', code: 'IP_LITERAL' });
    return ' ';
  });
  // defanged links (`evil[.]com`, `evil(dot)com`) are not clickable, but a reader re-arms them: judge them as the host they spell
  const scanned = rest.replace(/_/g, ' ').replace(DEFANGED_DOT, '.');
  for (const m of scanned.matchAll(BARE_ASCII)) push(checkBareHost(m[1] ?? '', allowHosts, denyHosts));
  for (const m of scanned.matchAll(BARE_UNICODE)) push(checkBareHost(m[1] ?? '', allowHosts, denyHosts));
  return findings;
}
