/**
 * The matching rule of the official-domain allow-list, in ONE place (COMM-ARCH-T6-OPTION-B section 2.1): the crawler's `DomainAllowlist`, the ops-api's seed
 * validation and the curator's re-validation all call it, so what a founder is told at upload is exactly what the crawler enforces.
 *
 * Walking from the host itself up through its parents, the MOST SPECIFIC entry decides: a deactivated entry (`active === false`) denies its host and everything
 * under it (whatever `allow_subdomains` says, and whatever an active parent would allow); an active entry admits its exact host, and a parent entry admits a
 * subdomain only when `allow_subdomains` is true (otherwise the walk continues to broader parents). Hosts are lower-case ASCII; IP literals never match.
 */
export interface AllowlistMatchEntry {
  readonly host: string;
  readonly allow_subdomains: boolean;
  /** Omitted = active (the seed files carry no flag). */
  readonly active?: boolean | undefined;
}

export function matchAllowlistEntry<E extends AllowlistMatchEntry>(
  byHost: ReadonlyMap<string, E>,
  host: string,
): E | undefined {
  const labels = host.split('.');
  for (let i = 0; i < labels.length; i += 1) {
    const entry = byHost.get(labels.slice(i).join('.'));
    if (entry === undefined) continue;
    if (entry.active === false) return undefined;
    if (i === 0) return entry;
    if (entry.allow_subdomains) return entry;
  }
  return undefined;
}
