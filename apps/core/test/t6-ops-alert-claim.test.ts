import { describe, expect, it } from 'vitest';
import {
  TicketAlertDispatcher,
  type TicketAlertStore,
  type UnalertedTicket,
} from '../src/modules/ops/index.js';

const ticket = (n: number): UnalertedTicket => ({
  id: `t-${n}`,
  priority: 'P0',
  category: 'PAYMENT_STUCK',
  rollCount: 1,
  raisedByOps: false,
});

/** One shared store and claim set, as two replicas sweeping the same table at the same moment would see them. */
function replicas() {
  const stamped = new Set<string>();
  const claimed = new Set<string>();
  const sent: string[] = [];
  const store: TicketAlertStore = {
    unalerted: () => Promise.resolve([1, 2, 3].map(ticket).filter((t) => !stamped.has(t.id))),
    markAlerted: (ids) => {
      for (const id of ids) stamped.add(id);
      return Promise.resolve();
    },
  };
  const make = (name: string) =>
    new TicketAlertDispatcher({
      store,
      sink: { send: (text) => (sent.push(`${name}:${text}`), Promise.resolve()) },
      claim: (id) => Promise.resolve(!claimed.has(id) && (claimed.add(id), true)),
      release: (id) => (claimed.delete(id), Promise.resolve()),
      log: () => undefined,
    });
  return { a: make('a'), b: make('b'), sent, stamped, claimed };
}

/** [T6-M-C1][architect M-A2 F6][guardrails: SEC-05.3 ops alerts] two replicas never page the same ticket twice. */
describe('[T6-M-C1][F6] TicketAlertDispatcher claims a ticket before it pages', () => {
  it('two replicas sweeping together page each ticket exactly once', async () => {
    const { a, b, sent } = replicas();
    await Promise.all([a.run(), b.run()]);
    expect(sent).toHaveLength(3);
  });

  it('a claimed ticket whose page failed is not lost: the failed send gives its claim back, the stamp was never set, the very next sweep pages it', async () => {
    const claimed = new Set<string>();
    let fail = true;
    const stamped = new Set<string>();
    const d = new TicketAlertDispatcher({
      store: {
        unalerted: () => Promise.resolve([ticket(1)].filter((t) => !stamped.has(t.id))),
        markAlerted: (ids) => (ids.forEach((id) => stamped.add(id)), Promise.resolve()),
      },
      sink: { send: () => (fail ? Promise.reject(new Error('down')) : Promise.resolve()) },
      claim: (id) => Promise.resolve(!claimed.has(id) && (claimed.add(id), true)),
      release: (id) => (claimed.delete(id), Promise.resolve()),
      log: () => undefined,
    });
    expect(await d.run()).toEqual({ sent: 0, failed: 1 });
    fail = false;
    expect(await d.run()).toEqual({ sent: 1, failed: 0 });
  });
});
