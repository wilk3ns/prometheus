import { describe, expect, it } from 'vitest';
import { BlobMimeForbiddenError } from '@prometheus/infra-ports';
import { S3VaultBlobReader } from '../s3-vault/index.js';

/** [ENG-T8 P8b][plan: VaultBlobReaderPort][ADR-S-T8-06] the back office's one-method reader: the link's host, lifetime, disposition and type. Signing makes no request, so no store is needed. */
const reader = new S3VaultBlobReader({
  endpoint: 'https://blob.prometheusedu.localhost:9443',
  region: 'eu-central-1',
  accessKeyId: 'prometheus-ops-read',
  secretAccessKey: 'secret-example',
  cleanVaultBucket: 'clean-vault',
});
const request = {
  key: 'doc/d1/c1',
  ttlSeconds: 60,
  filename: 'document-d1.pdf',
  mime: 'application/pdf',
};
const signed = async (over: Partial<typeof request> = {}): Promise<URL> =>
  new URL(await reader.readLink({ ...request, ...over }));

describe('[ENG-T8 P8b] S3VaultBlobReader', () => {
  it('signs a GET of the clean bucket for the public host, as an attachment of the checked type, never cached', async () => {
    const url = await signed();
    expect([url.host, url.pathname]).toEqual(['blob.prometheusedu.localhost:9443', '/clean-vault/doc/d1/c1']);
    expect(url.searchParams.get('response-content-disposition')).toBe(
      'attachment; filename="document-d1.pdf"',
    );
    expect(url.searchParams.get('response-content-type')).toBe('application/pdf');
    expect(url.searchParams.get('response-cache-control')).toBe('no-store');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('60');
    expect(url.searchParams.get('X-Amz-Credential')).toMatch(/^prometheus-ops-read\//);
    expect(url.searchParams.get('x-id')).toBe('GetObject');
  });

  it('accepts 5 and 60 seconds and refuses 4, 61 and a fraction', async () => {
    expect((await signed({ ttlSeconds: 5 })).searchParams.get('X-Amz-Expires')).toBe('5');
    for (const ttlSeconds of [4, 61, 0, 5.5])
      await expect(signed({ ttlSeconds })).rejects.toThrow(RangeError);
  });

  it('refuses HTML and SVG in any spelling (control: the three document types sign)', async () => {
    for (const mime of [
      'text/html',
      'TEXT/HTML; charset=utf-8',
      'application/xhtml+xml',
      'image/svg+xml',
      ' Image/SVG+XML ;x=1',
    ])
      await expect(signed({ mime }), mime).rejects.toBeInstanceOf(BlobMimeForbiddenError);
    for (const mime of ['application/pdf', 'image/jpeg', 'image/png'])
      await expect(signed({ mime })).resolves.toBeInstanceOf(URL);
  });

  it('refuses a filename that could break out of the header', async () => {
    for (const filename of ['a"b.pdf', 'a\r\nx.pdf', 'fayl ə.pdf', '', 'a/b.pdf'])
      await expect(signed({ filename })).rejects.toThrow(RangeError);
  });

  it('has no list, write, delete or head method', () => {
    expect(Object.getOwnPropertyNames(S3VaultBlobReader.prototype).sort()).toEqual([
      'constructor',
      'destroy',
      'readLink',
    ]);
  });
});
