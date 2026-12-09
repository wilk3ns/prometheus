import type { AllowHostsSource } from '../modules/intake/infra/claim-reply-guard.js';

/**
 * The hosts a student-facing reply may link to (TC-19 F-13): every row of `wiki.official_domain_allowlist` (and its `*.` wildcard when the row
 * allows subdomains) plus the product's own public domain and its subdomains. Cached for a short TTL: the table changes by curator action only.
 */
export class OfficialHosts implements AllowHostsSource {
  private cached: { readonly at: number; readonly hosts: ReadonlySet<string> } | undefined;

  constructor(
    private readonly load: () => Promise<
      ReadonlyArray<{ readonly host: string; readonly allowSubdomains: boolean }>
    >,
    private readonly publicBaseDomain: string,
    private readonly now: () => number,
    private readonly ttlMs = 60_000,
  ) {}

  async allowHosts(): Promise<ReadonlySet<string>> {
    const at = this.now();
    if (this.cached !== undefined && at - this.cached.at < this.ttlMs) return this.cached.hosts;
    const hosts = new Set<string>([this.publicBaseDomain, `*.${this.publicBaseDomain}`]);
    for (const row of await this.load()) {
      const host = row.host.toLowerCase().replace(/^www\./, '');
      hosts.add(host);
      if (row.allowSubdomains) hosts.add(`*.${host}`);
    }
    this.cached = { at, hosts };
    return hosts;
  }
}
