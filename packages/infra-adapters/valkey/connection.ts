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

/**
 * A client without an `error` listener makes the vendor SDK print "Unhandled error event" for every reconnect attempt. The failure still reaches the caller: every command rejects. What is logged is
 * the error's code only (a message can carry the URL, and the URL the password).
 */
export function reportConnectionErrors(
  client: { on(event: 'error', listener: (error: Error & { code?: string }) => void): unknown },
  adapter: string,
  write: (line: string) => void = (line) => console.error(line),
): void {
  let last: string | undefined;
  client.on('error', (error) => {
    const code = error.code ?? error.name;
    if (code !== last) write(JSON.stringify({ event: 'VALKEY_CONNECTION_ERROR', adapter, code }));
    last = code;
  });
}
