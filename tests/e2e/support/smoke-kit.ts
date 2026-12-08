/**
 * Shared plumbing of the host-run smokes against the built `apps/core` (`pnpm smoke:t5`): numbered steps, a thin HTTP client, Mailpit
 * reads, shell runs and the student journey primitives (OTP sign-in, Profile Gate, signed voice intake). Nothing here knows a
 * business rule; assertions live in the smoke.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copySha256 } from '@prometheus/copy';
import { signPostCall } from '@prometheus/infra-adapters/elevenlabs';
import { conversationIdFor } from '@prometheus/infra-adapters/local';

export const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const PORT = process.env['CORE_HTTP_PORT'] ?? '8787';
export const BASE = `http://127.0.0.1:${PORT}`;
export const MAILPIT = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
export const TURNSTILE = 'XXXX.DUMMY.TOKEN.XXXX';
export const SEASON = '2027-FALL';

export class StepFailed extends Error {
  override readonly name = 'StepFailed';
}

let smokeTag = 't5';
/** Names the running smoke in every log line and step label (default `t5`). */
export const setSmokeTag = (tag: string): void => {
  smokeTag = tag;
};
export const log = (line: string): void => console.log(`[smoke:${smokeTag}] ${line}`);
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const secret = (name: string): string =>
  readFileSync(join(process.env['SECRETS_DIR'] ?? `${ROOT}.secrets`, name), 'utf8').replace(/\r?\n$/, '');

export async function step<T>(label: string, work: () => Promise<T> | T): Promise<T> {
  const started = performance.now();
  try {
    const value = await work();
    log(`STEP ${label}: OK (${Math.round(performance.now() - started)} ms)`);
    return value;
  } catch (error) {
    log(`STEP ${label}: FAILED - ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

export function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): string {
  const res = spawnSync(command, [...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new StepFailed(
      `${[command, ...args].join(' ')} exited ${res.status}: ${(res.stderr || res.stdout).slice(-2_000)}`,
    );
  }
  return res.stdout;
}

export interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
}

export async function api(
  method: string,
  path: string,
  o: {
    token?: string;
    body?: unknown;
    raw?: string;
    idem?: boolean | string;
    headers?: Record<string, string>;
  } = {},
): Promise<Reply> {
  // a fresh connection per call: the server closes idle keep-alive sockets after 5 s and a reused one would reset mid-flight
  const headers: Record<string, string> = { connection: 'close', ...o.headers };
  if (o.token !== undefined) headers['authorization'] = `Bearer ${o.token}`;
  if (o.idem !== undefined && o.idem !== false)
    headers['idempotency-key'] = o.idem === true ? randomUUID() : o.idem;
  let body = o.raw;
  if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers['content-type'] = 'application/json';
  }
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  } catch (error) {
    const cause =
      error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error);
    throw new StepFailed(`${method} ${path}: ${cause}`);
  }
  const text = await res.text();
  return {
    status: res.status,
    body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
    headers: res.headers,
  };
}

export function expectStatus(r: Reply, want: number, what: string): Reply {
  if (r.status !== want)
    throw new StepFailed(`${what}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 500)}`);
  return r;
}

export function check(condition: boolean, what: string, evidence?: unknown): void {
  if (!condition)
    throw new StepFailed(
      `${what}${evidence === undefined ? '' : ` :: ${JSON.stringify(evidence).slice(0, 600)}`}`,
    );
}

export async function waitFor<T>(
  what: string,
  timeoutMs: number,
  probe: () => Promise<T | undefined> | T | undefined,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const got = await probe();
    if (got !== undefined) return got;
    if (Date.now() > until) throw new StepFailed(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(150);
  }
}

export async function mailsTo(to: string): Promise<Array<{ ID: string; Subject: string }>> {
  const found = (await (
    await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`)
  ).json()) as { messages: Array<{ ID: string; Subject: string }> };
  return found.messages;
}

export async function mailTo(
  to: string,
  subjectPart: string,
  timeoutMs: number,
): Promise<{ subject: string; html: string }> {
  const hit = await waitFor(`mail "${subjectPart}" for ${to}`, timeoutMs, async () =>
    (await mailsTo(to)).find((m) => m.Subject.includes(subjectPart)),
  );
  const msg = (await (await fetch(`${MAILPIT}/api/v1/message/${hit.ID}`)).json()) as { HTML: string };
  return { subject: hit.Subject, html: msg.HTML };
}

export const consents = [
  {
    kind: 'TERMS_PRIVACY',
    copy_key: 'auth.signup.terms',
    copy_sha256: copySha256('en', 'auth.signup.terms'),
  },
  {
    kind: 'NON_EU_CONFIRM',
    copy_key: 'auth.signup.non_eu_confirm',
    copy_sha256: copySha256('en', 'auth.signup.non_eu_confirm'),
  },
];

export const attestations = () => [
  {
    copy_key: 'checkout.waiver.service_scope',
    copy_sha256: copySha256('en', 'checkout.waiver.service_scope'),
  },
  {
    copy_key: 'checkout.waiver.immediate_delivery',
    copy_sha256: copySha256('en', 'checkout.waiver.immediate_delivery'),
  },
];

export type Persona = 'BACHELOR_ATTESTAT' | 'MASTER_BACHELOR_DEGREE';

/** Data Collection results of a finished call. */
export function collected(persona: Persona): Record<string, { value: unknown }> {
  const common = {
    diploma_country: 'AZ',
    diploma_status: 'IN_PROGRESS',
    expected_diploma_month: '2027-06',
    target_season: SEASON,
    preferred_countries: [],
    instruction_languages: ['en'],
    household_income_under_25k_eur: 'UNKNOWN',
    exams: [],
    annual_budget_eur: 12000,
  };
  const specific =
    persona === 'BACHELOR_ATTESTAT'
      ? {
          diploma_type: 'CIS_11YR_ATTESTAT',
          years_of_schooling: 11,
          prior_instruction_language: 'az',
          prior_emi_pct: 100,
          prior_field_code: 'STEM_QRUP_1',
          gpa_normalized_100: 85,
          target_degree: 'BACHELOR',
          target_fields: ['computer science'],
          open_to_scholarships: false,
        }
      : {
          diploma_type: 'BACHELOR_DEGREE',
          years_of_schooling: 15,
          prior_instruction_language: 'en',
          prior_emi_pct: 100,
          prior_field_code: 'CS_IT',
          gpa_normalized_100: 84,
          target_degree: 'MASTER',
          target_fields: ['computer science'],
          open_to_scholarships: true,
        };
  return Object.fromEntries(Object.entries({ ...common, ...specific }).map(([k, v]) => [k, { value: v }]));
}

export interface Student {
  readonly label: string;
  readonly email: string;
  readonly token: string;
  readonly applicantId: string;
  readonly ip: string;
}

/** Email OTP sign-in through the Mailpit HTTP API. */
export async function signIn(
  label: string,
  ip: string,
  email: string = `smoke5.${label}.${randomUUID().slice(0, 10)}@example.test`,
): Promise<Student> {
  expectStatus(
    await api('POST', '/api/v1/auth/email/start', {
      body: { email, turnstile_token: TURNSTILE, preferred_language: 'en' },
    }),
    202,
    'email/start',
  );
  const mail = await mailTo(email, 'sign-in code', 10_000);
  const otp = /(\d{6})/.exec(mail.subject)?.[1];
  if (otp === undefined) throw new StepFailed('no OTP in the sign-in mail');
  const session = expectStatus(
    await api('POST', '/api/v1/auth/email/verify', { body: { email, otp } }),
    200,
    'email/verify',
  ).body;
  const token = String(session['access_token']);
  // the access token's subject is the applicant id (what every ownership check scopes to)
  const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as {
    sub?: string;
  };
  const applicantId = String(claims.sub ?? '');
  return { label, email, token, applicantId, ip };
}

export interface Identity {
  readonly fullNameLatin: string;
  readonly dob: string;
}

export function completeProfile(s: Student, who: Identity): Promise<Reply> {
  return api('PUT', '/api/v1/profile/completion', {
    token: s.token,
    body: {
      full_name_latin: who.fullNameLatin,
      dob: who.dob,
      citizenship_country: 'AZ',
      residence_country: 'AZ',
      preferred_language: 'en',
      consents,
    },
  });
}

/** A signed post-call (WF-11) for a fresh voice session, then `/complete`: persisted matches. */
export async function voiceIntake(s: Student, persona: Persona): Promise<Array<Record<string, unknown>>> {
  const start = expectStatus(
    await api('POST', '/api/v1/intake/sessions', {
      token: s.token,
      idem: true,
      body: {
        modality: 'VOICE',
        language: 'en',
        ai_disclosure_acknowledged: true,
        disclosure_copy_sha256: copySha256('en', 'intake.voice.ai_banner'),
        store_audio: false,
        turnstile_token: TURNSTILE,
      },
    }),
    201,
    'voice mint',
  );
  const sessionId = String(start.body['session_id']);
  const raw = JSON.stringify({
    type: 'post_call_transcription',
    event_timestamp: Math.floor(Date.now() / 1000),
    data: {
      conversation_id: conversationIdFor(String(start.body['conversation_token'])),
      status: 'done',
      metadata: { call_duration_secs: 287 },
      analysis: { data_collection_results: collected(persona) },
    },
  });
  const signature = signPostCall(secret('voice_webhook_hmac_secret'), raw, Math.floor(Date.now() / 1000));
  expectStatus(
    await api('POST', '/api/v1/webhooks/elevenlabs/post-call', {
      raw,
      headers: { 'content-type': 'application/json', 'elevenlabs-signature': signature },
    }),
    200,
    'signed post-call (WF-11)',
  );
  expectStatus(
    await api('POST', `/api/v1/intake/sessions/${sessionId}/complete`, { token: s.token, idem: true }),
    200,
    '/complete',
  );
  const list = expectStatus(await api('GET', '/api/v1/matches', { token: s.token }), 200, 'GET /matches');
  return list.body['matches'] as Array<Record<string, unknown>>;
}

/**
 * The payer confirms in the stripe-fake and the signed `payment_intent.succeeded` event reaches the Stripe webhook (the order turns PAID
 * through the settlement obligations). Resolves with the wall-clock time the webhook was acknowledged.
 */
export async function confirmAndDeliverIntent(
  payerEmail: string,
  intent: string,
  fingerprint: string,
): Promise<number> {
  const path = `/api/v1/dev/stripe/payment-intents/${intent}`;
  expectStatus(
    await api('POST', `${path}/confirm`, {
      body: {
        outcome: 'succeeded',
        card_country: 'AZ',
        card_fingerprint: fingerprint,
        payer_email: payerEmail,
      },
    }),
    200,
    'stripe-fake confirm',
  );
  const event = expectStatus(
    await api('POST', `${path}/event`, { body: { type: 'payment_intent.succeeded' } }),
    200,
    'stripe-fake event',
  ).body;
  expectStatus(
    await api('POST', '/api/v1/webhooks/stripe', {
      raw: String(event['raw_body']),
      headers: { 'content-type': 'application/json', 'stripe-signature': String(event['signature']) },
    }),
    200,
    'signed Stripe webhook',
  );
  return Date.now();
}

/** Read-only superuser SELECT through the compose postgres container (the `dbos_core` tables are not readable by the application role). */
export function adminQuery(statement: string): string {
  const res = spawnSync(
    'docker',
    [
      'compose',
      '-f',
      'deploy/compose/compose.yaml',
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      process.env['PG_ADMIN_USER'] ?? 'postgres',
      '-d',
      process.env['PG_DATABASE'] ?? 'prometheus',
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      statement,
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );
  if (res.status !== 0) throw new StepFailed(`psql failed: ${(res.stderr || res.stdout).slice(-500)}`);
  return res.stdout.trim();
}

/**
 * FO-T6-1: every refund waits for staff approval. Approves each pending request through the REAL interim CLI (`ops:refund approve`, the
 * `ops_api_login` pool and its `SET ROLE ops_admin`), exactly as an operator would until the Backoffice (M-C2). The running core's driver tick
 * claims the armed legs; the caller waits for the outcome. Returns the approved request ids.
 */
export function approvePendingRefundsViaCli(operator = 'smoke.operator', ticketRef = 'OPS-1'): string[] {
  run(process.execPath, ['scripts/db.mjs', 'dev-roles']);
  const pending = adminQuery(
    "SELECT id FROM commerce.refund_approval_request WHERE status = 'PENDING_APPROVAL' ORDER BY created_at, id",
  );
  const ids = pending === '' ? [] : pending.split('\n');
  let password = 'dev_ops_api_login';
  try {
    password = readFileSync(join(ROOT, '.secrets', 'ops_api_login_db_password'), 'utf8').trim();
  } catch {
    /* the dev default of `db:dev-roles` */
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    INFRA_PROFILE: 'local',
    OPS_API_DATABASE_URL: `postgres://ops_api_login:${password}@${process.env['PG_HOST'] ?? 'localhost'}:${process.env['PG_PORT'] ?? '5432'}/${process.env['PG_DATABASE'] ?? 'prometheus'}`,
  };
  for (const id of ids)
    run(
      process.execPath,
      ['apps/core/dist/cli/refund.js', 'approve', id, '--operator', operator, '--ticket', ticketRef],
      env,
    );
  return ids;
}

/** True when something already accepts TCP connections on `PORT` (a stale core, another smoke, a reviewer's IT server). */
const portInUse = (): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(PORT) });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });

/**
 * The built `apps/core` as a child process the smoke owns. Fails closed on the two environment faults that otherwise surface as a bare
 * "fetch failed" steps later: a foreign listener already on `PORT` (its /healthz would pass while our core dies on EADDRINUSE) and a core
 * that exits mid-stage. Both pipes are drained (an undrained pipe blocks the child once the OS buffer fills) and the tail is kept for reports.
 */
export class CoreProcess {
  private tail = '';
  private readonly proc: ChildProcess;

  private constructor(entry: string, sweepIntervalMs: string | undefined, extraEnv: NodeJS.ProcessEnv) {
    this.proc = spawn(process.execPath, [entry], {
      cwd: ROOT,
      env: {
        ...process.env,
        CORE_HTTP_PORT: PORT,
        ...(sweepIntervalMs === undefined ? {} : { CORE_SWEEP_INTERVAL_MS: sweepIntervalMs }),
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const keep = (d: Buffer): void => {
      this.tail = (this.tail + d.toString()).slice(-4_000);
    };
    this.proc.stdout?.on('data', keep);
    this.proc.stderr?.on('data', keep);
  }

  /** `sweepIntervalMs` unset keeps the core's own default; `extraEnv` is for the stage that needs a catalogue or a cassette directory. */
  static async start(
    entry: string,
    sweepIntervalMs?: string,
    extraEnv: NodeJS.ProcessEnv = {},
  ): Promise<CoreProcess> {
    if (await portInUse())
      throw new StepFailed(
        `port ${PORT} is already in use before the core started (a stale core or another process owns it)`,
      );
    return new CoreProcess(entry, sweepIntervalMs, extraEnv);
  }

  /** The last 4 kB the core wrote to stdout/stderr. */
  get output(): string {
    return this.tail;
  }

  /** Throws with the exit code and the last output when the process is gone. */
  assertAlive(): void {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null)
      throw new StepFailed(
        `core exited (code ${this.proc.exitCode}, signal ${this.proc.signalCode}); last output: ${this.tail.slice(-1_500)}`,
      );
  }

  async waitHealthy(timeoutMs: number): Promise<void> {
    await waitFor('core /healthz', timeoutMs, async () => {
      this.assertAlive();
      try {
        return (await fetch(`${BASE}/healthz`)).ok ? true : undefined;
      } catch {
        return undefined;
      }
    });
    this.assertAlive();
  }

  /** Runs one step body; a failure is re-thrown with the core's liveness and last output attached. */
  async guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const base = error instanceof Error ? error.message : String(error);
      const state =
        this.proc.exitCode === null && this.proc.signalCode === null
          ? 'core still running'
          : `core exited (code ${this.proc.exitCode}, signal ${this.proc.signalCode})`;
      throw new StepFailed(`${base} [${state}; core output tail: ${this.tail.slice(-1_500)}]`, {
        cause: error,
      });
    }
  }

  stop(): void {
    this.proc.kill();
  }
}

/**
 * Deletes the Valkey WF-02 blueprint cache. The cache outlives a reset database (key = composite key + node-version hash, TTL 1 h) and its
 * entries name the spec / rule ROW IDS of the database that wrote them: after `db:reset-local` a hit would persist a blueprint that points at ids
 * the new database never had, a foreign-key failure inside the WF-02 compile step that DBOS retries silently (the application never leaves
 * PAID_RESOLVING_REQ). A smoke that starts from a fresh database flushes it first.
 */
export function flushBlueprintCache(): void {
  const compose = ['compose', '-f', 'deploy/compose/compose.yaml', 'exec', '-T', 'valkey', 'valkey-cli'];
  const keys = run('docker', [...compose, '--scan', '--pattern', 'wiki_blueprint:*'])
    .split('\n')
    .map((k) => k.trim())
    .filter((k) => k !== '');
  if (keys.length > 0) run('docker', [...compose, 'del', ...keys]);
}
