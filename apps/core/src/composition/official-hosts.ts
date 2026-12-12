import type { AllowHostsSource } from '../modules/intake/index.js';

/**
 * The hosts a student-facing reply may link to (TC-19 F-13): every ACTIVE row of `wiki.official_domain_allowlist` (and its `*.` wildcard when the row
 * allows subdomains) plus the product's own public domain and its subdomains. The allowed set is cached for a short TTL: a newly allowed host may
 * take a minute to be linkable, which fails closed.
 *
 * The DEACTIVATED hosts are never cached (COMM-ARCH-T6-OPTION-B section 2.1): `denyHosts()` reads them on every call, so a host an admin switches off is
 * refused on the very next reply, with no stale-cache window, and (the validator's most-specific rule) so is everything under it.
 */
export class OfficialHosts implements AllowHostsSource {
  private cached: { readonly at: number; readonly hosts: ReadonlySet<string> } | undefined;

  constructor(
    private readonly source: {
      /** Rows with `active = true`. */
      readonly active: () => Promise<
        ReadonlyArray<{ readonly host: string; readonly allowSubdomains: boolean }>
      >;
      /** Hosts of rows with `active = false`. */
      readonly deactivated: () => Promise<readonly string[]>;
    },
    private readonly publicBaseDomain: string,
    private readonly now: () => number,
    private readonly ttlMs = 60_000,
  ) {}

  async allowHosts(): Promise<ReadonlySet<string>> {
    const at = this.now();
    if (this.cached !== undefined && at - this.cached.at < this.ttlMs) return this.cached.hosts;
    const hosts = new Set<string>([this.publicBaseDomain, `*.${this.publicBaseDomain}`]);
    for (const row of await this.source.active()) {
      const host = row.host.toLowerCase().replace(/^www\./, '');
      hosts.add(host);
      if (row.allowSubdomains) hosts.add(`*.${host}`);
    }
    this.cached = { at, hosts };
    return hosts;
  }

  async denyHosts(): Promise<ReadonlySet<string>> {
    return new Set((await this.source.deactivated()).map((h) => h.toLowerCase().replace(/^www\./, '')));
  }
}
