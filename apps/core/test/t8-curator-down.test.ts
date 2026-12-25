import { describe, expect, it } from 'vitest';
import { pagesUncounted } from '../src/modules/ops/app/alert-throttle.js';
import { AUTO_RESOLVABLE_CATEGORIES } from '../src/modules/ops/app/incident.js';
import {
  CURATOR_DOWN_AFTER_MS,
  CuratorDownWatch,
  type IncidentSinkPort,
  type VerificationBacklog,
} from '../src/modules/ops/index.js';
import { OnceClaims } from './support/job-claims.js';

/** [ENG-T8 P17.2][ADR-S-T8-16 Decision 3] When the core says that the wiki-curator is down. */
const LIMIT_S = CURATOR_DOWN_AFTER_MS / 1_000;

function harness() {
  const raised: unknown[] = [];
  const resolved: unknown[] = [];
  let backlog: VerificationBacklog = { pending: 0, oldestAgeS: 0 };
  let failing = false;
  const watch = new CuratorDownWatch({
    source: { backlog: () => Promise.resolve(backlog) },
    incidents: {
      raise: (i: unknown) =>
        failing ? Promise.reject(new Error('db busy')) : Promise.resolve(void raised.push(i)),
      resolve: (key: unknown, reason: unknown) =>
        Promise.resolve(void resolved.push(`${String(key)} ${String(reason)}`)),
    } as unknown as IncidentSinkPort,
    claims: new OnceClaims(),
  });
  return {
    raised,
    resolved,
    fail: (v: boolean) => void (failing = v),
    at: (oldestAgeS: number, pending = 1) => {
      backlog = { pending, oldestAgeS };
      return watch.run();
    },
  };
}

describe('[ENG-T8 P17.2] CURATOR_DOWN', () => {
  it('a request unanswered for 15 minutes is one P1 with the age and the size of the backlog; one second less is none', async () => {
    const h = harness();
    await h.at(LIMIT_S - 1);
    expect(h.raised).toEqual([]);
    expect(await h.at(LIMIT_S, 3)).toEqual({ pending: 3, oldestAgeS: LIMIT_S });
    expect(h.raised).toEqual([
      {
        priority: 'P1',
        category: 'CURATOR_DOWN',
        dedupeKey: 'curator-down:wiki-verification',
        summary: { pending: 3, oldestAgeS: LIMIT_S },
      },
    ]);
    await h.at(LIMIT_S + 60, 3); // still down at the next sweep: the page is out
    expect(h.raised).toHaveLength(1);
  });

  it('CONTROL: an empty inbox and a young backlog raise nothing and close the ticket; the next outage pages at once', async () => {
    const h = harness();
    await h.at(LIMIT_S);
    await h.at(0, 0);
    expect(h.resolved).toEqual(['curator-down:wiki-verification BACKLOG_CLEARED']);
    await h.at(LIMIT_S);
    expect(h.raised).toHaveLength(2);
  });

  it('a page that could not be raised is raised by the next sweep, not an hour later', async () => {
    const h = harness();
    h.fail(true);
    await expect(h.at(LIMIT_S)).rejects.toThrow('db busy');
    h.fail(false);
    await h.at(LIMIT_S);
    expect(h.raised).toHaveLength(1);
  });

  it('the core may close the ticket itself, and the page counts in the budget like any P1 that is not about the ops plane', () => {
    expect(AUTO_RESOLVABLE_CATEGORIES.has('CURATOR_DOWN')).toBe(true);
    const ticket = { id: 't', priority: 'P1', category: 'CURATOR_DOWN', raisedByOps: false };
    expect(pagesUncounted(ticket)).toBe(false);
  });
});
