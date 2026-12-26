import {
  BlobSASPermissions,
  generateBlobSASQueryParameters,
  SASProtocol,
  type BlobServiceClient,
  type UserDelegationKey,
} from '@azure/storage-blob';
import { MAX_PRESIGN_TTL_SECONDS } from '@prometheus/infra-ports';

/** A link that would live longer than the vault allows, or not at all. */
export class SasTtlExceededError extends RangeError {
  override readonly name = 'SasTtlExceededError';
  readonly code = 'SAS_TTL_EXCEEDED';
  constructor() {
    super(`SAS_TTL_EXCEEDED: a link lives 1..${String(MAX_PRESIGN_TTL_SECONDS)} whole seconds`);
  }
}

export interface SasRequest {
  readonly container: string;
  readonly blob: string;
  readonly op: 'GET' | 'PUT';
  readonly ttlSeconds: number;
  /** Request headers the holder must send exactly as given (`srh`): the upload cannot change type or size. */
  readonly requestHeaders?: Readonly<Record<string, string>>;
  /** Response headers the store answers with, whatever the object was stored with. */
  readonly response?: { readonly disposition?: string; readonly contentType?: string };
}

const KEY_LIFETIME_MS = 3_600_000;
/** The key starts in the past, so a store whose clock is behind ours already accepts it. */
const CLOCK_SKEW_MS = 300_000;

/**
 * Signs links for one blob account with a USER DELEGATION key (ADR-S-T8-09): the account has no shared key, so the key is asked for with the managed identity, and a link can never do more than the
 * identity may. https only, one exact blob, read or write, five minutes at most. The delegation key is kept for its hour and renewed while it still outlives every link signed with it.
 */
export class UserDelegationSigner {
  private current: { readonly expiresAt: number; readonly key: Promise<UserDelegationKey> } | undefined;

  constructor(
    private readonly service: BlobServiceClient,
    private readonly now: () => number = Date.now,
  ) {}

  /** The SAS query string, without `?`. The host is not part of the signature: the caller chooses the one its audience reaches. */
  async sign(request: SasRequest): Promise<string> {
    const { ttlSeconds, response } = request;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_PRESIGN_TTL_SECONDS)
      throw new SasTtlExceededError();
    const key = await this.delegationKey();
    return generateBlobSASQueryParameters(
      {
        containerName: request.container,
        blobName: request.blob,
        permissions: BlobSASPermissions.parse(request.op === 'GET' ? 'r' : 'w'),
        protocol: SASProtocol.Https,
        expiresOn: new Date(this.now() + ttlSeconds * 1000),
        ...(request.requestHeaders === undefined ? {} : { requestHeaders: { ...request.requestHeaders } }),
        ...(response?.disposition === undefined ? {} : { contentDisposition: response.disposition }),
        ...(response?.contentType === undefined ? {} : { contentType: response.contentType }),
        // a signed link to an applicant's document is never cached by a browser, a proxy or the edge
        ...(request.op === 'GET' ? { cacheControl: 'no-store' } : {}),
      },
      key,
      this.service.accountName,
    ).toString();
  }

  private async delegationKey(): Promise<UserDelegationKey> {
    const now = this.now();
    if (this.current === undefined || this.current.expiresAt - now <= 2 * MAX_PRESIGN_TTL_SECONDS * 1000) {
      const expiresAt = now + KEY_LIFETIME_MS;
      this.current = {
        expiresAt,
        key: this.service.getUserDelegationKey(new Date(now - CLOCK_SKEW_MS), new Date(expiresAt)),
      };
    }
    const asked = this.current;
    try {
      return await asked.key;
    } catch (error) {
      // a refusal is not kept: the next link asks again
      if (this.current === asked) this.current = undefined;
      throw error;
    }
  }
}

/** `<endpoint>/<container>/<key>?<sas>`; every segment of the key is encoded, its slashes are kept. */
export const blobUrl = (endpoint: string, container: string, key: string, sas: string): string =>
  `${endpoint}/${container}/${key.split('/').map(encodeURIComponent).join('/')}?${sas}`;
