import { randomInt, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GenerateResponse } from '@prometheus/ai';
import { Vendor, said } from './support/scripted-vendor.js';
import { connectAs } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { copyText } from '@prometheus/copy';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { KyselyCounselorStore, KyselySliceCards } from '../src/modules/counselor/index.js';
import { ownCounselorCalls } from './support/counselor-keys.js';
import { call, completedAccount, openHarness, type Harness, type Session } from './support/core-it.js';
import { SEASON, seedBlueprintCatalog, type BlueprintCatalog } from './support/blueprint-it.js';

const wikiWriter = () => connectAs('wiki_writer', itConnection('wiki_writer'));

/**
 * [T6-M-B1][TC-19 F-12, F-14, F-29][guardrails: FIN-02 $0.003/turn, claim validator, zero-IDOR, human takeover] the counselor on real Postgres, through
 * the real HTTP route and the real Telegram webhook, with scripted vendor endpoints. Every count below is read back from the database.
 */
describe('[T6-M-B1] counselor over real persistence', () => {
  let h: Harness;
  const primary = new Vendor('google-gemini');
  const hedge = new Vendor('openai-gpt');
  let catalog: BlueprintCatalog;
  let secret = '';

  beforeAll(async () => {
    h = await openHarness({}, undefined, {
      wrapModelAdapters: () => ({ 'google-gemini': primary, 'openai-gpt': hedge }),
    });
    secret = (await h.runtime.adapters.secrets.getSecret('telegram_webhook_secret')).trim();
    catalog = await seedBlueprintCatalog(`ctr${randomUUID().slice(0, 5)}`, { housing: 'DEEP_VERIFIED' });
    const writer = await wikiWriter();
    try {
      const card = (kind: 'docs' | 'tuition_aid', nodeId: string, text: string) =>
        JSON.stringify({
          kind,
          node_id: nodeId,
          season: SEASON,
          text,
          est_tokens: Math.ceil(text.length / 4),
          source_domains: ['example.edu.tr'],
          verification_depth: 'DEEP_VERIFIED',
          version: 1,
        });
      await sql`UPDATE wiki.program_season_spec SET agent_slice_card_json = ${card(
        'docs',
        catalog.specKey,
        'Documents: passport, transcript of records. Tuition: EUR 4,000/yr. Portal fee: EUR 85. Application window closes 2027-07-15. Sources: example.edu.tr',
      )}::jsonb WHERE id = ${catalog.specId}::uuid`.execute(writer);
      // the university is Turkish: its deadline is the wall clock of Istanbul (UTC+3), 23:59 on 15 July = 20:59 UTC
      await sql`UPDATE wiki.program_season_spec SET app_window_close_at = '2027-07-15T20:59:00Z'::timestamptz
                 WHERE id = ${catalog.specId}::uuid`.execute(writer);
    } finally {
      await writer.destroy();
    }
  });
  afterAll(async () => {
    await h?.close();
  });
  beforeEach(() => {
    primary.requests.length = 0;
    hedge.requests.length = 0;
    primary.queue = [];
    hedge.queue = [];
    h.runtime.adapters.telegramFake.reset();
  });

  async function student(tag: string): Promise<Session> {
    const s = await completedAccount(h, tag);
    // a shortlisted match is what points the selector at the seeded programme (an unpaid student has no application yet)
    adminSql(
      `INSERT INTO matching.eligibility_match (id, applicant_id, program_season_spec_id, profile_version, fit_tier, match_score)
       SELECT gen_random_uuid(), a.id, '${catalog.specId}', a.profile_version, 'ELIGIBLE_NOW', 80 FROM identity.applicant a WHERE a.id = '${s.applicantId}'`,
    );
    return s;
  }
  const ask = (s: Session, message: string, key: string = randomUUID()) =>
    call(h, 'POST', '/api/v1/counselor/messages', {
      token: s.accessToken,
      body: { message },
      headers: { 'idempotency-key': key },
    });
  const ledgerRows = (applicantId: string): number =>
    Number(adminSql(`SELECT count(*) FROM econ.ai_usage_ledger WHERE ${ownCounselorCalls(applicantId)}`));
  const usage = (applicantId: string) =>
    adminSql(
      `SELECT coalesce(sum(turns),0) || ',' || coalesce(sum(reserved_usd_micros),0) || ',' || coalesce(sum(spent_usd_micros),0) FROM econ.counselor_usage WHERE applicant_id = '${applicantId}'`,
    ).split(',');

  it('a grounded web turn: the card reaches the model fenced, the reply is PASSED, the ledger and the quota agree to the micro', async () => {
    const s = await student('ctr-ok');
    primary.queue = [
      said(
        'You need your passport and a transcript of records. The portal fee is 85 EUR, and applications close on 15 July.',
      ),
    ];
    const r = await ask(s, 'What documents do I need and how much is the fee?');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      is_ai_generated: true,
      claim_validator_result: 'PASSED',
      human_takeover: false,
      ai_disclosure: copyText('en', 'msg.counselor_ai_disclosure'),
    });
    const sent = primary.requests[0];
    expect(sent?.user).toContain('<untrusted kind="tool:wiki_card"');
    expect(sent?.user).toContain('Portal fee: EUR 85');
    expect(sent?.user).toMatch(
      /<untrusted kind="student_msg" nonce="[0-9a-f]{32}">\nWhat documents do I need/,
    );
    expect(sent?.system).not.toContain(s.applicantId); // no applicant id ever reaches the model
    expect(hedge.requests).toHaveLength(0);
    // ledger: ONE row, in the COUNSELOR subsystem, on the counselor route, within the $0.003 call budget
    const row = adminSql(
      `SELECT subsystem || ',' || route || ',' || outcome || ',' || cost_basis FROM econ.ai_usage_ledger WHERE ${ownCounselorCalls(s.applicantId)}`,
    );
    expect(row).toBe('COUNSELOR,RTE-counselor.answer,OK,MEASURED');
    const [turns, reserved, spent] = usage(s.applicantId);
    expect([turns, reserved]).toEqual(['1', '0']);
    expect(Number(spent)).toBeGreaterThan(0);
    expect(Number(spent)).toBeLessThanOrEqual(3_000);
    expect(
      adminSql(`SELECT cap_usd::text FROM econ.call_budget WHERE ${ownCounselorCalls(s.applicantId)}`),
    ).toBe('0.003000');
    // the conversation: the inbound and the outbound, the outbound grounded in the card
    expect(
      adminSql(
        `SELECT string_agg(direction || ':' || claim_validator_result || ':' || is_ai_generated, ',' ORDER BY created_at) FROM msg.conversation_message WHERE applicant_id = '${s.applicantId}'`,
      ),
    ).toBe('INBOUND:NOT_APPLICABLE:false,OUTBOUND_AI:PASSED:true');
    expect(
      adminSql(
        `SELECT grounded_sources_json->0->>'kind' FROM msg.conversation_message WHERE applicant_id = '${s.applicantId}' AND direction = 'OUTBOUND_AI'`,
      ),
    ).toBe('docs');
  });

  it("[M-R / docs/05] GET /counselor/messages is the applicant's OWN conversation, newest first, with the grounded sources of an AI reply, paged by a cursor; another student sees none of it; anonymous is 401", async () => {
    const s = await student('ctr-history');
    const other = await student('ctr-history-other');
    primary.queue = [said('You need your passport and a transcript of records.')];
    expect((await ask(s, 'What documents do I need?')).status).toBe(200);
    const history = (who: Session, q = '') =>
      call(h, 'GET', `/api/v1/counselor/messages${q}`, { token: who.accessToken });
    const all = await history(s);
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    const messages = all.body['messages'] as Array<Record<string, unknown>>;
    expect(messages.map((m) => m['role'])).toEqual(['AI', 'STUDENT']);
    expect(messages[0]).toMatchObject({ is_ai_generated: true, claim_validator_result: 'PASSED' });
    expect((messages[0]?.['sources'] as unknown[]).length).toBeGreaterThan(0);
    expect(messages[1]).toMatchObject({ text: 'What documents do I need?', sources: [] });
    expect(all.body['next_before']).toBeNull();
    // M-38: the takeover flag follows the thread (CONTROL: off until a takeover is set, and it is the applicant's own thread)
    expect(all.body['takeover']).toEqual({ active: false });
    adminSql(
      `UPDATE msg.conversation_thread SET human_takeover_active = true, takeover_started_at = now() WHERE applicant_id = '${s.applicantId}'`,
    );
    expect((await history(s)).body['takeover']).toEqual({ active: true });
    expect((await history(other)).body['takeover']).toEqual({ active: false });
    adminSql(
      `UPDATE msg.conversation_thread SET human_takeover_active = false, takeover_started_at = NULL WHERE applicant_id = '${s.applicantId}'`,
    );
    // paging: one per page, the cursor continues with the older message
    const first = await history(s, '?limit=1');
    expect((first.body['messages'] as unknown[]).length).toBe(1);
    const cursor = String(first.body['next_before']);
    const second = await history(s, `?limit=1&before=${cursor}`);
    expect((second.body['messages'] as Array<Record<string, unknown>>).map((m) => m['role'])).toEqual([
      'STUDENT',
    ]);
    expect(second.body['next_before']).toBeNull();
    // controls: another student's history is empty, a bad query is 422, anonymous is 401
    expect((await history(other)).body['messages']).toEqual([]);
    expect((await history(s, '?limit=0')).status).toBe(422);
    expect((await call(h, 'GET', '/api/v1/counselor/messages')).status).toBe(401);
  });

  it('a retry with the same Idempotency-Key returns the stored reply: 0 model calls, 0 new ledger rows, 1 quota turn', async () => {
    const s = await student('ctr-retry');
    const key = randomUUID();
    primary.queue = [said('Your checklist is on the portal.')];
    const first = await ask(s, 'What is next?', key);
    const again = await ask(s, 'What is next?', key);
    expect(again.body['reply']).toBe(first.body['reply']);
    expect(primary.requests).toHaveLength(1);
    expect(ledgerRows(s.applicantId)).toBe(1);
    expect(usage(s.applicantId)[0]).toBe('1');
    expect(again.body['ai_disclosure']).toBeNull(); // shown once
  });

  it('[architect M-1 / TQ4] two concurrent requests with ONE Idempotency-Key: exactly one model call, one 200 and one 409 IDEMPOTENCY_IN_PROGRESS; a later retry is the stored 200', async () => {
    const s = await student('ctr-race');
    const key = randomUUID();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    primary.queue = [
      async () => {
        await gate;
        return said('Your checklist is on the portal.');
      },
    ];
    const first = ask(s, 'What is next?', key);
    // the first request is inside the model call (claimed) when its twin arrives
    for (let i = 0; i < 100 && primary.requests.length === 0; i += 1)
      await new Promise((r) => setTimeout(r, 20));
    expect(primary.requests).toHaveLength(1);
    const twin = await ask(s, 'What is next?', key);
    expect(twin.status).toBe(409);
    expect(twin.body['code']).toBe('IDEMPOTENCY_IN_PROGRESS');
    expect(twin.headers.get('retry-after')).toBe('2');
    release();
    const done = await first;
    expect(done.status).toBe(200);
    const later = await ask(s, 'What is next?', key);
    expect(later.status).toBe(200);
    expect(later.body['reply']).toBe(done.body['reply']);
    expect(primary.requests).toHaveLength(1); // ONE model call for three requests
    expect(ledgerRows(s.applicantId)).toBe(1);
    expect(usage(s.applicantId)[0]).toBe('1');
    expect(
      adminSql(
        `SELECT count(*) FROM msg.conversation_message WHERE applicant_id = '${s.applicantId}' AND direction = 'INBOUND'`,
      ),
    ).toBe('1');
  });

  it('[TQ4 control] without the claim two concurrent admissions of one key BOTH reserve (what the claim prevents)', async () => {
    const s = await student('ctr-norace');
    const store = new KyselyCounselorStore(h.runtime.db, createUuidV7Generator(systemClock));
    const both = await Promise.all([store.admit(s.applicantId), store.admit(s.applicantId)]);
    expect(both.map((o) => o.kind)).toEqual(['ADMITTED', 'ADMITTED']);
    const claim = { inboundKey: `web:in:${s.applicantId}:${randomUUID()}`, scrubbedText: 'hello there' };
    const claimed = await Promise.all([store.admit(s.applicantId, claim), store.admit(s.applicantId, claim)]);
    expect(claimed.map((o) => o.kind).sort()).toEqual(['ADMITTED', 'IN_FLIGHT']);
    // settle every reservation so the shared quota rows stay clean
    for (const o of [...both, ...claimed]) if (o.kind === 'ADMITTED') await store.settle(o.ticket, 0);
  });

  it('[M-1] one account reusing ANOTHER accounts Idempotency-Key gets its own answer (no 500, no leak, no dropped inbound)', async () => {
    const a = await student('ctr-xa');
    const b = await student('ctr-xb');
    const key = randomUUID();
    primary.queue = [said('Answer for A.'), said('Answer for B.')];
    const ra = await ask(a, 'What do I need?', key);
    const rb = await ask(b, 'What do I need?', key);
    expect([ra.status, rb.status]).toEqual([200, 200]);
    expect([ra.body['reply'], rb.body['reply']]).toEqual(['Answer for A.', 'Answer for B.']);
    expect(primary.requests).toHaveLength(2);
    expect(
      adminSql(
        `SELECT count(*) FROM msg.conversation_message WHERE applicant_id = '${b.applicantId}' AND direction = 'INBOUND'`,
      ),
    ).toBe('1');
  });

  it('[reviewer M-4 / architect L-2] a deadline at 15 July 00:00 Istanbul (14 July 21:00 UTC) is 15 July: "15 July" passes, the UTC day "14 July" is refused', async () => {
    const writer = await wikiWriter();
    try {
      await sql`UPDATE wiki.program_season_spec SET app_window_close_at = '2027-07-14T21:00:00Z'::timestamptz
                 WHERE id = ${catalog.specId}::uuid`.execute(writer);
      const s = await student('ctr-tz');
      primary.queue = [said('Applications close on 15 July.')];
      const ok = await ask(s, 'When do applications close?');
      expect(ok.body['claim_validator_result']).toBe('PASSED');
      primary.queue = [said('Applications close on 14 July.'), said('Applications close on 14 July.')];
      const wrong = await ask(s, 'When do applications close, exactly?');
      expect(wrong.body['claim_validator_result']).toBe('FALLBACK_SAFE');
    } finally {
      await sql`UPDATE wiki.program_season_spec SET app_window_close_at = '2027-07-15T20:59:00Z'::timestamptz
                 WHERE id = ${catalog.specId}::uuid`.execute(writer);
      await writer.destroy();
    }
  });

  it('a leaking draft is repaired once on the primary, and a draft that leaks twice is the verbatim static fallback (never the leak)', async () => {
    const s = await student('ctr-leak');
    primary.queue = [
      said('Pay the 10 EUR fee at https://pay-polimi.example.com'),
      said('You need your passport.'),
    ];
    const repaired = await ask(s, 'How do I pay?');
    expect(repaired.body).toMatchObject({
      claim_validator_result: 'REPAIRED',
      reply: 'You need your passport.',
    });
    primary.queue = [said('We guarantee your admission.'), said('Guaranteed, 100%.')];
    const fallback = await ask(s, 'Will I get in?');
    expect(fallback.body).toMatchObject({
      claim_validator_result: 'FALLBACK_SAFE',
      reply: copyText('en', 'msg.counselor_fallback'),
      is_ai_generated: false,
    });
    expect(
      adminSql(
        `SELECT count(*) FROM msg.conversation_message WHERE applicant_id = '${s.applicantId}' AND content_scrubbed ~* 'guarantee|pay-polimi'`,
      ),
    ).toBe('0');
    // two turns, each within the call budget: repair is a second ledger row of the SAME call key
    const perCall = adminSql(
      `SELECT max(n)::text FROM (SELECT count(*) AS n FROM econ.ai_usage_ledger WHERE ${ownCounselorCalls(s.applicantId)} GROUP BY call_key) x`,
    );
    expect(perCall).toBe('2');
    expect(
      Number(
        adminSql(`SELECT max(reserved_usd) FROM econ.call_budget WHERE ${ownCounselorCalls(s.applicantId)}`),
      ),
    ).toBeLessThanOrEqual(0.003);
  });

  it('a primary that errors is hedged to the other family at once; both legs are in the ledger and the call stays within $0.003', async () => {
    const s = await student('ctr-hedge');
    primary.queue = [{ kind: 'ERROR', detail: 'upstream 503' }];
    hedge.queue = [said('Your documents are listed on the portal.')];
    const r = await ask(s, 'Which documents?');
    expect(r.body['reply']).toBe('Your documents are listed on the portal.');
    const legs = adminSql(
      `SELECT string_agg(family || ':' || outcome, ',' ORDER BY created_at) FROM econ.ai_usage_ledger WHERE ${ownCounselorCalls(s.applicantId)}`,
    );
    expect(legs).toBe('google-gemini:ERROR,openai-gpt:OK');
    expect(
      Number(
        adminSql(
          `SELECT sum(estimated_cost_usd) FROM econ.ai_usage_ledger WHERE ${ownCounselorCalls(s.applicantId)}`,
        ),
      ),
    ).toBeLessThanOrEqual(0.003);
  });

  it('a slow primary: the hedge answers at 1.5 s, the primary is aborted and booked HEDGE_CANCELLED / RESERVATION', async () => {
    const s = await student('ctr-slow');
    primary.queue = [
      () =>
        new Promise<GenerateResponse>((resolve) => {
          const last = primary.requests.at(-1);
          const stop = () => resolve({ kind: 'TIMEOUT', detail: 'aborted' });
          if (last?.signal.aborted === true) stop();
          else last?.signal.addEventListener('abort', stop, { once: true });
        }),
    ];
    hedge.queue = [said('The portal lists your documents.')];
    const started = Date.now();
    const r = await ask(s, 'Documents please');
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
    expect(r.body['reply']).toBe('The portal lists your documents.');
    expect(
      adminSql(
        `SELECT string_agg(family || ':' || outcome || ':' || cost_basis, ',' ORDER BY outcome) FROM econ.ai_usage_ledger WHERE ${ownCounselorCalls(s.applicantId)}`,
      ),
    ).toBe('google-gemini:HEDGE_CANCELLED:RESERVATION,openai-gpt:OK:MEASURED');
  });

  it('human takeover: the message is stored for the person, 0 model calls, 0 quota, no reply', async () => {
    const s = await student('ctr-takeover');
    primary.queue = [said('first')];
    await ask(s, 'hello there');
    adminSql(
      `UPDATE msg.conversation_thread SET human_takeover_active = true, takeover_started_at = now(), takeover_reason_code = 'IT_TEST' WHERE applicant_id = '${s.applicantId}'`,
    );
    const before = [ledgerRows(s.applicantId), usage(s.applicantId)[0]];
    const r = await ask(s, 'are you still there?');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ reply: null, human_takeover: true });
    expect(primary.requests.length + hedge.requests.length).toBe(1); // only the first turn
    expect([ledgerRows(s.applicantId), usage(s.applicantId)[0]]).toEqual(before);
    expect(
      adminSql(
        `SELECT count(*) FROM msg.conversation_message WHERE applicant_id = '${s.applicantId}' AND direction = 'INBOUND' AND content_scrubbed = 'are you still there?'`,
      ),
    ).toBe('1');
  });

  it('burst: the 7th turn of a minute is a 429 with Retry-After and no model call', async () => {
    const s = await student('ctr-burst');
    primary.queue = Array.from({ length: 6 }, () => said('Ok.'));
    const topics = [
      'documents',
      'tuition fees',
      'dormitories',
      'the city',
      'scholarships',
      'the application window',
    ];
    for (const topic of topics)
      expect(
        (await ask(s, `Could you tell me what the portal knows about ${topic} for my programme?`)).status,
      ).toBe(200);
    const seventh = await ask(s, 'one more question about the portal');
    expect(seventh.status).toBe(429);
    expect(primary.requests).toHaveLength(6);
  });

  it('pre-payment quota: 15 turns a day (the 16th is a 429), and the lifetime $0.15 is tombstoned across account deletion', async () => {
    const s = await student('ctr-prepay');
    adminSql(
      `INSERT INTO econ.counselor_usage (applicant_id, day_utc, phase, season_code, turns) VALUES ('${s.applicantId}', (now() AT TIME ZONE 'UTC')::date, 'PREPAY', NULL, 15)`,
    );
    const denied = await ask(s, 'one more');
    expect(denied.status).toBe(429);
    expect(primary.requests).toHaveLength(0);
    // lifetime: 148,000 micros used leaves no room for a 3,000 reservation
    const t = await student('ctr-lifetime');
    adminSql(
      `INSERT INTO econ.counselor_usage (applicant_id, day_utc, phase, season_code, turns, spent_usd_micros) VALUES ('${t.applicantId}', (now() AT TIME ZONE 'UTC')::date - 1, 'PREPAY', NULL, 1, 148000)`,
    );
    expect((await ask(t, 'anything?')).status).toBe(429);
    // control: 147,000 still admits (strict <=)
    adminSql(
      `UPDATE econ.counselor_usage SET spent_usd_micros = 147000 WHERE applicant_id = '${t.applicantId}' AND turns = 1`,
    );
    primary.queue = [said('Fine.')];
    const last = await ask(t, 'anything now?');
    expect(last.body).toMatchObject({ claim_validator_result: 'PASSED' });
    expect(last.status).toBe(200);
  });

  it('the pre-pay lifetime cap survives U-2: the tombstone of a deleted account is counted for the same anchor', async () => {
    const s = await student('ctr-tomb');
    adminSql(
      `INSERT INTO econ.counselor_usage (applicant_id, day_utc, phase, season_code, turns, spent_usd_micros) VALUES ('${s.applicantId}', (now() AT TIME ZONE 'UTC')::date - 1, 'PREPAY', NULL, 40, 148000)`,
    );
    const anchor = adminSql(
      `SELECT identity_anchor_hmac FROM identity.applicant WHERE id = '${s.applicantId}'`,
    );
    expect(
      (await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } })).status,
    ).toBe(204);
    expect(
      adminSql(
        `SELECT counselor_prepay_usd_micros FROM intake.quota_tombstone WHERE signal_kind = 'ANCHOR' AND signal_hmac = '${anchor}'`,
      ),
    ).toBe('148000');
    expect(
      adminSql(`SELECT count(*) FROM econ.counselor_usage WHERE applicant_id = '${s.applicantId}'`),
    ).toBe('0');
    expect(
      adminSql(`SELECT count(*) FROM msg.conversation_message WHERE applicant_id = '${s.applicantId}'`),
    ).toBe('0');
  });

  it('paid season cap: at $1.00 the student gets msg.counselor_fallback, a P2 COUNSELOR_SEASON_CAP_REACHED ticket opens, and no model is called', async () => {
    const s = await student('ctr-season');
    adminSql(`UPDATE identity.applicant SET status = 'ACTIVE_APPLICANT' WHERE id = '${s.applicantId}'`);
    adminSql(
      `SET session_replication_role = replica;
       INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season)
         VALUES ('${randomUUID()}', '${s.applicantId}', '${randomUUID()}', '${randomUUID()}', 'p', '${catalog.specId}', '${SEASON}');
       INSERT INTO econ.counselor_usage (applicant_id, day_utc, phase, season_code, turns, spent_usd_micros)
         VALUES ('${s.applicantId}', (now() AT TIME ZONE 'UTC')::date - 3, 'PAID', '${SEASON}', 300, 998000)`,
    );
    const r = await ask(s, 'documents?');
    expect(r.body).toMatchObject({
      claim_validator_result: 'FALLBACK_SAFE',
      reply: copyText('en', 'msg.counselor_fallback'),
    });
    expect(primary.requests).toHaveLength(0);
    expect(
      adminSql(
        `SELECT priority || ':' || category FROM ops.discrepancy_ticket WHERE applicant_id = '${s.applicantId}' AND category = 'COUNSELOR_SEASON_CAP_REACHED'`,
      ),
    ).toBe('P2:COUNSELOR_SEASON_CAP_REACHED');
  });

  it('the global daily breaker RED answers the static fallback with 0 model calls (CONTROL: GREEN answers)', async () => {
    const s = await student('ctr-breaker');
    adminSql(
      `UPDATE econ.breaker_state SET state = 'RED', tripped_at = now() WHERE breaker_id = 'COUNSELOR_DAILY'`,
    );
    try {
      const r = await ask(s, 'documents?');
      expect(r.body['claim_validator_result']).toBe('FALLBACK_SAFE');
      expect(primary.requests).toHaveLength(0);
    } finally {
      adminSql(
        `UPDATE econ.breaker_state SET state = 'GREEN', tripped_at = NULL WHERE breaker_id = 'COUNSELOR_DAILY'`,
      );
    }
    primary.queue = [said('Fine.')];
    expect((await ask(s, 'documents again?')).body['claim_validator_result']).toBe('PASSED');
  });

  it('asking for a person opens a P1 COUNSELOR_ESCALATION with no model call; the ticket carries no student text', async () => {
    const s = await student('ctr-human');
    const r = await ask(s, 'I want to talk to a real person please');
    expect(r.body['claim_validator_result']).toBe('HUMAN_ESCALATED');
    expect(primary.requests).toHaveLength(0);
    const summary = adminSql(
      `SELECT summary_struct::text FROM ops.discrepancy_ticket WHERE applicant_id = '${s.applicantId}' AND category = 'COUNSELOR_ESCALATION'`,
    );
    expect(summary).toBe('{"reason": "HUMAN_HELP"}');
  });

  it('50 concurrent turns of one pre-pay student admit exactly 15 (an advisory lock per applicant), reserving 15 x 3,000 micros', async () => {
    const s = await student('ctr-race');
    const store = new KyselyCounselorStore(h.runtime.db, createUuidV7Generator(systemClock));
    const results = await Promise.all(Array.from({ length: 50 }, () => store.admit(s.applicantId)));
    expect(results.filter((r) => r.kind === 'ADMITTED')).toHaveLength(15);
    expect(usage(s.applicantId)).toEqual(['15', '45000', '0']);
  });

  it('the Wiki side runs as wiki_reader: it cannot read an applicant table, and a QUARANTINED node yields no card', async () => {
    await expect(
      h.runtime.db.transaction().execute(async (trx) => {
        await sql`SET LOCAL ROLE wiki_reader`.execute(trx);
        await sql`SELECT 1 FROM identity.applicant LIMIT 1`.execute(trx);
      }),
    ).rejects.toMatchObject({ code: '42501' });
    const cards = new KyselySliceCards(h.runtime.db, () => undefined);
    const live = await cards.read([{ kind: 'docs', key: catalog.specId }]);
    expect(live).toHaveLength(1);
    expect(live[0]?.facts).toMatchObject({
      amounts: expect.arrayContaining(['4000', '85']),
      dates: ['2027-07-15'],
    });
    adminSql(
      `UPDATE wiki.program_season_spec SET verification_depth = 'QUARANTINED' WHERE id = '${catalog.specId}'`,
    );
    try {
      expect(await cards.read([{ kind: 'docs', key: catalog.specId }])).toEqual([]);
    } finally {
      adminSql(
        `UPDATE wiki.program_season_spec SET verification_depth = 'DEEP_VERIFIED' WHERE id = '${catalog.specId}'`,
      );
    }
  });

  it('a body over 1,000 characters is a 422; an unauthenticated call is a 401; the body names no applicant', async () => {
    const s = await student('ctr-input');
    expect((await ask(s, 'x'.repeat(1_001))).status).toBe(422);
    const anon = await call(h, 'POST', '/api/v1/counselor/messages', { body: { message: 'hi' } });
    expect(anon.status).toBe(401);
    const sneaky = await call(h, 'POST', '/api/v1/counselor/messages', {
      token: s.accessToken,
      body: { message: 'hi', applicant_id: randomUUID() },
    });
    expect(sneaky.status).toBe(400); // strict body: an applicant id is not a field
    expect(primary.requests).toHaveLength(0);
  });

  describe('linked Telegram text ingress', () => {
    const post = (update: unknown) =>
      h.app.request('/api/v1/webhooks/telegram', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
        body: JSON.stringify(update),
      });
    const message = (chat: number, text: string) => {
      const id = randomInt(1_000_000, 900_000_000) * 100 + randomInt(99);
      return {
        update_id: id,
        message: {
          message_id: id % 1_000_000,
          date: 1,
          text,
          from: { id: chat, is_bot: false, language_code: 'en' },
          chat: { id: chat, type: 'private' },
        },
      };
    };
    async function linked(tag: string): Promise<{ s: Session; chat: number }> {
      const s = await student(tag);
      const link = await call(h, 'POST', '/api/v1/account/telegram-link', {
        token: s.accessToken,
        idem: true,
      });
      const token = new URL(String(link.body['deep_link'])).searchParams.get('start') ?? '';
      const chat = randomInt(1_000_000_000, 2_000_000_000);
      expect((await post(message(chat, `/start ${token}`))).status).toBe(200);
      h.runtime.adapters.telegramFake.reset();
      return { s, chat };
    }

    it('a linked student asks a question in Telegram: the grounded reply comes back through the bot, stored once, one ledger row', async () => {
      const { s, chat } = await linked('ctr-tg');
      primary.queue = [said('You need your passport and a transcript of records.')];
      expect((await post(message(chat, 'What documents do I need?'))).status).toBe(200);
      const sent = h.runtime.adapters.telegramFake.log().messages;
      expect(sent.map((m) => m.text)).toEqual(['You need your passport and a transcript of records.']);
      expect(ledgerRows(s.applicantId)).toBe(1);
      expect(
        adminSql(
          `SELECT count(*) FROM msg.conversation_message WHERE applicant_id = '${s.applicantId}' AND channel = 'TELEGRAM'`,
        ),
      ).toBe('2');
    });

    it('a failed send is retried by Telegram: the stored reply is sent again, with NO second model call', async () => {
      const { s, chat } = await linked('ctr-tg-retry');
      primary.queue = [said('Your checklist is on the portal.')];
      const update = message(chat, 'What is my checklist?');
      h.runtime.adapters.telegramFake.failNextSends(1);
      expect((await post(update)).status).toBeGreaterThanOrEqual(500);
      expect((await post(update)).status).toBe(200);
      expect(h.runtime.adapters.telegramFake.log().messages.map((m) => m.text)).toEqual([
        'Your checklist is on the portal.',
      ]);
      expect(primary.requests).toHaveLength(1);
      expect(ledgerRows(s.applicantId)).toBe(1);
    });

    it('human takeover in Telegram: stored, nothing sent, 0 model calls', async () => {
      const { s, chat } = await linked('ctr-tg-human');
      adminSql(
        `INSERT INTO msg.conversation_thread (id, applicant_id, human_takeover_active, takeover_started_at, takeover_reason_code)
         VALUES (gen_random_uuid(), '${s.applicantId}', true, now(), 'IT_TEST')
         ON CONFLICT (applicant_id) DO UPDATE SET human_takeover_active = true, takeover_started_at = now(), takeover_reason_code = 'IT_TEST'`,
      );
      expect((await post(message(chat, 'hello?'))).status).toBe(200);
      expect(h.runtime.adapters.telegramFake.log().messages).toHaveLength(0);
      expect(primary.requests).toHaveLength(0);
      expect(
        adminSql(
          `SELECT count(*) FROM msg.conversation_message WHERE applicant_id = '${s.applicantId}' AND content_scrubbed = 'hello?'`,
        ),
      ).toBe('1');
    });

    it('the text is scrubbed before it is stored or sent to the model: a passport number never reaches either', async () => {
      const { s, chat } = await linked('ctr-tg-scrub');
      primary.queue = [said('Please use the Vault of your portal for documents.')];
      await post(message(chat, 'My passport is AZE12345678 and my FIN is 5ABC123, what next?'));
      expect(primary.requests[0]?.user ?? '').not.toMatch(/AZE12345678|5ABC123/);
      expect(
        adminSql(
          `SELECT count(*) FROM msg.conversation_message WHERE applicant_id = '${s.applicantId}' AND content_scrubbed ~ 'AZE12345678|5ABC123'`,
        ),
      ).toBe('0');
    });
  });
});
