import { describe, expect, it } from 'vitest';
import { ApiError } from '@prometheus/contracts';
import { assertReadableMime, type ReadLinkRequest, type VaultBlobReaderPort } from '@prometheus/infra-ports';
import { DocumentBreakGlassService } from '../src/modules/admin/app/break-glass-service.js';
import type { DocumentOpsPort, LiveGrant } from '../src/modules/admin/app/resolution-ports.js';
import { documentDownloadName, readLinkTtlSeconds } from '../src/modules/admin/app/document-link.js';

/**
 * [ENG-T8 P8b][plan: VaultBlobReaderPort][guardrails: G8 break-glass lifetime, lock L3] the document link of the break-glass view: lifetime `min(60, seconds left)`, none below 5 s, HTML and SVG
 * never. The database already refuses a stored HTML or SVG type (`document_mime_check`), so this is the second wall and is proven here with a fake document store.
 */
const NOW = new Date('2027-01-10T12:00:00.000Z');
const inSeconds = (s: number): Date => new Date(NOW.getTime() + s * 1000);

describe('[ENG-T8 P8b] the link lifetime and name (pure)', () => {
  it('min(60, whole seconds left); below 5 and expired give no link', () => {
    expect(
      [300, 61, 60, 59.9, 30, 5, 4.999, 4, 0, -10].map((s) => readLinkTtlSeconds(inSeconds(s), NOW)),
    ).toEqual([60, 60, 60, 59, 30, 5, undefined, undefined, undefined, undefined]);
  });
  it('the saved name is the id and the type, never a person or an upload name', () => {
    expect(
      ['application/pdf', 'image/jpeg', 'image/png', 'x/y'].map((m) => documentDownloadName('d1', m)),
    ).toEqual(['document-d1.pdf', 'document-d1.jpg', 'document-d1.png', 'document-d1.bin']);
  });
});

describe('[ENG-T8 P8b] DocumentBreakGlassService', () => {
  const grant = { id: 'g1', expiresAt: inSeconds(300) } as LiveGrant;
  const service = (mime: string, cleanKey: string | null = 'doc/d1/c1') => {
    const asked: ReadLinkRequest[] = [];
    const reader: VaultBlobReaderPort = {
      readLink: (request) => {
        assertReadableMime(request.mime);
        asked.push(request);
        return Promise.resolve('https://blob.example.eu/x');
      },
    };
    const documents = {
      facts: () =>
        Promise.resolve({
          id: 'd1',
          applicantId: 'a1',
          documentType: 'TRANSCRIPT_OF_RECORDS',
          validationStatus: 'VALID',
          reasonCodes: [],
          mime,
          sizeBytes: 10,
          padesPresent: false,
          art9: false,
          cleanKey,
        }),
    } as unknown as DocumentOpsPort;
    return { asked, service: new DocumentBreakGlassService(documents, reader, () => NOW) };
  };
  const read = (s: DocumentBreakGlassService, g: LiveGrant = grant) => s.read({} as never, 'd1', g);

  it('CONTROL: a PDF is linked for 60 s under its document name', async () => {
    const { asked, service: s } = service('application/pdf');
    const out = await read(s);
    expect(out.result).toMatchObject({ download_url: 'https://blob.example.eu/x' });
    expect(asked).toEqual([
      { key: 'doc/d1/c1', ttlSeconds: 60, filename: 'document-d1.pdf', mime: 'application/pdf' },
    ]);
  });
  it('an HTML or SVG document is BLOB_MIME_FORBIDDEN', async () => {
    for (const mime of ['text/html', 'image/svg+xml']) {
      const error = await read(service(mime).service).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).code).toBe('BLOB_MIME_FORBIDDEN');
    }
  });
  it('a grant with less than 5 s left is BREAK_GLASS_REQUIRED and nothing is signed', async () => {
    const { asked, service: s } = service('application/pdf');
    await expect(read(s, { ...grant, expiresAt: inSeconds(4) })).rejects.toMatchObject({
      code: 'BREAK_GLASS_REQUIRED',
    });
    expect(asked).toEqual([]);
  });
  it('a document with no sanitised copy has no link', async () => {
    const { asked, service: s } = service('application/pdf', null);
    expect((await read(s)).result).toMatchObject({ download_url: null });
    expect(asked).toEqual([]);
  });
});
