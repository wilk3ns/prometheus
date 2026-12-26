import { afterAll, describe, expect, it } from 'vitest';
import {
  BlobMimeForbiddenError,
  PUT_LINK_HEADER_NAMES,
  type PresignGetRequest,
  type PresignPutRequest,
  type PutLink,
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
  /** What the holder of an upload link does: a PUT of `body` with exactly `headers` and the length of the body. Answers the status of the store. */
  readonly put: (url: URL, headers: Readonly<Record<string, string>>, body: Buffer) => Promise<number>;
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
    const base = { bucket: 'clean-vault', key: 'doc/d1/c1', ttlSeconds: 60, audience: 'CLIENT' } as const;
    const read = async (over: Partial<PresignGetRequest> = {}): Promise<URL> =>
      new URL(await h.store.presignGet({ ...base, ...over }));
    const upload = (over: Partial<PresignPutRequest> = {}): Promise<PutLink> =>
      h.store.presignPut({ ...base, ...over });

    it('a link names the host of its audience, the bucket and exactly one key, over https', async () => {
      for (const audience of ['CLIENT', 'SANDBOX'] as const) {
        for (const url of [await read({ audience }), new URL((await upload({ audience })).url)])
          expect([url.protocol, url.host, url.pathname]).toEqual([
            'https:',
            h.hosts[audience],
            '/clean-vault/doc/d1/c1',
          ]);
      }
    });

    it('a link lives as long as asked, at most 300 seconds; 0, 301 and an hour are refused', async () => {
      expect(h.facts(await read({ ttlSeconds: 300 })).ttlSeconds).toBe(300);
      expect(h.facts(new URL((await upload({ ttlSeconds: 300 })).url)).ttlSeconds).toBe(300);
      for (const ttlSeconds of [0, 301, 3600]) {
        await expect(read({ ttlSeconds })).rejects.toThrow(RangeError);
        await expect(upload({ ttlSeconds })).rejects.toThrow(RangeError);
      }
    });

    it('a download is an attachment of the asked type and is never cached', async () => {
      const facts = h.facts(await read({ downloadName: 'a.zip', responseContentType: 'application/zip' }));
      expect(facts).toMatchObject({
        disposition: 'attachment; filename="a.zip"',
        responseType: 'application/zip',
        cacheControl: 'no-store',
      });
    });

    it('an upload link signs the declared type and size, and only those that were declared', async () => {
      const signed = async (over: Partial<PresignPutRequest>): Promise<string[]> =>
        [...h.facts(new URL((await upload(over)).url)).signedHeaders].sort();
      expect(await signed({ contentType: 'application/pdf', contentLength: 10 })).toEqual([
        'content-length',
        'content-type',
      ]);
      expect(await signed({ contentType: 'application/pdf' })).toEqual(['content-type']);
      expect(await signed({})).toEqual([]);
    });

    describe('[ADR-S-T8-17] an upload link carries the headers its store requires', () => {
      const body = Buffer.from('%PDF-1.7 x');
      const shapes: Array<[string, Partial<PresignPutRequest>]> = [
        ['type and size declared', { contentType: 'application/pdf', contentLength: body.length }],
        ['type declared', { contentType: 'application/pdf' }],
        ['nothing declared', {}],
      ];

      it.each(shapes)('%s: a PUT with exactly those headers is stored', async (_name, over) => {
        for (const audience of ['CLIENT', 'SANDBOX'] as const) {
          h.objects.delete('clean-vault/doc/d1/c1');
          const link = await upload({ ...over, audience });
          expect([200, 201]).toContain(await h.put(new URL(link.url), link.headers, body));
          expect(h.objects.get('clean-vault/doc/d1/c1')).toEqual(body);
        }
      });

      it.each(shapes)('%s: every name is on the closed list, content-length never', async (_name, over) => {
        const { headers } = await upload(over);
        for (const name of Object.keys(headers)) expect(PUT_LINK_HEADER_NAMES).toContain(name);
        expect(headers['content-type']).toBe(over.contentType);
      });

      it.each(shapes)('%s: CONTROL, without any one of them the store refuses', async (_name, over) => {
        const link = await upload(over);
        for (const name of Object.keys(link.headers)) {
          h.objects.delete('clean-vault/doc/d1/c1');
          const rest = Object.fromEntries(Object.entries(link.headers).filter(([n]) => n !== name));
          expect(await h.put(new URL(link.url), rest, body), name).toBeGreaterThanOrEqual(400);
          expect(h.objects.has('clean-vault/doc/d1/c1'), name).toBe(false);
        }
      });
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
      const link = { key: 'doc/d1/c1', ttlSeconds: 60, filename: 'document-d1.pdf', mime: 'application/pdf' };
      const url = new URL(await h.reader.readLink(link));
      expect([url.host, url.pathname]).toEqual([h.hosts.CLIENT, '/clean-vault/doc/d1/c1']);
      expect(h.facts(url)).toEqual({
        ttlSeconds: 60,
        disposition: 'attachment; filename="document-d1.pdf"',
        responseType: 'application/pdf',
        cacheControl: 'no-store',
        signedHeaders: [],
      });
      for (const ttlSeconds of [4, 61, 5.5])
        await expect(h.reader.readLink({ ...link, ttlSeconds })).rejects.toThrow(RangeError);
      for (const filename of ['a"b.pdf', 'a\r\nx.pdf', '', 'a/b.pdf'])
        await expect(h.reader.readLink({ ...link, filename })).rejects.toThrow(RangeError);
      for (const mime of ['text/html', 'TEXT/HTML; charset=utf-8', 'image/svg+xml'])
        await expect(h.reader.readLink({ ...link, mime })).rejects.toBeInstanceOf(BlobMimeForbiddenError);
    });

    it('the reader has no way to list, write, delete or head', () => {
      const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(h.reader) as object);
      expect(methods).toContain('readLink');
      expect(methods.filter((m) => /list|put|write|delete|erase|head|presign/i.test(m))).toEqual([]);
    });
  });
}
