import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { WebAuthnVerifierPort } from '@prometheus/infra-ports';
import {
  L0_HELD_MS,
  L0_HELD_SAMPLES,
  L0_WATCHDOG_INTERVAL_MS,
  L0_WINDOW_SAMPLES,
  OpsL0Watchdog,
  StepUpVerifier,
  type Incident,
  type IncidentSinkPort,
  type OpsL0Holder,
  type SubmittedStepUp,
} from '../src/modules/ops/index.js';

/** [ENG-T8 P13b][M-2, D-1] the two security jobs of the core, without a database: what they decide, in what order, and what they page. */
const sinkOf = (raised: Incident[], log: string[] = []): IncidentSinkPort =>
  ({
    raise: (i: Incident) => (log.push('raise'), raised.push(i), Promise.resolve()),
  }) as unknown as IncidentSinkPort;

describe('[M-2] the step-up verifier', () => {
  const challenge = Buffer.from('c'.repeat(32));
  const submitted = (o: Partial<SubmittedStepUp> = {}): SubmittedStepUp => ({
    challengeSha256: createHash('sha256').update(challenge).digest('hex'),
    actionType: 'PROMO_MINT',
    credentialId: Buffer.from('cred-id-0123456789'),
    clientDataJson: Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge: challenge.toString('base64url') }),
    ),
    authenticatorData: Buffer.alloc(37),
    signature: Buffer.alloc(70),
    publicKeyCose: Buffer.alloc(77),
    ...o,
  });
  function harness(rows: readonly SubmittedStepUp[], verifies: boolean, recordFails = false) {
    const log: string[] = [];
    const raised: Incident[] = [];
    const recorded: string[] = [];
    const run = () =>
      new StepUpVerifier({
        store: {
          pending: () => Promise.resolve(rows),
          record: (_s, verdict, reason) => {
            log.push('record');
            if (recordFails) return Promise.reject(new Error('db down'));
            recorded.push(`${verdict}|${reason}`);
            return Promise.resolve();
          },
          purge: () => Promise.resolve(0),
        },
        verifier: {
          verifyAuthentication: () =>
            Promise.resolve(
              verifies ? { verified: true, newSignCount: 1 } : { verified: false, reason: 'x' },
            ),
        } as unknown as WebAuthnVerifierPort,
        incidents: sinkOf(raised, log),
        rpId: 'ops.it.example.eu',
        origin: 'https://ops.it.example.eu',
      }).run();
    return { run, log, raised, recorded };
  }

  it('a signed submission is a PASS and pages nothing', async () => {
    const h = harness([submitted()], true);
    expect(await h.run()).toEqual({ passed: 1, failed: 0 });
    expect(h.recorded).toEqual(['PASS|SIGNATURE_VALID']);
    expect(h.raised).toEqual([]);
  });

  it('a bad signature, a revoked credential and another challenge are each a FAIL, and a P0 under ONE key however many there are', async () => {
    const other = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: 'd'.repeat(43) }));
    const h = harness(
      [submitted(), submitted({ publicKeyCose: null }), submitted({ clientDataJson: other })],
      false,
    );
    expect(await h.run()).toEqual({ passed: 0, failed: 3 });
    expect(h.recorded).toEqual([
      'FAIL|SIGNATURE_INVALID',
      'FAIL|CREDENTIAL_UNKNOWN',
      'FAIL|CHALLENGE_NOT_SIGNED',
    ]);
    expect(h.raised.map((i) => `${i.priority} ${i.category} ${i.dedupeKey}`)).toEqual(
      Array.from({ length: 3 }, () => 'P0 STEP_UP_ASSERTION_INVALID stepup-submission-fail:ops-api'),
    );
  });

  it('a refused submission is paged BEFORE it is recorded, so a crash between the two repeats the page and never loses it', async () => {
    const h = harness([submitted()], false, true);
    await expect(h.run()).rejects.toThrow('db down');
    expect(h.log).toEqual(['raise', 'record']);
  });
});

describe('[D-1] the L0 watchdog', () => {
  function harness(ends: (pid: number) => boolean = () => true) {
    const raised: Incident[] = [];
    const ended: number[] = [];
    let held: readonly OpsL0Holder[] = [];
    let nowMs = Date.parse('2026-12-24T00:00:00Z');
    let failing = false;
    const watch = new OpsL0Watchdog({
      sessions: {
        holders: () => (failing ? Promise.reject(new Error('db down')) : Promise.resolve(held)),
        terminate: (pid) => (ended.push(pid), Promise.resolve(ends(pid))),
      },
      incidents: sinkOf(raised),
      now: () => new Date(nowMs),
      log: () => undefined,
    });
    return {
      raised,
      ended,
      fail: (v: boolean) => void (failing = v),
      /** `n` looks, `everyMs` apart, at sessions that hold L0 in one and the same `transaction`. */
      async looks(
        n: number,
        pids: readonly number[],
        transaction = '3/14',
        everyMs = L0_WATCHDOG_INTERVAL_MS,
      ) {
        held = pids.map((pid) => ({ pid, transaction }));
        for (let i = 0; i < n; i += 1) {
          nowMs += everyMs;
          await watch.run();
        }
      },
      watch,
    };
  }

  it('a session is ended at its fifth look in a row; one look without it starts over; two sessions are counted apart', async () => {
    const h = harness();
    await h.looks(L0_HELD_SAMPLES - 1, [7]);
    await h.looks(1, []);
    await h.looks(L0_HELD_SAMPLES - 1, [7, 8]);
    expect(h.ended).toEqual([]);
    await h.looks(1, [7]);
    expect(h.ended).toEqual([7]);
    expect(h.raised.map((i) => `${i.priority} ${i.category}`)).toEqual(['P1 OPS_L0_HOLDER_TERMINATED']);
  });

  it('[R5-L1] a session that takes L0 in one transaction after another is never ended, however many looks find it; FAILING CONTROL: judged by its pid alone (one name for every transaction) it is', async () => {
    const h = harness();
    for (let i = 0; i < 20; i += 1) await h.looks(1, [7], `3/${i}`);
    expect(h.ended).toEqual([]);
    const control = harness();
    for (let i = 0; i < 20; i += 1) await control.looks(1, [7], 'pid only');
    expect(control.ended[0]).toBe(7);
  });

  it('[R5 L-2] five looks closer together than 20 s end nothing; the look that completes the 20 s does', async () => {
    const h = harness();
    await h.looks(1, [7]);
    await h.looks(L0_HELD_SAMPLES - 1, [7], '3/14', L0_HELD_MS / 4 - 1);
    expect(h.ended).toEqual([]);
    await h.looks(1, [7], '3/14', 4);
    expect(h.ended).toEqual([7]);
  });

  it('[R5 L-3] two core replicas that end the same holder raise ONE page: the key is the session and its transaction, not the time', async () => {
    const [a, b] = [harness(), harness()];
    await a.looks(L0_HELD_SAMPLES, [7]);
    await b.looks(1, []);
    await b.looks(L0_HELD_SAMPLES, [7]);
    expect(a.raised.map((i) => i.dedupeKey)).toEqual(['ops-l0-terminated:7:3/14']);
    expect(b.raised.map((i) => i.dedupeKey)).toEqual(a.raised.map((i) => i.dedupeKey));
  });

  it('a session that let go between the look and the act is neither counted nor paged', async () => {
    const h = harness(() => false);
    await h.looks(L0_HELD_SAMPLES, [7]);
    expect(h.ended).toEqual([7]);
    expect(h.raised).toEqual([]);
  });

  it('a look that fails neither ends a streak nor extends one', async () => {
    const h = harness();
    await h.looks(L0_HELD_SAMPLES - 1, [7]);
    h.fail(true);
    await expect(h.watch.run()).rejects.toThrow('db down');
    h.fail(false);
    expect(h.ended).toEqual([]);
    await h.looks(1, [7]);
    expect(h.ended).toEqual([7]);
  });

  it('sessions that pass the lock on, each too short to be ended, are a P0 once L0 was theirs in half the looks of five minutes, and not one look earlier', async () => {
    const h = harness();
    for (let i = 0; i < L0_WINDOW_SAMPLES / 2 - 1; i += 1) await h.looks(1, [100 + i]);
    expect(h.raised).toEqual([]);
    await h.looks(1, [999]);
    expect(h.raised.map((i) => `${i.priority} ${i.category}`)).toEqual(['P0 OPS_L0_HOGGED']);
    await h.looks(1, [998]); // the next page needs a new half window
    expect(h.raised).toHaveLength(1);
  });

  it('honest use, held in fewer than half of the looks, never pages', async () => {
    const h = harness();
    for (let i = 0; i < 200; i += 1) {
      await h.looks(1, [i]);
      await h.looks(2, []);
    }
    expect(h.raised).toEqual([]);
  });
});
