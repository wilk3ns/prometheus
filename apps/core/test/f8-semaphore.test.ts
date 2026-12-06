import { describe, expect, it } from 'vitest';
import { PrioritySemaphore, SemaphoreTimeoutError, HTTP_SEMAPHORE } from '../src/modules/commerce/index.js';

const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => {
    open = r;
  });
  return { p, open };
};

/** [T4-G5][F-8] bounded semaphore: 8 active / 32 queued / 2.5 s wait; driver permits grant by kind priority. */
describe('[F-8] PrioritySemaphore', () => {
  it('the HTTP bounds are the specified ones', () => {
    expect(HTTP_SEMAPHORE).toEqual({ maxActive: 8, maxQueue: 32, queueTimeoutMs: 2500 });
  });

  it('runs at most `permits` at once, queues up to maxQueue and refuses the next with SemaphoreTimeoutError', async () => {
    const s = new PrioritySemaphore(8, 32, 5_000);
    const g = gate();
    let running = 0;
    let peak = 0;
    const work = async () => {
      running += 1;
      peak = Math.max(peak, running);
      await g.p;
      running -= 1;
    };
    const all = Array.from({ length: 40 }, () => s.run(0, work));
    await new Promise((r) => setTimeout(r, 20));
    expect(running).toBe(8);
    expect(s.queued).toBe(32);
    await expect(s.run(0, work)).rejects.toBeInstanceOf(SemaphoreTimeoutError); // the 41st: queue full
    g.open();
    await Promise.all(all);
    expect(peak).toBe(8);
    expect(s.queued).toBe(0);
  });

  it('a waiter that waits longer than the cap is refused (queue timeout), and its slot leaves the queue', async () => {
    const s = new PrioritySemaphore(1, 4, 40);
    const g = gate();
    const holder = s.run(0, () => g.p);
    await expect(s.run(0, () => Promise.resolve())).rejects.toBeInstanceOf(SemaphoreTimeoutError);
    expect(s.queued).toBe(0);
    g.open();
    await holder;
  });

  it('grants waiters in (priority, arrival) order: ORDER_PAID / DISPUTE before refunds, FIFO within a priority', async () => {
    const s = new PrioritySemaphore(1, 16, 5_000);
    const g = gate();
    const order: string[] = [];
    const holder = s.run(0, () => g.p);
    const waits = [
      s.run(6, () => Promise.resolve(order.push('refund-a'))),
      s.run(1, () => Promise.resolve(order.push('paid'))),
      s.run(6, () => Promise.resolve(order.push('refund-b'))),
      s.run(2, () => Promise.resolve(order.push('dispute'))),
    ];
    g.open();
    await Promise.all([holder, ...waits]);
    expect(order).toEqual(['paid', 'dispute', 'refund-a', 'refund-b']);
  });

  it('releases the permit when the work throws (no permit leak)', async () => {
    const s = new PrioritySemaphore(1, 4, 100);
    await expect(s.run(0, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(s.run(0, () => Promise.resolve('ok'))).resolves.toBe('ok');
  });
});
