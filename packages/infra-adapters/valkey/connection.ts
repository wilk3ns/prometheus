import { readFileSync } from 'node:fs';

/**
 * The connection options every Valkey adapter shares. With a CA path (the stack CA of a self-hosted `rediss://` Valkey) the client trusts that root and the
 * server name is the URL's host; without one the system roots apply. Built as a plain object so the single vendor-SDK importer of each adapter stays its owner.
 */
export function valkeyOptions(caPath?: string): {
  readonly lazyConnect: true;
  readonly maxRetriesPerRequest: 2;
  readonly tls?: { readonly ca: Buffer };
} {
  return {
    lazyConnect: true,
    maxRetriesPerRequest: 2,
    ...(caPath === undefined ? {} : { tls: { ca: readFileSync(caPath) } }),
  };
}
