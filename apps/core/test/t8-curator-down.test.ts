import { describe, expect, it } from 'vitest';
import { pagesUncounted } from '../src/modules/ops/app/alert-throttle.js';
import { AUTO_RESOLVABLE_CATEGORIES } from '../src/modules/ops/app/incident.js';
import {
  CURATOR_DOWN_AFTER_MS,
  CuratorDownWatch,
  type CuratorBacklog,
  type IncidentSinkPort,
} from '../src/modules/ops/index.js';
import { OnceClaims } from './support/job-claims.js';

/** [ENG-T8 P17.2, P17.2b][ADR-S-T8-16 Decision 3] When the core says that the wiki-curator is down. */
const LIMIT_S = {
  verification: CURATOR_DOWN_AFTER_MS.verification / 1_000,
  inbox: CURATOR_DOWN_AFTER_MS.inbox / 1_000,
};

function harness() {
  const log: string[] = [];
  const raised: unknown[] = [];
  let backlog: CuratorBacklog;
  let failing = false;
  const claims = new OnceClaims();
  const watch = new CuratorDownWatch({
    source: { backlog: () => Promise.resolve(backlog) },
    incidents: {
      raise: (i: { dedupeKey: string }) => {
        if (failing) return Promise.reject(new Error('db busy'));
        raised.push(i);
        log.push(`raise ${i.dedupeKey}`);
        return Promise.resolve();
      },
      resolve: (key: unknown, reason: unknown) =>
        Promise.resolve(void log.push(`close ${String(key)} ${String(reason)}`)),
    } as unknown as IncidentSinkPort,
    claims,
  });
  const empty = { pending: 0, oldestAgeS: 0 };
  return {
    log,
    raised,
    claims,
    fail: (v: boolean) => void (failing = v),
    /** One run of the watch over the given ages (absent: nothing pending in that queue); `urgent` is the age of the oldest urgent quarantine of the inbox. */
    at: (ages: { verification?: number; inbox?: number; urgent?: number }) => {
      const queue = (age?: number) => (age === undefined ? empty : { pending: 3, oldestAgeS: age });
      backlog = {
        verification: queue(ages.verification),
        inbox: { ...queue(ages.inbox), oldestUrgentAgeS: ages.urgent ?? 0 },
      };
      return watch.run();
    },
  };
}

describe('[ENG-T8 P17.2] CURATOR_DOWN', () => {
  it('a verification request unanswered for 15 minutes is one P1 with the age and the size of the backlog; one second less is none', async () => {
    const h = harness();
    await h.at({ verification: LIMIT_S.verification - 1 });
    expect(h.raised).toEqual([]);
    await h.at({ verification: LIMIT_S.verification });
    expect(h.raised).toEqual([
      {
        priority: 'P1',
        category: 'CURATOR_DOWN',
        dedupeKey: 'curator-down:P1',
        summary: {
          late: ['verification'],
          verificationPending: 3,
          verificationOldestAgeS: LIMIT_S.verification,
          inboxPending: 0,
          inboxOldestAgeS: 0,
        },
      },
    ]);
    await h.at({ verification: LIMIT_S.verification + 60 }); // still down at the next sweep: the page is out
    expect(h.raised).toHaveLength(1);
  });

  it('CONTROL: an empty backlog and a young one raise nothing and close the ticket; the next outage pages at once', async () => {
    const h = harness();
    await h.at({ verification: LIMIT_S.verification });
    h.log.length = 0;
    await h.at({});
    expect(h.log).toEqual(['close curator-down:P0 BACKLOG_CLEARED', 'close curator-down:P1 BACKLOG_CLEARED']);
    await h.at({ verification: LIMIT_S.verification });
    expect(h.raised).toHaveLength(2);
  });

  it('a page that could not be raised is raised by the next sweep, not an hour later', async () => {
    const h = harness();
    h.fail(true);
    await expect(h.at({ verification: LIMIT_S.verification })).rejects.toThrow('db busy');
    h.fail(false);
    await h.at({ verification: LIMIT_S.verification });
    expect(h.raised).toHaveLength(1);
  });

  it('the core may close the ticket itself, and the P1 counts in the budget like any P1 that is not about the ops plane', () => {
    expect(AUTO_RESOLVABLE_CATEGORIES.has('CURATOR_DOWN')).toBe(true);
    const ticket = { id: 't', priority: 'P1', category: 'CURATOR_DOWN', raisedByOps: false };
    expect(pagesUncounted(ticket)).toBe(false);
  });
});

describe('[ENG-T8 P17.2b] CURATOR_DOWN watches the back-office inbox', () => {
  it('a request pending for 5 minutes is a P1 that names the inbox; one second less is none, and so is a verification request of that age', async () => {
    const h = harness();
    await h.at({ inbox: LIMIT_S.inbox - 1, verification: LIMIT_S.inbox });
    expect(h.raised).toEqual([]);
    await h.at({ inbox: LIMIT_S.inbox });
    expect(h.raised).toMatchObject([
      { priority: 'P1', summary: { late: ['inbox'], inboxPending: 3, inboxOldestAgeS: LIMIT_S.inbox } },
    ]);
  });

  it('both queues late: one ticket that names both', async () => {
    const h = harness();
    await h.at({ inbox: LIMIT_S.inbox, verification: LIMIT_S.verification });
    expect(h.raised).toMatchObject([{ priority: 'P1', summary: { late: ['verification', 'inbox'] } }]);
  });

  it('an urgent quarantine of 5 minutes is a P0, alone or behind an older normal request; CONTROL: one second less stays the P1 of whatever else is late', async () => {
    const levelOf = async (ages: Parameters<ReturnType<typeof harness>['at']>[0]) => {
      const h = harness();
      await h.at(ages);
      return h.raised;
    };
    const p0 = [{ priority: 'P0', dedupeKey: 'curator-down:P0' }];
    const p1 = [{ priority: 'P1', dedupeKey: 'curator-down:P1' }];
    expect(await levelOf({ inbox: LIMIT_S.inbox, urgent: LIMIT_S.inbox })).toMatchObject(p0);
    expect(await levelOf({ inbox: 400, urgent: LIMIT_S.inbox })).toMatchObject(p0);
    expect(await levelOf({ inbox: 400, urgent: LIMIT_S.inbox - 1 })).toMatchObject(p1);
    const young = LIMIT_S.inbox - 1;
    expect(await levelOf({ inbox: young, urgent: young, verification: LIMIT_S.verification })).toMatchObject(
      p1,
    );
  });

  it('a P1 that becomes a P0 pages at once although the hour of the P1 runs, and replaces its ticket; if the P0 cannot be raised the P1 stays open', async () => {
    const h = harness();
    await h.at({ verification: LIMIT_S.verification });
    h.log.length = 0;
    h.fail(true);
    await expect(h.at({ verification: 1_000, inbox: 400, urgent: 400 })).rejects.toThrow('db busy');
    expect(h.log).toEqual([]);
    h.fail(false);
    await h.at({ verification: 1_000, inbox: 400, urgent: 400 });
    expect(h.log).toEqual(['raise curator-down:P0', 'close curator-down:P1 LEVEL_CHANGED']);
  });

  it('the claim of the P0 is held but its ticket was never raised (a run that ended in between): the open P1 stays, so there is never no ticket', async () => {
    const h = harness();
    await h.at({ verification: LIMIT_S.verification });
    await h.claims.claim('curator-down-watch:p0');
    h.log.length = 0;
    const urgent = { verification: 1_000, inbox: 400, urgent: 400 };
    await h.at(urgent);
    expect(h.log).toEqual([]);
    await h.claims.release('curator-down-watch:p0'); // its hour is over
    await h.at(urgent);
    expect(h.log).toEqual(['raise curator-down:P0', 'close curator-down:P1 LEVEL_CHANGED']);
  });
});
