import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { copySha256 } from '@prometheus/copy';
import { signPostCall } from '@prometheus/infra-adapters/elevenlabs';
import { conversationIdFor } from '@prometheus/infra-adapters/local';
import { CHAT_LIMITS, voiceCallKey } from '../src/modules/intake/index.js';
import {
  PASS,
  call,
  completedAccount,
  openHarness,
  voiceSessionBody,
  type Harness,
  type Session,
} from './support/core-it.js';

/**
 * [T3-G5][V1][HIGH-5][HIGH-3][MEDIUM-2] Voice accounting no longer rests on anything the client controls:
 *  - the call is reserved inside the SERIALIZABLE acquisition; a post-call without any client-supplied reference is
 *    still attributed (vendor-reported correlation) and charged; a post-call that never arrives is charged as a
 *    full call and swept through the vendor (found, metered, deleted); re-acquiring after expiry is denied;
 *  - WF-11 meters first and retries vendor deletion with durable backoff (5 failures, then success); a deletion
 *    that never succeeds alerts and is re-driven by the sweeper;
 *  - chat: server-side turn cap, per-day session cap and per-applicant daily USD budget; CB-01 enforced at start.
 */
const secret = (name: string): string =>
  readFileSync(join(process.env['SECRETS_DIR'] ?? '', name), 'utf8').trimEnd();

describe('[T3-G5][V1] voice accounting, sweeper, durable vendor deletion, chat ceilings, CB-01', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness({
      VOICE_RECONCILE_GRACE_SECONDS: '0',
      VOICE_REDRIVE_AFTER_SECONDS: '0',
      VOICE_VENDOR_RETRY_BASE_MS: '20',
      VOICE_VENDOR_RETRY_MAX_MS: '40',
      VOICE_VENDOR_RETRY_TOTAL_MS: '300',
      VOICE_WEBHOOK_AWAIT_MS: '15000',
      VOICE_COLD_TRAFFIC_MODE: 'CHAT_REDIRECT_COLD',
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  const releaseAll = () =>
    h.runtime.db
      .updateTable('intake.voice_slot')
      .set({ released_at: sql`now()`, release_reason: 'OPS' })
      .where('released_at', 'is', null)
      .execute();

  const expire = (sessionId: string) =>
    h.runtime.db
      .updateTable('intake.voice_slot')
      .set({ expires_at: sql`now() - interval '1 second'` })
      .where('id', '=', sessionId)
      .execute();

  const startVoice = async (s: Session) => {
    await releaseAll();
    const r = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: voiceSessionBody(),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return { sessionId: String(r.body['session_id']), token: String(r.body['conversation_token']) };
  };

  const quota = (s: Session) =>
    h.runtime.db
      .selectFrom('intake.voice_quota')
      .select(['calls_used', 'seconds_used', 'retry_used'])
      .where('applicant_id', '=', s.applicantId)
      .executeTakeFirstOrThrow();

  const ledger = async (sessionId: string) =>
    (
      await sql<{ n: string; total: string }>`
        SELECT count(*) AS n, coalesce(sum(estimated_cost_usd), 0) AS total FROM econ.ai_usage_ledger
         WHERE call_key = ${voiceCallKey(sessionId)}`.execute(h.runtime.db)
    ).rows[0];

  const vendorDeletedAt = async (sessionId: string) => {
    for (let i = 0; i < 100; i += 1) {
      const row = await h.runtime.db
        .selectFrom('intake.intake_session')
        .select('vendor_deleted_at')
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow();
      if (row.vendor_deleted_at !== null) return row.vendor_deleted_at;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  };

  /** A post-call exactly as the vendor sends it: NO client-supplied reference of any kind. */
  const postCall = (conversationId: string, durationSeconds: number) => {
    const raw = JSON.stringify({
      type: 'post_call_transcription',
      event_timestamp: Math.floor(Date.now() / 1000),
      data: {
        conversation_id: conversationId,
        status: 'done',
        metadata: { call_duration_secs: durationSeconds },
      },
    });
    return call(h, 'POST', '/api/v1/webhooks/elevenlabs/post-call', {
      rawBody: raw,
      headers: {
        'content-type': 'application/json',
        'elevenlabs-signature': signPostCall(
          secret('voice_webhook_hmac_secret'),
          raw,
          Math.floor(Date.now() / 1000),
        ),
      },
    });
  };

  const voiceAgain = (s: Session) =>
    call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: voiceSessionBody(),
    });

  it('the call is reserved at acquisition (calls + worst-case seconds + USD), before any vendor contact', async () => {
    const s = await completedAccount(h, 'reserve');
    const { sessionId } = await startVoice(s);
    expect(await quota(s)).toEqual({ calls_used: 1, seconds_used: 480, retry_used: false });
    const budget = await h.runtime.db
      .selectFrom('econ.call_budget')
      .select(['cap_usd', 'reserved_usd'])
      .where('call_key', '=', voiceCallKey(sessionId))
      .executeTakeFirstOrThrow();
    expect(Number(budget.cap_usd)).toBe(0.79);
    expect(Number(budget.reserved_usd)).toBeCloseTo((480 / 60) * 0.08, 6);
    // immediate re-acquire after expiry is denied: the reservation stands
    await expire(sessionId);
    const again = await voiceAgain(s);
    expect(again.status).toBe(429);
    expect(again.body['code']).toBe('VOICE_QUOTA_EXHAUSTED');
  });

  it('a post-call with no session_ref is attributed server-side and charged; no free call follows', async () => {
    const s = await completedAccount(h, 'noref');
    const { sessionId, token } = await startVoice(s);
    const conversationId = h.runtime.adapters.voiceFake.connect(token, 30);
    const r = await postCall(conversationId, 30);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'ACCEPTED', applied: true, vendorDeleted: true });
    expect(await quota(s)).toEqual({ calls_used: 1, seconds_used: 30, retry_used: false });
    expect(Number((await ledger(sessionId))?.total)).toBeCloseTo((30 / 60) * 0.08, 6);
    // short drop (< 45 s): exactly one retry, capped at 480 - 30, then nothing
    const retry = await startVoice(s);
    expect(await quota(s)).toEqual({ calls_used: 2, seconds_used: 480, retry_used: true });
    h.runtime.adapters.voiceFake.connect(retry.token, 200);
    expect((await postCall(conversationIdFor(retry.token), 200)).status).toBe(200);
    expect(await quota(s)).toEqual({ calls_used: 2, seconds_used: 230, retry_used: true });
    await releaseAll();
    expect((await voiceAgain(s)).status).toBe(429);
    // a conversation the vendor cannot attribute binds and charges nothing
    expect((await postCall('conv_not_from_this_vendor', 400)).body).toMatchObject({ status: 'UNATTRIBUTED' });
  });

  it('a post-call that never arrives: charged as a full call, swept via the vendor (found, metered, deleted)', async () => {
    const s = await completedAccount(h, 'swept');
    const { sessionId, token } = await startVoice(s);
    const conversationId = h.runtime.adapters.voiceFake.connect(token, 200);
    await expire(sessionId);
    const report = await h.runtime.reconciler.runOnce();
    expect(report.reconciled).toBeGreaterThanOrEqual(1);
    expect(await vendorDeletedAt(sessionId)).not.toBeNull();
    const slot = await h.runtime.db
      .selectFrom('intake.voice_slot')
      .select(['release_reason', 'reconciled_at', 'conversation_id'])
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow();
    expect(slot.release_reason).toBe('EXPIRED');
    expect(slot.reconciled_at).not.toBeNull();
    expect(slot.conversation_id).toBe(conversationId);
    // full call: the 480 s reservation stays although the vendor reports 200 s; cost metered on the real 200 s
    expect(await quota(s)).toEqual({ calls_used: 1, seconds_used: 480, retry_used: false });
    expect(Number((await ledger(sessionId))?.total)).toBeCloseTo((200 / 60) * 0.08, 6);
    expect(h.runtime.adapters.voiceFake.deletes).toContain(conversationId);
    expect((await voiceAgain(s)).status).toBe(429);
  });

  it('an expired slot without any vendor conversation is closed by the sweeper and stays charged', async () => {
    const s = await completedAccount(h, 'noconv');
    const { sessionId } = await startVoice(s);
    await expire(sessionId);
    await h.runtime.reconciler.runOnce();
    const row = await h.runtime.db
      .selectFrom('intake.intake_session as x')
      .innerJoin('intake.voice_slot as v', 'v.id', 'x.id')
      .select(['x.ended_reason', 'v.reconciled_at'])
      .where('x.id', '=', sessionId)
      .executeTakeFirstOrThrow();
    expect(row.ended_reason).toBe('NO_VENDOR_CONVERSATION');
    expect(row.reconciled_at).not.toBeNull();
    expect(await quota(s)).toMatchObject({ calls_used: 1, seconds_used: 480 });
  });

  it('[HIGH-5] the vendor fails 5 times: metering already happened, deletion succeeds on a durable retry', async () => {
    const s = await completedAccount(h, 'flaky');
    const { sessionId, token } = await startVoice(s);
    const conversationId = h.runtime.adapters.voiceFake.connect(token, 120);
    const before = h.runtime.adapters.voiceFake.deletes.length;
    h.runtime.adapters.voiceFake.failNextDeletes(5);
    const r = await postCall(conversationId, 120);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ applied: true, vendorDeleted: true });
    expect(h.runtime.adapters.voiceFake.deletes.length - before).toBe(6);
    expect(Number((await ledger(sessionId))?.n)).toBeGreaterThanOrEqual(1);
  });

  it('[HIGH-5] a deletion that never succeeds alerts (cost still metered) and the sweeper re-drives it', async () => {
    const s = await completedAccount(h, 'dead');
    const { sessionId, token } = await startVoice(s);
    const conversationId = h.runtime.adapters.voiceFake.connect(token, 90);
    h.runtime.adapters.voiceFake.failNextDeletes(1_000);
    const r = await postCall(conversationId, 90);
    expect(r.body).toMatchObject({ applied: true, vendorDeleted: false });
    expect(Number((await ledger(sessionId))?.total)).toBeCloseTo((90 / 60) * 0.08, 6);
    h.runtime.adapters.voiceFake.failNextDeletes(0);
    const report = await h.runtime.reconciler.runOnce();
    expect(report.redriven).toBeGreaterThanOrEqual(1);
    expect(await vendorDeletedAt(sessionId)).not.toBeNull();
  });

  const startChat = (s: Session) =>
    call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: {
        modality: 'CHAT',
        language: 'en',
        ai_disclosure_acknowledged: true,
        disclosure_copy_sha256: copySha256('en', 'intake.chat.ai_banner'),
        store_audio: false,
        turnstile_token: PASS,
      },
    });

  const chatLedger = async (sessionId: string) =>
    Number(
      (
        await sql<{
          n: string;
        }>`SELECT count(*) AS n FROM econ.ai_usage_ledger WHERE call_key LIKE ${`chat:${sessionId}:%`}`.execute(
          h.runtime.db,
        )
      ).rows[0]?.n,
    );

  it('[HIGH-3] the turn index is server-side: past 40 turns any Idempotency-Key gets 429 and spends nothing', async () => {
    const s = await completedAccount(h, 'turns');
    const sessionId = String((await startChat(s)).body['session_id']);
    for (let i = 0; i < CHAT_LIMITS.maxTurnsPerSession; i += 1) {
      expect(await h.runtime.intakeStore.nextChatTurn(sessionId, CHAT_LIMITS.maxTurnsPerSession)).toBe(i + 1);
    }
    const before = await chatLedger(sessionId);
    for (let i = 0; i < 3; i += 1) {
      const r = await call(h, 'POST', `/api/v1/intake/sessions/${sessionId}/messages`, {
        token: s.accessToken,
        idem: true,
        body: { text: `turn ${i}` },
      });
      expect(r.status).toBe(429);
      expect(r.body['detail']).toBe('CHAT_TURN_CAP');
    }
    expect(await chatLedger(sessionId)).toBe(before);
  });

  it('[HIGH-3] the per-applicant daily USD budget and the 3-sessions-per-day cap hold (opaque keys)', async () => {
    const s = await completedAccount(h, 'budget');
    const sessionId = String((await startChat(s)).body['session_id']);
    // a first turn (replay miss: no spend) creates this applicant's opaque daily budget row
    await call(h, 'POST', `/api/v1/intake/sessions/${sessionId}/messages`, {
      token: s.accessToken,
      idem: true,
      body: { text: 'hello' },
    });
    const day = new Date().toISOString().slice(0, 10);
    const row = await h.runtime.db
      .selectFrom('econ.call_budget')
      .select(['call_key', 'cap_usd'])
      .where('call_key', 'like', `chat:%:${day}`)
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow();
    expect(row.call_key).not.toContain(s.applicantId);
    expect(Number(row.cap_usd)).toBe(0.25);
    await h.runtime.db
      .updateTable('econ.call_budget')
      .set({ reserved_usd: '0.240000' })
      .where('call_key', '=', row.call_key)
      .execute();
    const over = await call(h, 'POST', `/api/v1/intake/sessions/${sessionId}/messages`, {
      token: s.accessToken,
      idem: true,
      body: { text: 'again' },
    });
    expect(over.status).toBe(429);
    expect(over.body['detail']).toBe('CHAT_DAILY_BUDGET');
    expect((await startChat(s)).status).toBe(201);
    expect((await startChat(s)).status).toBe(201);
    const fourth = await startChat(s);
    expect(fourth.status).toBe(429);
    expect(fourth.body['detail']).toBe('CHAT_DAILY_SESSION_CAP');
  });

  it('[MEDIUM-2] CB-01: cold paid traffic cannot start a voice session directly (chat still works)', async () => {
    const s = await completedAccount(h, 'cold');
    await h.runtime.db
      .updateTable('identity.applicant')
      .set({ attribution_json: JSON.stringify({ utm_class: 'COLD' }) })
      .where('id', '=', s.applicantId)
      .execute();
    await releaseAll();
    const voice = await voiceAgain(s);
    expect(voice.status).toBe(409);
    expect(voice.body['detail']).toBe('CHAT_REDIRECT:COLD_TRAFFIC_CHAT_ONLY');
    expect(await quota(s)).toMatchObject({ calls_used: 0 });
    expect((await startChat(s)).status).toBe(201);
  });
});
