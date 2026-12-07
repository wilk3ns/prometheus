/**
 * `pnpm smoke:t4` — ENG-T4 §6 Gate 9, the pure-backend commerce journey against `docker compose up --wait`
 * (postgres, valkey, minio, mailpit, mock-oidc), offline (AI_MODE=replay, stripe-fake in the core, zero cloud keys):
 *   1. stack up        2. migrations        3. seed allowlist + import Golden PoliMi / WUT
 *   4. start apps/core (dist, local composition)
 *   5. email OTP sign-in (Mailpit)
 *   6. 15s Profile Gate: a <18 Baku student (minor notice acknowledged)
 *   7. voice intake (signed post-call, WF-11) -> /complete -> persisted matches (WUT BSc matched)
 *   8. POST /cart/quote: PoliMi MSc (T3) + WUT BSc (T2)
 *   9. POST /orders/parent-link -> POST /pay/resolve (no-store / no-referrer)
 *  10. POST /pay/checkout with the <18 guardian attestation (422 without it)
 *  11. the payer confirms (stripe-fake) -> signed `payment_intent.succeeded` -> POST /webhooks/stripe (401 unsigned)
 *  12. order PAID, applications resolved by WF-02 (ENG-T5 M-B), VÕS § 55 receipt in Mailpit (<= 60 s), DELIVERY_PROOF logged
 *  13. chain-verify exit 0
 * Exits 0 only when every step passes. Runs the built `dist/` entry points exactly as production would.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { copySha256 } from '@prometheus/copy';
import { connectAs } from '@prometheus/db';
import { signPostCall } from '@prometheus/infra-adapters/elevenlabs';
import { conversationIdFor } from '@prometheus/infra-adapters/local';
import { GOLDEN_FILES, goldenPath, seedPath } from './test/support/golden.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = `${ROOT}apps/wiki-curator/dist/cli.js`;
const CORE = `${ROOT}apps/core/dist/server.js`;
const CHAIN_VERIFY = `${ROOT}apps/core/dist/cli/chain-verify.js`;
const PORT = process.env['CORE_HTTP_PORT'] ?? '8787';
const BASE = `http://127.0.0.1:${PORT}`;
const MAILPIT = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
const TURNSTILE = 'XXXX.DUMMY.TOKEN.XXXX';
const SEASON = '2027-FALL';
const WUT = 'wut:bsc-cs-networks';

class StepFailed extends Error {
  override readonly name = 'StepFailed';
}

const log = (line: string): void => console.log(`[smoke:t4] ${line}`);
const secret = (name: string): string =>
  readFileSync(join(process.env['SECRETS_DIR'] ?? `${ROOT}.secrets`, name), 'utf8').replace(/\r?\n$/, '');

async function step<T>(n: number, name: string, work: () => Promise<T> | T): Promise<T> {
  const started = performance.now();
  try {
    const value = await work();
    log(`STEP ${n} ${name}: OK (${Math.round(performance.now() - started)} ms)`);
    return value;
  } catch (error) {
    log(`STEP ${n} ${name}: FAILED - ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

function run(command: string, args: readonly string[]): string {
  const res = spawnSync(command, [...args], {
    cwd: ROOT,
    env: process.env,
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

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
}

async function api(
  method: string,
  path: string,
  o: { token?: string; body?: unknown; raw?: string; idem?: boolean; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...o.headers };
  if (o.token !== undefined) headers['authorization'] = `Bearer ${o.token}`;
  if (o.idem === true) headers['idempotency-key'] = randomUUID();
  let body = o.raw;
  if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  return {
    status: res.status,
    body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
    headers: res.headers,
  };
}

function expectStatus(r: Reply, want: number, what: string): Reply {
  if (r.status !== want)
    throw new StepFailed(`${what}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`);
  return r;
}

async function waitForHealth(child: ChildProcess): Promise<void> {
  for (let i = 0; i < 150; i += 1) {
    if (child.exitCode !== null) throw new StepFailed(`core exited early (code ${child.exitCode})`);
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new StepFailed('core did not become healthy within 15 s');
}

async function mailTo(
  to: string,
  subjectPart: string,
  timeoutMs: number,
): Promise<{ subject: string; html: string }> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const found = (await (
      await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`)
    ).json()) as {
      messages: Array<{ ID: string; Subject: string }>;
    };
    const hit = found.messages.find((m) => m.Subject.includes(subjectPart));
    if (hit !== undefined) {
      const msg = (await (await fetch(`${MAILPIT}/api/v1/message/${hit.ID}`)).json()) as { HTML: string };
      return { subject: hit.Subject, html: msg.HTML };
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new StepFailed(`no mail "${subjectPart}" for ${to} within ${timeoutMs} ms`);
}

const consents = [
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

const attestations = (minor: boolean) => [
  {
    copy_key: 'checkout.waiver.service_scope',
    copy_sha256: copySha256('en', 'checkout.waiver.service_scope'),
  },
  {
    copy_key: 'checkout.waiver.immediate_delivery',
    copy_sha256: copySha256('en', 'checkout.waiver.immediate_delivery'),
  },
  ...(minor
    ? [
        {
          copy_key: 'checkout.guardian.checkbox',
          copy_sha256: copySha256('en', 'checkout.guardian.checkbox'),
        },
      ]
    : []),
];

/** Data Collection results of the WUT-profile call (a <18 attestat student). */
function collected(): Record<string, { value: unknown }> {
  const slots = {
    diploma_country: 'AZ',
    diploma_status: 'IN_PROGRESS',
    expected_diploma_month: '2027-06',
    target_season: SEASON,
    preferred_countries: [],
    instruction_languages: ['en'],
    household_income_under_25k_eur: 'UNKNOWN',
    exams: [],
    annual_budget_eur: 12000,
    diploma_type: 'CIS_11YR_ATTESTAT',
    years_of_schooling: 11,
    prior_instruction_language: 'az',
    prior_emi_pct: 100,
    prior_field_code: 'STEM_QRUP_1',
    gpa_normalized_100: 85,
    target_degree: 'BACHELOR',
    target_fields: ['computer science'],
    open_to_scholarships: false,
  };
  return Object.fromEntries(Object.entries(slots).map(([k, v]) => [k, { value: v }]));
}

async function main(): Promise<void> {
  await step(1, 'compose stack up (postgres, valkey, minio, mailpit, mock-oidc)', () =>
    run('docker', ['compose', '-f', 'deploy/compose/compose.yaml', 'up', '-d', '--wait']),
  );
  await step(2, 'migrations (dbmate 0001-0005 + DBOS dbos / dbos_core)', () =>
    run(process.execPath, ['scripts/db.mjs', 'migrate']),
  );
  await step(3, 'seed allowlist + import Golden PoliMi / WUT', () => {
    run(process.execPath, [CLI, 'seed', '--file', seedPath()]);
    for (const file of GOLDEN_FILES)
      run(process.execPath, [CLI, 'import-golden', '--file', goldenPath(file)]);
  });

  const core = spawn(process.execPath, [CORE], {
    cwd: ROOT,
    env: { ...process.env, CORE_HTTP_PORT: PORT, CORE_SWEEP_INTERVAL_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let coreErr = '';
  let matchedPrograms: string[] = [];
  core.stderr?.on('data', (d: Buffer) => {
    coreErr = (coreErr + d.toString()).slice(-4_000);
  });
  const db = await connectAs('app_core', {
    host: process.env['PG_HOST'] ?? 'localhost',
    port: Number(process.env['PG_PORT'] ?? '5432'),
    database: process.env['PG_DATABASE'] ?? 'prometheus',
    password: secret('app_core_db_password'),
    applicationName: 'smoke-t4',
  });
  try {
    await step(4, 'start apps/core (dist, local composition: stripe-fake, DBOS dbos_core)', () =>
      waitForHealth(core),
    );

    const email = `smoke4.${randomUUID().slice(0, 10)}@example.test`;
    const session = await step(5, 'email OTP sign-in via the Mailpit HTTP API', async () => {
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
      return expectStatus(
        await api('POST', '/api/v1/auth/email/verify', { body: { email, otp } }),
        200,
        'email/verify',
      ).body;
    });
    const token = String(session['access_token']);

    await step(6, '15s Profile Gate: <18 Baku student, minor notice acknowledged', async () => {
      const minor = {
        full_name_latin: 'Leyla Aliyeva',
        dob: '2010-03-20',
        citizenship_country: 'AZ',
        residence_country: 'AZ',
        preferred_language: 'en',
        consents,
      };
      expectStatus(
        await api('PUT', '/api/v1/profile/completion', { token, body: minor }),
        422,
        'minor without ack',
      );
      expectStatus(
        await api('PUT', '/api/v1/profile/completion', {
          token,
          body: { ...minor, minor_notice_ack: { copy_sha256: copySha256('en', 'auth.signup.minor_notice') } },
        }),
        200,
        'minor with ack',
      );
    });

    await step(7, 'voice intake (signed post-call, WF-11) -> /complete -> persisted matches', async () => {
      const start = expectStatus(
        await api('POST', '/api/v1/intake/sessions', {
          token,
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
          analysis: { data_collection_results: collected() },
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
        await api('POST', `/api/v1/intake/sessions/${sessionId}/complete`, { token, idem: true }),
        200,
        '/complete',
      );
      const list = expectStatus(await api('GET', '/api/v1/matches', { token }), 200, 'GET /matches');
      const matches = list.body['matches'] as Array<Record<string, unknown>>;
      matchedPrograms = matches.map((m) => String(m['program_id']));
      const wut = matches.find((m) => m['program_id'] === WUT);
      if (wut === undefined) throw new StepFailed(`${WUT} not matched`);
      log(
        `  ${WUT}: ${String(wut['fit_tier'])}, tier ${String(wut['pricing_tier_code'])} (${matches.length} matches)`,
      );
    });

    // B17: only programmes the student is matched on are sellable; WUT plus the first other match.
    const second = matchedPrograms.find((id) => id !== WUT);
    if (second === undefined) throw new Error('smoke: the student has no second matched programme');
    const quote = await step(8, `POST /cart/quote: ${second} + WUT BSc (T2)`, async () => {
      const q = expectStatus(
        await api('POST', '/api/v1/cart/quote', {
          token,
          idem: true,
          body: { items: [second, WUT].map((program_id) => ({ program_id, admission_season: SEASON })) },
        }),
        201,
        'cart/quote',
      ).body;
      log(
        `  ${String(q['catalog'])} ${String(q['tier1_kind'])}: list ${String(q['list_subtotal_eur_cents'])} -> gross ${String(q['gross_eur_cents'])} (vat ${String(q['vat_eur_cents'])}, ~${String(q['approx_azn'])} AZN, ${String(q['vat_block_state'])})`,
      );
      return q;
    });

    const link = await step(
      9,
      'POST /orders/parent-link -> POST /pay/resolve (no-store, no-referrer)',
      async () => {
        const r = expectStatus(
          await api('POST', '/api/v1/orders/parent-link', {
            token,
            idem: true,
            body: { quote_id: quote['quote_id'] },
          }),
          201,
          'orders/parent-link',
        ).body;
        const shareToken = String(r['share_url']).split('#')[1] ?? '';
        const resolved = expectStatus(
          await api('POST', '/api/v1/pay/resolve', { body: { token: shareToken } }),
          200,
          'pay/resolve',
        );
        if (
          resolved.headers.get('cache-control') !== 'no-store' ||
          resolved.headers.get('referrer-policy') !== 'no-referrer'
        ) {
          throw new StepFailed('pay/resolve is missing no-store / no-referrer');
        }
        if (resolved.body['requires_guardian'] !== true)
          throw new StepFailed('a <18 student needs a guardian');
        log(`  order ${String(r['order_ref'])}: link expires ${String(r['expires_at'])}`);
        return { orderId: String(r['order_id']), shareToken, priced: String(resolved.body['priced_sha256']) };
      },
    );

    await step(10, 'POST /pay/checkout with the <18 guardian attestation (422 without it)', async () => {
      const body = {
        token: link.shareToken,
        locale: 'en',
        priced_sha256: link.priced,
        attestations: attestations(true),
        idempotency_key: randomUUID(),
      };
      expectStatus(
        await api('POST', '/api/v1/pay/checkout', { body, headers: { 'x-test-ip-country': 'AZ' } }),
        422,
        'checkout without guardian',
      );
      const ok = expectStatus(
        await api('POST', '/api/v1/pay/checkout', {
          body: {
            ...body,
            idempotency_key: randomUUID(),
            guardian: { name: 'Rena Aliyeva', email: `guardian.${email}` },
          },
          headers: { 'x-test-ip-country': 'AZ' },
        }),
        200,
        'pay/checkout',
      );
      if (!String(ok.body['payment_intent_client_secret']).startsWith('pi_fake_'))
        throw new StepFailed('no client secret');
    });

    const paidAt = await step(
      11,
      'payer confirms (stripe-fake) -> signed payment_intent.succeeded -> /webhooks/stripe',
      async () => {
        const row = await db
          .selectFrom('commerce.order')
          .select('provider_payment_intent_id')
          .where('id', '=', link.orderId)
          .executeTakeFirstOrThrow();
        const intent = row.provider_payment_intent_id ?? '';
        expectStatus(
          await api('POST', `/api/v1/dev/stripe/payment-intents/${intent}/confirm`, {
            body: { outcome: 'succeeded', card_country: 'AZ', payer_email: `guardian.${email}` },
          }),
          200,
          'stripe-fake confirm',
        );
        const event = expectStatus(
          await api('POST', `/api/v1/dev/stripe/payment-intents/${intent}/event`, {
            body: { type: 'payment_intent.succeeded' },
          }),
          200,
          'stripe-fake event',
        ).body;
        const raw = String(event['raw_body']);
        expectStatus(
          await api('POST', '/api/v1/webhooks/stripe', {
            raw,
            headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=00' },
          }),
          401,
          'unsigned Stripe webhook',
        );
        const at = Date.now();
        const r = expectStatus(
          await api('POST', '/api/v1/webhooks/stripe', {
            raw,
            headers: { 'content-type': 'application/json', 'stripe-signature': String(event['signature']) },
          }),
          200,
          'signed Stripe webhook (WF-01)',
        );
        log(`  WF-01 -> ${String(r.body['outcome'])}`);
        return at;
      },
    );

    await step(
      12,
      'order PAID, applications resolved by WF-02, VÕS § 55 receipt (<= 60 s), DELIVERY_PROOF',
      async () => {
        const order = expectStatus(
          await api('GET', `/api/v1/orders/${link.orderId}`, { token }),
          200,
          'GET /orders/:id',
        ).body;
        if (order['status'] !== 'PAID') throw new StepFailed(`order is ${String(order['status'])}`);
        // T5 M-B: the payment commit starts WF-02 (the Blueprint Compiler). An application whose spec is DEEP_VERIFIED leaves
        // PAID_RESOLVING_REQ within seconds; one whose spec is still BASELINE correctly WAITS and leaves an inbox request for
        // the curator (it never compiles from BASELINE). T4 asserted PAID_RESOLVING_REQ before WF-02 existed.
        const WF02_SETTLED = new Set([
          'COLLECTING_DOCS',
          'READY_TO_SUBMIT',
          'OPS_REVIEW_REQ',
          'CANCELLED_INELIGIBLE',
        ]);
        const read = () =>
          db
            .selectFrom('apps.application as a')
            .innerJoin('wiki.program_season_spec as s', 's.id', 'a.program_season_spec_id')
            .select(['a.program_id', 'a.status', 's.verification_depth as depth'])
            .where('a.order_id', '=', link.orderId)
            .execute();
        const expectedOk = (rows: Awaited<ReturnType<typeof read>>) =>
          rows.length === 2 &&
          rows.every((a) =>
            a.depth === 'DEEP_VERIFIED' ? WF02_SETTLED.has(a.status) : a.status === 'PAID_RESOLVING_REQ',
          );
        let apps = await read();
        for (let i = 0; i < 150 && !expectedOk(apps); i += 1) {
          await new Promise((r) => setTimeout(r, 200));
          apps = await read();
        }
        if (!expectedOk(apps)) throw new StepFailed(`WF-02 outcome unexpected: ${JSON.stringify(apps)}`);
        for (const a of apps.filter((x) => x.depth !== 'DEEP_VERIFIED')) {
          const req = await sql<{ n: string }>`
            SELECT count(*) AS n FROM apps.wiki_verify_request WHERE node_key = ${`${a.program_id}:2027-FALL`}`.execute(
            db,
          );
          if (Number(req.rows[0]?.n ?? 0) < 1)
            throw new StepFailed(`no curator inbox request for ${a.program_id}`);
        }
        log(`  WF-02: ${apps.map((a) => `${a.program_id}=${a.status} (${a.depth})`).join(', ')}`);
        const receipt = await mailTo(email, `order #${String(order['order_ref'])}`, 60_000);
        const delivered = Date.now() - paidAt;
        await mailTo(`guardian.${email}`, `order #${String(order['order_ref'])}`, 10_000);
        // T6 TC-26: the receipt is an outbox row; the dispatcher sends it and the provider fake's signed DELIVERED webhook (posted to this core's own port) stamps VÕS § 55 and chains the proof
        let proofs = 0;
        for (let i = 0; i < 100 && proofs === 0; i += 1) {
          const proof = await sql<{ n: string }>`
            SELECT count(*) AS n FROM compliance.checkout_attestation_log
             WHERE order_id = ${link.orderId}::uuid AND kind = 'DELIVERY_PROOF' AND vos_55_email_delivered_at IS NOT NULL`.execute(
            db,
          );
          proofs = Number(proof.rows[0]?.n ?? 0);
          if (proofs === 0) await new Promise((r) => setTimeout(r, 100));
        }
        if (proofs !== 1) throw new StepFailed(`expected one DELIVERY_PROOF row, found ${proofs}`);
        log(
          `  receipt "${receipt.subject}" delivered ${delivered} ms after the webhook; applications: ${apps.map((a) => a.program_id).join(', ')}`,
        );
        if (delivered > 60_000) throw new StepFailed('VÕS § 55 receipt slower than 60 s');
      },
    );

    await step(13, 'chain-verify (compliance keyed-digest hash chains) exit 0', () => {
      const out = run(process.execPath, [CHAIN_VERIFY]);
      for (const line of out.trim().split(/\r?\n/)) log(`  ${line}`);
    });
  } catch (error) {
    if (coreErr !== '') log(`core stderr tail: ${coreErr.slice(-1_500)}`);
    throw error;
  } finally {
    core.kill('SIGTERM');
    await db.destroy();
  }

  log('SMOKE T4 PASSED');
}

main().catch(() => {
  log('SMOKE T4 FAILED');
  process.exitCode = 1;
});
