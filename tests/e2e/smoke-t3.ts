/**
 * `pnpm smoke:t3` — ENG-T3 §6 Gate 9, the pure-backend HTTP journey against `docker compose up --wait`
 * (postgres, valkey, minio, mailpit, mock-oidc), offline (AI_MODE=replay, zero API keys):
 *   1. stack up              2. migrations (dbmate + DBOS `dbos` / `dbos_core`)
 *   3. seed allowlist + targets, import Golden PoliMi / WUT (Q4 allowlist enforced)
 *   4. start apps/core (dist, local composition)
 *   5. Email OTP via the Mailpit HTTP API -> session          6. Google OIDC via mock-oidc -> session
 *   7. PUT /profile/completion: EU-27 reject 403, <18 without ack 422 -> with the COPY-U1 hash 200
 *   8. voice per account: mint (SERIALIZABLE slot) -> USER_EDITED patch -> signed post-call webhook (WF-11)
 *      -> /complete
 *   9. GET /api/v1/matches + /shortlist against Golden PoliMi (MSc) and WUT (BSc)
 *  10. DELETE /api/v1/account (204) -> the old tokens are dead (401)
 * Exits 0 only when every step passes. Runs the built `dist/` entry points exactly as production would.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copySha256 } from '@prometheus/copy';
import { signPostCall } from '@prometheus/infra-adapters/elevenlabs';
import { conversationIdFor } from '@prometheus/infra-adapters/local';
import { GOLDEN_FILES, goldenPath, seedPath } from './test/support/golden.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = `${ROOT}apps/wiki-curator/dist/cli.js`;
const CORE = `${ROOT}apps/core/dist/server.js`;
const PORT = process.env['CORE_HTTP_PORT'] ?? '8787';
const BASE = `http://127.0.0.1:${PORT}`;
const MAILPIT = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
const MOCK_OIDC = process.env['MOCK_OIDC_URL'] ?? 'http://localhost:8090';
const GOOGLE_CLIENT = (process.env['GOOGLE_OIDC_CLIENT_IDS'] ?? '').split(',')[0] ?? '';
const TURNSTILE = 'XXXX.DUMMY.TOKEN.XXXX';
const SEASON = '2027-FALL';

class StepFailed extends Error {
  override readonly name = 'StepFailed';
}

const log = (line: string): void => console.log(`[smoke:t3] ${line}`);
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
  return { status: res.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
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

const consents = (locale: 'en' | 'az' | 'ru') => [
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
];

/** Data Collection results of a finished call (what ElevenLabs extracts; budget overridden by the student). */
function collected(profile: 'polimi' | 'wut'): Record<string, { value: unknown }> {
  const common = {
    diploma_country: 'AZ',
    diploma_status: 'IN_PROGRESS',
    expected_diploma_month: '2027-06',
    target_season: SEASON,
    preferred_countries: [],
    instruction_languages: ['en'],
    household_income_under_25k_eur: 'UNKNOWN',
    exams: [],
    annual_budget_eur: 1500,
  };
  const specific =
    profile === 'polimi'
      ? {
          diploma_type: 'BACHELOR_DEGREE',
          years_of_schooling: 15,
          prior_instruction_language: 'en',
          prior_emi_pct: 100,
          prior_field_code: 'CS_IT',
          gpa_normalized_100: 84,
          target_degree: 'MASTER',
          target_fields: ['computer science'],
          open_to_scholarships: true,
        }
      : {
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
  return Object.fromEntries(Object.entries({ ...common, ...specific }).map(([k, v]) => [k, { value: v }]));
}

async function voiceIntake(
  token: string,
  profile: 'polimi' | 'wut',
  budget: number,
): Promise<Record<string, unknown>> {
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
  // V1: the client gets only the token; the (fake) vendor creates the conversation for it and reports the
  // server-side correlation back, so the post-call below carries no client-supplied reference at all
  const conversationToken = String(start.body['conversation_token']);
  log(
    `  ${profile}: voice session ${sessionId} (${String(start.body['voice_agent_profile'])}; response keys: ${Object.keys(start.body).sort().join(',')})`,
  );
  expectStatus(
    await api('PATCH', `/api/v1/intake/sessions/${sessionId}/slots`, {
      token,
      body: { slots: [{ key: 'annual_budget_eur', value: budget }] },
    }),
    200,
    'USER_EDITED slot patch',
  );
  const conversationId = conversationIdFor(conversationToken);
  const raw = JSON.stringify({
    type: 'post_call_transcription',
    event_timestamp: Math.floor(Date.now() / 1000),
    data: {
      conversation_id: conversationId,
      status: 'done',
      metadata: { call_duration_secs: 287 },
      analysis: { data_collection_results: collected(profile) },
    },
  });
  const signature = signPostCall(secret('voice_webhook_hmac_secret'), raw, Math.floor(Date.now() / 1000));
  expectStatus(
    await api('POST', '/api/v1/webhooks/elevenlabs/post-call', {
      raw,
      headers: { 'content-type': 'application/json', 'elevenlabs-signature': 'tampered' },
    }),
    401,
    'unsigned post-call',
  );
  const post = expectStatus(
    await api('POST', '/api/v1/webhooks/elevenlabs/post-call', {
      raw,
      headers: { 'content-type': 'application/json', 'elevenlabs-signature': signature },
    }),
    200,
    'signed post-call (WF-11)',
  );
  if (post.body['vendorDeleted'] !== true || Number(post.body['callCostUsd']) > 0.79) {
    throw new StepFailed(`WF-11 summary ${JSON.stringify(post.body)}`);
  }
  log(
    `  ${profile}: WF-11 ${String(post.body['workflowId'])} deleted=${String(post.body['vendorDeleted'])} cost $${String(post.body['callCostUsd'])}`,
  );
  const view = expectStatus(
    await api('GET', `/api/v1/intake/sessions/${sessionId}`, { token }),
    200,
    'session view',
  );
  const budgetSlot = (
    view.body['current_slots'] as Array<{ key: string; value: unknown; source: string }>
  ).find((s) => s.key === 'annual_budget_eur');
  if (budgetSlot?.value !== budget || budgetSlot.source !== 'USER_EDITED') {
    throw new StepFailed(`USER_EDITED budget was overwritten: ${JSON.stringify(budgetSlot)}`);
  }
  const done = expectStatus(
    await api('POST', `/api/v1/intake/sessions/${sessionId}/complete`, { token, idem: true }),
    200,
    '/complete',
  );
  log(`  ${profile}: /complete -> ${JSON.stringify(done.body)}`);
  return done.body;
}

async function matchAndShortlist(token: string, program: string): Promise<void> {
  const list = expectStatus(await api('GET', '/api/v1/matches', { token }), 200, 'GET /matches');
  const matches = list.body['matches'] as Array<Record<string, unknown>>;
  const golden = matches.find((m) => m['program_id'] === program);
  if (golden === undefined) {
    throw new StepFailed(`${program} not matched: ${matches.map((m) => String(m['program_id'])).join(', ')}`);
  }
  const id = String(golden['match_id']);
  const on = expectStatus(
    await api('POST', `/api/v1/matches/${id}/shortlist`, { token, idem: true, body: { on: true } }),
    200,
    'shortlist',
  );
  if (on.body['is_shortlisted'] !== true) throw new StepFailed('shortlist not applied');
  log(
    `  ${program}: ${String(golden['fit_tier'])} score ${String(golden['match_score'])}, tuition EUR ${String(golden['tuition_annual_eur'])}, tier ${String(golden['pricing_tier_code'])} -> shortlisted (${matches.length} matches)`,
  );
}

async function main(): Promise<void> {
  await step(1, 'compose stack up (postgres, valkey, minio, mailpit, mock-oidc)', () =>
    run('docker', ['compose', '-f', 'deploy/compose/compose.yaml', 'up', '-d', '--wait']),
  );
  await step(2, 'migrations (dbmate + DBOS dbos / dbos_core)', () =>
    run(process.execPath, ['scripts/db.mjs', 'migrate']),
  );
  await step(3, 'seed allowlist + import Golden PoliMi / WUT', () => {
    run(process.execPath, [CLI, 'seed', '--file', seedPath()]);
    for (const file of GOLDEN_FILES)
      run(process.execPath, [CLI, 'import-golden', '--file', goldenPath(file)]);
  });

  const core = spawn(process.execPath, [CORE], {
    cwd: ROOT,
    env: { ...process.env, CORE_HTTP_PORT: PORT },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let coreErr = '';
  core.stderr?.on('data', (d: Buffer) => {
    coreErr = (coreErr + d.toString()).slice(-4_000);
  });
  try {
    await step(4, 'start apps/core (dist, local composition, DBOS dbos_core)', () => waitForHealth(core));

    const email = `smoke.${randomUUID().slice(0, 10)}@example.test`;
    const emailSession = await step(5, 'email OTP sign-in via the Mailpit HTTP API', async () => {
      expectStatus(
        await api('POST', '/api/v1/auth/email/start', {
          body: { email, turnstile_token: TURNSTILE, preferred_language: 'en' },
        }),
        202,
        'email/start',
      );
      let subject = '';
      for (let i = 0; i < 50 && subject === ''; i += 1) {
        const found = (await (
          await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`)
        ).json()) as {
          messages: Array<{ Subject: string }>;
        };
        subject = found.messages[0]?.Subject ?? '';
        if (subject === '') await new Promise((r) => setTimeout(r, 100));
      }
      const otp = /(\d{6})/.exec(subject)?.[1];
      if (otp === undefined) throw new StepFailed('no OTP mail in Mailpit');
      log(`  Mailpit subject: "${subject.replace(otp, '******')}"`);
      return expectStatus(
        await api('POST', '/api/v1/auth/email/verify', { body: { email, otp } }),
        200,
        'email/verify',
      ).body;
    });

    const googleSession = await step(
      6,
      'Google OIDC sign-in via mock-oidc (server nonce, JWKS)',
      async () => {
        const nonce = String(
          expectStatus(
            await api('POST', '/api/v1/auth/nonce', { body: { provider: 'GOOGLE' } }),
            201,
            'nonce',
          ).body['nonce'],
        );
        const minted = (await (
          await fetch(`${MOCK_OIDC}/google/mint`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              claims: {
                sub: `smoke-${randomUUID()}`,
                aud: GOOGLE_CLIENT,
                email: `g.${email}`,
                email_verified: true,
                nonce,
              },
            }),
          })
        ).json()) as { id_token: string };
        const signed = expectStatus(
          await api('POST', '/api/v1/auth/oauth/google', {
            body: { id_token: minted.id_token, turnstile_token: TURNSTILE },
          }),
          200,
          'oauth/google',
        );
        expectStatus(
          await api('POST', '/api/v1/auth/oauth/google', {
            body: { id_token: minted.id_token, turnstile_token: TURNSTILE },
          }),
          401,
          'nonce replay',
        );
        return signed.body;
      },
    );
    const emailToken = String(emailSession['access_token']);
    const googleToken = String(googleSession['access_token']);

    await step(
      7,
      'PUT /profile/completion: EU 403, <18 without ack 422 -> 200 with the COPY-U1 hash',
      async () => {
        expectStatus(
          await api('GET', '/api/v1/matches', { token: googleToken }),
          403,
          'gate before completion',
        );
        const minor = {
          full_name_latin: 'Leyla Aliyeva',
          dob: '2010-03-20',
          citizenship_country: 'AZ',
          residence_country: 'AZ',
          preferred_language: 'en',
          consents: consents('en'),
        };
        const eu = expectStatus(
          await api('PUT', '/api/v1/profile/completion', {
            token: googleToken,
            body: { ...minor, residence_country: 'DE' },
          }),
          403,
          'EU residency',
        );
        log(`  EU-27 residence -> ${String(eu.body['code'])}`);
        const noAck = expectStatus(
          await api('PUT', '/api/v1/profile/completion', { token: googleToken, body: minor }),
          422,
          'minor without ack',
        );
        log(`  <18 without ack -> ${String(noAck.body['code'])} (${String(noAck.body['notice_copy_key'])})`);
        expectStatus(
          await api('PUT', '/api/v1/profile/completion', {
            token: googleToken,
            body: {
              ...minor,
              minor_notice_ack: { copy_sha256: copySha256('en', 'auth.signup.minor_notice') },
            },
          }),
          200,
          'minor with ack',
        );
        expectStatus(
          await api('PUT', '/api/v1/profile/completion', {
            token: emailToken,
            body: { ...minor, full_name_latin: 'Aysel Mammadova', dob: '2005-04-10' },
          }),
          200,
          'adult completion',
        );
      },
    );

    await step(
      8,
      'voice mint + USER_EDITED patch + signed post-call webhook (WF-11) + /complete',
      async () => {
        await voiceIntake(emailToken, 'polimi', 2000);
        await voiceIntake(googleToken, 'wut', 12000);
      },
    );

    await step(9, 'GET /api/v1/matches + /shortlist against Golden PoliMi / WUT', async () => {
      await matchAndShortlist(emailToken, 'polimi:msc-cse');
      await matchAndShortlist(googleToken, 'wut:bsc-cs-networks');
    });

    await step(10, 'DELETE /api/v1/account (204) -> tokens dead (401)', async () => {
      for (const [token, refresh] of [
        [emailToken, String(emailSession['refresh_token'])],
        [googleToken, String(googleSession['refresh_token'])],
      ] as const) {
        expectStatus(
          await api('DELETE', '/api/v1/account', { token, body: { confirm: true } }),
          204,
          'DELETE /account',
        );
        expectStatus(await api('GET', '/api/v1/profile', { token }), 401, 'access token after delete');
        expectStatus(
          await api('POST', '/api/v1/auth/refresh', { body: { refresh_token: refresh } }),
          401,
          'refresh after delete',
        );
      }
    });
  } catch (error) {
    if (coreErr !== '') log(`core stderr tail: ${coreErr.slice(-1_500)}`);
    throw error;
  } finally {
    core.kill('SIGTERM');
  }

  log('SMOKE T3 PASSED');
}

main().catch(() => {
  log('SMOKE T3 FAILED');
  process.exitCode = 1;
});
