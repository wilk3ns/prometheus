import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { BlobServiceClient, type StoragePipelineOptions } from '@azure/storage-blob';

type HttpClient = NonNullable<StoragePipelineOptions['httpClient']>;
type Request = Parameters<HttpClient['sendRequest']>[0];
type Response = Awaited<ReturnType<HttpClient['sendRequest']>>;

export const ACCOUNT = 'promvaulttest';
export const ACCOUNT_URL = `https://${ACCOUNT}.blob.core.windows.net`;

export interface FakeBlobAccount {
  readonly service: BlobServiceClient;
  readonly objects: Map<string, Buffer>;
  /** `METHOD path` of every request, in order. */
  readonly requests: string[];
  /** Validity of every delegation key asked for. */
  readonly delegationKeys: Array<{ readonly start: string; readonly expiry: string }>;
  /** A PUT by the holder of a link: no bearer token, only the link and these headers. Answers the status. */
  readonly putByLink: (url: URL, headers: Readonly<Record<string, string>>, body: Buffer) => number;
  /** The status the next delegation-key request answers instead of 200. */
  failNextKey?: number;
}

async function bodyOf(request: Request): Promise<Buffer> {
  const body: unknown = typeof request.body === 'function' ? (request.body as () => unknown)() : request.body;
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === 'string' || body instanceof Uint8Array) return Buffer.from(body);
  const parts: Uint8Array[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array>) parts.push(chunk);
  return Buffer.concat(parts);
}

/**
 * A blob account as a TRANSPORT below the real SDK: the client, its bearer-token pipeline and its (de)serialisation are the shipped ones, only the socket is replaced. It answers what the service documents
 * for the calls the adapters make, and refuses a request without a bearer token or a Put Blob without its type.
 */
export function fakeBlobAccount(): FakeBlobAccount {
  const objects = new Map<string, Buffer>();
  const requests: string[] = [];
  const delegationKeys: Array<{ start: string; expiry: string }> = [];
  const account: { failNextKey?: number } = {};
  const putBlob = (key: string, type: string | undefined, body: Buffer): number => {
    if (type !== 'BlockBlob') return 400;
    objects.set(key, body);
    return 201;
  };
  const putByLink: FakeBlobAccount['putByLink'] = (url, headers, body) => {
    const query = url.searchParams;
    const sent: Record<string, string> = { ...headers, 'content-length': String(body.length) };
    const signed = (query.get('srh') ?? '').split(',').filter((name) => name !== '');
    // the names only: that the service compares the VALUES with the signature is for a real account to show
    if (query.get('sp') !== 'w' || !query.has('sig') || signed.some((name) => sent[name] === undefined))
      return 403;
    return putBlob(decodeURIComponent(url.pathname.slice(1)), sent['x-ms-blob-type'], body);
  };
  const answer = async (request: Request): Promise<[number, Record<string, string>, Buffer | string]> => {
    const url = new URL(request.url);
    requests.push(`${request.method} ${url.pathname}`);
    if (!(request.headers.get('authorization') ?? '').startsWith('Bearer ')) return [401, {}, ''];
    if (url.searchParams.get('comp') === 'userdelegationkey') {
      const failure = account.failNextKey;
      delete account.failNextKey;
      if (failure !== undefined) return [failure, { 'x-ms-error-code': 'AuthorizationFailure' }, ''];
      const xml = (await bodyOf(request)).toString();
      const tag = (name: string): string => new RegExp(`<${name}>([^<]+)</${name}>`).exec(xml)?.[1] ?? '';
      delegationKeys.push({ start: tag('Start'), expiry: tag('Expiry') });
      const guid = '00000000-0000-4000-8000-000000000001';
      return [
        200,
        { 'content-type': 'application/xml' },
        `<?xml version="1.0"?><UserDelegationKey><SignedOid>${guid}</SignedOid><SignedTid>${guid}</SignedTid><SignedStart>${tag('Start')}</SignedStart><SignedExpiry>${tag('Expiry')}</SignedExpiry><SignedService>b</SignedService><SignedVersion>2026-10-06</SignedVersion><Value>${randomBytes(32).toString('base64')}</Value></UserDelegationKey>`,
      ];
    }
    const key = decodeURIComponent(url.pathname.slice(1));
    if (url.searchParams.get('comp') === 'list') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const names = [...objects.keys()]
        .filter((name) => name.startsWith(`${key}/${prefix}`))
        .map((name) => name.slice(key.length + 1))
        .sort();
      return [
        200,
        { 'content-type': 'application/xml' },
        `<?xml version="1.0"?><EnumerationResults ServiceEndpoint="${ACCOUNT_URL}/" ContainerName="${key}"><Prefix>${prefix}</Prefix><Blobs>${names.map((name) => `<Blob><Name>${name}</Name><Properties><Content-Length>1</Content-Length></Properties></Blob>`).join('')}</Blobs><NextMarker/></EnumerationResults>`,
      ];
    }
    if (request.method === 'PUT') {
      const body = await bodyOf(request);
      if (request.headers.get('if-none-match') === '*' && objects.has(key))
        return [409, { 'x-ms-error-code': 'BlobAlreadyExists' }, ''];
      return [putBlob(key, request.headers.get('x-ms-blob-type'), body), {}, ''];
    }
    const held = objects.get(key);
    if (held === undefined) return [404, { 'x-ms-error-code': 'BlobNotFound' }, ''];
    return [200, { 'content-length': String(held.length), etag: '"0x1"' }, held];
  };
  const httpClient: HttpClient = {
    sendRequest: async (request) => {
      const [status, headers, body] = await answer(request);
      return {
        status,
        request,
        headers: { toJson: () => headers },
        bodyAsText: typeof body === 'string' ? body : undefined,
        ...(typeof body === 'string' || request.method === 'HEAD'
          ? {}
          : { readableStreamBody: Readable.from([body]) }),
      } as unknown as Response;
    },
  };
  const service = new BlobServiceClient(
    ACCOUNT_URL,
    {
      getToken: () =>
        Promise.resolve({ token: 'token-of-the-fake', expiresOnTimestamp: Date.now() + 3_600_000 }),
    },
    { httpClient, retryOptions: { maxTries: 1 } },
  );
  return Object.assign(account, { service, objects, requests, delegationKeys, putByLink });
}
