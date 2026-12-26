import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { WebAuthnVerifierPort } from '@prometheus/infra-ports';
import {
  OPS_LOCK_HELD_MS,
  OPS_LOCK_HELD_SAMPLES,
  OPS_LOCK_WATCHDOG_INTERVAL_MS,
  OPS_LOCK_WINDOW_SAMPLES,
  OpsLockWatchdog,
  StepUpVerifier,
  type Incident,
  type IncidentSinkPort,
  type OpsLockHolder,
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

describe('[D-1][ENG-T8 P17.2] the ops lock watchdog', () => {
  function harness(ends: (pid: number) => boolean = () => true) {
    const raised: Incident[] = [];
    const ended: number[] = [];
    let held: readonly OpsLockHolder[] = [];
    let nowMs = Date.parse('2026-12-24T00:00:00Z');
    let failing = false;
    const watch = new OpsLockWatchdog({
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
      /** `n` looks, `everyMs` apart, at sessions that hold a lock (an advisory one, unless told otherwise), each found in `transaction`. */
      async looks(
        n: number,
        pids: readonly number[],
        transaction = '3/14',
        everyMs = OPS_LOCK_WATCHDOG_INTERVAL_MS,
        advisory = true,
      ) {
        held = pids.map((pid) => ({ pid, transaction, advisory }));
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
    await h.looks(OPS_LOCK_HELD_SAMPLES - 1, [7]);
    await h.looks(1, []);
    await h.looks(OPS_LOCK_HELD_SAMPLES - 1, [7, 8]);
    expect(h.ended).toEqual([]);
    await h.looks(1, [7]);
    expect(h.ended).toEqual([7]);
    expect(h.raised.map((i) => `${i.priority} ${i.category}`)).toEqual(['P1 OPS_LOCK_HOLDER_TERMINATED']);
  });

  it('[C2-H2] rule ADVISORY judges the session, not its transaction: found in another transaction at each of five looks over 20 s it is ended, at four of them it is not', async () => {
    const h = harness();
    for (let i = 0; i < OPS_LOCK_HELD_SAMPLES - 1; i += 1) await h.looks(1, [7], `3/${i}`);
    expect(h.ended).toEqual([]);
    await h.looks(1, [7], '3/4');
    expect(h.ended).toEqual([7]);
    expect(h.raised.map((i) => i.summary)).toEqual([
      { pid: 7, rule: 'ADVISORY', samples: 5, transactions: 5 },
    ]);
  });

  it('the page counts the DIFFERENT transactions: a session-level holder is idle (the same name) at most looks', async () => {
    const h = harness();
    for (const transaction of ['3/0', '3/14', '3/0', '3/15', '3/0']) await h.looks(1, [7], transaction);
    expect(h.raised.map((i) => i.summary)).toEqual([
      { pid: 7, rule: 'ADVISORY', samples: 5, transactions: 3 },
    ]);
  });

  it('[R5 L-2] five looks closer together than 20 s end nothing; the look that completes the 20 s does', async () => {
    const h = harness();
    await h.looks(1, [7]);
    await h.looks(OPS_LOCK_HELD_SAMPLES - 1, [7], '3/14', OPS_LOCK_HELD_MS / 4 - 1);
    expect(h.ended).toEqual([]);
    await h.looks(1, [7], '3/14', 4);
    expect(h.ended).toEqual([7]);
  });

  it('[R5 L-3] two core replicas that end the same holder in the same minute raise ONE page; the pid handed out again later is another one', async () => {
    const [a, b, later] = [harness(), harness(), harness()];
    await a.looks(OPS_LOCK_HELD_SAMPLES, [7]);
    await b.looks(1, []);
    await b.looks(OPS_LOCK_HELD_SAMPLES, [7]);
    await later.looks(60_000 / OPS_LOCK_WATCHDOG_INTERVAL_MS, []);
    await later.looks(OPS_LOCK_HELD_SAMPLES, [7]);
    const minute = Date.parse('2026-12-24T00:00:00Z') / 60_000;
    const keys = [a, b, later].map((h) => h.raised.map((i) => i.dedupeKey));
    expect(keys).toEqual([
      [`ops-lock-terminated:7:${minute}`],
      [`ops-lock-terminated:7:${minute}`],
      [`ops-lock-terminated:7:${minute + 1}`],
    ]);
  });

  /** Looks at session 7 without an advisory lock (row locks, a table read), in each of `transactions`. */
  const plain = async (h: ReturnType<typeof harness>, transactions: readonly string[]): Promise<void> => {
    for (const transaction of transactions)
      await h.looks(1, [7], transaction, OPS_LOCK_WATCHDOG_INTERVAL_MS, false);
  };

  it('[P17.2] rule TRANSACTION: one transaction that holds any lock at five looks over 20 s is ended, and the page names the rule', async () => {
    const h = harness();
    await plain(h, ['3/14', '3/14', '3/14', '3/14']);
    expect(h.ended).toEqual([]);
    await plain(h, ['3/14']);
    expect(h.ended).toEqual([7]);
    expect(h.raised.map((i) => i.summary)).toEqual([
      { pid: 7, rule: 'TRANSACTION', samples: 5, transactions: 1 },
    ]);
  });

  it('[P17.2] a session without an advisory lock whose transaction changes starts over: any number of short transactions ends nothing, and is the P0 after half a window', async () => {
    const h = harness();
    await plain(
      h,
      Array.from({ length: OPS_LOCK_WINDOW_SAMPLES / 2 }, (_, i) => `3/${Math.floor(i / 4)}`), // four looks in each
    );
    expect(h.ended).toEqual([]);
    expect(h.raised.map((i) => `${i.priority} ${i.category}`)).toEqual(['P0 OPS_LOCK_HOGGED']);
  });

  it('[P17.2] one look without the advisory lock ends the streak of rule ADVISORY, although the session still holds something', async () => {
    const h = harness();
    for (let i = 0; i < 4; i += 1) await h.looks(1, [7], `3/${i}`);
    await plain(h, ['3/4']);
    for (let i = 5; i < 9; i += 1) await h.looks(1, [7], `3/${i}`);
    expect(h.ended).toEqual([]);
    await h.looks(1, [7], '3/9');
    expect(h.ended).toEqual([7]);
  });

  it('[P17.2] every holder is ended before the first page is raised, and a page that cannot be raised costs no other: the look then fails', async () => {
    const order: string[] = [];
    let nowMs = 0;
    const watch = new OpsLockWatchdog({
      sessions: {
        holders: () =>
          Promise.resolve([7, 8].map((pid) => ({ pid, transaction: `3/${pid}`, advisory: false }))),
        terminate: (pid) => (order.push(`end ${pid}`), Promise.resolve(true)),
      },
      incidents: {
        raise: (i: { summary: { pid: number } }) => {
          order.push(`page ${i.summary.pid}`);
          return i.summary.pid === 7 ? Promise.reject(new Error('busy')) : Promise.resolve();
        },
      } as unknown as IncidentSinkPort,
      now: () => new Date((nowMs += OPS_LOCK_WATCHDOG_INTERVAL_MS)),
      log: () => undefined,
    });
    for (let i = 1; i < OPS_LOCK_HELD_SAMPLES; i += 1) await watch.run();
    await expect(watch.run()).rejects.toThrow('busy');
    expect(order).toEqual(['end 7', 'end 8', 'page 7', 'page 8']);
  });

  it('a session that let go between the look and the act is neither counted nor paged', async () => {
    const h = harness(() => false);
    await h.looks(OPS_LOCK_HELD_SAMPLES, [7]);
    expect(h.ended).toEqual([7]);
    expect(h.raised).toEqual([]);
  });

  it('a look that fails neither ends a streak nor extends one', async () => {
    const h = harness();
    await h.looks(OPS_LOCK_HELD_SAMPLES - 1, [7]);
    h.fail(true);
    await expect(h.watch.run()).rejects.toThrow('db down');
    h.fail(false);
    expect(h.ended).toEqual([]);
    await h.looks(1, [7]);
    expect(h.ended).toEqual([7]);
  });

  it('sessions that pass the lock on, each too short to be ended, are a P0 once a lock was theirs in half the looks of five minutes, and not one look earlier', async () => {
    const h = harness();
    for (let i = 0; i < OPS_LOCK_WINDOW_SAMPLES / 2 - 1; i += 1) await h.looks(1, [100 + i]);
    expect(h.raised).toEqual([]);
    await h.looks(1, [999]);
    expect(h.raised.map((i) => `${i.priority} ${i.category}`)).toEqual(['P0 OPS_LOCK_HOGGED']);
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
