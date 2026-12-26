import { describe, expect, it } from 'vitest';
import { TicketAlertDispatcher, type AlertThrottle, type UnalertedTicket } from '../src/modules/ops/index.js';

const p1 = (n: number): UnalertedTicket => ({
  id: `t-${n}`,
  priority: 'P1',
  category: 'X_PROBE',
  rollCount: n,
  raisedByOps: false,
});

/** Two owed tickets; `fails` names the step that throws for the first of them; `channelDown` refuses every page. */
function world(fails: 'claim' | 'decide' | 'markAlerted' | 'nothing', channelDown = false) {
  const sent: string[] = [];
  const stamped: string[] = [];
  const released: string[] = [];
  const logged: unknown[] = [];
  let digests = 0;
  const lockHeld = (step: string, id: string): Promise<void> =>
    step === fails && id === 't-1' ? Promise.reject(new Error(`${step} of t-1`)) : Promise.resolve();
  const throttle: AlertThrottle = {
    decide: (t) => lockHeld('decide', t.id).then(() => 'SEND' as const),
    giveBack: () => Promise.resolve(),
    sendDueDigests: () => Promise.resolve((digests += 1)),
    purge: () => Promise.resolve(0),
  };
  const dispatcher = new TicketAlertDispatcher({
    store: {
      unalerted: () => Promise.resolve([p1(1), p1(2)]),
      claim: (id) => lockHeld('claim', id).then(() => true),
      release: (id) => (released.push(id), Promise.resolve()),
      markAlerted: async (id) => {
        await lockHeld('markAlerted', id);
        stamped.push(id);
      },
    },
    sink: {
      send: (text) =>
        channelDown ? Promise.reject(new Error('channel down')) : (sent.push(text), Promise.resolve()),
    },
    log: (event) => logged.push(event),
    throttle,
  });
  return { dispatcher, sent, stamped, released, logged, digests: () => digests };
}

/** [ENG-T8][ARCHITECT-0045-C1-RULING 2.5 and its ADDENDUM 1] the ops-api login can hold the lock of one ticket: that costs one page, not the pass. The job still fails, as on a throttle outage. */
describe('[ENG-T8][0045-19] a ticket whose claim, verdict or stamp fails does not stop the next one', () => {
  const LOGGED = [{ event: 'OPS_ALERT_TICKET_FAILED', severity: 'P2', error: 'Error' }];

  it('test 19: decide throws for the first ticket: its claim is given back, the second is paged and stamped, the digests go out, then the run fails with the first error', async () => {
    const w = world('decide');
    await expect(w.dispatcher.run()).rejects.toThrow('decide of t-1');
    expect(w.sent).toHaveLength(1);
    expect(w.stamped).toEqual(['t-2']);
    expect(w.released).toEqual(['t-1']);
    expect(w.digests()).toBe(1);
    expect(w.logged).toEqual(LOGGED);
  });

  it('test 19: markAlerted throws for the first ticket: its page is out and its claim stays, the second is paged and stamped, then the run fails with the first error', async () => {
    const w = world('markAlerted');
    await expect(w.dispatcher.run()).rejects.toThrow('markAlerted of t-1');
    expect(w.sent).toHaveLength(2);
    expect(w.stamped).toEqual(['t-2']);
    expect(w.released).toEqual([]);
    expect(w.digests()).toBe(1);
    expect(w.logged).toEqual(LOGGED);
  });

  it('a claim that throws costs the first ticket its page in this pass, and nothing else', async () => {
    const w = world('claim');
    await expect(w.dispatcher.run()).rejects.toThrow('claim of t-1');
    expect(w.stamped).toEqual(['t-2']);
    expect(w.logged).toEqual(LOGGED);
  });

  it('[ENG-T8 P17.1] test 8: a channel that fails after a ticket error ends the pass with that first error, not with { failed: 1 }; CONTROL: a channel failure alone is reported, not thrown', async () => {
    const w = world('decide', true);
    await expect(w.dispatcher.run()).rejects.toThrow('decide of t-1');
    expect(w.released).toEqual(['t-1', 't-2']);
    expect(await world('nothing', true).dispatcher.run()).toEqual({ sent: 0, failed: 1 });
  });
});
