import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { CommerceRunner, COOLDOWN_MS } from '../src/modules/commerce/index.js';
import { itConnection } from '@prometheus/db/testing';

class FakeCooldown {
  readonly started: Array<{ key: string; ms: number }> = [];
  private readonly active = new Set<string>();
  startCooldown(key: string, ms: number): Promise<boolean> {
    this.started.push({ key, ms });
    this.active.add(key);
    return Promise.resolve(true);
  }
  cooldownActive(key: string): Promise<boolean> {
    return Promise.resolve(this.active.has(key));
  }
  readonly down = { on: false };
}

const lockMiss = () => Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });

/**
 * [T4-G5][M-5][F-2] a lock miss AFTER L0 rolls back, sleeps 150-300 ms outside the transaction, retries once, then
 * 503 + Retry-After 3, and starts a 3 s per-applicant cooldown that short-circuits the next request before L0.
 */
describe('[M-5] lock-miss cooldown and F-2 retry', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectAs('app_core', itConnection('app_core'));
  });
  afterAll(async () => {
    await db?.destroy();
  });

  it('retries once after a post-L0 lock miss, starts the cooldown, answers 503 Retry-After 3; the next request never reaches L0', async () => {
    const cool = new FakeCooldown();
    const slept: number[] = [];
    const runner = new CommerceRunner(db, cool, () => undefined, {
      driverPermits: 1,
      sleep: (ms) => {
        slept.push(ms);
        return Promise.resolve();
      },
      random: () => 0.5,
    });
    const applicant = randomUUID();
    let calls = 0;
    await expect(
      runner.http(applicant, () => {
        calls += 1;
        return Promise.reject(lockMiss());
      }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', extras: { retryAfterSeconds: 3 } });
    expect(calls).toBe(2); // first attempt + exactly one retry
    expect(slept).toEqual([225]); // 150 + floor(0.5 * 150), outside the transaction
    expect(cool.started).toEqual([{ key: `l0cool:${applicant}`, ms: COOLDOWN_MS }]); // once, on the FIRST miss

    let reached = false;
    await expect(
      runner.http(applicant, () => {
        reached = true;
        return Promise.resolve();
      }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', extras: { retryAfterSeconds: 3 } });
    expect(reached).toBe(false);
    // another applicant is unaffected
    await expect(runner.http(randomUUID(), () => Promise.resolve('fine'))).resolves.toBe('fine');
  });

  it('a lock miss that recovers on the retry succeeds without a 503 (cooldown still armed once)', async () => {
    const cool = new FakeCooldown();
    const runner = new CommerceRunner(db, cool, () => undefined, {
      driverPermits: 1,
      sleep: () => Promise.resolve(),
    });
    let calls = 0;
    const out = await runner.http(randomUUID(), () => {
      calls += 1;
      return calls === 1 ? Promise.reject(lockMiss()) : Promise.resolve('second time lucky');
    });
    expect(out).toBe('second time lucky');
    expect(cool.started).toHaveLength(1);
  });

  it('[ENG-T8 P17.1] a statement timeout (57014) is the same answer to the caller as a lock miss (55P03): 503, Retry-After 3; only the lock miss is tried again here', async () => {
    const runner = new CommerceRunner(db, undefined, () => undefined, {
      driverPermits: 1,
      sleep: () => Promise.resolve(),
    });
    for (const [code, attempts] of [
      ['57014', 1],
      ['55P03', 2],
    ] as const) {
      let calls = 0;
      await expect(
        runner.http(randomUUID(), () => {
          calls += 1;
          return Promise.reject(Object.assign(new Error('canceled'), { code }));
        }),
        code,
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', extras: { retryAfterSeconds: 3 } });
      expect(calls, code).toBe(attempts);
    }
  });

  it('a cooldown store outage fails open (payments are not blocked) with a P1', async () => {
    const events: Array<Record<string, unknown>> = [];
    const broken = {
      startCooldown: () => Promise.reject(new Error('valkey down')),
      cooldownActive: () => Promise.reject(new Error('valkey down')),
    };
    const runner = new CommerceRunner(db, broken, (e) => events.push(e), { driverPermits: 1 });
    await expect(runner.http(randomUUID(), () => Promise.resolve('ok'))).resolves.toBe('ok');
    expect(events).toContainEqual(expect.objectContaining({ event: 'COOLDOWN_STORE_DOWN', severity: 'P1' }));
  });

  it('the driver permit queues a live HTTP checkout behind at most one driver transaction per process', async () => {
    const runner = new CommerceRunner(db, undefined, () => undefined, { driverPermits: 1 });
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const order: string[] = [];
    const first = runner.driver(6, async () => {
      order.push('driver-1');
      await hold;
    });
    const second = runner.driver(1, () => Promise.resolve(order.push('driver-paid')));
    const third = runner.driver(6, () => Promise.resolve(order.push('driver-refund')));
    await new Promise((r) => setTimeout(r, 100));
    expect(runner.driverQueue.queued).toBe(2);
    release();
    await Promise.all([first, second, third]);
    expect(order).toEqual(['driver-1', 'driver-paid', 'driver-refund']);
  });
});
