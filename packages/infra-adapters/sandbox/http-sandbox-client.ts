import { createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { SandboxJobRequest, SandboxJobResponse } from '@prometheus/contracts';
import { SandboxBusyError, SandboxUnavailableError, type SandboxClientPort } from '@prometheus/infra-ports';

/**
 * HTTP transport + ES256 signer for the doc-sandbox (TECH_CONSULT-9 L5). Every job carries
 * `X-Job-Issued-At: <unix seconds>` and `X-Job-Signature: v1=<base64url ES256 over "v1." + issued_at + "." + hex(sha256(raw body))>`;
 * the sandbox verifies both BEFORE it parses the body, within a 30 s window, and refuses a replayed job id. Local transport is
 * the dual-homed `sbx-gateway` forwarder (an untrusted TCP pipe: it cannot forge a job); the production transport is T8.
 */
export interface HttpSandboxClientOptions {
  readonly baseUrl: string;
  /** The private ES256 key as a JWK (the `sandbox_job_signing_private_jwk` secret). */
  readonly privateJwk: string;
  readonly now?: () => number;
  /** Wall-clock budget of one job (the sandbox itself caps a job at 15 s of tool time plus transfer). */
  readonly timeoutMs?: number;
}

export function signJob(key: KeyObject, issuedAt: number, rawBody: Uint8Array): string {
  const digest = createHash('sha256').update(rawBody).digest('hex');
  const signature = sign('sha256', Buffer.from(`v1.${issuedAt}.${digest}`), {
    key,
    dsaEncoding: 'ieee-p1363',
  });
  return `v1=${signature.toString('base64url')}`;
}

export class HttpSandboxClient implements SandboxClientPort {
  private readonly key: KeyObject;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly url: string;

  constructor(options: HttpSandboxClientOptions) {
    this.key = createPrivateKey({ key: JSON.parse(options.privateJwk) as object, format: 'jwk' });
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.url = `${options.baseUrl.replace(/\/$/, '')}/v1/jobs`;
  }

  async runJob(request: SandboxJobRequest): Promise<SandboxJobResponse> {
    const body = Buffer.from(JSON.stringify(SandboxJobRequest.parse(request)));
    const issuedAt = Math.floor(this.now() / 1000);
    let response: Response;
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-job-issued-at': String(issuedAt),
          'x-job-signature': signJob(this.key, issuedAt, body),
        },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new SandboxUnavailableError('doc-sandbox unreachable', { cause: error });
    }
    if (response.status === 503) {
      const retry = Number(response.headers.get('retry-after'));
      await response.body?.cancel();
      throw new SandboxBusyError(Number.isFinite(retry) && retry > 0 ? retry : 1);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new SandboxUnavailableError(`doc-sandbox answered ${response.status}`);
    }
    const parsed = SandboxJobResponse.safeParse(await response.json());
    if (!parsed.success) throw new SandboxUnavailableError('doc-sandbox answer does not match the contract');
    if (parsed.data.job_id !== request.job_id)
      throw new SandboxUnavailableError('doc-sandbox answered a different job');
    return parsed.data;
  }
}
