import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { WebAuthnVerifierPort } from '@prometheus/infra-ports';
import { RefusalCounters, RefusalWindow, type SecurityEvent } from '../src/modules/admin/index.js';
import {
  AssertionAuditor,
  type AssertionAuditStore,
  type AuditReason,
  type Incident,
  type IncidentSinkPort,
  type StoredAssertion,
} from '../src/modules/ops/index.js';

/**
 * [T6-M-C3][P2 items 2 and 3][R-STEPUP-1 detective control, A-9 / L-5 metrics] the auditor re-verifies every stored assertion and pages a P0 on a signature that does
 * not hold; the refusal counters raise ONE P2 per burst.
 */
const challengeBytes = Buffer.from('c'.repeat(32));
const challengeB64u = challengeBytes.toString('base64url');
const challengeSha = createHash('sha256').update(challengeBytes).digest('hex');

const stored = (o: Partial<StoredAssertion> = {}): StoredAssertion => ({
  challengeSha256: challengeSha,
  purpose: 'STEP_UP',
  actionType: 'FLAG_SET',
  credentialId: Buffer.from('cred-id-0123456789'),
  clientDataJson: Buffer.from(
    JSON.stringify({ type: 'webauthn.get', challenge: challengeB64u, origin: 'https://ops.it.example.eu' }),
  ),
  authenticatorData: Buffer.alloc(37),
  signature: Buffer.alloc(70),
  publicKeyCose: Buffer.alloc(77),
  ...o,
});

function harness(rows: StoredAssertion[], verifies: boolean, storeFails = false) {
  const log: string[] = [];
  const raised: Incident[] = [];
  const verdicts: { verdict: string; reason: AuditReason }[] = [];
  const store: AssertionAuditStore = {
    unaudited: () => Promise.resolve(rows),
    recordVerdict: (_c, verdict, reason) => {
      log.push('verdict');
      if (storeFails) return Promise.reject(new Error('db down'));
      verdicts.push({ verdict, reason });
      return Promise.resolve(true);
    },
  };
  const verifier = {
    verifyAuthentication: () =>
      Promise.resolve(
        verifies
          ? { verified: true as const, newSignCount: 1 }
          : { verified: false as const, reason: 'bad signature' },
      ),
  } as unknown as WebAuthnVerifierPort;
  const incidents = {
    raise: (i: Incident) => (log.push('raise'), raised.push(i), Promise.resolve()),
  } as unknown as IncidentSinkPort;
  return {
    auditor: new AssertionAuditor({
      store,
      verifier,
      incidents,
      rpId: 'ops.it.example.eu',
      origin: 'https://ops.it.example.eu',
    }),
    log,
    raised,
    verdicts,
  };
}

describe('[R-STEPUP-1] the assertion auditor', () => {
  it('a signed assertion is PASS and raises nothing', async () => {
    const h = harness([stored()], true);
    expect(await h.auditor.run()).toEqual({ checked: 1, failed: 0 });
    expect(h.verdicts).toEqual([{ verdict: 'PASS', reason: 'SIGNATURE_VALID' }]);
    expect(h.raised).toEqual([]);
  });
  it('a signature that does not verify is FAIL and a P0 naming the challenge, the purpose and the action (no payload, no key)', async () => {
    const h = harness([stored()], false);
    expect(await h.auditor.run()).toEqual({ checked: 1, failed: 1 });
    expect(h.verdicts).toEqual([{ verdict: 'FAIL', reason: 'SIGNATURE_INVALID' }]);
    expect(h.raised).toHaveLength(1);
    expect(h.raised[0]).toMatchObject({
      priority: 'P0',
      category: 'STEP_UP_ASSERTION_INVALID',
      summary: {
        challengeSha256: challengeSha,
        purpose: 'STEP_UP',
        actionType: 'FLAG_SET',
        reason: 'SIGNATURE_INVALID',
      },
    });
  });
  it('an assertion whose credential row is gone cannot be verified: FAIL CREDENTIAL_UNKNOWN', async () => {
    const h = harness([stored({ publicKeyCose: null })], true);
    await h.auditor.run();
    expect(h.verdicts).toEqual([{ verdict: 'FAIL', reason: 'CREDENTIAL_UNKNOWN' }]);
  });
  it('clientDataJSON that does not carry the challenge the row claims is FAIL CHALLENGE_NOT_SIGNED (the verifier is not even asked)', async () => {
    const other = Buffer.from('d'.repeat(32)).toString('base64url');
    const h = harness(
      [stored({ clientDataJson: Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: other })) })],
      true,
    );
    await h.auditor.run();
    expect(h.verdicts).toEqual([{ verdict: 'FAIL', reason: 'CHALLENGE_NOT_SIGNED' }]);
  });
  it('the page comes BEFORE the verdict: when the verdict write fails the P0 is already out (control: a verdict-first order would lose it)', async () => {
    const h = harness([stored()], false, true);
    await expect(h.auditor.run()).rejects.toThrow('db down');
    expect(h.log).toEqual(['raise', 'verdict']);
    expect(h.raised).toHaveLength(1);
  });
});

describe('[A-9 / L-5] the refusal window and counters', () => {
  it('20 events inside ten minutes are quiet, the 21st is the one alarm, the 22nd is not another', () => {
    const w = new RefusalWindow();
    const results = Array.from({ length: 22 }, (_, i) => w.record(1_000 + i));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.indexOf(true)).toBe(20);
  });
  it('events older than ten minutes fall out of the window and the alarm re-arms once the burst drains', () => {
    const w = new RefusalWindow();
    for (let i = 0; i < 21; i += 1) w.record(1_000);
    expect(w.record(1_000 + 10 * 60_000 + 1)).toBe(false); // the old burst has drained: this is event 1 of a new window
    expect(w.count(1_000 + 10 * 60_000 + 1)).toBe(1);
    const later = 2_000_000;
    for (let i = 0; i < 20; i += 1) expect(w.record(later + i)).toBe(false);
    expect(w.record(later + 21)).toBe(true);
  });

  const events = (kind: SecurityEvent['kind']): SecurityEvent =>
    kind === 'LOGIN_REFUSED' ? { kind, reason: 'ASSERTION_INVALID' } : ({ kind } as SecurityEvent);

  it('21 refused logins forward every event to the log and raise ONE P2 ADMIN_REFUSAL_SPIKE; other kinds count apart', async () => {
    const forwarded: SecurityEvent[] = [];
    const raised: Incident[] = [];
    const counters = new RefusalCounters(
      { record: (e) => void forwarded.push(e) },
      { raise: (i: Incident) => (raised.push(i), Promise.resolve()) } as unknown as IncidentSinkPort,
      () => 5_000,
      () => undefined,
    );
    for (let i = 0; i < 21; i += 1) counters.record(events('LOGIN_REFUSED'));
    for (let i = 0; i < 20; i += 1) counters.record(events('RAW_EXPORT_REFUSED'));
    counters.record({ kind: 'MUTATION_THROTTLED' });
    await Promise.resolve();
    expect(forwarded).toHaveLength(42);
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({
      priority: 'P2',
      category: 'ADMIN_REFUSAL_SPIKE',
      summary: { eventKind: 'LOGIN_REFUSED', windowMinutes: 10 },
    });
    expect(JSON.stringify(raised[0])).not.toContain('ASSERTION_INVALID');
    expect(counters.snapshot()).toEqual({
      RAW_EXPORT_REFUSED: 20,
      STEP_UP_DB_TS_DISAGREE: 0,
      LOGIN_REFUSED: 21,
      BREAK_GLASS_ART9_DENIED: 0,
    });
  });
  it('a failing ticket write is a P1 log line, never an exception into the request that was being refused', async () => {
    const logs: Record<string, unknown>[] = [];
    const counters = new RefusalCounters(
      { record: () => undefined },
      { raise: () => Promise.reject(new Error('db down')) } as unknown as IncidentSinkPort,
      () => 1,
      (e) => logs.push(e),
    );
    for (let i = 0; i < 21; i += 1) counters.record({ kind: 'BREAK_GLASS_ART9_DENIED' });
    await new Promise((r) => setImmediate(r));
    expect(logs).toEqual([
      {
        event: 'ADMIN_REFUSAL_SPIKE_TICKET_FAILED',
        severity: 'P1',
        kind: 'BREAK_GLASS_ART9_DENIED',
        error: 'Error',
      },
    ]);
  });
});
