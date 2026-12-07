import { parseApplicationStatus } from '../src/modules/apps/index.js';
import { describe, expect, it } from 'vitest';
import {
  BLUEPRINT_DEAD_GRACE_MS,
  BlueprintRestartSweep,
  DEFAULT_BLUEPRINT_TUNING,
  isRunDead,
  type BlueprintWorkflowState,
  type OpsReviewMove,
} from '../src/modules/apps/index.js';
import type {
  ResolvingRow,
  ResolvingWindow,
  StaleResolvingStore,
} from '../src/modules/apps/app/blueprint-sweep.js';

/** [T5-M-B][TECH_CONSULT-12 HIGH-1, MEDIUM-4] the WF-21 sweep over applications still PAID_RESOLVING_REQ: restart window, dead window, keyset. */
const NOW = new Date('2026-12-06T12:00:00Z');
const MIN = 60_000;
const DEAD_AFTER = DEFAULT_BLUEPRINT_TUNING.stallAfterMs + BLUEPRINT_DEAD_GRACE_MS;

interface Row extends ResolvingRow {
  readonly ageMs: number;
  status: string;
}

interface Run {
  readonly status: string;
  /** Minutes since the engine created the run. */
  readonly ageMin: number;
}

function build(
  rows: Row[],
  options: {
    /** Applications whose run is PENDING since the application was created (the old "a workflow row exists"). */
    alive?: Set<string>;
    runs?: Map<string, Run>;
    cap?: number;
    page?: number;
    failOps?: Set<string>;
    failSchedule?: { remaining: number };
  } = {},
) {
  const log: Array<Record<string, unknown>> = [];
  const started: string[] = [];
  const scheduled: Array<[string, Date]> = [];
  const pages: Array<string | null> = [];
  const store: StaleResolvingStore = {
    resolvingWindow: (w: ResolvingWindow, after, limit) => {
      pages.push(after);
      const out = rows
        .filter((r) => r.status === 'PAID_RESOLVING_REQ')
        .filter((r) => NOW.getTime() - r.ageMs < w.to.getTime())
        .filter((r) => w.from === null || NOW.getTime() - r.ageMs >= w.from.getTime())
        .filter((r) => after === null || r.id > after)
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, limit);
      return Promise.resolve(out.map(({ id, orderId }) => ({ id, orderId })));
    },
    markOpsReview: (id): Promise<OpsReviewMove> => {
      if (options.failOps?.has(id)) return Promise.reject(new Error('db down'));
      const r = rows.find((x) => x.id === id);
      if (r === undefined || r.status !== 'PAID_RESOLVING_REQ')
        return Promise.resolve({
          moved: false,
          status: r === undefined ? 'MISSING' : parseApplicationStatus(r.status),
        });
      r.status = 'OPS_REVIEW_REQ';
      return Promise.resolve({ moved: true, status: 'OPS_REVIEW_REQ' });
    },
    scheduleConsolidatedNotice: (orderId, at) => {
      if (options.failSchedule !== undefined && options.failSchedule.remaining > 0) {
        options.failSchedule.remaining -= 1;
        return Promise.reject(new Error('db down'));
      }
      scheduled.push([orderId, at]);
      return Promise.resolve();
    },
  };
  const stateOf = (id: string): BlueprintWorkflowState | null => {
    const run = options.runs?.get(id);
    if (run !== undefined)
      return { status: run.status, createdAt: new Date(NOW.getTime() - run.ageMin * MIN) };
    if (options.alive?.has(id) !== true) return null;
    const r = rows.find((x) => x.id === id);
    return { status: 'PENDING', createdAt: new Date(NOW.getTime() - (r?.ageMs ?? 0)) };
  };
  const sweep = new BlueprintRestartSweep(
    store,
    {
      workflowState: (id) => Promise.resolve(stateOf(id)),
      start: (id) => (started.push(id), Promise.resolve()),
    },
    () => NOW,
    (e) => log.push(e),
    {
      deadAfterMs: DEAD_AFTER,
      ...(options.cap === undefined ? {} : { cap: options.cap }),
      ...(options.page === undefined ? {} : { page: options.page }),
    },
  );
  return { sweep, log, started, scheduled, pages, rows };
}
const row = (n: number, ageMin: number, orderId = `o${n}`): Row => ({
  id: `app-${String(n).padStart(4, '0')}`,
  orderId,
  ageMs: ageMin * MIN,
  status: 'PAID_RESOLVING_REQ',
});

describe('[T5-M-B][HIGH-1] a workflow that is dead (older than stall + 10 min, still resolving) goes to ops review, never silently stays', () => {
  it('the dead window is stallAfterMs + 10 min = 40 minutes with the production tuning', () => {
    expect(DEAD_AFTER).toBe(40 * MIN);
  });

  it("+41 min: OPS_REVIEW_REQ by CAS, ONE P1 BLUEPRINT_WORKFLOW_DEAD, the order's consolidated notice is armed for now; no restart, no attempt+1", async () => {
    const t = build([row(1, 41, 'ord-A')], { alive: new Set(['app-0001']) }); // a workflow row EXISTS (ERROR / old version)
    const out = await t.sweep.run();
    expect(out).toEqual({ examined: 1, restarted: 0, escalated: 1, failed: 0 });
    expect(t.rows[0]?.status).toBe('OPS_REVIEW_REQ');
    expect(t.log.filter((e) => e['event'] === 'BLUEPRINT_WORKFLOW_DEAD')).toEqual([
      { event: 'BLUEPRINT_WORKFLOW_DEAD', severity: 'P1', applicationId: 'app-0001', orderId: 'ord-A' },
    ]);
    expect(t.scheduled).toEqual([['ord-A', NOW]]);
    expect(t.started).toEqual([]);
  });

  it('CONTROL: +39 min with a workflow row is left alone (still inside the stall window); a second sweep after the move finds nothing (one P1 only)', async () => {
    const young = build([row(1, 39)], { alive: new Set(['app-0001']) });
    expect(await young.sweep.run()).toMatchObject({ escalated: 0, restarted: 0 });
    expect(young.log).toEqual([]);
    const dead = build([row(1, 45)]);
    await dead.sweep.run();
    await dead.sweep.run();
    expect(dead.log.filter((e) => e['event'] === 'BLUEPRINT_WORKFLOW_DEAD')).toHaveLength(1);
  });

  it('one failing escalation is a P1 and does not stop the rest', async () => {
    const t = build([row(1, 50), row(2, 50)], { failOps: new Set(['app-0001']) });
    expect(await t.sweep.run()).toMatchObject({ escalated: 1, failed: 1 });
    expect(t.log.find((e) => e['event'] === 'BLUEPRINT_ESCALATION_FAILED')).toMatchObject({ severity: 'P1' });
  });
});

describe('[T5-M-C][TC-13 MEDIUM-A] the dead window asks the ENGINE whether the run is alive, not the age of the application', () => {
  it('a run the restart sweep started 11 minutes ago on a 41-minute-old application is LIVE: no CAS, no P1, no notice (control: the same run 41 minutes old is dead)', async () => {
    const late = build([row(1, 41, 'ord-A')], {
      runs: new Map([['app-0001', { status: 'PENDING', ageMin: 11 }]]),
    });
    expect(await late.sweep.run()).toEqual({ examined: 1, restarted: 0, escalated: 0, failed: 0 });
    expect(late.rows[0]?.status).toBe('PAID_RESOLVING_REQ');
    expect(late.log).toEqual([]);
    expect(late.scheduled).toEqual([]);
    const old = build([row(1, 41, 'ord-A')], {
      runs: new Map([['app-0001', { status: 'PENDING', ageMin: 41 }]]),
    });
    expect(await old.sweep.run()).toMatchObject({ escalated: 1 });
    expect(old.rows[0]?.status).toBe('OPS_REVIEW_REQ');
  });

  it.each(['ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', 'SUCCESS'])(
    'a %s run on a still-resolving application is dead whatever its age',
    async (status) => {
      const t = build([row(1, 45, 'ord-A')], { runs: new Map([['app-0001', { status, ageMin: 1 }]]) });
      expect(await t.sweep.run()).toMatchObject({ escalated: 1 });
      expect(t.log.filter((e) => e['event'] === 'BLUEPRINT_WORKFLOW_DEAD')).toHaveLength(1);
    },
  );

  it('no run at all is dead; isRunDead is the pure verdict (ENQUEUED counts as pending)', () => {
    const at = NOW;
    expect(isRunDead(null, at, DEAD_AFTER)).toBe(true);
    expect(
      isRunDead({ status: 'ENQUEUED', createdAt: new Date(at.getTime() - 39 * MIN) }, at, DEAD_AFTER),
    ).toBe(false);
    expect(
      isRunDead({ status: 'ENQUEUED', createdAt: new Date(at.getTime() - 41 * MIN) }, at, DEAD_AFTER),
    ).toBe(true);
  });
});

describe('[T5-M-C][TC-13 / reviewer R2-L5] a failed arm of the consolidated notice never loses it', () => {
  it('the notice is armed BEFORE the CAS: when arming fails the application stays PAID_RESOLVING_REQ (no P1), and the next tick escalates it with the notice', async () => {
    const failSchedule = { remaining: 1 };
    const t = build([row(1, 50, 'ord-A')], { failSchedule });
    expect(await t.sweep.run()).toMatchObject({ escalated: 0, failed: 1 });
    expect(t.rows[0]?.status).toBe('PAID_RESOLVING_REQ'); // CONTROL: arming AFTER the CAS would have left OPS_REVIEW_REQ here, with no notice ever
    expect(t.log.filter((e) => e['event'] === 'BLUEPRINT_WORKFLOW_DEAD')).toHaveLength(0);
    expect(t.log.find((e) => e['event'] === 'BLUEPRINT_ESCALATION_FAILED')).toMatchObject({ severity: 'P1' });
    expect(await t.sweep.run()).toMatchObject({ escalated: 1, failed: 0 });
    expect(t.rows[0]?.status).toBe('OPS_REVIEW_REQ');
    expect(t.scheduled).toEqual([['ord-A', NOW]]);
  });
});

describe('[T5-M-B][MEDIUM-4] the restart window is 2-40 minutes, walked by keyset, never "the oldest 200"', () => {
  it('starts only applications with NO workflow row, in the window; younger than 2 min are untouched', async () => {
    const t = build([row(1, 1), row(2, 3), row(3, 3), row(4, 30)], { alive: new Set(['app-0003']) });
    expect(await t.sweep.run()).toMatchObject({ restarted: 2, escalated: 0 });
    expect(t.started).toEqual(['app-0002', 'app-0004']);
  });

  it('1200 applications with live workflows ahead of a never-started one: the cursor walks on across ticks (1000 per tick), so it IS reached', async () => {
    const live = Array.from({ length: 1200 }, (_, i) => row(i + 1, 5));
    const orphan = row(1300, 5);
    const t = build([...live, orphan], { alive: new Set(live.map((r) => r.id)) });
    const first = await t.sweep.run();
    expect(first.examined).toBe(1000);
    expect(t.started).toEqual([]);
    const second = await t.sweep.run();
    expect(second.restarted).toBe(1);
    expect(t.started).toEqual([orphan.id]);
  });

  it('CONTROL: a fixed head of 200 (the former LIMIT) never reaches the orphan', async () => {
    const live = Array.from({ length: 1200 }, (_, i) => row(i + 1, 5));
    const t = build([...live, row(1300, 5)], { alive: new Set(live.map((r) => r.id)), cap: 200, page: 200 });
    await t.sweep.run();
    expect(t.started).toEqual([]);
  });

  it('the cursor wraps: after the window is exhausted the next tick starts again from the beginning', async () => {
    const t = build([row(1, 5), row(2, 5)], { alive: new Set(['app-0001', 'app-0002']) });
    await t.sweep.run();
    t.rows.push(row(0, 5)); // a lower id appears after the cursor wrapped
    expect((await t.sweep.run()).restarted).toBe(1);
    expect(t.started).toEqual(['app-0000']);
  });
});
