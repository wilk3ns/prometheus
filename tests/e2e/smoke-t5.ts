/**
 * `pnpm smoke:t5` — ENG-T5 Exit Gate 9, the pure-backend journey of the document vault and Stage 6 against `docker compose up --wait`
 * (postgres, valkey, minio, mailpit, mock-oidc, clamd, doc-sandbox + gateway) and the built `apps/core` (local composition, stripe-fake),
 * offline: AI_MODE=replay with a HARD failure on a cassette miss, zero cloud keys. Models are cassettes keyed on the preview hash the
 * REAL sandbox produces; the fixtures and those hashes are pinned by `tests/e2e/fixtures/smoke-t5/manifest.json` (step 0).
 *
 * Students: R (referrer), A (the main journey), M (a master's applicant: the essay), U2 (Scenario A, refund, erasure).
 * Exits 0 only when every step passes; a failure prints the step and the evidence.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'kysely';
import { ROUTES } from '@prometheus/ai';
import { connectAs, type Database } from '@prometheus/db';
import {
  makeCanaryApplicant,
  scanDbosCore,
  type CanaryApplicant,
} from '../../packages/db/test/dbos-canary.js';
import { computeVatCreditNoteReduction } from '../../apps/core/src/modules/commerce/domain/vat-credit-note.js';
import { GOLDEN_FILES, goldenPath, seedPath } from './test/support/golden.js';
import {
  ROOT,
  PORT,
  SEASON,
  StepFailed,
  adminQuery,
  api,
  attestations,
  check,
  completeProfile,
  expectStatus,
  log,
  mailsTo,
  run,
  secret,
  signIn,
  sleep,
  step,
  voiceIntake,
  waitFor,
  type Student,
} from './support/smoke-kit.js';
import {
  APPLICANT_A,
  buildCassettes,
  cassetteDirectory,
  entryOf,
  essayCassette,
  fixtureBytes,
  loadManifest,
  objectExists,
  preflight,
  rekey,
  sha256,
} from './support/smoke-docs.js';
import {
  GOLDEN_WUT,
  HIGHER_TIER,
  POLIMI,
  POLIMI_SECOND,
  promoteSecondDeep,
  SECOND_DEEP,
  seedClones,
  tightenedGoldenFile,
  writerConnection,
} from './support/smoke-wiki.js';

const CLI = `${ROOT}apps/wiki-curator/dist/cli.js`;
const CORE = `${ROOT}apps/core/dist/server.js`;
const CHAIN_VERIFY = `${ROOT}apps/core/dist/cli/chain-verify.js`;
const BASE = `http://127.0.0.1:${PORT}`;
const FINAL = ['VALIDATED', 'REJECTED', 'NEEDS_HUMAN_GLANCE'];
const DOC_ISSUE_SUBJECT = 'Issue found with';
const READY_SUBJECT = 'Open your Submission Pack';
/** The canary applicant of step 15 (TC-18 1.4): U2 signs up with these values; the dbos_core scan looks for them after the erasure. */
const CANARY_U2 = makeCanaryApplicant();

/** The mandatory SUBMISSION-phase documents of the adult WUT checklist (the rest is post-admission / on arrival and does not gate). */
const SUBMISSION_GATE = [
  'APP_FEE_PROOF_85_PLN',
  'HIGH_SCHOOL_CERT_FINAL',
  'PASSPORT',
  'PASSPORT_PHOTO',
  'TRANSCRIPT_OF_RECORDS',
];

// ---- helpers -------------------------------------------------------------------------------------------------

async function clock(hours: number): Promise<Record<string, unknown>> {
  return expectStatus(
    await api('POST', '/api/v1/dev/time-travel', { body: { hours } }),
    200,
    'dev time-travel',
  ).body;
}

/** Quote -> order -> stripe-fake confirm -> signed `payment_intent.succeeded` -> webhook; returns the order id once it is PAID. */
async function pay(
  db: Database,
  who: Student,
  body: Record<string, unknown>,
  fingerprint: string,
): Promise<string> {
  const quote = expectStatus(
    await api('POST', '/api/v1/cart/quote', { token: who.token, idem: true, body }),
    201,
    `${who.label} quote`,
  ).body;
  if (body['promo_code'] !== undefined)
    log(`  ${who.label} promo ${String(quote['promo_status'])} (${String(quote['promo_code'])})`);
  const order = expectStatus(
    await api('POST', '/api/v1/orders', {
      token: who.token,
      idem: true,
      body: { quote_id: quote['quote_id'], attestations: attestations() },
      headers: { 'x-test-ip-country': 'AZ', 'cf-connecting-ip': who.ip },
    }),
    201,
    `${who.label} order`,
  ).body;
  const orderId = String(order['order_id']);
  await settleIntent(db, who, orderId, fingerprint);
  const status = (
    await db.selectFrom('commerce.order').select('status').where('id', '=', orderId).executeTakeFirstOrThrow()
  ).status;
  check(status === 'PAID', `${who.label} order PAID`, status);
  return orderId;
}

/** The payer confirms in the stripe-fake and the signed `payment_intent.succeeded` event is delivered to the webhook. */
async function settleIntent(db: Database, who: Student, orderId: string, fingerprint: string): Promise<void> {
  const intent = (
    await db
      .selectFrom('commerce.order')
      .select('provider_payment_intent_id')
      .where('id', '=', orderId)
      .executeTakeFirstOrThrow()
  ).provider_payment_intent_id;
  const path = `/api/v1/dev/stripe/payment-intents/${intent ?? ''}`;
  expectStatus(
    await api('POST', `${path}/confirm`, {
      body: {
        outcome: 'succeeded',
        card_country: 'AZ',
        card_fingerprint: fingerprint,
        payer_email: who.email,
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
}

const cart = (programs: readonly string[], promo?: string) => ({
  items: programs.map((program_id) => ({ program_id, admission_season: SEASON })),
  ...(promo === undefined ? {} : { promo_code: promo }),
});

async function createStudent(
  label: string,
  ip: string,
  who: { fullNameLatin: string; dob: string },
  persona: 'BACHELOR_ATTESTAT' | 'MASTER_BACHELOR_DEGREE',
  email?: string,
): Promise<Student> {
  const s = await signIn(label, ip, email);
  expectStatus(await completeProfile(s, who), 200, `${label} profile`);
  await voiceIntake(s, persona);
  return s;
}

const appsOf = (db: Database, orderId: string) =>
  db
    .selectFrom('apps.application')
    .select(['id', 'program_id', 'status', 'swap_locked_at'])
    .where('order_id', '=', orderId)
    .execute();

const slotOf = async (db: Database, applicantId: string, code: string): Promise<string> =>
  (
    await db
      .selectFrom('apps.slot_group')
      .select('id')
      .where('applicant_id', '=', applicantId)
      .where('requirement_code', '=', code)
      .executeTakeFirstOrThrow()
  ).id;

const promoOf = async (db: Database, applicantId: string): Promise<string> =>
  (
    await db
      .selectFrom('commerce.promo_code')
      .select('code')
      .where('owner_applicant_id', '=', applicantId)
      .where('kind', '=', 'PEER_REFERRAL')
      .executeTakeFirstOrThrow()
  ).code;

interface Doc {
  readonly id: string;
  readonly sha: string;
}

async function upload(s: Student, slotGroupId: string, fixture: string, mime: string): Promise<Doc> {
  const bytes = fixtureBytes(fixture);
  const r = expectStatus(
    await api('POST', '/api/v1/documents/upload-url', {
      token: s.token,
      body: { slot_group_id: slotGroupId, size_bytes: bytes.length, mime },
    }),
    201,
    `${s.label} upload-url ${fixture}`,
  ).body;
  const put = await fetch(String(r['upload_url']), {
    method: 'PUT',
    headers: r['headers'] as Record<string, string>,
    body: new Uint8Array(bytes),
  });
  check(put.ok, `PUT ${fixture} to MinIO`, put.status);
  return { id: String(r['document_id']), sha: sha256(bytes) };
}

const confirm = async (s: Student, d: Doc): Promise<void> => {
  expectStatus(
    await api('POST', `/api/v1/documents/${d.id}/confirm`, {
      token: s.token,
      idem: true,
      body: { sha256: d.sha },
    }),
    202,
    'confirm',
  );
};

const settled = (s: Student, d: Doc): Promise<Record<string, unknown>> =>
  waitFor(`document ${d.id} final`, 120_000, async () => {
    const r = await api('GET', `/api/v1/documents/${d.id}`, { token: s.token });
    return FINAL.includes(String(r.body['validation_status'])) ? r.body : undefined;
  });

const docRow = (db: Database, id: string) =>
  db
    .selectFrom('vault.document')
    .select([
      'validation_status',
      'preview_blob',
      'preview_sha256',
      'icao_mrz_hmac',
      'report_json',
      'extracted_text',
    ])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const num = (r: { rows: Array<{ n: string }> }): number => Number(r.rows[0]?.n ?? 0);

const counts = async (db: Database, docId: string) => ({
  metered: num(
    await sql<{
      n: string;
    }>`SELECT count(*) AS n FROM vault.metered_call WHERE idempotency_key = ${`doc_vlm:${docId}`}`.execute(
      db,
    ),
  ),
  ledger: num(
    await sql<{
      n: string;
    }>`SELECT count(*) AS n FROM econ.ai_usage_ledger WHERE route = 'RTE-doc.vlm' AND idempotency_key LIKE ${`wf04:${docId}:vlm%`}`.execute(
      db,
    ),
  ),
});

const ledgerRows = async (db: Database, route: string): Promise<number> =>
  num(
    await sql<{ n: string }>`SELECT count(*) AS n FROM econ.ai_usage_ledger WHERE route = ${route}`.execute(
      db,
    ),
  );

async function headsOf(db: Database, applicantId: string, orderId?: string): Promise<string[]> {
  const rows = await sql<{ status: string }>`
    SELECT status FROM commerce.credit_head WHERE applicant_id = ${applicantId}::uuid AND credit_type = 'PROMO_CREDIT'
       ${orderId === undefined ? sql`` : sql`AND order_id = ${orderId}::uuid`} ORDER BY created_at DESC`.execute(
    db,
  );
  return rows.rows.map((r) => r.status);
}

// ---- the journey ---------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  if (process.argv.includes('--rekey')) {
    await step('rekey: compose stack up', () =>
      run('docker', ['compose', '-f', 'deploy/compose/compose.yaml', 'up', '-d', '--wait']),
    );
    const m = await step('rekey: measure every fixture through the real sandbox', () => rekey());
    for (const f of m.fixtures)
      log(
        `  ${f.fixture}: framing ${f.expect.preview_framing}, preview ${f.expect.preview_sha256 ?? 'none'}`,
      );
    return;
  }
  const started = Date.now();
  await step('0a offline guards', () => {
    check(process.env['AI_MODE'] === 'replay', 'AI_MODE must be replay', process.env['AI_MODE']);
    for (const name of ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY'])
      check((process.env[name] ?? '') === '', `no cloud key ${name} in the environment`);
    for (const file of ['openai_api_key', 'gemini_api_key'])
      check(
        !existsSync(join(process.env['SECRETS_DIR'] ?? `${ROOT}.secrets`, file)),
        `no cloud key file ${file}`,
      );
  });
  await step('1a compose stack up --wait (clamd, sandbox, gateway included)', () =>
    run('docker', ['compose', '-f', 'deploy/compose/compose.yaml', 'up', '-d', '--wait']),
  );
  await step('1b migrations', () => run(process.execPath, ['scripts/db.mjs', 'migrate']));
  await step('1c seed allowlist + import the golden records', () => {
    run(process.execPath, [CLI, 'seed', '--file', seedPath()]);
    for (const file of GOLDEN_FILES)
      run(process.execPath, [CLI, 'import-golden', '--file', goldenPath(file)]);
  });
  await step('1d bump the golden WUT node versions (tightened, then the base record again)', () => {
    // a compiled blueprint is an immutable artifact keyed by the node versions: bumping them makes this run compile under TODAY's compiler
    // (the long-lived dev database holds artifacts of earlier builds). The base record is the last import, so the Wiki ends as it started.
    run(process.execPath, [CLI, 'import-golden', '--file', tightenedGoldenFile()]);
    run(process.execPath, [CLI, 'import-golden', '--file', goldenPath('golden-wut-bsc-cs-2027.json')]);
  });
  const wiki = await writerConnection();
  try {
    await step('1e clone the golden spec into a second DEEP programme and a T3 programme', () =>
      seedClones(wiki),
    );
  } finally {
    await wiki.destroy();
  }
  const db = await connectAs('app_core', {
    host: process.env['PG_HOST'] ?? 'localhost',
    port: Number(process.env['PG_PORT'] ?? '5432'),
    database: process.env['PG_DATABASE'] ?? 'prometheus',
    password: secret('app_core_db_password'),
    applicationName: 'smoke-t5',
  });
  let core: ReturnType<typeof spawn> | undefined;
  let coreErr = '';
  let aNeedles: string[] = [];
  let u2Doc = '';
  try {
    const manifest = loadManifest();
    await step('0b pre-flight: every fixture through the real sandbox vs manifest.json', () =>
      preflight(manifest),
    );
    const docNumber = `C${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const programme = await db
      .selectFrom('wiki.program as p')
      .innerJoin('wiki.university as u', 'u.id', 'p.university_id')
      .select(['u.name_en as university', 'p.name_en as programme', 'p.degree_level'])
      .where('p.id', '=', POLIMI)
      .executeTakeFirstOrThrow();
    const letterText = entryOf(manifest, 'letter.pdf').expect.extracted_text ?? '';
    check(letterText !== '', 'the letter fixture has extracted text in the manifest');
    const cassetteDir = cassetteDirectory([
      ...buildCassettes(manifest, docNumber),
      essayCassette(letterText, { ...programme, admission_season: SEASON }),
    ]);

    core = spawn(process.execPath, [CORE], {
      cwd: ROOT,
      env: {
        ...process.env,
        CORE_HTTP_PORT: PORT,
        CORE_SWEEP_INTERVAL_MS: '0',
        // the referral journey runs on the ordinary Option C catalogue; the founding-beta discount blocks peer-referral codes by design
        FOUNDING_BETA_ENABLED: 'false',
        PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
        AI_CASSETTE_DIR: cassetteDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    core.stderr?.on('data', (d: Buffer) => {
      coreErr = (coreErr + d.toString()).slice(-4_000);
    });
    const proc = core;
    await step('1f start apps/core (dist, local composition, replay cassettes)', () =>
      waitFor('core health', 30_000, async () => {
        if (proc.exitCode !== null) throw new StepFailed(`core exited early (code ${proc.exitCode})`);
        try {
          return (await fetch(`${BASE}/healthz`)).ok ? true : undefined;
        } catch {
          return undefined;
        }
      }),
    );

    // ---- 2: A signs in, the Profile Gate, intake, matches ----
    const a: Student = await step('2a A signs in (email OTP through Mailpit)', () =>
      signIn('alice', '203.0.113.10'),
    );
    await step(
      '2b profile gate: a gated route is refused before the profile is complete, then the profile completes',
      async () => {
        const gated = await api('GET', '/api/v1/matches', { token: a.token });
        check(gated.status >= 400 && gated.status < 500, 'a gated route before the profile gate', gated.body);
        log(`  gated: HTTP ${gated.status} ${String(gated.body['code'])}`);
        expectStatus(await completeProfile(a, APPLICANT_A), 200, 'profile completion');
      },
    );
    const matches = await step('2c voice intake (signed post-call replay) -> matches', () =>
      voiceIntake(a, 'BACHELOR_ATTESTAT'),
    );
    const matched = matches.map((m) => String(m['program_id']));
    for (const p of [GOLDEN_WUT, SECOND_DEEP, HIGHER_TIER])
      check(matched.includes(p), `${p} is matched`, matched);

    // ---- 3: R pays first, A pays with R's code ----
    const deepBefore = {
      extract: await ledgerRows(db, 'RTE-wiki.deep_extract'),
      verify: await ledgerRows(db, 'RTE-wiki.deep_verify'),
    };
    const R = await step('3a R (referrer): sign-in, profile, intake', () =>
      createStudent(
        'ref',
        '203.0.113.20',
        { fullNameLatin: 'Rena Aliyeva', dob: '2000-01-01' },
        'BACHELOR_ATTESTAT',
      ),
    );
    await step('3b R checks out two applications (first order)', () =>
      pay(db, R, cart([GOLDEN_WUT, SECOND_DEEP]), 'fp_smoke5_ref'),
    );
    const rCode = await promoOf(db, R.applicantId);
    check(/^PRM-[2-9A-HJ-NP-Z]{8}$/.test(rCode), 'R PRM code shape', rCode);
    const visionBeforeA = await ledgerRows(db, 'RTE-doc.vlm');
    const paidAt = Date.now();
    const aOrder = await step(
      "3c A checks out two applications with R's PRM code (stripe-fake -> signed webhook)",
      () => pay(db, a, cart([GOLDEN_WUT, SECOND_DEEP], rCode), 'fp_smoke5_alice'),
    );
    const aCode = await promoOf(db, a.applicantId);
    check(/^PRM-[2-9A-HJ-NP-Z]{8}$/.test(aCode), 'A PRM code shape', aCode);

    // ---- 4: WF-02 ----
    await step(
      '4 WF-02: COLLECTING_DOCS within 10 s, no model call, one shared PASSPORT group over two checklist items, Wiki DEEP, 0 deep-verify ledger rows',
      async () => {
        const rows = await waitFor('A applications COLLECTING_DOCS', 10_000, async () => {
          const r = await appsOf(db, aOrder);
          return r.length === 2 && r.every((x) => x.status === 'COLLECTING_DOCS') ? r : undefined;
        });
        log(`  both applications resolved ${Date.now() - paidAt} ms after the order was placed`);
        check(
          (await ledgerRows(db, 'RTE-doc.vlm')) === visionBeforeA,
          'no RTE-doc.vlm ledger row from WF-02',
        );
        const groups = await db
          .selectFrom('apps.slot_group')
          .select('id')
          .where('applicant_id', '=', a.applicantId)
          .where('requirement_code', '=', 'PASSPORT')
          .execute();
        check(groups.length === 1, 'exactly one PASSPORT slot group', groups);
        const items = await db
          .selectFrom('apps.checklist_item')
          .select('application_id')
          .where('slot_group_id', '=', groups[0]?.id ?? '')
          .execute();
        check(
          items.length === 2 && new Set(items.map((i) => i.application_id)).size === 2,
          'the PASSPORT group is linked to 2 checklist items',
          items,
        );
        const gate = await db
          .selectFrom('apps.checklist_item')
          .select('requirement_code')
          .where('application_id', '=', rows[0]?.id ?? '')
          .where('is_mandatory', '=', true)
          .where('phase', '=', 'SUBMISSION')
          .orderBy('requirement_code')
          .execute();
        check(
          JSON.stringify(gate.map((g) => g.requirement_code)) === JSON.stringify(SUBMISSION_GATE),
          'the SUBMISSION-phase mandatory set of the adult WUT checklist',
          gate,
        );
        const specs = await db
          .selectFrom('wiki.program_season_spec')
          .select(['program_id', 'verification_depth'])
          .where('program_id', 'in', [GOLDEN_WUT, SECOND_DEEP])
          .execute();
        check(
          specs.every((w) => w.verification_depth === 'DEEP_VERIFIED'),
          'both specs DEEP_VERIFIED',
          specs,
        );
        check(
          (await ledgerRows(db, 'RTE-wiki.deep_extract')) === deepBefore.extract &&
            (await ledgerRows(db, 'RTE-wiki.deep_verify')) === deepBefore.verify,
          '0 WIKI_DEEP_VERIFY ledger rows since this run began',
        );
      },
    );

    await step("4b time passes (73 h): R's reward vests into PENDING_PASSPORT_MRZ", async () => {
      const before = await headsOf(db, R.applicantId);
      check(before[0] === 'PENDING_VEST', 'R reward starts as PENDING_VEST', before);
      await clock(73);
      await waitFor('R head PENDING_PASSPORT_MRZ', 20_000, async () =>
        (await headsOf(db, R.applicantId))[0] === 'PENDING_PASSPORT_MRZ' ? true : undefined,
      );
    });

    // ---- 5: paid swap to the higher-tier programme ----
    const csApp = (await appsOf(db, aOrder)).find((x) => x.program_id === GOLDEN_WUT);
    if (csApp === undefined) throw new StepFailed('A has no cs-networks application');
    await step('5 SWAP_DELTA: swap -> PAYMENT_REQUIRED -> quote -> order -> pay -> rule 10', async () => {
      const r = expectStatus(
        await api('POST', `/api/v1/applications/${csApp.id}/swap`, {
          token: a.token,
          idem: true,
          body: { new_program_id: HIGHER_TIER, admission_season: SEASON },
        }),
        200,
        'swap',
      ).body;
      check(r['result'] === 'PAYMENT_REQUIRED', 'the upgrade needs payment', r);
      const q = expectStatus(
        await api('POST', '/api/v1/cart/quote', { token: a.token, idem: true, body: r['swap_quote_inputs'] }),
        201,
        'swap quote',
      ).body;
      const gross = Number(q['gross_eur_cents']);
      check(gross === 0 || gross >= 50, 'H10: the delta gross is 0 or at least the Stripe minimum', gross);
      log(`  swap delta: ${gross} cents, quote kind ${String(q['kind'])}`);
      const o = expectStatus(
        await api('POST', '/api/v1/orders', {
          token: a.token,
          idem: true,
          body: { quote_id: q['quote_id'], attestations: attestations() },
          headers: { 'x-test-ip-country': 'AZ', 'cf-connecting-ip': a.ip },
        }),
        201,
        'swap order',
      ).body;
      const deltaOrder = await db
        .selectFrom('commerce.order')
        .select(['order_kind'])
        .where('id', '=', String(o['order_id']))
        .executeTakeFirstOrThrow();
      check(deltaOrder.order_kind === 'SWAP_DELTA', 'the order is a SWAP_DELTA order', deltaOrder);
      await settleIntent(db, a, String(o['order_id']), 'fp_smoke5_alice');
      const both = await waitFor('rule 10 applied', 30_000, async () => {
        const rows = await db
          .selectFrom('apps.application')
          .select(['id', 'program_id', 'status', 'priced_profile_version', 'priced_at'])
          .where('applicant_id', '=', a.applicantId)
          .execute();
        const old = rows.find((x) => x.id === csApp.id);
        const fresh = rows.find((x) => x.program_id === HIGHER_TIER);
        return old?.status === 'SWAPPED_CLOSED' && fresh?.status === 'COLLECTING_DOCS'
          ? { old, fresh }
          : undefined;
      });
      const item = await db
        .selectFrom('apps.application as a')
        .innerJoin('commerce.order_item as i', 'i.id', 'a.order_item_id')
        .select('i.item_status')
        .where('a.id', '=', csApp.id)
        .executeTakeFirstOrThrow();
      check(item.item_status === 'SWAPPED_PRE_PREFILL', 'the old item is SWAPPED_PRE_PREFILL', item);
      check(
        both.fresh.priced_profile_version !== null && both.fresh.priced_at !== null,
        'the new application carries priced_profile_version and priced_at',
        both.fresh,
      );
    });
    const targetApp = (
      await db
        .selectFrom('apps.application')
        .select('id')
        .where('applicant_id', '=', a.applicantId)
        .where('program_id', '=', SECOND_DEEP)
        .executeTakeFirstOrThrow()
    ).id;

    // ---- 6: the vault ----
    const passportEntry = entryOf(manifest, 'passport.png');
    const docs = await step(
      '6a uploads: IDAZE + TD3 passport + e-Apostille confirmed concurrently (the sandbox queue), then the photo and the three general documents',
      async () => {
        const slot = async (c: string): Promise<string> => slotOf(db, a.applicantId, c);
        const idaze = await upload(a, await slot('PASSPORT'), 'idaze.png', 'image/png');
        const passport = await upload(a, await slot('PASSPORT'), 'passport.png', 'image/png');
        const apostille = await upload(
          a,
          await slot('HAGUE_APOSTILLE_ON_ATTESTAT'),
          'apostille.pdf',
          'application/pdf',
        );
        await Promise.all([confirm(a, idaze), confirm(a, passport), confirm(a, apostille)]);
        const [i, p, ap] = await Promise.all([
          settled(a, idaze),
          settled(a, passport),
          settled(a, apostille),
        ]);
        const photo = await upload(a, await slot('PASSPORT_PHOTO'), 'photo.jpg', 'image/jpeg');
        const cert = await upload(a, await slot('HIGH_SCHOOL_CERT_FINAL'), 'page.png', 'image/png');
        const transcript = await upload(a, await slot('TRANSCRIPT_OF_RECORDS'), 'page.png', 'image/png');
        const fee = await upload(a, await slot('APP_FEE_PROOF_85_PLN'), 'page.png', 'image/png');
        await Promise.all([photo, cert, transcript, fee].map((d) => confirm(a, d)));
        const rest = await Promise.all([photo, cert, transcript, fee].map((d) => settled(a, d)));
        return { idaze, passport, apostille, photo, i, p, ap, rest };
      },
    );

    await step(
      '6b IDAZE (ID-1 PNG on the PASSPORT slot): REJECTED UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID, no preview, 0 metered, 0 ledger, one DOC_ISSUE mail',
      async () => {
        check(docs.i['validation_status'] === 'REJECTED', 'IDAZE REJECTED', docs.i);
        check(
          JSON.stringify(docs.i['reason_codes']) ===
            JSON.stringify(['UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID']),
          'IDAZE reason',
          docs.i['reason_codes'],
        );
        const row = await docRow(db, docs.idaze.id);
        check(row.preview_blob === null && row.preview_sha256 === null, 'IDAZE has no preview', row);
        const c = await counts(db, docs.idaze.id);
        check(c.metered === 0 && c.ledger === 0, 'IDAZE: 0 metered calls, 0 ledger rows', c);
        await waitFor('one DOC_ISSUE mail', 15_000, async () =>
          (await mailsTo(a.email)).some((m) => m.Subject.includes(DOC_ISSUE_SUBJECT)) ? true : undefined,
        );
        await sleep(1_500);
        const issues = (await mailsTo(a.email)).filter((m) => m.Subject.includes(DOC_ISSUE_SUBJECT));
        check(
          issues.length === 1,
          'exactly one DOC_ISSUE mail',
          issues.map((m) => m.Subject),
        );
      },
    );

    await step(
      "6c TD3 passport on the golden-compiled WUT PASSPORT slot: VALIDATED, TD3_MRZ_BAND, masked preview hash = manifest, 1 vision call, fraud HMAC, R's head leaves PENDING_PASSPORT_MRZ",
      async () => {
        check(docs.p['validation_status'] === 'VALIDATED', 'passport VALIDATED', docs.p);
        const row = await docRow(db, docs.passport.id);
        const report = row.report_json as Record<string, unknown>;
        check(report['preview_framing'] === 'TD3_MRZ_BAND', 'report_json.preview_framing', report);
        check(
          row.preview_sha256 === passportEntry.expect.preview_sha256,
          'the stored masked preview hash equals the manifest',
          { got: row.preview_sha256, want: passportEntry.expect.preview_sha256 },
        );
        check(
          row.icao_mrz_hmac !== null && /^[0-9a-f]{64}$/.test(row.icao_mrz_hmac),
          'icao_mrz_hmac parked',
          row.icao_mrz_hmac,
        );
        const c = await counts(db, docs.passport.id);
        check(
          c.metered === 1 && c.ledger === 1,
          'exactly one metered call and one RTE-doc.vlm ledger row',
          c,
        );
        const ledger = await sql<{
          model_or_sku: string;
        }>`SELECT model_or_sku FROM econ.ai_usage_ledger WHERE route = 'RTE-doc.vlm' AND idempotency_key LIKE ${`wf04:${docs.passport.id}:vlm%`}`.execute(
          db,
        );
        const sku = ledger.rows[0]?.model_or_sku ?? '';
        check(/flash|mini/i.test(sku), 'the call ran on Flash / Mini', sku);
        const spec = ROUTES['RTE-doc.vlm'] as unknown as Record<string, unknown>;
        check(
          spec['tools'] === undefined && spec['primary'] === 'gg.flash' && spec['fallback'] === 'oa.mini',
          'the route has no tools and only the Flash / Mini tiers',
          spec,
        );
        await waitFor('R head AVAILABLE', 15_000, async () =>
          (await headsOf(db, R.applicantId))[0] === 'AVAILABLE' ? true : undefined,
        );
        aNeedles = [APPLICANT_A.dob, 'Mammadov', docNumber, a.applicantId];
      },
    );

    await step(
      '6d e-Apostille (signed PDF): pades_present, out hash = input hash, the downloaded bytes equal the file',
      async () => {
        check(docs.ap['validation_status'] === 'VALIDATED', 'apostille VALIDATED', docs.ap);
        check(docs.ap['pades_present'] === true, 'pades_present', docs.ap);
        check(
          docs.ap['out_sha256'] === sha256(fixtureBytes('apostille.pdf')),
          'out_sha256 equals the input hash',
          docs.ap,
        );
        const dl = await fetch(String(docs.ap['download_url']));
        check(
          sha256(new Uint8Array(await dl.arrayBuffer())) === sha256(fixtureBytes('apostille.pdf')),
          'the downloaded bytes equal the uploaded file',
        );
      },
    );

    await step(
      '6e passport photo (JPEG): VALIDATED by code alone (no preview, 0 metered, 0 ledger); the three general documents VALIDATED',
      async () => {
        const [photo, ...general] = docs.rest;
        check(photo?.['validation_status'] === 'VALIDATED', 'photo VALIDATED', photo);
        const row = await docRow(db, docs.photo.id);
        check(row.preview_blob === null, 'the photo has no preview', row);
        const c = await counts(db, docs.photo.id);
        check(c.metered === 0 && c.ledger === 0, 'photo: 0 metered, 0 ledger', c);
        for (const g of general)
          check(g['validation_status'] === 'VALIDATED', 'general document VALIDATED', g);
      },
    );

    // ---- 7: M and the essay review ----
    const M = await step("7a M (master's applicant) buys the PoliMi programme", async () => {
      const m = await createStudent(
        'mst',
        '203.0.113.30',
        { fullNameLatin: 'Murad Guliyev', dob: '1998-03-03' },
        'MASTER_BACHELOR_DEGREE',
      );
      const orderId = await pay(db, m, cart([POLIMI, POLIMI_SECOND]), 'fp_smoke5_mst');
      const app = await waitFor('M application COLLECTING_DOCS', 20_000, async () => {
        const r = await appsOf(db, orderId);
        return r.length === 2 && r.every((x) => x.status === 'COLLECTING_DOCS') ? r : undefined;
      });
      const main = app.find((x) => x.program_id === POLIMI);
      if (main === undefined) throw new StepFailed('M has no PoliMi application');
      return { s: m, appId: main.id };
    });
    await step(
      '7b motivation letter VALIDATED; POST /documents/:id/essay-review: 201 comments only, one ledger row; the same draft again: 200 at $0',
      async () => {
        const letter = await upload(
          M.s,
          await slotOf(db, M.s.applicantId, 'MOTIVATION_LETTER'),
          'letter.pdf',
          'application/pdf',
        );
        await confirm(M.s, letter);
        const done = await settled(M.s, letter);
        check(done['validation_status'] === 'VALIDATED', 'letter VALIDATED', done);
        check(((await docRow(db, letter.id)).extracted_text ?? '').length > 0, 'the sandbox text is stored');
        const before = await ledgerRows(db, 'RTE-essay.review');
        const first = await api('POST', `/api/v1/documents/${letter.id}/essay-review`, {
          token: M.s.token,
          idem: true,
          body: { application_id: M.appId },
        });
        expectStatus(first, 201, 'essay review');
        check(
          Array.isArray(first.body['comments']) && (first.body['comments'] as unknown[]).length >= 1,
          'comments returned',
          first.body,
        );
        check(
          Object.keys(first.body).every((k) =>
            ['id', 'document_id', 'application_id', 'comments', 'overall', 'created_at'].includes(k),
          ),
          'comments and overall only, no rewrite',
          Object.keys(first.body),
        );
        check((await ledgerRows(db, 'RTE-essay.review')) === before + 1, 'one essay ledger row');
        expectStatus(
          await api('POST', `/api/v1/documents/${letter.id}/essay-review`, {
            token: M.s.token,
            idem: true,
            body: { application_id: M.appId },
          }),
          200,
          'the same draft again',
        );
        check((await ledgerRows(db, 'RTE-essay.review')) === before + 1, 'still one essay ledger row ($0)');
      },
    );

    // ---- 8-10: Stage 6 ----
    await step(
      '8 every SUBMISSION-phase mandatory item validated -> READY_TO_SUBMIT, one READY_TO_SUBMIT mail per ready application',
      async () => {
        await waitFor('target application READY_TO_SUBMIT', 20_000, async () =>
          (
            await db
              .selectFrom('apps.application')
              .select('status')
              .where('id', '=', targetApp)
              .executeTakeFirstOrThrow()
          ).status === 'READY_TO_SUBMIT'
            ? true
            : undefined,
        );
        const open = await db
          .selectFrom('apps.checklist_item')
          .select('requirement_code')
          .where('application_id', '=', targetApp)
          .where('is_mandatory', '=', true)
          .where('phase', '=', 'SUBMISSION')
          .where('status', '<>', 'VALIDATED')
          .execute();
        check(open.length === 0, 'no SUBMISSION-phase mandatory item is open', open);
        const later = await db
          .selectFrom('apps.checklist_item')
          .select(['requirement_code', 'status'])
          .where('application_id', '=', targetApp)
          .where('phase', '<>', 'SUBMISSION')
          .where('is_mandatory', '=', true)
          .execute();
        log(
          `  later-phase mandatory items stay on the list (not gating): ${later.map((l) => `${l.requirement_code}=${l.status}`).join(' ')}`,
        );
        const ready = await db
          .selectFrom('apps.application')
          .select('id')
          .where('applicant_id', '=', a.applicantId)
          .where('status', '=', 'READY_TO_SUBMIT')
          .execute();
        await waitFor('READY_TO_SUBMIT mails', 20_000, async () =>
          (await mailsTo(a.email)).filter((m) => m.Subject.includes(READY_SUBJECT)).length >= ready.length
            ? true
            : undefined,
        );
        await sleep(1_000);
        const mails = (await mailsTo(a.email)).filter((m) => m.Subject.includes(READY_SUBJECT));
        check(
          mails.length === ready.length,
          `exactly one READY_TO_SUBMIT mail per ready application (${ready.length})`,
          mails.length,
        );
      },
    );

    await step(
      '9 submission pack: swap_locked_at null before and set after (Idempotency-Key), ASCII filenames, links <= 5 min, then swap -> 409 SWAP_LOCKED',
      async () => {
        const view = expectStatus(
          await api('GET', `/api/v1/applications/${targetApp}`, { token: a.token }),
          200,
          'GET application',
        ).body;
        check(view['swap_locked_at'] === null, 'swap_locked_at null before the pack', view['swap_locked_at']);
        const key = randomUUID();
        const pack = expectStatus(
          await api('POST', `/api/v1/applications/${targetApp}/submission-pack`, {
            token: a.token,
            idem: key,
          }),
          200,
          'submission-pack',
        ).body;
        check(typeof pack['swap_locked_at'] === 'string', 'swap_locked_at set by the pack', pack);
        const items = pack['manifest'] as Array<Record<string, unknown>>;
        check(items.length >= SUBMISSION_GATE.length, 'the pack lists the documents', items.length);
        for (const m of items) {
          check(/^[\x20-\x7e]+$/.test(String(m['filename'])), 'ASCII filename', m['filename']);
          const left = new Date(String(m['download_expires_at'])).getTime() - Date.now();
          check(left > 0 && left <= 300_000, 'link lifetime <= 5 min', left);
          check(
            /X-Amz-Expires=300\b/.test(String(m['download_url'])),
            'presigned for 300 s',
            String(m['download_url']).slice(0, 120),
          );
        }
        const apostille = items.find((m) => m['requirement_code'] === 'HAGUE_APOSTILLE_ON_ATTESTAT');
        check(apostille !== undefined, 'the pack carries the e-Apostille');
        check(
          sha256(new Uint8Array(await (await fetch(String(apostille?.['download_url']))).arrayBuffer())) ===
            apostille?.['sha256'],
          'a pack link downloads the pinned bytes',
        );
        const again = expectStatus(
          await api('POST', `/api/v1/applications/${targetApp}/submission-pack`, {
            token: a.token,
            idem: key,
          }),
          200,
          'pack replay',
        ).body;
        check(
          again['swap_locked_at'] === pack['swap_locked_at'],
          'the replay keeps the first swap_locked_at',
        );
        const swap = await api('POST', `/api/v1/applications/${targetApp}/swap`, {
          token: a.token,
          idem: true,
          body: { new_program_id: GOLDEN_WUT, admission_season: SEASON },
        });
        check(
          swap.status === 409 && swap.body['code'] === 'SWAP_LOCKED',
          'swap after the pack is 409 SWAP_LOCKED',
          swap.body,
        );
      },
    );

    await step(
      '10 mark-submitted: SUBMITTED, deadline timers cancelled, PORTAL_CHECK_7D iff the university does not e-mail, WORM row keyed digests only',
      async () => {
        const ref = `IRK-${randomUUID().slice(0, 8)}`;
        const r = expectStatus(
          await api('POST', `/api/v1/applications/${targetApp}/mark-submitted`, {
            token: a.token,
            idem: true,
            body: { external_application_ref: ref },
          }),
          200,
          'mark-submitted',
        ).body;
        check(r['status'] === 'SUBMITTED', 'SUBMITTED', r);
        const app = await db
          .selectFrom('apps.application')
          .select(['sends_email_notifications', 'order_id'])
          .where('id', '=', targetApp)
          .executeTakeFirstOrThrow();
        const timers = await db
          .selectFrom('apps.due_timer')
          .select(['kind', 'cancelled_at', 'fired_at'])
          .where('target_id', '=', targetApp)
          .execute();
        for (const t of timers.filter((x) => x.kind.startsWith('DEADLINE') || x.kind === 'APP_DEADLINE'))
          check(t.cancelled_at !== null || t.fired_at !== null, `${t.kind} cancelled`, t);
        const portal = timers.filter((t) => t.kind === 'PORTAL_CHECK_7D' && t.cancelled_at === null);
        check(
          portal.length === (app.sends_email_notifications ? 0 : 1),
          'PORTAL_CHECK_7D scheduled iff the university does not e-mail',
          { sends: app.sends_email_notifications, portal: portal.length },
        );
        const worm = await db
          .selectFrom('compliance.checkout_attestation_log')
          .select('items_json')
          .where('kind', '=', 'STAGE6_SUBMITTED')
          .where('order_id', '=', app.order_id)
          .executeTakeFirstOrThrow();
        const text = JSON.stringify(worm.items_json);
        check(
          !text.includes(ref) && !text.includes('profile_version'),
          'the WORM row holds keyed digests only',
          text.slice(0, 200),
        );
        check(text.includes('external_application_ref_digest'), 'the reference digest is present');
      },
    );

    await step('11 chain-verify exit 0', () => {
      for (const line of run(process.execPath, [CHAIN_VERIFY]).trim().split(/\r?\n/)) log(`  ${line}`);
    });

    // ---- 12-15: U2: Scenario A, refund, clawback, erasure ----
    const u2 = await step('12a U2: sign-in, profile, intake and matches (before the Wiki is tightened)', () =>
      createStudent(
        'u2',
        '203.0.113.40',
        { fullNameLatin: CANARY_U2.fullName, dob: CANARY_U2.dob },
        'BACHELOR_ATTESTAT',
        CANARY_U2.email,
      ),
    );
    const u2Order = await step(
      "12b the curator imports a tightened WUT record; U2 pays with A's code: cs-networks is INELIGIBLE (CREDITED_INELIGIBLE, choice pending, 48 h reminder), A is unaffected",
      async () => {
        run(process.execPath, [CLI, 'import-golden', '--file', tightenedGoldenFile()]);
        // a golden import resets the BASELINE siblings of the golden programme: the curator promotes the second programme again
        const writer = await writerConnection();
        try {
          await promoteSecondDeep(writer);
        } finally {
          await writer.destroy();
        }
        const id = await pay(db, u2, cart([GOLDEN_WUT, SECOND_DEEP], aCode), 'fp_smoke5_u2');
        const cs = await waitFor('U2 cs-networks CREDITED_INELIGIBLE', 30_000, async () => {
          const r = await db
            .selectFrom('apps.application as a')
            .innerJoin('commerce.order_item as i', 'i.id', 'a.order_item_id')
            .select(['a.status', 'i.id as itemId', 'i.item_status', 'i.scenario_a_choice_pending'])
            .where('a.order_id', '=', id)
            .where('a.program_id', '=', GOLDEN_WUT)
            .executeTakeFirstOrThrow();
          return r.item_status === 'CREDITED_INELIGIBLE' ? r : undefined;
        });
        check(cs.scenario_a_choice_pending === true, 'the choice is pending', cs);
        const timer = await db
          .selectFrom('apps.due_timer')
          .select('kind')
          .where('target_id', '=', cs.itemId)
          .where('kind', '=', 'SCENARIO_A_REMINDER_48H')
          .execute();
        check(timer.length === 1, 'one SCENARIO_A_REMINDER_48H timer', timer);
        const other = await waitFor('the second application resolved', 30_000, async () => {
          const r = await db
            .selectFrom('apps.application')
            .select('status')
            .where('order_id', '=', id)
            .where('program_id', '=', SECOND_DEEP)
            .executeTakeFirstOrThrow();
          return r.status === 'COLLECTING_DOCS' ? r : undefined;
        });
        check(
          other.status === 'COLLECTING_DOCS',
          'the second application is eligible and collecting documents',
          other,
        );
        const aStill = await db
          .selectFrom('apps.application')
          .select('status')
          .where('id', '=', targetApp)
          .executeTakeFirstOrThrow();
        check(aStill.status === 'SUBMITTED', 'A is unaffected', aStill);
        return { orderId: id, itemId: cs.itemId };
      },
    );

    await step('13 U2 uploads one document: VALIDATED, the clean and preview objects exist', async () => {
      const d = await upload(
        u2,
        await slotOf(db, u2.applicantId, 'TRANSCRIPT_OF_RECORDS'),
        'page.png',
        'image/png',
      );
      await confirm(u2, d);
      const done = await settled(u2, d);
      check(done['validation_status'] === 'VALIDATED', 'U2 document VALIDATED', done);
      check((await docRow(db, d.id)).preview_blob !== null, 'U2 has a preview object');
      check((await fetch(String(done['download_url']))).ok, 'the clean object is downloadable');
      u2Doc = d.id;
    });

    await step(
      "14 U2 chooses CARD_REFUND: stripe-fake refund -> item REFUNDED, the VAT credit note is the computed one, A's reward from U2 is CLAWED_BACK",
      async () => {
        const aBefore = await headsOf(db, a.applicantId, u2Order.orderId);
        check(aBefore.length > 0, "A has a reward head from U2's order", aBefore);
        const r = expectStatus(
          await api('POST', `/api/v1/orders/${u2Order.orderId}/items/${u2Order.itemId}/scenario-a-choice`, {
            token: u2.token,
            idem: true,
            body: { choice: 'CARD_REFUND' },
          }),
          200,
          'scenario-a-choice',
        ).body;
        log(
          `  choice -> ${String(r['item_status'])}, card refund ${String(r['card_refund_eur_cents'])} cents`,
        );
        const item = await waitFor('item REFUNDED', 30_000, async () => {
          await clock(0);
          const i = await db
            .selectFrom('commerce.order_item')
            .select(['item_status', 'refunded_eur_cents'])
            .where('id', '=', u2Order.itemId)
            .executeTakeFirstOrThrow();
          return i.item_status === 'REFUNDED' ? i : undefined;
        });
        const order = await db
          .selectFrom('commerce.order')
          .select([
            'gross_eur_cents',
            'vat_eur_cents',
            'tax_jurisdiction',
            'az_vat_regime',
            'vat_credit_note_eur_cents',
          ])
          .where('id', '=', u2Order.orderId)
          .executeTakeFirstOrThrow();
        const want = computeVatCreditNoteReduction(
          {
            grossCents: BigInt(order.gross_eur_cents),
            vatCents: BigInt(order.vat_eur_cents),
            taxJurisdiction: order.tax_jurisdiction,
            azVatRegime: order.az_vat_regime as Parameters<
              typeof computeVatCreditNoteReduction
            >[0]['azVatRegime'],
          },
          BigInt(item.refunded_eur_cents),
        );
        check(
          BigInt(order.vat_credit_note_eur_cents) === want,
          'vat_credit_note_eur_cents equals computeVatCreditNoteReduction',
          { got: order.vat_credit_note_eur_cents, want: String(want) },
        );
        const heads = await headsOf(db, a.applicantId, u2Order.orderId);
        check(heads[0] === 'CLAWED_BACK', "A's reward head from U2's order is CLAWED_BACK", heads);
      },
    );

    await step(
      '15 U2 deletes the account: nothing of U2 remains in identity / apps / vault / the fraud signal, in dbos_core, or in MinIO',
      async () => {
        const docRows = await db
          .selectFrom('vault.document')
          .select(['clean_blob', 'preview_blob', 'quarantine_blob'])
          .where('applicant_id', '=', u2.applicantId)
          .execute();
        check(docRows.length === 1, 'U2 has one document before the erasure', docRows);
        const del = await api('DELETE', '/api/v1/account', { token: u2.token, body: { confirm: true } });
        log(`  DELETE /account -> ${del.status}`);
        await waitFor('the account is erased', 60_000, async () => {
          await api('POST', '/api/v1/dev/sweep', {});
          const left = await sql<{
            n: string;
          }>`SELECT count(*) AS n FROM identity.applicant WHERE id = ${u2.applicantId}::uuid`.execute(db);
          return num(left) === 0 ? true : undefined;
        });
        for (let i = 0; i < 3; i += 1) await api('POST', '/api/v1/dev/sweep', {});
        const tables = await sql<{ table_schema: string; table_name: string }>`
        SELECT DISTINCT c.table_schema, c.table_name FROM information_schema.columns c
          JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
         WHERE c.column_name = 'applicant_id' AND c.table_schema IN ('identity', 'apps', 'vault')`.execute(
          db,
        );
        const leftovers: string[] = [];
        for (const t of tables.rows) {
          const r = await sql<{
            n: string;
          }>`SELECT count(*) AS n FROM ${sql.table(`${t.table_schema}.${t.table_name}`)} WHERE applicant_id = ${u2.applicantId}::uuid`.execute(
            db,
          );
          if (num(r) > 0) leftovers.push(`${t.table_schema}.${t.table_name}=${num(r)}`);
        }
        const fraud = await sql<{
          n: string;
        }>`SELECT count(*) AS n FROM commerce.fraud_identity_signal WHERE applicant_id = ${u2.applicantId}::uuid`.execute(
          db,
        );
        if (num(fraud) > 0) leftovers.push('commerce.fraud_identity_signal');
        const byDoc = await sql<{
          n: string;
        }>`SELECT count(*) AS n FROM vault.document WHERE id = ${u2Doc}::uuid`.execute(db);
        if (num(byDoc) > 0) leftovers.push('vault.document (by id)');
        log(
          `  ${tables.rows.length} tables checked: ${tables.rows.map((t) => `${t.table_schema}.${t.table_name}`).join(', ')}`,
        );
        check(
          leftovers.length === 0,
          'no residue of U2 in identity / apps / vault / the fraud signal',
          leftovers,
        );
        // personal data (a date of birth, a name, the passport number): no durable step output or workflow input anywhere
        for (const needle of [CANARY_U2.dob, 'Vqcanaryy', APPLICANT_A.dob, 'Mammadov', aNeedles[2] ?? '']) {
          const hits = adminQuery(
            `SELECT (SELECT count(*) FROM dbos_core.operation_outputs WHERE output ILIKE '%${needle}%') + (SELECT count(*) FROM dbos_core.workflow_status WHERE inputs ILIKE '%${needle}%' OR output ILIKE '%${needle}%')`,
          );
          check(hits === '0', `dbos_core holds no "${needle}"`, hits);
        }
        // [T6 M-0 / G9] the dynamic canary scan: every text-like column of every dbos_core table (discovered, not listed) holds no
        // snapshot / name / contact / identity / extracted-text KEY, and none of this run's applicant values in any encoding
        // the canary applicant U2 (name, e-mail, date of birth: TC-18 1.4 value set) and A (name, date of birth, the passport number and
        // validity date of the real WF-04 passport run); the phone / FIN / GPA values of the canary never enter the smoke and are inert here
        const canaryA: CanaryApplicant = {
          ...makeCanaryApplicant(),
          fullName: APPLICANT_A.fullNameLatin,
          dob: APPLICANT_A.dob,
          passport: aNeedles[2] ?? '',
          passportExpiry: '2032-01-01',
        };
        const canary = scanDbosCore(adminQuery, [CANARY_U2, canaryA]);
        check(canary.length === 0, 'dbos_core canary scan = 0 hits', canary.slice(0, 5));
        // [TC-18a R-A] every wiki slug is mintable as a durable WikiNodeRef (a non-conforming one fails WF-02 closed at runtime)
        const badSlugs = adminQuery(
          `SELECT count(*) FROM (SELECT id FROM wiki.university WHERE id !~ '^[a-z0-9-]{1,64}$' UNION ALL SELECT id FROM wiki.city_profile WHERE id !~ '^[A-Z]{2}-[A-Z0-9-]{1,61}$') s`,
        );
        check(badSlugs === '0', 'every wiki university / city slug matches the WikiNodeRef format', badSlugs);
        // the applicant UUID: none in any WF-04 step output or input (TC-14 HIGH-1). WF-02's `load` step still carries it: reported, not asserted
        // (the tranche-wide "durable step outputs carry no personal data" rule is an open upstream proposal; UPSTREAM_FLAGS of the handoff)
        for (const id of [u2.applicantId, a.applicantId]) {
          const wf04 = adminQuery(
            `SELECT (SELECT count(*) FROM dbos_core.operation_outputs o JOIN dbos_core.workflow_status w ON w.workflow_uuid = o.workflow_uuid WHERE w.name LIKE 'WF-04%' AND o.output ILIKE '%${id}%') + (SELECT count(*) FROM dbos_core.workflow_status w WHERE w.name LIKE 'WF-04%' AND (w.inputs ILIKE '%${id}%' OR w.output ILIKE '%${id}%'))`,
          );
          check(wf04 === '0', 'WF-04 steps hold no applicant UUID', wf04);
        }
        const wf02 = adminQuery(
          `SELECT count(*) FROM dbos_core.operation_outputs o JOIN dbos_core.workflow_status w ON w.workflow_uuid = o.workflow_uuid WHERE w.name LIKE 'WF-02%' AND o.output ILIKE '%${u2.applicantId}%'`,
        );
        log(`  INFO: WF-02 step outputs still carrying U2's applicant UUID after the erasure: ${wf02}`);
        await waitFor('U2 objects gone from MinIO', 90_000, async () => {
          await api('POST', '/api/v1/dev/sweep', {});
          for (const row of docRows) {
            for (const [bucket, key] of [
              ['clean-vault', row.clean_blob],
              ['clean-vault', row.preview_blob],
              ['quarantine', row.quarantine_blob],
            ] as const)
              if (key !== null && (await objectExists(bucket, key))) return undefined;
          }
          return true;
        });
      },
    );

    await step('16 chain-verify exit 0 again', () => {
      for (const line of run(process.execPath, [CHAIN_VERIFY]).trim().split(/\r?\n/)) log(`  ${line}`);
    });
    log(`total ${Math.round((Date.now() - started) / 1000)} s`);
  } catch (error) {
    if (coreErr !== '') log(`core stderr tail: ${coreErr.slice(-1_500)}`);
    throw error;
  } finally {
    core?.kill('SIGTERM');
    await db.destroy();
    // the Wiki ends as the golden record says, whatever happened above
    try {
      run(process.execPath, [CLI, 'import-golden', '--file', goldenPath('golden-wut-bsc-cs-2027.json')]);
    } catch {
      log('could not restore the base WUT record');
    }
  }
  log('SMOKE T5 PASSED');
}

main().catch((error: unknown) => {
  log(`unhandled: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  log('SMOKE T5 FAILED');
  process.exitCode = 1;
});
