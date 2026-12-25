import { afterAll, describe, expect, it } from 'vitest';
import {
  BlobMimeForbiddenError,
  type VaultBlobReaderPort,
  type VaultBlobStorePort,
  type VaultObjectStreamPort,
} from '@prometheus/infra-ports';

/** What a signed link says, read back from its query string by the harness of the vendor (SigV4 or SAS). */
export interface LinkFacts {
  readonly ttlSeconds: number;
  readonly disposition: string | null;
  readonly responseType: string | null;
  readonly cacheControl: string | null;
  /** Lower-case names of the request headers the signature covers, `host` left out (SigV4 always covers it). */
  readonly signedHeaders: readonly string[];
}

export interface VaultHarness {
  readonly store: VaultBlobStorePort & VaultObjectStreamPort;
  readonly reader: VaultBlobReaderPort;
  /** The hosts a CLIENT and a SANDBOX link must name. */
  readonly hosts: { readonly CLIENT: string; readonly SANDBOX: string };
  readonly facts: (url: URL) => LinkFacts;
  /** The objects behind the adapter, `<bucket>/<key>`. */
  readonly objects: Map<string, Buffer>;
  readonly close: () => Promise<void>;
}

const collect = async (body: AsyncIterable<Uint8Array>): Promise<string> => {
  const parts: Uint8Array[] = [];
  for await (const chunk of body) parts.push(chunk);
  return Buffer.concat(parts).toString();
};
async function* chunks(...parts: string[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) {
    await Promise.resolve();
    yield Buffer.from(part);
  }
}

/**
 * [ADR-S-T8-02][ADR-S-T8-09] THE behaviour of a vault object store. Every adapter of the three vault ports runs these same rows, so self-hosted and azure cannot drift apart; what only one vendor has
 * (the shape of its signature) is tested beside its adapter.
 */
export function vaultContract(vendor: string, open: () => Promise<VaultHarness>): void {
  describe(`[ADR-S-T8-02][ADR-S-T8-09] vault contract: ${vendor}`, async () => {
    const h = await open();
    afterAll(() => h.close());
    const sign = async (over: Partial<Parameters<VaultBlobStorePort['presign']>[0]> = {}): Promise<URL> =>
      new URL(
        await h.store.presign({
          op: 'GET',
          bucket: 'clean-vault',
          key: 'doc/d1/c1',
          ttlSeconds: 60,
          audience: 'CLIENT',
          ...over,
        }),
      );

    it('a link names the host of its audience, the bucket and exactly one key, over https', async () => {
      for (const audience of ['CLIENT', 'SANDBOX'] as const) {
        const url = await sign({ audience });
        expect([url.protocol, url.host, url.pathname]).toEqual([
          'https:',
          h.hosts[audience],
          '/clean-vault/doc/d1/c1',
        ]);
      }
    });

    it('a link lives as long as asked, at most 300 seconds; 0, 301 and an hour are refused', async () => {
      expect(h.facts(await sign({ ttlSeconds: 300 })).ttlSeconds).toBe(300);
      for (const ttlSeconds of [0, 301, 3600]) await expect(sign({ ttlSeconds })).rejects.toThrow(RangeError);
    });

    it('a download is an attachment of the asked type and is never cached', async () => {
      const facts = h.facts(await sign({ downloadName: 'a.zip', responseContentType: 'application/zip' }));
      expect(facts).toMatchObject({
        disposition: 'attachment; filename="a.zip"',
        responseType: 'application/zip',
        cacheControl: 'no-store',
      });
    });

    it('an upload link signs the declared type and size, and only those that were declared', async () => {
      const put = { op: 'PUT', bucket: 'quarantine' } as const;
      const both = h.facts(await sign({ ...put, contentType: 'application/pdf', contentLength: 10 }));
      expect([...both.signedHeaders].sort()).toEqual(['content-length', 'content-type']);
      const typed = h.facts(await sign({ ...put, contentType: 'application/pdf' }));
      expect(typed.signedHeaders).toEqual(['content-type']);
    });

    it('head: the size of a stored object, undefined for a missing one', async () => {
      h.objects.set('quarantine/k1', Buffer.from('12345'));
      expect(await h.store.head('quarantine', 'k1')).toEqual({ sizeBytes: 5 });
      expect(await h.store.head('quarantine', 'missing')).toBeUndefined();
    });

    it('readCleanVault streams the bytes and fails for a missing object', async () => {
      h.objects.set('clean-vault/doc/x', Buffer.from('clean bytes'));
      expect(await collect(await h.store.readCleanVault('doc/x'))).toBe('clean bytes');
      await expect(h.store.readCleanVault('doc/none')).rejects.toThrow();
    });

    it('putExport stores exactly the declared bytes', async () => {
      await h.store.putExport('e/ok.zip', chunks('ab', 'cd'), 4);
      expect(h.objects.get('exports/e/ok.zip')?.toString()).toBe('abcd');
    });

    it('the read link: clean bucket, public host, checked type, attachment; 5 to 60 whole seconds', async () => {
      const read = { key: 'doc/d1/c1', ttlSeconds: 60, filename: 'document-d1.pdf', mime: 'application/pdf' };
      const url = new URL(await h.reader.readLink(read));
      expect([url.host, url.pathname]).toEqual([h.hosts.CLIENT, '/clean-vault/doc/d1/c1']);
      expect(h.facts(url)).toEqual({
        ttlSeconds: 60,
        disposition: 'attachment; filename="document-d1.pdf"',
        responseType: 'application/pdf',
        cacheControl: 'no-store',
        signedHeaders: [],
      });
      for (const ttlSeconds of [4, 61, 5.5])
        await expect(h.reader.readLink({ ...read, ttlSeconds })).rejects.toThrow(RangeError);
      for (const filename of ['a"b.pdf', 'a\r\nx.pdf', '', 'a/b.pdf'])
        await expect(h.reader.readLink({ ...read, filename })).rejects.toThrow(RangeError);
      for (const mime of ['text/html', 'TEXT/HTML; charset=utf-8', 'image/svg+xml'])
        await expect(h.reader.readLink({ ...read, mime })).rejects.toBeInstanceOf(BlobMimeForbiddenError);
    });

    it('the reader has no way to list, write, delete or head', () => {
      const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(h.reader) as object);
      expect(methods).toContain('readLink');
      expect(methods.filter((m) => /list|put|write|delete|erase|head|presign/i.test(m))).toEqual([]);
    });
  });
}
