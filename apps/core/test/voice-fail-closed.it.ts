import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { conversationIdFor } from '@prometheus/infra-adapters/local';
import { voicePlatformUsd } from '../src/modules/intake/index.js';
import { call, completedAccount, openHarness, type Harness } from './support/core-it.js';
import { captureEvents, secret, voiceIt } from './support/voice-it.js';

/**
 * [T3-G5][T3-G6][HIGH-cycle2] Unattributable voice conversations FAIL CLOSED. The voice fake is switched into each
 * vendor-assumption failure mode the reviewer listed, and every mode must end with a ledger row, a durable vendor
 * purge and the P1 `VOICE_UNATTRIBUTED_CONVERSATION` (GR-CB-008 metering, GR-PRV-006 deletion, V1):
 *  - the vendor drops the server-set correlation;
 *  - the client sets its own SDK user id (never read: attribution cannot move, and there is no fallback to it);
 *  - one token starts two conversations (the second is charged to the slot's applicant as an extra full call).
 */
describe('[T3-G5][HIGH-cycle2] unattributable voice conversations are metered, purged and alerted', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness({
      VOICE_RECONCILE_GRACE_SECONDS: '0',
      VOICE_REDRIVE_AFTER_SECONDS: '0',
      VOICE_VENDOR_RETRY_BASE_MS: '20',
      VOICE_VENDOR_RETRY_MAX_MS: '40',
      VOICE_VENDOR_RETRY_TOTAL_MS: '300',
      VOICE_WEBHOOK_AWAIT_MS: '15000',
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  afterEach(() => {
    h.runtime.adapters.voiceFake.setBehaviour({});
  });

  const v = voiceIt(() => h);
  const fake = () => h.runtime.adapters.voiceFake;

  const slotConversation = async (sessionId: string) =>
    (
      await h.runtime.db
        .selectFrom('intake.voice_slot')
        .select('conversation_id')
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow()
    ).conversation_id;

  it('[mode: dropCorrelation] a verified post-call without correlation is metered, purged and raised P1', async () => {
    const s = await completedAccount(h, 'nocorr');
    const { sessionId, token } = await v.startVoice(s);
    fake().setBehaviour({ dropCorrelation: true });
    const conversationId = fake().connect(token, 120);
    const events = captureEvents();
    let r;
    try {
      r = await v.postCall(conversationId, 120);
    } finally {
      events.restore();
    }
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      status: 'UNATTRIBUTED',
      reason: 'NO_CORRELATION',
      extra_call_charged: false,
    });
    expect(await v.unattributedLedger(conversationId)).toEqual({ n: 1, total: voicePlatformUsd(120, 0.08) });
    expect(await v.purged(conversationId)).toBe(true);
    expect(events.named('VOICE_UNATTRIBUTED_CONVERSATION')).toContainEqual(
      expect.objectContaining({ severity: 'P1', conversationId, reason: 'NO_CORRELATION' }),
    );
    // the slot itself was never bound: the applicant's reserved call stays charged, and the sweeper meters it
    expect(await slotConversation(sessionId)).toBeNull();
    expect(await v.quota(s)).toMatchObject({ calls_used: 1, seconds_used: 480 });
    await v.expire(sessionId);
    const report = await h.runtime.reconciler.runOnce();
    expect(report.withoutConversation).toBeGreaterThanOrEqual(1);
    expect(await v.ledger(sessionId)).toEqual({ n: 1, total: 0.64 });
  });

  it('[mode: honourClientUserId] a client-set user id cannot change attribution (forged id of another slot)', async () => {
    const victim = await completedAccount(h, 'victim');
    const victimSlot = await v.startVoice(victim);
    await v.releaseAll();
    const s = await completedAccount(h, 'forger');
    const { sessionId, token } = await v.startVoice(s);
    fake().setBehaviour({ honourClientUserId: true });
    const conversationId = fake().connect(token, 60, new Date(), { userId: victimSlot.sessionId });
    const r = await v.postCall(conversationId, 60);
    expect(r.body).toMatchObject({ status: 'ACCEPTED', applied: true });
    // attributed to the slot that minted the token, never to the forged one
    expect(await slotConversation(sessionId)).toBe(conversationId);
    expect(await slotConversation(victimSlot.sessionId)).toBeNull();
    expect(await v.quota(s)).toMatchObject({ calls_used: 1, seconds_used: 60 });
    expect(await v.quota(victim)).toMatchObject({ calls_used: 1, seconds_used: 480 });
    expect(await v.ledger(sessionId)).toEqual({ n: 1, total: voicePlatformUsd(60, 0.08) });
    expect(await v.unattributedLedger(conversationId)).toEqual({ n: 0, total: 0 });
  });

  it('[mode: honourClientUserId + dropCorrelation] there is no fallback to the client user id', async () => {
    const s = await completedAccount(h, 'nofallback');
    const { sessionId, token } = await v.startVoice(s);
    fake().setBehaviour({ honourClientUserId: true, dropCorrelation: true });
    // the client even claims its own (correct) slot id: still not trusted
    const conversationId = fake().connect(token, 90, new Date(), { userId: sessionId });
    const events = captureEvents();
    let r;
    try {
      r = await v.postCall(conversationId, 90);
    } finally {
      events.restore();
    }
    expect(r.body).toMatchObject({ status: 'UNATTRIBUTED', reason: 'NO_CORRELATION' });
    expect(await slotConversation(sessionId)).toBeNull();
    expect(await v.unattributedLedger(conversationId)).toEqual({ n: 1, total: voicePlatformUsd(90, 0.08) });
    expect(await v.purged(conversationId)).toBe(true);
    expect(events.named('VOICE_UNATTRIBUTED_CONVERSATION')).toHaveLength(1);
  });

  it('[mode: multipleConversationsPerToken] a second conversation is metered, purged, P1 and charged as a full call', async () => {
    const s = await completedAccount(h, 'twice');
    const { sessionId, token } = await v.startVoice(s);
    fake().setBehaviour({ multipleConversationsPerToken: true });
    const first = fake().connect(token, 60);
    const second = fake().connect(token, 300);
    expect(second).not.toBe(first);
    expect((await v.postCall(first, 60)).body).toMatchObject({ status: 'ACCEPTED', applied: true });
    expect(await v.quota(s)).toMatchObject({ calls_used: 1, seconds_used: 60 });
    const events = captureEvents();
    let r;
    try {
      r = await v.postCall(second, 300);
    } finally {
      events.restore();
    }
    expect(r.body).toMatchObject({
      status: 'UNATTRIBUTED',
      reason: 'SLOT_MISMATCH',
      extra_call_charged: true,
    });
    // one extra FULL call on the slot's applicant (60 + 480, clamped by chk_voice_seconds_cap at 495 unpaid)
    expect(await v.quota(s)).toMatchObject({ calls_used: 2, seconds_used: 495 });
    expect(await v.unattributedLedger(second)).toEqual({ n: 1, total: voicePlatformUsd(300, 0.08) });
    expect(await v.purged(second)).toBe(true);
    expect(events.named('VOICE_UNATTRIBUTED_CONVERSATION')).toContainEqual(
      expect.objectContaining({ severity: 'P1', conversationId: second, extraCallCharged: true }),
    );
    // a replayed webhook converges: no second extra charge, no second ledger row
    expect((await v.postCall(second, 300)).body).toMatchObject({ extra_call_charged: false });
    expect(await v.quota(s)).toMatchObject({ calls_used: 2, seconds_used: 495 });
    expect(await v.unattributedLedger(second)).toEqual({ n: 1, total: voicePlatformUsd(300, 0.08) });
    expect(await slotConversation(sessionId)).toBe(first);
  });

  it('[mode: multipleConversationsPerToken] the sweeper settles the extra conversation when no webhook arrives', async () => {
    const s = await completedAccount(h, 'twiceswept');
    const { sessionId, token } = await v.startVoice(s);
    fake().setBehaviour({ multipleConversationsPerToken: true });
    const first = fake().connect(token, 100);
    const second = fake().connect(token, 200);
    await v.expire(sessionId);
    const events = captureEvents();
    let report;
    try {
      report = await h.runtime.reconciler.runOnce();
    } finally {
      events.restore();
    }
    expect(report.reconciled).toBeGreaterThanOrEqual(1);
    expect(report.extraConversations).toBeGreaterThanOrEqual(1);
    const bound = await slotConversation(sessionId);
    expect([first, second]).toContain(bound);
    const extra = bound === first ? second : first;
    expect((await v.unattributedLedger(extra)).n).toBe(1);
    expect(await v.purged(extra)).toBe(true);
    expect(events.named('VOICE_UNATTRIBUTED_CONVERSATION')).toContainEqual(
      expect.objectContaining({ conversationId: extra, reason: 'SLOT_MISMATCH', extraCallCharged: true }),
    );
    // expired (full call, 480) + one extra full call, clamped at the 495 s CHECK ceiling
    expect(await v.quota(s)).toMatchObject({ calls_used: 2, seconds_used: 495 });
  });

  it('a verified post-call for a conversation the vendor does not know is still metered, purged and raised', async () => {
    const conversationId = `conv_unknown_${Date.now()}`;
    const events = captureEvents();
    let r;
    try {
      r = await v.postCall(conversationId, 400);
    } finally {
      events.restore();
    }
    expect(r.body).toMatchObject({ status: 'UNATTRIBUTED', reason: 'VENDOR_NOT_FOUND' });
    expect(await v.unattributedLedger(conversationId)).toEqual({ n: 1, total: voicePlatformUsd(400, 0.08) });
    expect(await v.purged(conversationId)).toBe(true);
    expect(events.named('VOICE_UNATTRIBUTED_CONVERSATION')).toHaveLength(1);
  });

  it('[MEDIUM-2-cycle2] > 100 conversations in the window: one listing per profile, every slot reconciled', async () => {
    const slots: Array<{ sessionId: string; conversationId: string }> = [];
    await v.releaseAll();
    for (const tag of ['busy1', 'busy2', 'busy3']) {
      // three concurrent calls (no release in between): each slot must be found among > 100 conversations
      const r = await v.voiceAgain(await completedAccount(h, tag));
      expect(r.status).toBe(201);
      const token = String(r.body['conversation_token']);
      slots.push({ sessionId: String(r.body['session_id']), conversationId: fake().connect(token, 50) });
    }
    fake().seedForeignConversations(150, 'NO_AUDIO', new Date());
    for (const slot of slots) await v.expire(slot.sessionId);
    const listsBefore = fake().listCalls;
    const report = await h.runtime.reconciler.runOnce();
    // one listing per profile per sweep (NO_AUDIO, plus QA_AUDIO_30D at most), never one per slot
    expect(fake().listCalls - listsBefore).toBeLessThanOrEqual(2);
    expect(report.reconciled).toBeGreaterThanOrEqual(3);
    expect(report.deferred).toBe(0);
    for (const slot of slots) {
      expect(await slotConversation(slot.sessionId)).toBe(slot.conversationId);
      expect(await v.vendorDeletedAt(slot.sessionId)).not.toBeNull();
    }
  });

  it('[LOW-2-cycle2] a tool call on an already-bound conversation needs no vendor round trip', async () => {
    const s = await completedAccount(h, 'toolfast');
    const { token } = await v.startVoice(s);
    const conversationId = conversationIdFor(token);
    fake().connect(token, 30);
    const tool = () =>
      call(h, 'POST', '/api/v1/webhooks/elevenlabs/tools/save_profile_slots', {
        headers: { 'x-prometheus-tool-secret': secret('voice_tool_shared_secret') },
        body: { conversation_id: conversationId, slots: [] },
      });
    expect((await tool()).status).toBe(200); // first call binds through the vendor
    const factsBefore = fake().factsCalls;
    expect((await tool()).status).toBe(200);
    expect(fake().factsCalls).toBe(factsBefore);
  });
});
