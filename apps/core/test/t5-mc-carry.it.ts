import { toUuid } from '../src/durable/durable-types.js';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import {
  BlueprintRestartSweep,
  DueTimerRunner,
  KyselyBlueprintStore,
  KyselyDueTimerStore,
  applicationTimerHandlers,
  type NoticeRequest,
} from '../src/modules/apps/index.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';
import {
  seedBlueprintCatalog,
  seedBuyerProfile,
  setNodeDepth,
  waitFor,
  workflowStatus,
  type BlueprintCatalog,
  type BlueprintCatalogOptions,
} from './support/blueprint-it.js';

/**
 * [T5-M-C][TECH_CONSULT-13 carry 6, 7, 9, 10, 12] the first M-C commit, against the REAL durable runtime, real Postgres and
 * real Mailpit. Every block has a control: the same set-up where the former behaviour would still show.
 */
describe('[T5-M-C][carry] WF-02 sweep liveness, claim release, priced version, predicted grades, escalation arming', () => {
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  const db = () => h.runtime.db;

  beforeAll(async () => {
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' },
      undefined,
      {
        blueprint: 'REAL',
        blueprintTuning: {
          pollMs: 200,
          // long enough that a run started by a sweep is still waiting while the test sweeps again
          stallAfterMs: 25_000,
          maxReRequests: 2,
          consolidateAfterMs: 180_000,
          cacheTtlSeconds: 60,
          stepRetry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
          noticeRetry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
        },
      },
    );
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const appOf = (applicantId: string) =>
    db().selectFrom('apps.application').selectAll().where('applicant_id', '=', applicantId).execute();
  const focus = new Map<string, string>();
  const oneApp = async (applicantId: string) => {
    const program = focus.get(applicantId);
    const rows = (await appOf(applicantId)).filter((r) => program === undefined || r.program_id === program);
    if (rows.length !== 1 || rows[0] === undefined)
      throw new Error(`expected 1 focus application, got ${rows.length}`);
    return rows[0];
  };
  const seed = (tag: string, o?: BlueprintCatalogOptions) =>
    seedBlueprintCatalog(`${tag}${randomUUID().slice(0, 4)}`, o);
  const pay = async (tag: string, catalogs: readonly BlueprintCatalog[]) => {
    const s: Session = await c.buyer(tag);
    await seedBuyerProfile(h, s.applicantId);
    const first = catalogs[0];
    if (first !== undefined) focus.set(s.applicantId, first.item.program_id);
    const all = catalogs.length >= 2 ? catalogs : [...catalogs, await seed('fil')];
    const placed = await c.placeOrder(
      s,
      all.map((k) => k.item),
    );
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    return { s, orderId: placed.orderId };
  };
  const withheld = async <T>(work: () => Promise<T>): Promise<T> => {
    const start = vi.spyOn(h.runtime.commerce.blueprint, 'start').mockResolvedValue();
    try {
      return await work();
    } finally {
      start.mockRestore();
    }
  };
  const ageApplication = (id: string, minutes: number) =>
    sql`UPDATE apps.application SET created_at = now() - make_interval(mins => ${minutes}) WHERE id = ${id}::uuid`.execute(
      db(),
    );
  const dead = (events: ReturnType<typeof captureEvents>, appId: string) =>
    events.named('BLUEPRINT_WORKFLOW_DEAD').filter((e) => e['applicationId'] === appId);
  const writer = async <T>(work: (w: Database) => Promise<T>): Promise<T> => {
    const w = await connectAs('wiki_writer', itConnection('wiki_writer'));
    try {
      return await work(w);
    } finally {
      await w.destroy();
    }
  };

  // ---- carry 6: MEDIUM-A ---------------------------------------------------------------------------------------
  it('[carry 6][MEDIUM-A] a run the sweep started late is LIVE at the dead window: still PAID_RESOLVING_REQ, 0 P1; CONTROL: the same run aged past the dead line -> OPS_REVIEW_REQ', async () => {
    const slow = await seed('live', { spec: 'BASELINE' });
    const { s } = await withheld(() => pay('live', [slow]));
    const app = await oneApp(s.applicantId);
    expect(workflowStatus(`blueprint:${app.id}:1`)).toBe('');
    const events = captureEvents();
    try {
      // the restart window (test tuning: dead after stall 25 s + 10 min): the sweep starts WF-02
      await ageApplication(app.id, 5);
      await h.runtime.commerce.apps.restartSweep();
      await waitFor(
        'the sweep-started run',
        () => workflowStatus(`blueprint:${app.id}:1`) !== '' || undefined,
        10_000,
      );
      expect(workflowStatus(`blueprint:${app.id}:1`)).toBe('PENDING');
      // the application is now 41 minutes old (dead window), its RUN is seconds old
      await ageApplication(app.id, 41);
      await h.runtime.commerce.apps.restartSweep();
      expect((await oneApp(s.applicantId)).status).toBe('PAID_RESOLVING_REQ');
      expect(dead(events, app.id)).toHaveLength(0);
      // CONTROL: the RUN is old too (and still pending) -> dead
      adminSql(
        `UPDATE dbos_core.workflow_status SET created_at = (extract(epoch FROM now() - interval '41 minutes') * 1000)::bigint WHERE workflow_uuid = 'blueprint:${app.id}:1'`,
      );
      await h.runtime.commerce.apps.restartSweep();
      expect((await oneApp(s.applicantId)).status).toBe('OPS_REVIEW_REQ');
      expect(dead(events, app.id)).toHaveLength(1);
    } finally {
      events.restore();
    }
  }, 90_000);

  // ---- carry 7: MEDIUM-B ---------------------------------------------------------------------------------------
  describe('[carry 7][MEDIUM-B] a handler whose dispatch FAILED after sending has not released the order to a second consolidated notice', () => {
    const store = () =>
      new KyselyBlueprintStore(
        db(),
        createUuidV7Generator(systemClock),
        () => new Date(),
        () => undefined,
      );

    it('store level: a released claim with _attempts is LOST (and counts as fired); CONTROL: the same timer without _attempts is cancellable', async () => {
      const st = store();
      const attempted = randomUUID();
      const clean = randomUUID();
      for (const order of [attempted, clean])
        await st.scheduleConsolidatedNotice(toUuid(order), new Date(Date.now() + 180_000));
      await sql`UPDATE apps.due_timer SET payload_json = payload_json || '{"_attempts": 1}'::jsonb WHERE dedupe_key = ${`blueprint-consolidate:${attempted}`}`.execute(
        db(),
      );
      expect((await st.siblings(toUuid(attempted))).consolidatedTimerFired).toBe(true);
      expect(await st.cancelConsolidatedNotice(toUuid(attempted))).toBe('LOST');
      expect((await st.siblings(toUuid(clean))).consolidatedTimerFired).toBe(false);
      expect(await st.cancelConsolidatedNotice(toUuid(clean))).toBe('CANCELLED');
    });

    it('end to end: the handler sent [A], the dispatch then failed (markFired threw) and released its claim -> the late application B is told INDIVIDUALLY, the order key is not used again', async () => {
      const fast = await seed('mb-f');
      const slow = await seed('mb-s', { spec: 'BASELINE' });
      const { s, orderId } = await pay('mb', [fast, slow]);
      await waitFor('the fast application', async () =>
        (await appOf(s.applicantId)).some((r) => r.status === 'COLLECTING_DOCS') ? true : undefined,
      );
      await sql`UPDATE apps.due_timer SET run_at = now() - interval '1 second' WHERE dedupe_key = ${`blueprint-consolidate:${orderId}`}`.execute(
        db(),
      );
      const sent: NoticeRequest[] = [];
      const real = new KyselyDueTimerStore(db());
      const ours = await db()
        .selectFrom('apps.due_timer')
        .select('id')
        .where('dedupe_key', '=', `blueprint-consolidate:${orderId}`)
        .executeTakeFirstOrThrow();
      let failed = false;
      const runner = new DueTimerRunner(
        {
          claimDue: (a, l, k) => real.claimDue(a, l, k),
          recordFailure: (...args) => real.recordFailure(...args),
          suppressIfStale: (id, live) => real.suppressIfStale(id, live),
          markFired: async (id) => {
            if (id === ours.id && !failed) {
              failed = true;
              throw new Error('db blip after the send');
            }
            await real.markFired(id);
          },
        },
        applicationTimerHandlers({
          store: store(),
          notices: { send: (r) => (sent.push(r), Promise.resolve()) },
          facts: { application: () => Promise.resolve(null) },
          incidents: {
            raise: () => Promise.resolve(),
            raiseIn: () => Promise.resolve(),
            resolveIn: () => Promise.resolve(0),
            resolve: () => Promise.resolve(0),
          },
          log: () => undefined,
        }),
        () => undefined,
      );
      // this runner must claim only ITS timer: the shared database may hold other due timers of the handled kinds (a batch is the oldest 100)
      await sql`UPDATE apps.due_timer SET cancelled_at = now()
                 WHERE fired_at IS NULL AND cancelled_at IS NULL AND run_at <= now() AND id <> ${ours.id}::uuid`.execute(
        db(),
      );
      const out = await runner.runDueTimersNow(new Date());
      expect(out.claimed).toBe(1);
      expect(out.failed).toBe(1);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ dedupeKey: `notice:blueprint:${orderId}` });
      expect(sent[0]?.kind === 'CHECKLIST_READY' ? sent[0].applicationIds.length : 0).toBe(1);
      const timer = await db()
        .selectFrom('apps.due_timer')
        .select(['claimed_at', 'cancelled_at'])
        .where('dedupe_key', '=', `blueprint-consolidate:${orderId}`)
        .executeTakeFirstOrThrow();
      expect(timer.claimed_at).toBeNull(); // released by recordFailure ...
      await setNodeDepth('wiki.program_season_spec', { id: slow.specId }, 'DEEP_VERIFIED');
      const late = await waitFor('the slow application', async () => {
        const rows = await appOf(s.applicantId);
        return rows.every((r) => r.status !== 'PAID_RESOLVING_REQ') ? rows : undefined;
      });
      const slowApp = late.find((r) => r.program_id === slow.item.program_id);
      // ... yet B is told on its own key, and the order key was never started a second time by the late sibling
      await waitFor(
        'the individual notice',
        () => workflowStatus(`notice:blueprint:${slowApp?.id ?? ''}`) === 'SUCCESS' || undefined,
      );
      expect(workflowStatus(`notice:blueprint:${orderId}`)).toBe('');
      const after = await db()
        .selectFrom('apps.due_timer')
        .select('cancelled_at')
        .where('dedupe_key', '=', `blueprint-consolidate:${orderId}`)
        .executeTakeFirstOrThrow();
      expect(after.cancelled_at).toBeNull();
    }, 90_000);
  });

  // ---- carry 9: Q1 ---------------------------------------------------------------------------------------------
  describe('[carry 9][Q1] the application carries the profile version it was priced at', () => {
    /** A free swap after a profile edit, with the replacement's WF-02 withheld; then the target is tightened (Wiki) so the verdict is INELIGIBLE. */
    const swapThenTighten = async (tag: string) => {
      const a = await seed(`${tag}a`);
      const b = await seed(`${tag}b`);
      const { s } = await pay(tag, [a]);
      const old = await waitFor('the origin application', async () => {
        const r = await oneApp(s.applicantId);
        return r.status === 'COLLECTING_DOCS' ? r : undefined;
      });
      await sql`UPDATE intake.academic_profile SET gpa_normalized_100 = 70, profile_version = profile_version + 1 WHERE applicant_id = ${s.applicantId}::uuid`.execute(
        db(),
      );
      await c.eligible(s.applicantId, [b.item]);
      const swap = await withheld(() =>
        call(h, 'POST', `/api/v1/applications/${old.id}/swap`, {
          token: s.accessToken,
          idem: true,
          body: { new_program_id: b.item.program_id, admission_season: b.item.admission_season },
        }),
      );
      expect(swap.status, JSON.stringify(swap.body)).toBe(200);
      const fresh = (await appOf(s.applicantId)).find((r) => r.program_id === b.item.program_id);
      if (fresh === undefined) throw new Error('replacement missing');
      // the wiki tightens the target after the swap: 70 < 80
      await writer((w) =>
        w
          .updateTable('wiki.program_season_spec')
          .set({ min_gpa_100: 80, version: sql<number>`version + 1` })
          .where('id', '=', b.specId)
          .execute(),
      );
      return { s, fresh };
    };
    const item = (id: string) =>
      db().selectFrom('commerce.order_item').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

    it('a free swap after a profile edit is INELIGIBLE against its own version -> Scenario A (credited, choice pending), NOT an ops matter', async () => {
      const { s, fresh } = await swapThenTighten('q1');
      expect(fresh.priced_profile_version).toBe(
        (fresh.matched_profile_snapshot_json as { profile_version: number }).profile_version,
      );
      await h.runtime.commerce.blueprint.start(fresh.id);
      const left = await waitFor('the verdict', async () => {
        const r = (await appOf(s.applicantId)).find((x) => x.id === fresh.id);
        return r !== undefined && r.status !== 'PAID_RESOLVING_REQ' ? r : undefined;
      });
      expect(left.status).not.toBe('OPS_REVIEW_REQ');
      expect(await item(fresh.order_item_id)).toMatchObject({
        item_status: 'CREDITED_INELIGIBLE',
        scenario_a_choice_pending: true,
      });
    }, 90_000);

    it("CONTROL: an application whose version is the ORIGIN order's (the former order-level read) is PROFILE_DRIFT -> OPS_REVIEW_REQ with the P1", async () => {
      const { s, fresh } = await swapThenTighten('q1c');
      const orderVersion = await sql<{
        v: number;
      }>`SELECT (priced_inputs_json ->> 'matched_profile_version')::int AS v FROM commerce."order" WHERE id = ${fresh.order_id}::uuid`.execute(
        db(),
      );
      await sql`UPDATE apps.application SET priced_profile_version = ${orderVersion.rows[0]?.v ?? 0} WHERE id = ${fresh.id}::uuid`.execute(
        db(),
      );
      const events = captureEvents();
      try {
        await h.runtime.commerce.blueprint.start(fresh.id);
        const left = await waitFor('the verdict', async () => {
          const r = (await appOf(s.applicantId)).find((x) => x.id === fresh.id);
          return r !== undefined && r.status !== 'PAID_RESOLVING_REQ' ? r : undefined;
        });
        expect(left.status).toBe('OPS_REVIEW_REQ');
        await waitFor(
          'the P1',
          () => events.named('BLUEPRINT_PROFILE_DRIFT_INELIGIBLE').length > 0 || undefined,
        );
        expect((await item(fresh.order_item_id)).item_status).toBe('ACTIVE');
      } finally {
        events.restore();
      }
    }, 90_000);

    it("the CART path stores the order's version and creation time; the pair constraint refuses a half-set pair", async () => {
      const { s, orderId } = await pay('q1cart', [await seed('q1cart')]);
      const app = await oneApp(s.applicantId);
      const order = await db()
        .selectFrom('commerce.order')
        .select('created_at')
        .where('id', '=', orderId)
        .executeTakeFirstOrThrow();
      expect(app.priced_at?.getTime()).toBe(order.created_at.getTime());
      await expect(
        sql`UPDATE apps.application SET priced_at = NULL WHERE id = ${app.id}::uuid`.execute(db()),
      ).rejects.toThrow(/chk_application_priced_pair/);
    }, 60_000);
  });

  // ---- carry 10: L-4 -------------------------------------------------------------------------------------------
  it('[carry 10][L-4] an IN_PROGRESS diploma expected AFTER the window closes is INELIGIBLE once the programme stops accepting predicted grades; CONTROL: a programme that still accepts them compiles', async () => {
    const run = async (tag: string, refuse: boolean) => {
      const cat = await seed(tag, { spec: 'BASELINE' });
      const s: Session = await c.buyer(tag);
      await seedBuyerProfile(h, s.applicantId);
      await sql`UPDATE intake.academic_profile SET diploma_status = 'IN_PROGRESS', expected_diploma_month = '2027-09' WHERE applicant_id = ${s.applicantId}::uuid`.execute(
        db(),
      );
      focus.set(s.applicantId, cat.item.program_id);
      const placed = await c.placeOrder(s, [cat.item, (await seed('fil')).item]);
      expect(await c.payStatus(placed.intentId)).toBe('PAID');
      const app = await oneApp(s.applicantId);
      expect(
        (app.matched_profile_snapshot_json as { expected_diploma_month?: string | null })
          .expected_diploma_month,
      ).toBe('2027-09');
      if (refuse)
        await writer((w) =>
          w
            .updateTable('wiki.program_season_spec')
            .set({ predicted_grades_accepted: false, version: sql<number>`version + 1` })
            .where('id', '=', cat.specId)
            .execute(),
        );
      await setNodeDepth('wiki.program_season_spec', { id: cat.specId }, 'DEEP_VERIFIED');
      const left = await waitFor('the verdict', async () => {
        const r = await oneApp(s.applicantId);
        return r.status !== 'PAID_RESOLVING_REQ' ? r : undefined;
      });
      return { left, itemId: app.order_item_id };
    };
    const refused = await run('l4r', true);
    expect(refused.left.status).not.toBe('COLLECTING_DOCS');
    expect(refused.left.eligibility_reasons_json).toEqual(['PREDICTED_GRADES_NOT_ACCEPTED']);
    const accepted = await run('l4a', false);
    expect(accepted.left.status).toBe('COLLECTING_DOCS');
  }, 120_000);

  // ---- carry 12: R2-L5 -----------------------------------------------------------------------------------------
  it('[carry 12][R2-L5] the dead-window escalation arms the consolidated notice BEFORE the CAS: a failed arm leaves the application resolving (retried next tick); CONTROL: the next tick escalates it WITH the notice', async () => {
    const armed = await seed('arm');
    const { s, orderId } = await withheld(() => pay('arm', [armed]));
    const app = await oneApp(s.applicantId);
    await ageApplication(app.id, 50);
    const real = new KyselyBlueprintStore(
      db(),
      createUuidV7Generator(systemClock),
      () => new Date(),
      () => undefined,
    );
    let armFailures = 1;
    const store = Object.assign(Object.create(real) as KyselyBlueprintStore, {
      scheduleConsolidatedNotice: (order: string, at: Date) => {
        if (armFailures > 0) {
          armFailures -= 1;
          return Promise.reject(new Error('db blip'));
        }
        return real.scheduleConsolidatedNotice(toUuid(order), at);
      },
    });
    const events: Array<Record<string, unknown>> = [];
    const sweep = new BlueprintRestartSweep(
      store,
      { start: () => Promise.resolve(), workflowState: () => Promise.resolve(null) },
      () => new Date(),
      (e) => events.push(e),
      { deadAfterMs: 10 * 60_000 },
    );
    await sweep.run();
    expect((await oneApp(s.applicantId)).status).toBe('PAID_RESOLVING_REQ');
    expect(
      events.filter((e) => e['event'] === 'BLUEPRINT_WORKFLOW_DEAD' && e['applicationId'] === app.id),
    ).toHaveLength(0);
    expect(
      events.some((e) => e['event'] === 'BLUEPRINT_ESCALATION_FAILED' && e['applicationId'] === app.id),
    ).toBe(true);
    await sweep.run();
    expect((await oneApp(s.applicantId)).status).toBe('OPS_REVIEW_REQ');
    const timer = await db()
      .selectFrom('apps.due_timer')
      .select(['kind', 'cancelled_at'])
      .where('dedupe_key', '=', `blueprint-consolidate:${orderId}`)
      .executeTakeFirstOrThrow();
    expect(timer).toMatchObject({ kind: 'BLUEPRINT_CONSOLIDATE_3M', cancelled_at: null });
  }, 60_000);
});
