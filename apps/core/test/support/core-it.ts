import { sql } from 'kysely';
import { randomInt, randomUUID } from 'node:crypto';
import { loadAiConfig } from '@prometheus/config';
import { loadCoreConfig } from '@prometheus/config/dev';
import { copySha256, type Locale } from '@prometheus/copy';
import { TURNSTILE_TEST_PASS_TOKEN } from '@prometheus/infra-adapters/local';
import type { CoreAdapters } from '../../src/composition/adapters.js';
import type { DocumentWorkflowOptions } from '../../src/modules/vault/index.js';
import type { IncidentSinkPort } from '../../src/modules/ops/index.js';
import type { Hono } from 'hono';
import { APPROVE_ALL_PENDING_SQL } from './refund-release.js';
import { adminSql } from '@prometheus/db/testing';
import type { BlueprintTuning, BlueprintWikiPort } from '../../src/modules/apps/index.js';
import { openDevRuntime, type DevAdapters, type DevRuntime } from '../../src/composition/dev.js';
import { RecordingBlueprint } from './blueprint-recorder.js';
import { buildApp, type BuiltApp } from '../../src/http/app.js';
import type { AppEnv } from '../../src/http/context.js';
import { runSweepJobs, type CoreRuntimeOptions, type SweepJobName } from '../../src/bootstrap.js';

/**
 * Shared harness of the T3 core ITs: the LOCAL composition (mock-oidc, Mailpit, Turnstile test fake, voice fake)
 * against the compose stack, driven in-process through the Hono app. Client IPs come from `cf-connecting-ip`
 * (CLIENT_IP_HEADER), so each test can use its own IP for the Valkey rate limits.
 */
export interface Harness {
  readonly runtime: DevRuntime;
  /** Present unless the harness runs the REAL WF-02 workflow (`blueprint: 'REAL'`): the starts the payment commit made. */
  readonly blueprintRecorder: RecordingBlueprint | undefined;
  readonly built: BuiltApp;
  readonly app: Hono<AppEnv>;
  close(): Promise<void>;
}

/** One quiesce per test file (module state is per file): the first harness of a file discards work left by earlier files. */
let orphansQuiesced = false;

/**
 * Integration files share one database. Timers and obligations that an EARLIER file left behind belong to a harness
 * (and a fake Stripe) that no longer exists: running them in this file's `timeTravel` / drain only produces vendor
 * errors and makes the file's own work wait behind a backlog that depends on file order (the root cause of the
 * flaky `/pay/resolve` and `[M-6]` ITs in a full run). They are closed here, before the file's first harness runs. Open tickets
 * and queued blob erasures are retired the same way (a file's own `afterAll` retires what it created: `it-isolation.ts`).
 */
async function quiesceOrphans(runtime: DevRuntime): Promise<void> {
  await sql`UPDATE apps.due_timer SET cancelled_at = now() WHERE fired_at IS NULL AND cancelled_at IS NULL`.execute(
    runtime.db,
  );
  // a refund leg left AWAITING_APPROVAL by an earlier file would be released by THIS file's `approvePendingRefunds()` and driven against this
  // file's fake Stripe: approve those requests through the definer function (`refund-release.ts`, the one release path) so that the UPDATE
  // below retires their released legs with the rest. The trigger is not bypassed
  adminSql(APPROVE_ALL_PENDING_SQL);
  await sql`UPDATE commerce.settlement_obligation
               SET status = 'SUCCEEDED', reason_code = 'IT_ORPHAN_QUIESCED', updated_at = now()
             WHERE status IN ('PENDING', 'VENDOR_PENDING')`.execute(runtime.db);
  // the same for the e-mail outbox: every commerce IT leaves receipt rows QUEUED, sealed under ITS harness's key, and a later file's dispatcher
  // would claim them first (a dispatcher batch is the 25 oldest due rows), send other tests' mail and starve its own rows
  // open tickets and queued blob erasures of earlier files: the ops-alert dispatcher would page them and the erasure drainer (a bounded
  // batch of the oldest rows) would work through them before this file's own rows
  adminSql(
    `UPDATE ops.discrepancy_ticket
        SET status = 'RESOLVED', resolved_at = now(), updated_at = now(), tg_alert_sent_at = coalesce(tg_alert_sent_at, now())
      WHERE status IN ('OPEN', 'IN_PROGRESS')`,
  );
  adminSql('DELETE FROM vault.blob_erasure_queue');
  await sql`UPDATE msg.outbox
               SET status = 'FAILED', last_error_code = 'IT_ORPHAN_QUIESCED', next_attempt_at = NULL, recipient_override_ciphertext = NULL
             WHERE status IN ('QUEUED', 'SENDING', 'BOUNCED_SOFT')`.execute(runtime.db);
}

/**
 * The sweep jobs that evaluate the WHOLE shared database and write what they find to global state (WF-15 trips breakers and flags from every row an earlier file left; the assertion
 * auditor tickets every stored admin assertion, the rejection watch every curator outcome of any file, the curator-down watch the oldest request any file left). A harness `sweep()` leaves them out: a file that calls `sweep()` for another job must not be the one the five-minute WF-15 claim strikes.
 * A file that tests one of them calls it directly (`scheduled.breakers.run()`) or names it in `HarnessOptions.sweepJobs`.
 */
export const GLOBAL_EVALUATOR_JOBS: readonly SweepJobName[] = [
  'breakers',
  'assertionAudit',
  'curatorRejections',
  'curatorDown',
];

/**
 * The harness runtime, whose `sweep()` runs the production job table minus the global evaluators the file did not name. The filter lives HERE, in test code: the production composition has no
 * option to leave a job out, so no entry can silently run a sweep without WF-15.
 */
function withoutGlobalEvaluators(runtime: DevRuntime, optIn: readonly SweepJobName[]): DevRuntime {
  const left = GLOBAL_EVALUATOR_JOBS.filter((job) => !optIn.includes(job));
  const jobs = Object.fromEntries(
    Object.entries(runtime.sweepJobs).filter(([name]) => !left.some((job) => job === name)),
  );
  return { ...runtime, sweep: () => runSweepJobs(jobs) };
}

export interface HarnessOptions {
  /** Global-evaluator sweep jobs this file asks `sweep()` to run (see `GLOBAL_EVALUATOR_JOBS`). */
  readonly sweepJobs?: readonly SweepJobName[];
  /**
   * `RECORD` (default): the settlement handlers' WF-02 start is recorded and NOT run, so ITs of commerce / swaps / erasure
   * keep their applications `PAID_RESOLVING_REQ` (their catalogs hold BASELINE nodes that WF-02 would wait on). `REAL`: the DBOS
   * workflow runs as in production (with `blueprintTuning` shortening its wait loop).
   */
  readonly blueprint?: 'RECORD' | 'REAL';
  readonly blueprintTuning?: Partial<BlueprintTuning>;
  /** Wraps the wiki reader of the REAL WF-02 (an IT that must fail the compile permanently). */
  readonly blueprintWiki?: (real: BlueprintWikiPort) => BlueprintWikiPort;
  /** Shortens the WF-04 step retry schedules. */
  readonly vaultWorkflow?: DocumentWorkflowOptions;
  /** Wraps the ops incident sink (observe what the modules raise). */
  readonly incidentSink?: (real: IncidentSinkPort) => IncidentSinkPort;
  /** Replaces or removes adapters (a sandbox fake that tracks concurrency; no document pipeline at all). */
  readonly wrapAdapters?: (real: CoreAdapters) => CoreAdapters;
  /** Replaces the model adapters before the router is built (scripts a vendor failure, a slow primary or a hostile answer). */
  readonly wrapModelAdapters?: CoreRuntimeOptions['wrapModelAdapters'];
  /** `false` skips the once-per-file orphan quiesce: ONLY for the failing control of `quiesce-orphans.it.ts`. */
  readonly quiesceOrphans?: boolean;
}

export async function openHarness(
  env: Record<string, string> = {},
  prepare?: (adapters: DevAdapters) => void,
  options: HarnessOptions = {},
): Promise<Harness> {
  const merged = { ...process.env, CLIENT_IP_HEADER: 'cf-connecting-ip', ...env };
  const recorder = options.blueprint === 'REAL' ? undefined : new RecordingBlueprint();
  const first = !orphansQuiesced && options.quiesceOrphans !== false;
  // WF-02 / WF-07 runs of earlier files wait on nodes of catalogs no curator serves: cancel them before this file's DBOS launches
  if (first)
    adminSql(
      `UPDATE dbos_core.workflow_status SET status = 'CANCELLED' WHERE status IN ('PENDING','ENQUEUED') AND name LIKE 'WF-0%'`,
    );
  // the provider fake answers INTO this harness's own app, in process: no socket, so nothing reaches a dev core listening on 8787 (TC-26 section 3)
  const inProcess: { app: Hono<AppEnv> | undefined } = { app: undefined };
  const opened = await openDevRuntime(loadCoreConfig(merged), loadAiConfig(merged), prepare, {
    mailEvents: {
      post: (event) =>
        inProcess.app === undefined
          ? Promise.resolve()
          : inProcess.app.request('/api/v1/webhooks/email/events', {
              method: 'POST',
              headers: event.headers,
              body: event.body,
            }),
    },
    ...(recorder === undefined ? {} : { blueprintStarter: () => recorder }),
    ...(options.blueprintTuning === undefined ? {} : { blueprintTuning: options.blueprintTuning }),
    ...(options.blueprintWiki === undefined ? {} : { blueprintWiki: options.blueprintWiki }),
    ...(options.wrapAdapters === undefined ? {} : { wrapAdapters: options.wrapAdapters }),
    ...(options.vaultWorkflow === undefined ? {} : { vaultWorkflow: options.vaultWorkflow }),
    ...(options.incidentSink === undefined ? {} : { incidentSink: options.incidentSink }),
    ...(options.wrapModelAdapters === undefined ? {} : { wrapModelAdapters: options.wrapModelAdapters }),
  });
  const runtime = withoutGlobalEvaluators(opened, options.sweepJobs ?? []);
  if (!orphansQuiesced && options.quiesceOrphans !== false) {
    orphansQuiesced = true;
    await quiesceOrphans(runtime);
  }
  const built = buildApp(runtime);
  inProcess.app = built.app;
  return { runtime, blueprintRecorder: recorder, built, app: built.app, close: () => runtime.close() };
}

export const PASS = TURNSTILE_TEST_PASS_TOKEN;

export function randomIp(): string {
  return `10.${randomInt(0, 255)}.${randomInt(0, 255)}.${randomInt(1, 254)}`;
}

export function uniqueEmail(tag: string): string {
  return `${tag}.${randomUUID().slice(0, 12)}@example.test`;
}

export interface CallOptions {
  readonly token?: string;
  readonly body?: unknown;
  readonly rawBody?: string;
  readonly idem?: string | true;
  readonly ip?: string;
  readonly headers?: Record<string, string>;
}

export interface CallResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
}

export async function call(
  h: Harness,
  method: string,
  path: string,
  o: CallOptions = {},
): Promise<CallResult> {
  const headers: Record<string, string> = { 'cf-connecting-ip': o.ip ?? randomIp(), ...o.headers };
  if (o.token !== undefined) headers['authorization'] = `Bearer ${o.token}`;
  if (o.idem !== undefined) headers['idempotency-key'] = o.idem === true ? randomUUID() : o.idem;
  let body: string | undefined = o.rawBody;
  if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers['content-type'] = 'application/json';
  }
  const res = await h.app.request(path, { method, headers, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text !== '') {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { raw: text };
    }
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

// ---- mock-oidc ---------------------------------------------------------------------------------------------

const MOCK = (): string => process.env['MOCK_OIDC_URL'] ?? 'http://localhost:8090';

export const CLIENT_IDS = {
  GOOGLE: (process.env['GOOGLE_OIDC_CLIENT_IDS'] ?? 'prometheus-local-google-client').split(',')[0] ?? '',
  APPLE: (process.env['APPLE_OIDC_CLIENT_IDS'] ?? 'app.prometheus.local').split(',')[0] ?? '',
} as const;

export async function mintIdToken(
  provider: 'GOOGLE' | 'APPLE',
  claims: Record<string, unknown>,
  signWith: 'issuer' | 'rogue' = 'issuer',
): Promise<string> {
  const res = await fetch(`${MOCK()}/${provider.toLowerCase()}/mint`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ claims: { aud: CLIENT_IDS[provider], ...claims }, sign_with: signWith }),
  });
  if (!res.ok) throw new Error(`mock-oidc mint failed: ${res.status}`);
  return ((await res.json()) as { id_token: string }).id_token;
}

export async function serverNonce(h: Harness, provider: 'GOOGLE' | 'APPLE'): Promise<string> {
  const r = await call(h, 'POST', '/api/v1/auth/nonce', { body: { provider } });
  if (r.status !== 201) throw new Error(`nonce: ${r.status}`);
  return String(r.body['nonce']);
}

export interface Session {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly applicantId: string;
}

function session(r: CallResult): Session {
  if (r.status !== 200) throw new Error(`sign-in failed: ${r.status} ${JSON.stringify(r.body)}`);
  return {
    accessToken: String(r.body['access_token']),
    refreshToken: String(r.body['refresh_token']),
    applicantId: String(r.body['applicant_id']),
  };
}

export async function signInOidc(
  h: Harness,
  provider: 'GOOGLE' | 'APPLE',
  sub: string,
  email: string,
  emailVerified = true,
): Promise<Session> {
  const nonce = await serverNonce(h, provider);
  const idToken = await mintIdToken(provider, { sub, email, email_verified: emailVerified, nonce });
  return session(
    await call(h, 'POST', `/api/v1/auth/oauth/${provider.toLowerCase()}`, {
      body: { id_token: idToken, turnstile_token: PASS },
    }),
  );
}

// ---- Mailpit ---------------------------------------------------------------------------------------------

const MAILPIT = (): string => process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';

export interface MailpitMessage {
  readonly Subject: string;
  readonly HTML: string;
}

/** Latest message delivered to `to` (polls Mailpit's HTTP API). */
export async function latestMail(
  to: string,
  afterCount = 0,
): Promise<MailpitMessage & { readonly count: number }> {
  for (let i = 0; i < 50; i += 1) {
    const res = await fetch(`${MAILPIT()}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`);
    const list = (await res.json()) as { messages: Array<{ ID: string }>; messages_count: number };
    if (list.messages.length > afterCount) {
      const newest = list.messages[0];
      if (newest === undefined) break;
      const msg = (await (await fetch(`${MAILPIT()}/api/v1/message/${newest.ID}`)).json()) as MailpitMessage;
      return { ...msg, count: list.messages.length };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no mail for ${to}`);
}

export function otpOf(mail: MailpitMessage): string {
  const m = /(\d{6})/.exec(mail.Subject);
  if (m?.[1] === undefined) throw new Error('no OTP in subject');
  return m[1];
}

export function magicTokenOf(mail: MailpitMessage): string {
  const m = /#token=([A-Za-z0-9_-]{43})/.exec(mail.HTML);
  if (m?.[1] === undefined) throw new Error('no magic link in body');
  return m[1];
}

export async function signInEmail(h: Harness, email: string, language: Locale = 'en'): Promise<Session> {
  const start = await call(h, 'POST', '/api/v1/auth/email/start', {
    body: { email, turnstile_token: PASS, preferred_language: language },
  });
  if (start.status !== 202) throw new Error(`email/start: ${start.status} ${JSON.stringify(start.body)}`);
  const mail = await latestMail(email);
  return session(await call(h, 'POST', '/api/v1/auth/email/verify', { body: { email, otp: otpOf(mail) } }));
}

// ---- profile completion ------------------------------------------------------------------------------------

export function completionBody(
  over: Record<string, unknown> = {},
  locale: Locale = 'en',
): Record<string, unknown> {
  return {
    full_name_latin: 'Aysel Mammadova',
    dob: '2000-05-01',
    citizenship_country: 'AZ',
    residence_country: 'AZ',
    preferred_language: locale,
    consents: [
      {
        kind: 'TERMS_PRIVACY',
        copy_key: 'auth.signup.terms',
        copy_sha256: copySha256(locale, 'auth.signup.terms'),
      },
      {
        kind: 'NON_EU_CONFIRM',
        copy_key: 'auth.signup.non_eu_confirm',
        copy_sha256: copySha256(locale, 'auth.signup.non_eu_confirm'),
      },
    ],
    ...over,
  };
}

export function minorAck(locale: Locale = 'en'): { copy_sha256: string } {
  return { copy_sha256: copySha256(locale, 'auth.signup.minor_notice') };
}

export async function completedAccount(
  h: Harness,
  tag: string,
  over: Record<string, unknown> = {},
): Promise<Session> {
  const s = await signInOidc(h, 'GOOGLE', `sub-${tag}-${randomUUID()}`, uniqueEmail(tag));
  const r = await call(h, 'PUT', '/api/v1/profile/completion', {
    token: s.accessToken,
    body: completionBody(over),
  });
  if (r.status !== 200) throw new Error(`completion: ${r.status} ${JSON.stringify(r.body)}`);
  return s;
}

export function voiceSessionBody(
  over: Record<string, unknown> = {},
  locale: Locale = 'en',
): Record<string, unknown> {
  return {
    modality: 'VOICE',
    language: locale,
    ai_disclosure_acknowledged: true,
    disclosure_copy_sha256: copySha256(locale, 'intake.voice.ai_banner'),
    store_audio: false,
    turnstile_token: PASS,
    ...over,
  };
}
