import { isIP } from 'node:net';
import type { AllowlistEntry, FetchMode } from '@prometheus/contracts';
import { matchAllowlistEntry } from '@prometheus/kernel';

function canonicalHost(hostname: string): string {
  const lower = hostname.toLowerCase();
  return lower.endsWith('.') ? lower.slice(0, -1) : lower;
}

export interface AllowlistOptions {
  readonly nonDefaultPortHosts?: ReadonlySet<string>;
}

/** Structured-clone-safe form of a DomainAllowlist (crosses the extraction worker boundary). */
export interface AllowlistSnapshot {
  readonly entries: readonly AllowlistEntry[];
  readonly nonDefaultPortHosts: readonly string[];
}

/**
 * Official-domain allowlist matcher (`wiki.official_domain_allowlist`): a host matches an entry when it
 * equals `entry.host`, or is a strict subdomain of it and `allow_subdomains` is true. When several entries
 * match, the most specific (longest) host wins, so `irk.pw.edu.pl` (JS_CATALOG, no subdomains) overrides
 * `pw.edu.pl` for that exact host. IP-literal hosts never match.
 *
 * Deactivated entries (`active = false`, COMM-ARCH-T6-OPTION-B) are LOADED: the most specific entry on the way up from the host decides, and a deactivated one denies
 * the host AND everything under it, whatever `allow_subdomains` says and whatever an active parent would allow. Disabling `irk.pw.edu.pl` blocks it
 * while `pw.edu.pl` stays active.
 *
 * Ports: only the scheme's default port (80/443) is allowed. The `wiki.official_domain_allowlist` schema has
 * no port column, so non-default ports are permitted solely for the explicitly configured local fixture
 * host(s) (`nonDefaultPortHosts`, empty outside INFRA_PROFILE=local + ALLOW_LOCAL_FIXTURE_HOSTS=true).
 */
export class DomainAllowlist {
  private readonly byHost: ReadonlyMap<string, AllowlistEntry>;
  private readonly nonDefaultPortHosts: ReadonlySet<string>;

  constructor(entries: readonly AllowlistEntry[], options: AllowlistOptions = {}) {
    this.byHost = new Map(entries.map((e) => [canonicalHost(e.host), e]));
    this.nonDefaultPortHosts = options.nonDefaultPortHosts ?? new Set();
  }

  static fromSnapshot(snapshot: AllowlistSnapshot): DomainAllowlist {
    return new DomainAllowlist(snapshot.entries, {
      nonDefaultPortHosts: new Set(snapshot.nonDefaultPortHosts),
    });
  }

  snapshot(): AllowlistSnapshot {
    return { entries: [...this.byHost.values()], nonDefaultPortHosts: [...this.nonDefaultPortHosts] };
  }

  get size(): number {
    return this.byHost.size;
  }

  match(hostname: string): AllowlistEntry | undefined {
    const host = canonicalHost(hostname);
    if (host === '' || isIP(host.replace(/^\[|\]$/g, '')) !== 0) return undefined;
    return matchAllowlistEntry(this.byHost, host);
  }

  allows(url: URL): boolean {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    // WHATWG URL normalises the scheme's default port to '' (e.g. https://x:443/ -> port '').
    if (url.port !== '' && !this.nonDefaultPortHosts.has(canonicalHost(url.hostname))) return false;
    return this.match(url.hostname) !== undefined;
  }

  fetchModeFor(url: URL): FetchMode | undefined {
    return this.match(url.hostname)?.default_fetch_mode;
  }
}
