import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runTx } from '@prometheus/db';
import { CommerceRunner, WORKFLOW_LANE } from '../src/modules/commerce/index.js';
import { openHarness, type Harness } from './support/core-it.js';

/**
 * [T5-G4][TECH_CONSULT-11 Q2] the workflow lane: L0 serialises every COMMERCE transaction, so a fan-out of workflow steps
 * would park one pooled connection per step behind it; the lane bounds how many can wait (2 permits) and keeps the rest
 * queued in memory (queue 64, 3 s), never in the pool, and never on the HTTP or driver gate.
 */
describe('[T5-G4][Q2] CommerceRunner.workflow lane', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  const hold = () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { gate, release };
  };

  /** Connections of this process that are waiting for the L0 advisory lock right now. */
  const waitingOnL0 = async (): Promise<number> => {
    const r = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM pg_stat_activity
       WHERE application_name = 'core' AND wait_event_type = 'Lock' AND wait_event = 'advisory'`.execute(
      h.runtime.db,
    );
    return Number(r.rows[0]?.n ?? 0);
  };

  it('6 concurrent workflow steps: one holds L0, at most one more waits on it inside its permit, 4 queue in memory; the driver gate stays empty', async () => {
    const runner = h.runtime.commerce.runner;
    const { gate, release } = hold();
    const started: number[] = [];
    const steps = Array.from({ length: 6 }, (_v, i) =>
      runner.workflow(async () => {
        started.push(i);
        await gate;
        return i;
      }),
    );
    await new Promise((r) => setTimeout(r, 500));
    expect(runner.workflowQueue.queued).toBe(4);
    expect(started).toHaveLength(1); // L0 admits ONE transaction at a time
    expect(await waitingOnL0()).toBeLessThanOrEqual(WORKFLOW_LANE.permits - 1);
    expect(runner.driverQueue.queued).toBe(0);
    release();
    expect((await Promise.all(steps)).sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect(runner.workflowQueue.queued).toBe(0);
  }, 30_000);

  it('control: without the lane (a plain runTx per step) every step parks a pooled connection on L0', async () => {
    const { gate, release } = hold();
    const steps = Array.from({ length: 6 }, () =>
      runTx(h.runtime.db, 'COMMERCE', async () => {
        await gate;
      }),
    );
    await new Promise((r) => setTimeout(r, 500));
    const waiting = await waitingOnL0();
    release();
    await Promise.all(steps);
    expect(waiting).toBeGreaterThanOrEqual(4);
  }, 30_000);

  it('a full lane queue refuses with the untouched SemaphoreTimeoutError the durable step retries', async () => {
    const runner = new CommerceRunner(h.runtime.db, undefined, () => undefined, { driverPermits: 1 });
    const { gate, release } = hold();
    const running = Array.from({ length: WORKFLOW_LANE.permits + WORKFLOW_LANE.maxQueue }, () =>
      runner.workflow(() => gate).catch((e: unknown) => e),
    );
    await new Promise((r) => setTimeout(r, 200));
    await expect(runner.workflow(() => Promise.resolve(1))).rejects.toMatchObject({
      name: 'SemaphoreTimeoutError',
    });
    release();
    await Promise.all(running);
  }, 60_000);
});
