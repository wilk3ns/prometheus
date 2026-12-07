import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { EconLedger } from '@prometheus/ai';
import { copySha256 } from '@prometheus/copy';
import { pgErrorCode } from '@prometheus/db';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { conversationIdFor } from '@prometheus/infra-adapters/local';
import { voiceCallKey } from '../src/modules/intake/index.js';
import {
  PASS,
  call,
  completedAccount,
  completionBody,
  mintIdToken,
  openHarness,
  serverNonce,
  signInEmail,
  signInOidc,
  uniqueEmail,
  voiceSessionBody,
  type Harness,
  type Session,
} from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { CHAT_SCENARIOS } from './support/intake-scenarios.js';
import { captureEvents, voiceIt } from './support/voice-it.js';

/**
 * [T4-G8] Upstream rulings and architect carry-ins (ENG-T4 §0.2 / §0.3; DECISIONS 2026-11-30):
 *  C1 function hygiene, Q3 + 5(b) widened ledger CHECKs and cost basis, Q4 one paid bonus call, Item 1 180-day
 *  ANCHOR + EMAIL tombstone (voice AND chat), Item 4 six-agent policy + 5(a) intent degrade, Q5 UZ consent truth,
 *  A1 isolated sweeper jobs + per-slot deferral escalation, A2 re-listing of bound unreconciled slots, A3 non-terminal
 *  deferral, B1 RESERVATION cost basis, D1 anchor-keyed chat caps, D2 INTAKE_CHAT subsystem.
 */
describe('[T4-G8] T4 upstream rulings and carry-ins', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({
      VOICE_RECONCILE_GRACE_SECONDS: '0',
      VOICE_SWEEP_ESCALATE_AFTER_DEFERRALS: '2',
      VOICE_VENDOR_RETRY_BASE_MS: '20',
      VOICE_VENDOR_RETRY_MAX_MS: '40',
      VOICE_VENDOR_RETRY_TOTAL_MS: '300',
      VOICE_WEBHOOK_AWAIT_MS: '15000',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const v = voiceIt(() => h);
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;
  const fake = () => h.runtime.adapters.voiceFake;

  it('[CARRY-C1][5c][T5-A6] every app function pins a pg_catalog-first search_path; SECURITY DEFINER ones are owned by the NON-superuser migrator role', async () => {
    const { rows } = await sql<{ fn: string; secdef: boolean; owner: string; config: string | null }>`
      SELECT n.nspname || '.' || p.proname AS fn, p.prosecdef AS secdef, pg_get_userbyid(p.proowner) AS owner,
             array_to_string(p.proconfig, ',') AS config
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('wiki','econ','identity','intake','matching','commerce','compliance','apps','vault')`.execute(
      db(),
    );
    expect(rows.length).toBeGreaterThanOrEqual(20);
    const unpinned = rows.filter((r) => !(r.config ?? '').startsWith('search_path=pg_catalog,'));
    expect(unpinned.map((r) => r.fn)).toEqual([]);
    // A6 (ENG-T5): the dbmate superuser no longer owns anything; the NOLOGIN, non-superuser `migrator` does
    const migrator = 'migrator';
    const definers = rows.filter((r) => r.secdef);
    expect(definers.length).toBeGreaterThanOrEqual(14);
    expect(definers.filter((r) => r.owner !== migrator).map((r) => `${r.fn}:${r.owner}`)).toEqual([]);
    expect(
      definers.some((r) => ['app_core', 'wiki_writer', 'wiki_reader', 'ops_admin'].includes(r.owner)),
    ).toBe(false);
  });

  it('[Q3][5b][CARRY-A4] the ledger accepts elevenlabs / INTAKE_CHAT and both cost bases (through the econ port only)', async () => {
    const econ = new EconLedger(createUuidV7Generator(systemClock));
    const base = {
      callKey: `it:${randomUUID()}`,
      route: 'VOICE.post_call' as const,
      provider: 'elevenlabs',
      modelOrSku: 'agents-standard',
      promptId: 'none',
      promptVersion: '0',
      promptHash: '0'.repeat(64),
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0.1,
      latencyMs: 0,
      outcome: 'OK' as const,
    };
    await econ.meterIn(db(), [
      {
        ...base,
        idempotencyKey: randomUUID(),
        subsystem: 'VOICE',
        family: 'elevenlabs',
        costBasis: 'MEASURED',
      },
      {
        ...base,
        idempotencyKey: randomUUID(),
        subsystem: 'INTAKE_CHAT',
        family: 'elevenlabs',
        costBasis: 'RESERVATION',
      },
    ]);
    const rows = await db()
      .selectFrom('econ.ai_usage_ledger')
      .select(['subsystem', 'family', 'cost_basis'])
      .where('call_key', '=', base.callKey)
      .orderBy('subsystem')
      .execute();
    expect(rows).toEqual([
      { subsystem: 'INTAKE_CHAT', family: 'elevenlabs', cost_basis: 'RESERVATION' },
      { subsystem: 'VOICE', family: 'elevenlabs', cost_basis: 'MEASURED' },
    ]);
    try {
      await sql`UPDATE econ.ai_usage_ledger SET cost_basis = 'GUESSED' WHERE call_key = ${base.callKey}`.execute(
        db(),
      );
      expect.unreachable('cost_basis is a closed set');
    } catch (error) {
      expect(['23514', '42501']).toContain(pgErrorCode(error));
    }
  });

  it('[CARRY-D2] chat turns are booked under subsystem INTAKE_CHAT', async () => {
    const s = await completedAccount(h, 'd2');
    const start = await call(h, 'POST', '/api/v1/intake/sessions', {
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
    expect(start.status).toBe(201);
    const turn = await call(
      h,
      'POST',
      `/api/v1/intake/sessions/${String(start.body['session_id'])}/messages`,
      {
        token: s.accessToken,
        idem: true,
        body: { text: CHAT_SCENARIOS.polimi.text },
      },
    );
    expect(turn.status, JSON.stringify(turn.body)).toBe(200);
    const rows = await db()
      .selectFrom('econ.ai_usage_ledger')
      .select(['subsystem'])
      .where('route', '=', 'RTE-intake.chat')
      .where('call_key', '=', `chat:${String(start.body['session_id'])}:1`)
      .execute();
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((r) => r.subsystem))).toEqual(new Set(['INTAKE_CHAT']));
  });

  it('[Q4] a paid order grants exactly ONE bonus call (paid_bonus_used); MINT_FAILED gives it back', async () => {
    const s = await completedAccount(h, 'q4');
    const free = await v.startVoice(s);
    fake().connect(free.token, 400);
    expect((await v.postCall(conversationIdFor(free.token), 400)).status).toBe(200);
    expect((await v.voiceAgain(s)).status).toBe(429);
    const { intentId } = await c.placeOrder(s, [cat.t1, cat.t3]);
    expect(await c.payStatus(intentId)).toBe('PAID');
    const before = await db()
      .selectFrom('intake.voice_quota')
      .select(['paid_bonus_available', 'paid_bonus_used'])
      .where('applicant_id', '=', s.applicantId)
      .executeTakeFirstOrThrow();
    expect(before).toEqual({ paid_bonus_available: true, paid_bonus_used: false });
    // a failed vendor mint returns the bonus
    fake().failNextMints(1);
    await v.releaseAll();
    expect((await v.voiceAgain(s)).status).toBe(503);
    expect(
      (
        await db()
          .selectFrom('intake.voice_quota')
          .select('paid_bonus_used')
          .where('applicant_id', '=', s.applicantId)
          .executeTakeFirstOrThrow()
      ).paid_bonus_used,
    ).toBe(false);
    const bonus = await v.startVoice(s);
    expect(fake().mints.at(-1)?.variant).toBe('BONUS');
    expect(
      (
        await db()
          .selectFrom('intake.voice_quota')
          .select('paid_bonus_used')
          .where('applicant_id', '=', s.applicantId)
          .executeTakeFirstOrThrow()
      ).paid_bonus_used,
    ).toBe(true);
    fake().connect(bonus.token, 100);
    await v.postCall(conversationIdFor(bonus.token), 100);
    const again = await v.voiceAgain(s);
    expect(again.status).toBe(429);
    expect(again.body['code']).toBe('VOICE_QUOTA_EXHAUSTED');
  });

  it('[Item1] the 180-day ANCHOR + EMAIL tombstone survives U-2: Google and email-OTP re-registration stay exhausted', async () => {
    const email = uniqueEmail('tomb');
    const sub = `sub-tomb-${randomUUID()}`;
    const complete = async (s: Session) =>
      expect(
        (await call(h, 'PUT', '/api/v1/profile/completion', { token: s.accessToken, body: completionBody() }))
          .status,
      ).toBe(200);
    const first = await signInOidc(h, 'GOOGLE', sub, email);
    await complete(first);
    const call1 = await v.startVoice(first);
    fake().connect(call1.token, 300);
    await v.postCall(conversationIdFor(call1.token), 300);
    expect(
      (await call(h, 'DELETE', '/api/v1/account', { token: first.accessToken, body: { confirm: true } }))
        .status,
    ).toBe(204);
    // pseudonymous: no applicant id, no raw email in the tombstones
    const tombs = await db()
      .selectFrom('intake.quota_tombstone')
      .selectAll()
      .where('calls_used', '>=', 1)
      .execute();
    expect(tombs.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(tombs)).not.toContain(first.applicantId);
    expect(JSON.stringify(tombs)).not.toContain(email);

    // same Google subject (same identity anchor)
    const viaGoogle = await signInOidc(h, 'GOOGLE', sub, email);
    expect(viaGoogle.applicantId).not.toBe(first.applicantId);
    await complete(viaGoogle);
    expect(
      (
        await db()
          .selectFrom('intake.voice_quota')
          .select(['calls_used', 'seconds_used'])
          .where('applicant_id', '=', viaGoogle.applicantId)
          .executeTakeFirstOrThrow()
      ).calls_used,
    ).toBeGreaterThanOrEqual(1);
    const g = await v.voiceAgain(viaGoogle);
    expect(g.status).toBe(429);
    expect(g.body['code']).toBe('VOICE_QUOTA_EXHAUSTED');
    expect(
      (await call(h, 'DELETE', '/api/v1/account', { token: viaGoogle.accessToken, body: { confirm: true } }))
        .status,
    ).toBe(204);

    // email OTP with the same address: a DIFFERENT identity anchor, caught by the EMAIL tombstone
    const viaEmail = await signInEmail(h, email);
    await complete(viaEmail);
    const q = await db()
      .selectFrom('intake.voice_quota')
      .select(['calls_used', 'identity_anchor_hmac'])
      .where('applicant_id', '=', viaEmail.applicantId)
      .executeTakeFirstOrThrow();
    expect(q.calls_used).toBeGreaterThanOrEqual(1);
    const e = await v.voiceAgain(viaEmail);
    expect(e.status).toBe(429);
    expect(e.body['code']).toBe('VOICE_QUOTA_EXHAUSTED');
  });

  it('[Item1][CARRY-D1] chat caps survive U-2 too: 3 sessions today, delete, re-register -> daily session cap', async () => {
    const email = uniqueEmail('tomb-chat');
    const first = await signInOidc(h, 'GOOGLE', `sub-chat-${randomUUID()}`, email);
    expect(
      (
        await call(h, 'PUT', '/api/v1/profile/completion', {
          token: first.accessToken,
          body: completionBody(),
        })
      ).status,
    ).toBe(200);
    const chat = (s: Session) =>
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
    for (let i = 0; i < 3; i += 1) expect((await chat(first)).status).toBe(201);
    expect(
      (await call(h, 'DELETE', '/api/v1/account', { token: first.accessToken, body: { confirm: true } }))
        .status,
    ).toBe(204);
    const again = await signInEmail(h, email);
    expect(
      (
        await call(h, 'PUT', '/api/v1/profile/completion', {
          token: again.accessToken,
          body: completionBody(),
        })
      ).status,
    ).toBe(200);
    const capped = await chat(again);
    expect(capped.status).toBe(429);
    expect(capped.body['detail']).toBe('CHAT_DAILY_SESSION_CAP');
  });

  it('[Item4][5a][Q2] six-agent policy drift disables voice only (503) and the intent route redirects to chat', async () => {
    const s = await completedAccount(h, 'policy-drift');
    const taps = {
      degree_stage: 'SCHOOL_FINAL_YEAR',
      target_intake: 'NEXT_YEAR',
      exam_readiness: 'PREPARING',
    };
    expect(
      (await call(h, 'POST', '/api/v1/intake/intent-route', { token: s.accessToken, body: taps })).body,
    ).toEqual({
      route: 'VOICE_ELIGIBLE',
      reason: 'VOICE_AVAILABLE',
    });
    const events = captureEvents();
    try {
      fake().patchAgent('NO_AUDIO', 'BONUS', (b) => {
        (b['platform_settings'] as Record<string, unknown>)['privacy'] = { record_voice: true };
      });
      await h.runtime.sweep();
    } finally {
      events.restore();
    }
    expect(events.named('VOICE_POLICY_UNVERIFIED')).toContainEqual(
      expect.objectContaining({ severity: 'P1', reason: expect.stringContaining('must not record voice') }),
    );
    expect(
      (await call(h, 'POST', '/api/v1/intake/intent-route', { token: s.accessToken, body: taps })).body,
    ).toEqual({
      route: 'CHAT_REDIRECT',
      reason: 'VOICE_UNAVAILABLE',
    });
    expect((await v.voiceAgain(s)).status).toBe(503);
    for (const drift of [
      (b: Record<string, unknown>) =>
        ((b['conversation_config'] as Record<string, unknown>)['turn'] = { turn_timeout: 99 }),
      (b: Record<string, unknown>) =>
        ((((b['conversation_config'] as Record<string, Record<string, Record<string, unknown>>>)['agent'] ??
          {})['prompt'] ?? {})['llm'] = 'gpt-4o'),
    ]) {
      fake().patchAgent('NO_AUDIO', 'BONUS', undefined);
      fake().patchAgent('QA_AUDIO_30D', 'FREE', drift);
      expect((await h.runtime.sweep())['voicePolicy']).toEqual({ voiceAvailable: false });
    }
    fake().patchAgent('QA_AUDIO_30D', 'FREE', undefined);
    expect((await h.runtime.sweep())['voicePolicy']).toEqual({ voiceAvailable: true });
    expect((await v.voiceAgain(s)).status).toBe(201);
  });

  it('[Q5] UZ: consents bind exactly the submitted banner; QA audio refused with that same hash; call on NO_AUDIO', async () => {
    const s = await completedAccount(h, 'uz', { citizenship_country: 'UZ', residence_country: 'UZ' });
    await v.releaseAll();
    const r = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: voiceSessionBody({
        store_audio: true,
        disclosure_copy_sha256: copySha256('en', 'intake.voice.qa_audio_banner'),
      }),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body['voice_agent_profile']).toBe('NO_AUDIO');
    const consents = await db()
      .selectFrom('identity.consent_record')
      .select(['consent_kind', 'granted', 'copy_key', 'copy_sha256'])
      .where('applicant_id', '=', s.applicantId)
      .where('consent_kind', 'in', ['AI_VOICE_DISCLOSURE', 'VOICE_QA_AUDIO_30D'])
      .orderBy('consent_kind')
      .execute();
    const qa = copySha256('en', 'intake.voice.qa_audio_banner');
    expect(consents).toEqual([
      {
        consent_kind: 'AI_VOICE_DISCLOSURE',
        granted: true,
        copy_key: 'intake.voice.qa_audio_banner',
        copy_sha256: qa,
      },
      {
        consent_kind: 'VOICE_QA_AUDIO_30D',
        granted: false,
        copy_key: 'intake.voice.qa_audio_banner',
        copy_sha256: qa,
      },
    ]);
  });

  it('[CARRY-A3] a conversation the vendor does not report terminal is deferred, then reconciled once it ends', async () => {
    const s = await completedAccount(h, 'a3');
    const { sessionId, token } = await v.startVoice(s);
    const conversationId = fake().connect(token); // still running: no duration, status in-progress
    await v.expire(sessionId);
    const first = await h.runtime.reconciler.reconcile();
    expect(first.deferred).toBeGreaterThanOrEqual(1);
    expect(
      (
        await db()
          .selectFrom('intake.voice_slot')
          .select('reconciled_at')
          .where('id', '=', sessionId)
          .executeTakeFirstOrThrow()
      ).reconciled_at,
    ).toBeNull();
    fake().setTerminal(conversationId, true);
    fake().connect(token, 120);
    await h.runtime.reconciler.reconcile();
    expect(await v.vendorDeletedAt(sessionId)).not.toBeNull();
  });

  it('[CARRY-A1] one failing slot is isolated and escalates to P1 after N sweeps; a reconcile crash never stops the purges', async () => {
    const a = await completedAccount(h, 'a1-bad');
    const b = await completedAccount(h, 'a1-good');
    const bad = await v.startVoice(a);
    const badConversation = fake().connect(bad.token, 60);
    // the second slot is taken WITHOUT releasing the first (both must expire as held slots)
    const second = await v.voiceAgain(b);
    expect(second.status).toBe(201);
    const good = {
      sessionId: String(second.body['session_id']),
      token: String(second.body['conversation_token']),
    };
    fake().connect(good.token, 60);
    await v.expire(bad.sessionId);
    await v.expire(good.sessionId);
    fake().failFactsFor(badConversation, true);
    const events = captureEvents();
    try {
      const r1 = await h.runtime.reconciler.reconcile();
      expect(r1.reconciled).toBeGreaterThanOrEqual(1);
      expect(r1.deferred).toBeGreaterThanOrEqual(1);
      const r2 = await h.runtime.reconciler.reconcile();
      expect(r2.escalated).toBeGreaterThanOrEqual(1);
    } finally {
      events.restore();
    }
    expect(events.named('VOICE_SWEEP_SLOT_STUCK')).toContainEqual(
      expect.objectContaining({ severity: 'P1', slotId: bad.sessionId, deferrals: 2 }),
    );
    expect(await v.vendorDeletedAt(good.sessionId)).not.toBeNull();
    fake().failFactsFor(badConversation, false);
    // an unexpected (non-vendor) listing crash fails the reconcile JOB only: the purges still run in the same sweep
    fake().failListing(new TypeError('boom'));
    const quiet = captureEvents();
    let report: Record<string, unknown>;
    try {
      report = await h.runtime.sweep();
    } finally {
      quiet.restore();
      fake().failListing(undefined);
    }
    expect(report['voiceReconcileError']).toBe('TypeError');
    expect(report).toHaveProperty('credentialPurge');
    expect(report).toHaveProperty('tombstonePurge');
    expect(report).toHaveProperty('noAudioRedrive');
    expect(report).toHaveProperty('dueTimers');
  });

  it('[CARRY-A2] a bound-but-unreconciled slot is re-listed: a further conversation on its token is settled', async () => {
    const s = await completedAccount(h, 'a2');
    fake().setBehaviour({ multipleConversationsPerToken: true });
    try {
      const { sessionId, token } = await v.startVoice(s);
      const primary = fake().connect(token, 50);
      const extra = fake().connect(token, 70);
      expect(await h.runtime.intakeStore.bindConversation(sessionId, primary)).toBe('BOUND');
      await v.expire(sessionId);
      const report = await h.runtime.reconciler.reconcile();
      expect(report.extraConversations).toBeGreaterThanOrEqual(1);
      expect((await v.unattributedLedger(extra)).n).toBeGreaterThanOrEqual(1);
      expect(await v.purged(extra)).toBe(true);
    } finally {
      fake().setBehaviour({});
    }
  });

  it('[T4-G8][folded-T3-fix-2] Apple accepts sha256(raw_nonce) as well as the raw nonce (single use); Google raw only', async () => {
    const signIn = async (provider: 'GOOGLE' | 'APPLE', nonceClaim: string, sub: string) =>
      call(h, 'POST', `/api/v1/auth/oauth/${provider.toLowerCase()}`, {
        body: {
          id_token: await mintIdToken(provider, {
            sub,
            email: uniqueEmail('nonce'),
            email_verified: true,
            nonce: nonceClaim,
          }),
          turnstile_token: PASS,
        },
      });
    const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');
    const raw = await serverNonce(h, 'APPLE');
    const sub = `apple-${randomUUID()}`;
    expect((await signIn('APPLE', sha(raw), sub)).status).toBe(200);
    expect((await signIn('APPLE', sha(raw), sub)).status).toBe(401); // single use
    const raw2 = await serverNonce(h, 'APPLE');
    expect((await signIn('APPLE', raw2, sub)).status).toBe(200);
    const g = await serverNonce(h, 'GOOGLE');
    expect((await signIn('GOOGLE', sha(g), `google-${randomUUID()}`)).status).toBe(401);
  });

  it('[CARRY-B1][5b] a slot with no vendor conversation books its reservation with cost_basis RESERVATION', async () => {
    const s = await completedAccount(h, 'b1');
    const { sessionId } = await v.startVoice(s);
    await v.expire(sessionId);
    const quiet = captureEvents();
    try {
      await h.runtime.reconciler.reconcile();
    } finally {
      quiet.restore();
    }
    const rows = await db()
      .selectFrom('econ.ai_usage_ledger')
      .select(['cost_basis', 'estimated_cost_usd'])
      .where('call_key', '=', voiceCallKey(sessionId))
      .execute();
    expect(rows).toEqual([{ cost_basis: 'RESERVATION', estimated_cost_usd: '0.640000' }]);
  });
});
