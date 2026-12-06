import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { sql } from 'kysely';
import { signPostCall } from '@prometheus/infra-adapters/elevenlabs';
import { unattributedCallKey, voiceCallKey } from '../../src/modules/intake/index.js';
import { call, voiceSessionBody, type Harness, type Session } from './core-it.js';
import { adminSql } from './commerce-it.js';

/**
 * Voice IT helpers shared by the T3 voice-accounting suites (the harness is read lazily: it opens in `beforeAll`).
 */
export const secret = (name: string): string =>
  readFileSync(join(process.env['SECRETS_DIR'] ?? '', name), 'utf8').trimEnd();

export function voiceIt(harness: () => Harness) {
  const db = () => harness().runtime.db;

  const releaseAll = () =>
    db()
      .updateTable('intake.voice_slot')
      .set({ released_at: sql`now()`, release_reason: 'OPS' })
      .where('released_at', 'is', null)
      .execute();

  const expire = (sessionId: string) =>
    db()
      .updateTable('intake.voice_slot')
      .set({ expires_at: sql`now() - interval '1 second'` })
      .where('id', '=', sessionId)
      .execute();

  const voiceAgain = (s: Session) =>
    call(harness(), 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: voiceSessionBody(),
    });

  const startVoice = async (s: Session) => {
    await releaseAll();
    const r = await voiceAgain(s);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return { sessionId: String(r.body['session_id']), token: String(r.body['conversation_token']) };
  };

  const quota = (s: Session) =>
    db()
      .selectFrom('intake.voice_quota')
      .select(['calls_used', 'seconds_used', 'retry_used'])
      .where('applicant_id', '=', s.applicantId)
      .executeTakeFirstOrThrow();

  const ledgerByKey = async (callKey: string) => {
    const row = (
      await sql<{ n: string; total: string }>`
        SELECT count(*) AS n, coalesce(sum(estimated_cost_usd), 0) AS total FROM econ.ai_usage_ledger
         WHERE call_key = ${callKey}`.execute(db())
    ).rows[0];
    return { n: Number(row?.n ?? 0), total: Number(row?.total ?? 0) };
  };
  const ledger = (sessionId: string) => ledgerByKey(voiceCallKey(sessionId));
  const unattributedLedger = (conversationId: string) => ledgerByKey(unattributedCallKey(conversationId));

  const eventually = async <T>(probe: () => Promise<T | null>, tries = 100): Promise<T | null> => {
    for (let i = 0; i < tries; i += 1) {
      const v = await probe();
      if (v !== null) return v;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  };

  const vendorDeletedAt = (sessionId: string) =>
    eventually(async () => {
      const row = await db()
        .selectFrom('intake.intake_session')
        .select('vendor_deleted_at')
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow();
      return row.vendor_deleted_at;
    });

  /** The durable vendor purge of an unattributed conversation was enqueued AND the vendor no longer holds it. */
  const purged = async (conversationId: string) => {
    const workflowId = `voice-vendor-purge:${conversationId}:unattributed`;
    // dbos_core belongs to the dbos_sys role: the application role cannot read it, so the probe goes through admin SQL
    const enqueued = {
      n: adminSql(`SELECT count(*) FROM dbos_core.workflow_status WHERE workflow_uuid = '${workflowId}'`),
    };
    const gone = await eventually(() =>
      Promise.resolve(harness().runtime.adapters.voiceFake.isDeleted(conversationId) ? true : null),
    );
    return Number(enqueued.n) === 1 && gone === true;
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
    return call(harness(), 'POST', '/api/v1/webhooks/elevenlabs/post-call', {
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

  return {
    releaseAll,
    expire,
    voiceAgain,
    startVoice,
    quota,
    ledger,
    unattributedLedger,
    vendorDeletedAt,
    purged,
    postCall,
  };
}

/** Captures the structured operational events the core writes (`console.warn` JSON lines). */
export function captureEvents() {
  const events: Array<Record<string, unknown>> = [];
  const spy = vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
    if (typeof line !== 'string') return;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null) events.push(parsed as Record<string, unknown>);
    } catch {
      // not a structured event
    }
  });
  return {
    events,
    named: (name: string) => events.filter((e) => e['event'] === name),
    restore: () => {
      spy.mockRestore();
    },
  };
}
