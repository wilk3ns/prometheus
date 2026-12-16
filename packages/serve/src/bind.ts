import { isIP } from 'node:net';
import { BootRefusal } from './refusal.js';

/**
 * `HTTP_BIND_ADDRESS` (ruling P5b-4a): the one network address a production listener binds, so a process that sits on several compose networks is reachable on exactly one of them. The identity
 * headers the edge writes (`x-prom-client-ip`, `x-prom-country`) are trusted only because nothing but the edge can reach the listener; a wildcard bind would hand the same trust to every
 * network the container is on (a compromised document sandbox could then call core with invented headers).
 *
 *  - `self-hosted`: the value is REQUIRED and must be one specific address. Unset, empty, `0.0.0.0`, `::` and every other spelling of them (`0`, `0x0`, `[::]`, `::ffff:0.0.0.0`, `0:0:0:0:0:0:0:0`,
 *    a zone suffix) are refused with `HTTP_BIND_WILDCARD`; anything that is not an address literal (a host name resolves to whatever the resolver says) with `HTTP_BIND_INVALID`.
 *  - `azure`: Container Apps gives each replica its address at start and reaches the listener (ingress, probes) on it, so there is no address the deployment could name in advance. Unset means
 *    `0.0.0.0`, which is the platform's contract; a value, if given, is still validated and honoured. On Azure the isolation is the environment boundary (P16), not the bind.
 */
export type BindProfile = 'self-hosted' | 'azure';

/** What the URL host parser makes of `value` when it is spelled as an address (it understands every `inet_aton` form), or `undefined` when it is not an address at all. */
function canonicalHost(value: string): string | undefined {
  try {
    const host = new URL(
      `http://${value.startsWith('[') ? value : value.includes(':') ? `[${value}]` : value}`,
    ).hostname;
    return host;
  } catch {
    return undefined;
  }
}

const UNSPECIFIED = new Set(['0.0.0.0', '[::]', '[::ffff:0:0]']);

/** True when `value` can only mean "every interface". */
export function isWildcardBind(value: string | undefined): boolean {
  const trimmed = (value ?? '').trim();
  if (trimmed === '') return true;
  const noZone = trimmed.replace(/%.*$/, '').replace(/^\[(.*)\]$/, '$1');
  if (noZone === '') return true;
  const canonical = canonicalHost(noZone);
  return canonical !== undefined && UNSPECIFIED.has(canonical);
}

export class HttpBindError extends BootRefusal {
  override readonly name = 'HttpBindError';
  constructor(code: 'HTTP_BIND_WILDCARD' | 'HTTP_BIND_INVALID', message: string) {
    super([code], [message]);
  }
}

/** The address a production listener binds. Throws {@link HttpBindError}; the message never carries more than the rule. */
export function resolveBindAddress(profile: BindProfile, value: string | undefined): string {
  const unset = value === undefined || value.trim() === '';
  if (unset) {
    if (profile === 'azure') return '0.0.0.0';
    throw new HttpBindError(
      'HTTP_BIND_WILDCARD',
      'HTTP_BIND_ADDRESS: required (one specific address, never a wildcard)',
    );
  }
  const trimmed = value.trim();
  const literal = trimmed.replace(/^\[(.*)\]$/, '$1');
  if (isIP(literal) === 0) {
    if (isWildcardBind(trimmed))
      throw new HttpBindError(
        'HTTP_BIND_WILDCARD',
        'HTTP_BIND_ADDRESS: a spelling of the wildcard address is refused',
      );
    throw new HttpBindError(
      'HTTP_BIND_INVALID',
      'HTTP_BIND_ADDRESS: must be an IPv4 or IPv6 address literal',
    );
  }
  if (profile === 'self-hosted' && isWildcardBind(literal))
    throw new HttpBindError(
      'HTTP_BIND_WILDCARD',
      'HTTP_BIND_ADDRESS: the wildcard address is refused (bind one network address)',
    );
  return literal;
}
