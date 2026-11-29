import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { call, completedAccount, openHarness, voiceSessionBody, type Harness } from './support/core-it.js';

/**
 * [T3-G5] SERIALIZABLE voice slot under real concurrency (pool of 20 app_core connections, 40001 retries):
 * one account x 50 parallel starts -> exactly 1 x 201 + 49 x 429; the global cap blocks the (N+1)th account;
 * a failed vendor mint releases the slot (MINT_FAILED) in the same request.
 */
const CAP = 3;

describe('[T3-G5] voice-slot-race: 50-way race, global cap, mint compensation', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness({ VOICE_MAX_CONCURRENT: String(CAP), VOICE_PLAN_CONCURRENCY: '25' });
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

  const activeSlots = async (applicantId?: string) => {
    let q = h.runtime.db
      .selectFrom('intake.voice_slot')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('released_at', 'is', null);
    if (applicantId !== undefined) q = q.where('applicant_id', '=', applicantId);
    return Number((await q.executeTakeFirstOrThrow()).n);
  };

  it('50 concurrent POST /intake/sessions (VOICE) for one account -> exactly 1 x 201 and 49 x 429, 1 active slot', async () => {
    await releaseAll();
    const s = await completedAccount(h, 'race');
    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        call(h, 'POST', '/api/v1/intake/sessions', {
          token: s.accessToken,
          idem: true,
          body: voiceSessionBody(),
        }),
      ),
    );
    const statuses = results.map((r) => r.status);
    const created = statuses.filter((x) => x === 201 || x === 200).length;
    const limited = statuses.filter((x) => x === 429).length;
    const codes = [
      ...new Set(results.filter((r) => r.status === 429).map((r) => String(r.body['code']))),
    ].sort();
    console.log(`[T3-G5] 50-way race: ${created} x 201, ${limited} x 429 (${codes.join(', ')})`);
    expect(created).toBe(1);
    expect(limited).toBe(49);
    expect(codes.every((c) => ['VOICE_SLOT_HELD', 'VOICE_CONCURRENCY'].includes(c))).toBe(true);
    expect(await activeSlots(s.applicantId)).toBe(1);
    const winner = results.find((r) => r.status === 201);
    expect(winner?.body).toMatchObject({ voice_agent_profile: 'NO_AUDIO', max_duration_seconds: 480 });
    expect(typeof winner?.body['conversation_token']).toBe('string');
    expect(typeof winner?.body['slot_expires_at']).toBe('string');
  });

  it(`the global cap (${CAP}) blocks the (N+1)th concurrent caller across distinct accounts with VOICE_CONCURRENCY`, async () => {
    await releaseAll();
    const accounts = await Promise.all(
      Array.from({ length: CAP + 1 }, (_, i) => completedAccount(h, `cap${i}`)),
    );
    const results = await Promise.all(
      accounts.map((a) =>
        call(h, 'POST', '/api/v1/intake/sessions', {
          token: a.accessToken,
          idem: true,
          body: voiceSessionBody(),
        }),
      ),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((x) => x === 201)).toHaveLength(CAP);
    const blocked = results.filter((r) => r.status === 429);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.body['code']).toBe('VOICE_CONCURRENCY');
    expect(blocked[0]?.headers.get('retry-after')).toBe('2');
    expect(await activeSlots()).toBe(CAP);
  });

  it('a failed vendor mint releases the slot (MINT_FAILED) in the same request; the student retries at once', async () => {
    await releaseAll();
    const s = await completedAccount(h, 'mint');
    h.runtime.adapters.voiceFake.failNextMints(1);
    const failed = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: voiceSessionBody(),
    });
    expect(failed.status).toBe(503);
    expect(failed.body['code']).toBe('DEPENDENCY_DEGRADED');
    const slot = await h.runtime.db
      .selectFrom('intake.voice_slot')
      .select(['released_at', 'release_reason'])
      .where('applicant_id', '=', s.applicantId)
      .executeTakeFirstOrThrow();
    expect(slot.release_reason).toBe('MINT_FAILED');
    expect(slot.released_at).not.toBeNull();
    const quota = await h.runtime.db
      .selectFrom('intake.voice_quota')
      .select(['calls_used', 'seconds_used'])
      .where('applicant_id', '=', s.applicantId)
      .executeTakeFirstOrThrow();
    expect(quota).toEqual({ calls_used: 0, seconds_used: 0 });
    const retry = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: voiceSessionBody(),
    });
    expect(retry.status).toBe(201);
  });

  it('the same Idempotency-Key replays the 201; a different body under it is 409 IDEMPOTENCY_KEY_REUSED', async () => {
    await releaseAll();
    const s = await completedAccount(h, 'idem');
    const key = '0193f2a0-0000-7000-8000-00000000d00d';
    const first = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: key,
      body: voiceSessionBody(),
    });
    const again = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: key,
      body: voiceSessionBody(),
    });
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body['session_id']).toBe(first.body['session_id']);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    const reused = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: key,
      body: voiceSessionBody({ language: 'az' }),
    });
    expect(reused.status).toBe(409);
    expect(reused.body['code']).toBe('IDEMPOTENCY_KEY_REUSED');
    const missing = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      body: voiceSessionBody(),
    });
    expect(missing.status).toBe(400);
  });
});
