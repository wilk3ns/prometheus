import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { SandboxConfig } from './config.js';
import { engineVersion, ping } from './clamd.js';
import { jobsDirResidue, runJob, type JobRequest, type JobResult } from './job.js';
import type { Kind } from './magic.js';
import { parsePutHeaders, type UploadLink } from './put-headers.js';
import type { JobVerifier } from './signature.js';
import { killAllGroups, strayProcesses, survivors } from './tools.js';

const MAX_BODY_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KINDS: readonly string[] = ['application/pdf', 'image/jpeg', 'image/png'];

/** Hand validation of the job envelope (same shape as `SandboxJobRequest` of the contracts; `test/envelope.test.ts` keeps them equal). */
export function parseJob(raw: unknown): JobRequest | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const j = raw as Record<string, unknown>;
  const url = (v: unknown): v is string =>
    typeof v === 'string' && /^https?:\/\/[^\s]+$/.test(v) && v.length <= 4096;
  const uploadLink = (target: unknown, raw: unknown): UploadLink | undefined => {
    const headers = parsePutHeaders(raw);
    return url(target) && headers !== undefined ? { url: target, headers } : undefined;
  };
  const allowed = new Set([
    'job_id',
    'input_url',
    'declared_sha256',
    'declared_mime',
    'declared_type',
    'clean_put_url',
    'clean_put_headers',
    'preview_put_url',
    'preview_put_headers',
    'want_text',
    'max_pages',
  ]);
  if (Object.keys(j).some((k) => !allowed.has(k))) return undefined;
  if (typeof j['job_id'] !== 'string' || !UUID.test(j['job_id'])) return undefined;
  if (!url(j['input_url'])) return undefined;
  const cleanPut = uploadLink(j['clean_put_url'], j['clean_put_headers']);
  if (cleanPut === undefined) return undefined;
  // the preview pair is there as a whole or not at all
  const wantsPreview = j['preview_put_url'] !== undefined || j['preview_put_headers'] !== undefined;
  const previewPut = wantsPreview ? uploadLink(j['preview_put_url'], j['preview_put_headers']) : undefined;
  if (wantsPreview && previewPut === undefined) return undefined;
  if (typeof j['declared_sha256'] !== 'string' || !/^[0-9a-f]{64}$/.test(j['declared_sha256']))
    return undefined;
  if (typeof j['declared_mime'] !== 'string' || !KINDS.includes(j['declared_mime'])) return undefined;
  if (typeof j['declared_type'] !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(j['declared_type']))
    return undefined;
  if (typeof j['want_text'] !== 'boolean') return undefined;
  if (
    typeof j['max_pages'] !== 'number' ||
    !Number.isInteger(j['max_pages']) ||
    j['max_pages'] < 1 ||
    j['max_pages'] > 50
  )
    return undefined;
  return {
    job_id: j['job_id'],
    input_url: j['input_url'],
    declared_sha256: j['declared_sha256'],
    declared_mime: j['declared_mime'] as Kind,
    declared_type: j['declared_type'],
    clean_put: cleanPut,
    preview_put: previewPut,
    want_text: j['want_text'],
    max_pages: j['max_pages'],
  };
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const part = chunk as Buffer;
    size += part.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}

/**
 * Resolves when the response is DONE, however it ended: `finish` (flushed), `close` (the client went away: the end callback
 * never fires on a destroyed socket and a `send` that waited for it would hold `busy` forever).
 */
function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<void> {
  return new Promise((resolve) => {
    if (res.destroyed || res.writableEnded) {
      resolve();
      return;
    }
    res.once('finish', () => resolve());
    res.once('close', () => resolve());
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  });
}

const STRAY_RECHECK_MS = 150;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A pid seen in two samples 150 ms apart (a healthcheck `wget` that lives a few ms is not an anomaly). */
async function persistentStrays(strays: () => number[]): Promise<number[]> {
  const first = strays();
  if (first.length === 0) return [];
  await sleep(STRAY_RECHECK_MS);
  const second = new Set(strays());
  return first.filter((p) => second.has(p));
}

/**
 * The doc-sandbox HTTP surface: `POST /v1/jobs` (ES256-authenticated, one job at a time) and `GET /healthz`. Any anomaly
 * (a scanner that does not answer, a parser that had to be killed, a process that outlived its job, residue in /jobs) answers
 * 500 and recycles the process; so does the 25th job. The container restarts clean (`restart: unless-stopped`).
 *
 * Liveness (TC-14 HIGH-3): a job has a wall-clock DEADLINE. Past it every process group is killed, the caller is answered
 * `200 REJECTED PROCESSING_LIMIT` if its response is still open, and the process exits. `/healthz` answers 503 when the
 * scanner does not PONG or the sandbox has been busy longer than the deadline, so an orchestrator never routes to a wedge.
 */
export function createSandboxServer(
  config: SandboxConfig,
  verifier: JobVerifier,
  exit: () => void = () => process.exit(0),
  runner: (config: SandboxConfig, job: JobRequest) => Promise<JobResult> = runJob,
  now: () => number = Date.now,
  /** The processes besides the sandbox's own: the container's /proc in production; a test on a shared host (a CI runner has hundreds) supplies its own view. */
  strays: () => number[] = strayProcesses,
): Server {
  let busy = false;
  let busySince = 0;
  let jobs = 0;
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      void send(res, 500, { code: 'INTERNAL' }).finally(exit);
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'GET' && req.url === '/healthz') {
      if (busy && now() - busySince > config.jobDeadlineMs) return send(res, 503, { status: 'WEDGED' });
      if (!(await ping(config.clamdHost, config.clamdPort)))
        return send(res, 503, { status: 'SCANNER_DOWN' });
      // what the engine has loaded: the core warns when the signatures grow old (T8 P6-4); absent when clamd does not tell
      const scanner = await engineVersion(config.clamdHost, config.clamdPort);
      return send(res, 200, { status: 'ok', ...(scanner === undefined ? {} : { scanner }) });
    }
    if (req.method !== 'POST' || req.url !== '/v1/jobs') return send(res, 404, { code: 'NOT_FOUND' });
    const body = await readBody(req);
    if (body === undefined) return send(res, 413, { code: 'PAYLOAD_TOO_LARGE' });
    const verdict = verifier.verify(body, header(req, 'x-job-issued-at'), header(req, 'x-job-signature'));
    if (verdict !== 'OK') return send(res, 401, { code: 'UNAUTHENTICATED', reason: verdict });
    if (busy) return send(res, 503, { code: 'SANDBOX_BUSY' }, { 'retry-after': '1' });
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      return send(res, 400, { code: 'VALIDATION_FAILED' });
    }
    const job = parseJob(parsed);
    if (job === undefined) return send(res, 400, { code: 'VALIDATION_FAILED' });
    if (!verifier.firstSight(job.job_id))
      return send(res, 401, { code: 'UNAUTHENTICATED', reason: 'REPLAYED' });
    busy = true;
    busySince = now();
    let anomaly = false;
    let answered = false;
    // the deadline: nothing a hostile document started may outlive it, and the caller learns the verdict (not a socket reset)
    const deadline = setTimeout(() => {
      if (answered) return;
      answered = true;
      anomaly = true;
      killAllGroups();
      console.error(
        JSON.stringify({ service: 'doc-sandbox', event: 'JOB_DEADLINE', deadline_ms: config.jobDeadlineMs }),
      );
      void send(res, 200, {
        job_id: job.job_id,
        outcome: 'REJECTED',
        reject_code: 'PROCESSING_LIMIT',
        input_sha256: null,
        recycled: true,
      }).finally(exit);
    }, config.jobDeadlineMs);
    try {
      const result = await runner(config, job);
      if (answered) return;
      jobs += 1;
      anomaly =
        (await persistentStrays(strays)).length > 0 ||
        survivors().length > 0 ||
        (await jobsDirResidue(config.jobsDir)).length > 0;
      const recycled = anomaly || jobs >= config.recycleAfterJobs;
      answered = true;
      await send(res, 200, { job_id: job.job_id, ...result, recycled });
      if (recycled) exit();
    } catch (error) {
      if (answered) return;
      answered = true;
      anomaly = true;
      // the class and a short message only: the job's URLs and bytes never reach a log
      console.error(
        JSON.stringify({
          service: 'doc-sandbox',
          event: 'JOB_ANOMALY',
          error: error instanceof Error ? `${error.name}: ${error.message.slice(0, 200)}` : 'unknown',
        }),
      );
      await send(res, 500, { code: 'INTERNAL', error: error instanceof Error ? error.name : 'unknown' });
      exit();
    } finally {
      clearTimeout(deadline);
      if (!anomaly) busy = false;
    }
  }

  return server;
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}
