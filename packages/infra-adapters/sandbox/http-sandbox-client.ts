import { createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import {
  SANDBOX_CLIENT_SLACK_MS,
  SANDBOX_JOB_DEADLINE_MS,
  SandboxJobRequest,
  SandboxJobResponse,
  parseClamdVersion,
  type SignatureDatabase,
} from '@prometheus/contracts';
import {
  SandboxBusyError,
  SandboxJobFailedError,
  SandboxUnavailableError,
  SecretFormatError,
  parseSecretJson,
  type SandboxClientPort,
  type ScannerStatusPort,
} from '@prometheus/infra-ports';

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
  /** Wall-clock budget of one call. Never below the sandbox's own job deadline plus the slack (see {@link DEFAULT_CLIENT_TIMEOUT_MS}). */
  readonly timeoutMs?: number;
}

/** The sandbox answers `PROCESSING_LIMIT` at its deadline; the client must still be listening then (TC-14 HIGH-3). */
export const DEFAULT_CLIENT_TIMEOUT_MS = SANDBOX_JOB_DEADLINE_MS + SANDBOX_CLIENT_SLACK_MS;

export function signJob(key: KeyObject, issuedAt: number, rawBody: Uint8Array): string {
  const digest = createHash('sha256').update(rawBody).digest('hex');
  const signature = sign('sha256', Buffer.from(`v1.${issuedAt}.${digest}`), {
    key,
    dsaEncoding: 'ieee-p1363',
  });
  return `v1=${signature.toString('base64url')}`;
}

export class HttpSandboxClient implements SandboxClientPort, ScannerStatusPort {
  private readonly key: KeyObject;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly url: string;
  private readonly healthUrl: string;

  constructor(options: HttpSandboxClientOptions) {
    const jwk = parseSecretJson('sandbox_job_signing_private_jwk', options.privateJwk);
    try {
      this.key = createPrivateKey({ key: jwk as object, format: 'jwk' });
    } catch {
      throw new SecretFormatError('sandbox_job_signing_private_jwk', 'is not a usable private JWK');
    }
    this.now = options.now ?? Date.now;
    this.timeoutMs = Math.max(options.timeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS, DEFAULT_CLIENT_TIMEOUT_MS);
    const base = options.baseUrl.replace(/\/$/, '');
    this.url = `${base}/v1/jobs`;
    this.healthUrl = `${base}/healthz`;
  }

  /**
   * A sandbox that does not answer its health probe is not THIS document's fault (it is restarting after its 25th job, or its scanner is
   * down): the caller waits and retries without counting a failure. Only a sandbox that was healthy a moment ago and then drops or
   * outlasts the job is blamed on the document.
   */
  private async healthy(): Promise<boolean> {
    try {
      const res = await fetch(this.healthUrl, { signal: AbortSignal.timeout(3_000) });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }

  /** The engine string the sandbox reports on `/healthz` (untrusted input: anything that is not clamd's VERSION shape reads as unknown). */
  async signatureDatabase(): Promise<SignatureDatabase | undefined> {
    try {
      const res = await fetch(this.healthUrl, { signal: AbortSignal.timeout(3_000) });
      const body: unknown = await res.json();
      const scanner =
        typeof body === 'object' && body !== null ? (body as { scanner?: unknown }).scanner : undefined;
      return res.ok && typeof scanner === 'string' ? parseClamdVersion(scanner) : undefined;
    } catch {
      return undefined;
    }
  }

  async runJob(request: SandboxJobRequest): Promise<SandboxJobResponse> {
    if (!(await this.healthy())) throw new SandboxUnavailableError('doc-sandbox is not healthy');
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
      throw attributable(error)
        ? new SandboxJobFailedError('doc-sandbox gave up on the job', { cause: error })
        : new SandboxUnavailableError('doc-sandbox unreachable', { cause: error });
    }
    if (response.status === 503) {
      const retry = Number(response.headers.get('retry-after'));
      await response.body?.cancel();
      throw new SandboxBusyError(Number.isFinite(retry) && retry > 0 ? retry : 1);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw response.status === 500
        ? new SandboxJobFailedError('doc-sandbox answered 500')
        : new SandboxUnavailableError(`doc-sandbox answered ${response.status}`);
    }
    const parsed = SandboxJobResponse.safeParse(await response.json());
    if (!parsed.success) throw new SandboxUnavailableError('doc-sandbox answer does not match the contract');
    if (parsed.data.job_id !== request.job_id)
      throw new SandboxUnavailableError('doc-sandbox answered a different job');
    return parsed.data;
  }
}

/** A refused connection is a restarting container; a timeout or a connection that dropped mid-call is the job. */
function attributable(error: unknown): boolean {
  const names = new Set<string>();
  for (let e: unknown = error; e instanceof Error && names.size < 5; e = e.cause) {
    names.add(e.name);
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') names.add(code);
  }
  if (names.has('ECONNREFUSED') || names.has('ENOTFOUND') || names.has('EHOSTUNREACH')) return false;
  return names.has('TimeoutError') || names.has('ECONNRESET') || names.has('UND_ERR_SOCKET');
}
