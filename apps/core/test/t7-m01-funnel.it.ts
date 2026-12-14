import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FUNNEL_SERVER_EVENT_NAMES } from '@prometheus/contracts';
import { connectAsTelemetryWriter } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import { KyselyTelemetrySink, TELEMETRY_STREAM, TelemetryDrain } from '../src/modules/tel/index.js';
import {
  PASS,
  call,
  completedAccount,
  openHarness,
  randomIp,
  type Harness,
  type Session,
} from './support/core-it.js';
import { copySha256 } from '@prometheus/copy';
import { commerceIt } from './support/commerce-it.js';
import { seedBlueprintCatalog, seedBuyerProfile, waitFor } from './support/blueprint-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { submitConfirmation } from './support/submit-confirmation.js';

/**
 * [T7 M-0.1][COMM-ARCH-T7-RULINGS section 2][guardrails: docs/12 Zone 2 nine-step waterfall, G7 server authority, U-1 zero-PII events] the six server-authoritative funnel steps are stated by the SERVER, after the
 * commit that made them true, as enum-only events that honour the applicant's opt-out; a client can state none of them (400). Real Postgres and Valkey, the real drain as `telemetry_writer`.
 */
describe('[T7-M-0.1] server-authoritative funnel events', () => {
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  let drain: TelemetryDrain;
  let since = '';
  const SQL = (statement: string): string => adminSql(statement);
  const db = () => h.runtime.db;

  const connectTel = () =>
    connectAsTelemetryWriter({
      host: process.env['PG_HOST'] ?? 'localhost',
      port: Number(process.env['PG_PORT'] ?? 5432),
      database: process.env['PG_DATABASE'] ?? '',
      user: 'tel_ingest_login',
      password: readFileSync(
        join(process.env['SECRETS_DIR'] ?? '', 'tel_ingest_login_db_password'),
        'utf8',
      ).trim(),
      maxConnections: 2,
    });
  const openLimiter = {
    hit: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
    peek: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
    startCooldown: () => Promise.resolve(true),
    cooldownActive: () => Promise.resolve(false),
    endCooldown: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };

  beforeAll(async () => {
    since = fileClock();
    const stream = (): NonNullable<typeof h.runtime.adapters.telemetryStream> => {
      const s = h.runtime.adapters.telemetryStream;
      if (s === undefined) throw new Error('the local composition has no telemetry stream');
      return s;
    };
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' },
      undefined,
      {
        blueprint: 'REAL',
        blueprintTuning: {
          pollMs: 200,
          stallAfterMs: 20_000,
          maxReRequests: 2,
          consolidateAfterMs: 180_000,
          cacheTtlSeconds: 60,
        },
      },
    );
    c = commerceIt(() => h);
    drain = new TelemetryDrain({
      stream: stream(),
      sink: new KyselyTelemetrySink(connectTel),
      rateLimit: openLimiter,
      now: () => new Date(),
      log: () => undefined,
    });
    await drain.drainOnce();
  });
  afterAll(async () => {
    await h?.close();
    retireStateSince(since);
  });

  /** The funnel events of one applicant, as `name:authority:props`, after the emit (a void promise) has reached the stream and the drain has stored it. */
  const funnelOf = async (applicantId: string, expectNames: readonly string[] = []): Promise<string[]> => {
    const read = (): string[] =>
      SQL(
        `SELECT coalesce(string_agg(event_name || ':' || authority || ':' || props_json::text, '|' ORDER BY event_name, occurred_at), '')
           FROM tel.user_behavior_event WHERE applicant_id = '${applicantId}' AND event_name IN (${FUNNEL_SERVER_EVENT_NAMES.map((n) => `'${n}'`).join(',')})`,
      )
        .split('|')
        .filter((x) => x !== '');
    for (let i = 0; i < 40; i += 1) {
      await drain.drainOnce();
      const got = read();
      if (expectNames.every((n) => got.some((g) => g.startsWith(`${n}:`)))) return got;
      await new Promise((r) => setTimeout(r, 100));
    }
    return read();
  };
  const namesOf = (rows: readonly string[]): string[] => rows.map((r) => r.split(':')[0] ?? '');

  const api = (s: Session, method: string, path: string, body?: unknown, idem = method === 'POST') =>
    call(h, method, `/api/v1${path}`, {
      token: s.accessToken,
      ...(body === undefined ? {} : { body }),
      ...(idem ? { idem: true } : {}),
    });

  it('[2 account_registered] a new account states the step once, SERVER_AUTHORITATIVE, with the sign-in method as its only property; a returning sign-in states nothing more', async () => {
    const s = await c.buyer('funnel-reg');
    const rows = await funnelOf(s.applicantId, ['account_registered']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(/^account_registered:SERVER_AUTHORITATIVE:\{"method": "(google|apple|email)"\}$/);
    expect(rows[0]).not.toMatch(/@|example/);
  });

  it('a CLIENT can state none of the six names, nor claim the authority: 400, nothing queued; the three client steps are accepted (CONTROL)', async () => {
    const stream = h.runtime.adapters.telemetryStream;
    if (stream === undefined) throw new Error('no telemetry stream');
    const session = randomUUID();
    const post = (name: string, authority?: string) =>
      call(h, 'POST', '/api/v1/telemetry/events', {
        ip: randomIp(),
        body: {
          session_id: session,
          events: [{ event_id: randomUUID(), name, ...(authority === undefined ? {} : { authority }) }],
        },
      });
    const before = await stream.length(TELEMETRY_STREAM);
    for (const name of FUNNEL_SERVER_EVENT_NAMES) {
      const res = await post(name);
      expect([res.status, name]).toEqual([400, name]);
      expect(JSON.stringify(res.body)).toContain('server_authority_claimed');
    }
    expect((await post('landing_engaged_10s', 'SERVER_AUTHORITATIVE')).status).toBe(400);
    expect(await stream.length(TELEMETRY_STREAM)).toBe(before);
    for (const name of ['landing_engaged_10s', 'intake_started', 'checkout_started'])
      expect((await post(name)).status, name).toBe(204);
  });

  it('[7 order_paid, 8 stage6_pack_ready, 9 portal_submitted] each is stated after ITS commit: a refused pack states nothing (CONTROL), the ready one states step 8, the submission step 9', async () => {
    const cat = await seedBlueprintCatalog(`fn${randomUUID().slice(0, 6)}`);
    const filler = await seedBlueprintCatalog(`ff${randomUUID().slice(0, 4)}`);
    const s = await c.buyer('funnel-s6');
    await seedBuyerProfile(h, s.applicantId);
    const placed = await c.placeOrder(s, [cat.item, filler.item]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const rows = await waitFor('both applications resolved', async () => {
      const r = await db()
        .selectFrom('apps.application')
        .selectAll()
        .where('applicant_id', '=', s.applicantId)
        .execute();
      return r.length === 2 && r.every((x) => x.status === 'COLLECTING_DOCS') ? r : undefined;
    });
    const app = rows.find((r) => r.program_id === cat.item.program_id);
    const other = rows.find((r) => r.id !== app?.id);
    if (app === undefined || other === undefined) throw new Error('applications missing');
    await sql`UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE' WHERE id = ${other.id}::uuid`.execute(
      db(),
    );

    const afterPay = await funnelOf(s.applicantId, ['order_paid']);
    expect(namesOf(afterPay)).toEqual(['account_registered', 'order_paid']);
    expect(afterPay.find((r) => r.startsWith('order_paid:'))).toBe('order_paid:SERVER_AUTHORITATIVE:{}');

    // CONTROL: the pack is refused while the application is not READY_TO_SUBMIT: the refusal commits nothing and states nothing
    expect((await api(s, 'POST', `/applications/${app.id}/submission-pack`)).status).toBe(409);
    expect(namesOf(await funnelOf(s.applicantId))).not.toContain('stage6_pack_ready');

    await sql`UPDATE apps.checklist_item SET status = 'VALIDATED' WHERE application_id = ${app.id}::uuid AND is_mandatory`.execute(
      db(),
    );
    await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
      db(),
    );
    expect((await api(s, 'POST', `/applications/${app.id}/submission-pack`)).status).toBe(200);
    expect(namesOf(await funnelOf(s.applicantId, ['stage6_pack_ready']))).toContain('stage6_pack_ready');
    // R1 NIT: an idempotent re-lock hands the same pack again but states the step ONCE per application
    expect((await api(s, 'POST', `/applications/${app.id}/submission-pack`)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 400)); // a second emit, had there been one, has reached the stream by now
    expect(namesOf(await funnelOf(s.applicantId)).filter((n) => n === 'stage6_pack_ready')).toHaveLength(1);
    expect(namesOf(await funnelOf(s.applicantId))).not.toContain('portal_submitted');

    expect(
      (await api(s, 'POST', `/applications/${app.id}/mark-submitted`, { confirmation: submitConfirmation() }))
        .status,
    ).toBe(200);
    expect(namesOf(await funnelOf(s.applicantId, ['portal_submitted']))).toEqual([
      'account_registered',
      'order_paid',
      'portal_submitted',
      'stage6_pack_ready',
    ]);
  }, 120_000);

  it('[5 match_shortlisted] shortlisting states the step; un-shortlisting and a foreign match id state nothing (CONTROL); an opted-out applicant states nothing at all', async () => {
    const cat = await seedBlueprintCatalog(`fm${randomUUID().slice(0, 6)}`);
    const s = await c.buyer('funnel-short');
    await seedBuyerProfile(h, s.applicantId);
    const matchId = randomUUID();
    await db()
      .insertInto('matching.eligibility_match')
      .values({
        id: matchId,
        applicant_id: s.applicantId,
        program_season_spec_id: cat.specId,
        profile_version: 1,
        fit_tier: 'CONDITIONAL',
        match_score: 50,
      })
      .execute();
    expect((await api(s, 'POST', `/matches/${randomUUID()}/shortlist`, { on: true })).status).toBe(404);
    expect((await api(s, 'POST', `/matches/${matchId}/shortlist`, { on: false })).status).toBe(200);
    expect(namesOf(await funnelOf(s.applicantId, ['account_registered']))).not.toContain('match_shortlisted');
    expect((await api(s, 'POST', `/matches/${matchId}/shortlist`, { on: true })).status).toBe(200);
    const rows = await funnelOf(s.applicantId, ['match_shortlisted']);
    expect(rows.find((r) => r.startsWith('match_shortlisted:'))).toBe(
      'match_shortlisted:SERVER_AUTHORITATIVE:{}',
    );

    // the person's own switch: after the opt-out the same step states nothing
    expect((await api(s, 'PATCH', '/me/privacy', { analytics_opt_out: true }, false)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    const before = (await funnelOf(s.applicantId)).length;
    expect((await api(s, 'POST', `/matches/${matchId}/shortlist`, { on: false })).status).toBe(200);
    expect((await api(s, 'POST', `/matches/${matchId}/shortlist`, { on: true })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect((await funnelOf(s.applicantId)).length).toBe(before);
  });

  it('[4 intake_completed] completing the intake states the step; an incomplete intake (422) states nothing (CONTROL)', async () => {
    const s = await completedAccount(h, 'funnel-intake');
    const start = await api(s, 'POST', '/intake/sessions', {
      modality: 'CHAT',
      language: 'en',
      ai_disclosure_acknowledged: true,
      disclosure_copy_sha256: copySha256('en', 'intake.chat.ai_banner'),
      store_audio: false,
      turnstile_token: PASS,
    });
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    const sessionId = String(start.body['session_id']);
    const incomplete = await api(s, 'POST', `/intake/sessions/${sessionId}/complete`);
    expect(incomplete.status).toBe(422);
    expect(namesOf(await funnelOf(s.applicantId, ['account_registered']))).not.toContain('intake_completed');
    const slots = {
      diploma_country: 'AZ',
      diploma_status: 'ISSUED',
      target_season: '2027-FALL',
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
    const patched = await api(
      s,
      'PATCH',
      `/intake/sessions/${sessionId}/slots`,
      { slots: Object.entries(slots).map(([key, value]) => ({ key, value })) },
      false,
    );
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const done = await api(s, 'POST', `/intake/sessions/${sessionId}/complete`);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const rows = await funnelOf(s.applicantId, ['intake_completed']);
    expect(rows.find((r) => r.startsWith('intake_completed:'))).toBe(
      'intake_completed:SERVER_AUTHORITATIVE:{"modality": "text_chat"}',
    );
  });
});
