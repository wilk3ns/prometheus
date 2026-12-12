import { toUuid } from '../src/durable/durable-types.js';
import { randomUUID } from 'node:crypto';
import { sql, type KyselyPlugin } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { renderCopy } from '@prometheus/copy';
import { connectAs, runTx, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import {
  BlueprintResolver,
  KyselyBlueprintStore,
  KyselyBlueprintWiki,
  closeApplicationForSwapIn,
  type BlueprintStorePort,
  type BlueprintWikiPort,
  type DurableIo,
  type EnterScenarioAResult,
  type NoticeRequest,
} from '../src/modules/apps/index.js';
import { KyselyMaterialBaselineReader, KyselyResolutionEvents } from '../src/modules/commerce/index.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { testIds } from './support/ids.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';
import {
  seedBlueprintCatalog,
  seedBuyerProfile,
  setNodeDepth,
  waitFor,
  workflowDebug,
  workflowStatus,
  type BlueprintCatalog,
  type BlueprintCatalogOptions,
} from './support/blueprint-it.js';

/**
 * [T5-M-B][review cycle 2][TECH_CONSULT-12] the fixes of the first CODE_SECURITY_AUDIT + PR_ARCH_REVIEW of M-B, against the
 * REAL durable runtime, real Postgres and real Mailpit. Every block names the finding and carries its own control (the same
 * set-up where the old behaviour would still show).
 */
const POISONED = new Set<string>();
const MAIL_DOWN_RETRY = { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 };

describe('[T5-M-B][cycle 2] WF-02 / WF-07 hardening', () => {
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
          stallAfterMs: 6_000,
          maxReRequests: 2,
          consolidateAfterMs: 180_000,
          cacheTtlSeconds: 60,
          // a permanently failing step must reach ERROR in seconds, not in the 2 minutes of the production budget
          stepRetry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
          noticeRetry: MAIL_DOWN_RETRY,
        },
        // a compile that fails permanently for the programmes in POISONED (a deterministic bug in the wiki read)
        blueprintWiki: (real): BlueprintWikiPort => ({
          resolveRefs: (facts) => real.resolveRefs(facts),
          requestVerify: (facts, refs) => real.requestVerify(facts, refs),
          loadSources: (facts, refs) =>
            POISONED.has(facts.programId)
              ? Promise.reject(new Error('deterministic compile failure'))
              : real.loadSources(facts, refs),
        }),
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

  // ---- helpers -----------------------------------------------------------------------------------------------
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
  const leaves = async (applicantId: string, from = 'PAID_RESOLVING_REQ') =>
    waitFor('WF-02 to settle the application', async () => {
      const a = await oneApp(applicantId);
      return a.status !== from ? a : undefined;
    });
  const itemOf = (id: string) =>
    db().selectFrom('commerce.order_item').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const timers = (targetId: string) =>
    db()
      .selectFrom('apps.due_timer')
      .select(['id', 'kind', 'run_at', 'dedupe_key', 'claimed_at', 'fired_at', 'cancelled_at'])
      .where('target_id', '=', targetId)
      .execute();
  const mailCount = async (to: string, subject?: string): Promise<number> => {
    // notices go through msg.outbox now: run the dispatcher like the 60 s sweep does before reading the inbox
    for (let i = 0; i < 5 && (await h.runtime.msg.dispatcher.runOnce()).length > 0; i += 1);
    const url = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
    const res = await fetch(`${url}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}&limit=200`);
    const { messages } = (await res.json()) as { messages: Array<{ Subject: string }> };
    return subject === undefined
      ? messages.length
      : messages.filter((m) => m.Subject.includes(subject)).length;
  };
  const emailOf = async (applicantId: string): Promise<string> =>
    (
      await db()
        .selectFrom('identity.applicant')
        .select('personal_email')
        .where('id', '=', applicantId)
        .executeTakeFirstOrThrow()
    ).personal_email ?? '';
  const scenarioSubject = async (catalog: BlueprintCatalog): Promise<string> => {
    const uni = await db()
      .selectFrom('wiki.university')
      .select('name_en')
      .where('id', '=', catalog.universityId)
      .executeTakeFirstOrThrow();
    return renderCopy('en', 'scenario_a.title', { university_name: uni.name_en }, { escape: 'none' });
  };
  const seed = (tag: string, o?: BlueprintCatalogOptions) =>
    seedBlueprintCatalog(`${tag}${randomUUID().slice(0, 4)}`, o);
  /** A buyer who pays one order for `catalogs` (+ a DEEP filler: the first order needs 2 applications). */
  const pay = async (tag: string, catalogs: readonly BlueprintCatalog[], profile?: { gpa?: number }) => {
    const s: Session = await c.buyer(tag);
    await seedBuyerProfile(h, s.applicantId, profile ?? {});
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
  const pricedVersion = async (orderId: string): Promise<number | null> => {
    const r = await sql<{ v: number | null }>`
      SELECT (priced_inputs_json ->> 'matched_profile_version')::int AS v FROM commerce."order" WHERE id = ${orderId}::uuid`.execute(
      db(),
    );
    return r.rows[0]?.v ?? null;
  };
  const resolverOver = (
    store: BlueprintStorePort,
    notices: NoticeRequest[],
    events: Array<Record<string, unknown>>,
  ): BlueprintResolver =>
    new BlueprintResolver({
      wiki: new KyselyBlueprintWiki(db()),
      store,
      ineligibility: h.runtime.commerce.ineligibility,
      notices: { send: (r) => (notices.push(r), Promise.resolve()) },
      baselines: new KyselyMaterialBaselineReader(db()),
      events: new KyselyResolutionEvents(db()),
      incidents: new TicketIncidentSink(db(), testIds()),
      now: () => new Date(),
      log: (e) => events.push(e),
    });
  /** The inline runner of an engine that retries a step that threw (DBOS): a crash after the commit replays the step. */
  const replayIo: DurableIo = {
    step: async (_name, fn, ..._durable) => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await fn();
        } catch (error) {
          if (attempt >= 3) throw error;
        }
      }
    },
    sleep: () => Promise.resolve(),
  };
  /** Runs the REAL workflows for nothing: the post-commit start of the payment is withheld so a test drives WF-02 itself. */
  const withheld = async <T>(work: () => Promise<T>): Promise<T> => {
    const start = vi.spyOn(h.runtime.commerce.blueprint, 'start').mockResolvedValue();
    try {
      return await work();
    } finally {
      start.mockRestore();
    }
  };

  // ---- HIGH-1: dead WF-02 -------------------------------------------------------------------------------------
  it('[HIGH-1] a WF-02 that ended in ERROR strands nothing: inside the stall window the sweep leaves it (control), past stall + 10 min it is OPS_REVIEW_REQ with ONE P1 BLUEPRINT_WORKFLOW_DEAD and the ready sibling is told', async () => {
    const bad = await seed('dead');
    POISONED.add(bad.item.program_id);
    const events = captureEvents();
    try {
      const { s, orderId } = await pay('dead', [bad]);
      const app = await oneApp(s.applicantId);
      await waitFor(
        `the workflow to end in ERROR (${workflowDebug(`blueprint:${app.id}:1`)})`,
        () => workflowStatus(`blueprint:${app.id}:1`) === 'ERROR',
        30_000,
      );
      expect((await oneApp(s.applicantId)).status).toBe('PAID_RESOLVING_REQ');
      const sibling = (await appOf(s.applicantId)).find((r) => r.id !== app.id);
      await waitFor('the DEEP sibling to be ready', async () =>
        (await appOf(s.applicantId)).find((r) => r.id === sibling?.id)?.status === 'COLLECTING_DOCS'
          ? true
          : undefined,
      );
      const email = await emailOf(s.applicantId);
      const deadEvents = () =>
        events.named('BLUEPRINT_WORKFLOW_DEAD').filter((e) => e['applicationId'] === app.id);

      // CONTROL: 8 minutes old with a workflow row (ERROR): a restart-window application, left alone -> stuck
      await sql`UPDATE apps.application SET created_at = now() - interval '8 minutes' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      await h.runtime.commerce.apps.restartSweep();
      expect((await oneApp(s.applicantId)).status).toBe('PAID_RESOLVING_REQ');
      expect(deadEvents()).toHaveLength(0);

      // +41 minutes (test tuning: stall 6 s + 10 min): dead
      await sql`UPDATE apps.application SET created_at = now() - interval '41 minutes' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      const before = await mailCount(email);
      await h.runtime.commerce.apps.restartSweep();
      expect((await oneApp(s.applicantId)).status).toBe('OPS_REVIEW_REQ');
      expect(deadEvents()).toHaveLength(1);
      expect(deadEvents()[0]).toMatchObject({ severity: 'P1', orderId });
      await h.runtime.commerce.apps.restartSweep(); // a second sweep adds nothing: ONE P1
      expect(deadEvents()).toHaveLength(1);

      // the order's consolidated notice was armed for now: the ready sibling is told once (not held hostage)
      await h.runtime.commerce.dueTimers.runDueTimersNow(new Date(Date.now() + 1_000));
      await waitFor(
        'the consolidated notice',
        () => workflowStatus(`notice:blueprint:${orderId}`) === 'SUCCESS',
        20_000,
      );
      expect(await mailCount(email)).toBe(before + 1);
      // no automatic attempt+1: the application keeps attempt 1
      expect((await oneApp(s.applicantId)).blueprint_attempt).toBe(1);
    } finally {
      events.restore();
      POISONED.delete(bad.item.program_id);
    }
  }, 90_000);

  // ---- M-3: WF-07 exhaustion ----------------------------------------------------------------------------------
  it('[M-3][A-4] the outbox enqueue failing past the notice retry budget: ONE open P1 NOTICE_SEND_EXHAUSTED ticket naming the dedupe key and the run ends in ERROR; control: a healthy enqueue -> SUCCESS and no ticket', async () => {
    const down = vi
      .spyOn(h.runtime.msg.enqueuer, 'enqueueIn')
      .mockRejectedValue(new Error('outbox unavailable'));
    const bad = await pay('nx', [await seed('nx')]);
    const key = `notice:blueprint:${bad.orderId}`;
    await waitFor(
      `the notice to exhaust (${workflowDebug(key)})`,
      () => workflowStatus(key) === 'ERROR',
      40_000,
    );
    const tickets = (dedupe: string): number =>
      Number(
        adminSql(
          `SELECT count(*) FROM ops.discrepancy_ticket WHERE category = 'NOTICE_SEND_EXHAUSTED' AND priority = 'P1' AND status = 'OPEN' AND dedupe_key = '${dedupe}'`,
        ),
      );
    expect(tickets(`NOTICE_EXHAUSTED:${key}`)).toBe(1);
    expect(down.mock.calls.length).toBeGreaterThanOrEqual(2); // it did retry before giving up
    down.mockRestore();
    const ok = await pay('nx-ok', [await seed('nxo')]);
    await waitFor(
      'the notice to be enqueued',
      () => workflowStatus(`notice:blueprint:${ok.orderId}`) === 'SUCCESS',
      20_000,
    );
    expect(tickets(`NOTICE_EXHAUSTED:notice:blueprint:${ok.orderId}`)).toBe(0);
  }, 90_000);

  // ---- MEDIUM-2: immediate Scenario A choice notice -----------------------------------------------------------
  it('[MEDIUM-2] an INELIGIBLE application with a pending choice sends exactly ONE notice at entry (title + body), and a commit-then-crash replay (ALREADY_ENTERED, choice open) does not send a second', async () => {
    const cat = await seed('imm', { spec: 'BASELINE', minGpa100: 95 });
    const { s } = await pay('imm', [cat]);
    const app = await oneApp(s.applicantId);
    const port = h.runtime.commerce.ineligibility;
    const real = port.enterScenarioA.bind(port);
    const answers: EnterScenarioAResult[] = [];
    let crashed = false;
    vi.spyOn(port, 'enterScenarioA').mockImplementation(async (input) => {
      const r = await real(input);
      answers.push(r);
      if (!crashed) {
        crashed = true;
        throw new Error('crash after commit');
      }
      return r;
    });
    const email = await emailOf(s.applicantId);
    const subject = await scenarioSubject(cat);
    const before = await mailCount(email, subject);
    await setNodeDepth('wiki.program_season_spec', { id: cat.specId }, 'DEEP_VERIFIED');
    await waitFor(
      'the immediate choice notice',
      () => workflowStatus(`notice:scenario-a:${app.order_item_id}`) === 'SUCCESS',
      30_000,
    );
    expect(answers.map((a) => a.kind)).toEqual(['CHOICE_PENDING', 'ALREADY_ENTERED']);
    expect(answers[1]).toMatchObject({ zeroCash: false });
    expect(await itemOf(app.order_item_id)).toMatchObject({ scenario_a_choice_pending: true });
    expect(await mailCount(email, subject)).toBe(before + 1); // first run + replay: one mail
    // CONTROL: the mail carries the choice body (the ZERO_CASH variant carries the title only, see the unit tests)
    const url = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
    const list = (await (
      await fetch(`${url}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}&limit=50`)
    ).json()) as { messages: Array<{ ID: string; Subject: string }> };
    const choice = list.messages.find((m) => m.Subject.includes(subject));
    const message = (await (await fetch(`${url}/api/v1/message/${choice?.ID ?? ''}`)).json()) as {
      HTML: string;
    };
    expect(message.HTML).toContain(
      renderCopy('en', 'scenario_a.body', { reason: 'GPA_BELOW_MIN' }, { escape: 'html' }),
    );
  }, 60_000);

  // ---- MEDIUM-3: priced version ----------------------------------------------------------------------------
  it('[MEDIUM-3][Q1] an INELIGIBLE application that carries no priced_profile_version is OPS_REVIEW_REQ + ONE P1 BLUEPRINT_PRICED_VERSION_MISSING; the money port is never called', async () => {
    const cat = await seed('pv', { spec: 'BASELINE', minGpa100: 95 });
    // the payment commit withholds the WF-02 start: the facts are read when the workflow starts, after the version is gone
    const { s, orderId } = await withheld(() => pay('pv', [cat]));
    const app = await oneApp(s.applicantId);
    expect(app.priced_profile_version).toBe(await pricedVersion(orderId)); // [CART path] the application carries the order's version
    expect(app.priced_profile_version).not.toBeNull();
    await sql`UPDATE apps.application SET priced_profile_version = NULL, priced_at = NULL WHERE id = ${app.id}::uuid`.execute(
      db(),
    );
    const port = h.runtime.commerce.ineligibility;
    const enter = vi.spyOn(port, 'enterScenarioA');
    const events = captureEvents();
    try {
      await setNodeDepth('wiki.program_season_spec', { id: cat.specId }, 'DEEP_VERIFIED');
      await h.runtime.commerce.blueprint.start(app.id);
      expect((await leaves(s.applicantId)).status).toBe('OPS_REVIEW_REQ');
      await waitFor('the P1', () =>
        Promise.resolve(events.named('BLUEPRINT_PRICED_VERSION_MISSING').length > 0 ? true : undefined),
      );
      expect(events.named('BLUEPRINT_PRICED_VERSION_MISSING')).toHaveLength(1);
      expect(enter).not.toHaveBeenCalled();
      expect(await itemOf(app.order_item_id)).toMatchObject({
        item_status: 'ACTIVE',
        scenario_a_choice_pending: false,
      });
    } finally {
      events.restore();
    }
  }, 60_000);

  it('[Q1] a FREE swap puts its OWN profile version and time on the replacement application, and never rewrites the origin order (superseded: the former order stamp)', async () => {
    const a = await seed('swa');
    const b = await seed('swb');
    const { s, orderId } = await pay('swap-stamp', [a]);
    const old = await leaves(s.applicantId);
    expect(old.order_id).toBe(orderId);
    const orderBefore = await db()
      .selectFrom('commerce.order')
      .select(['created_at', 'priced_inputs_json'])
      .where('id', '=', orderId)
      .executeTakeFirstOrThrow();
    const orderVersion = await pricedVersion(orderId);
    // a profile edit between the payment and the swap: the swap is matched (and its application frozen) at the NEW version
    await sql`UPDATE intake.academic_profile SET gpa_normalized_100 = 80, profile_version = profile_version + 1 WHERE applicant_id = ${s.applicantId}::uuid`.execute(
      db(),
    );
    await c.eligible(s.applicantId, [b.item]);
    const swap = await call(h, 'POST', `/api/v1/applications/${old.id}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: b.item.program_id, admission_season: b.item.admission_season },
    });
    expect(swap.status, JSON.stringify(swap.body)).toBe(200);
    expect(swap.body['result']).toBe('SWAPPED');
    const fresh = (await appOf(s.applicantId)).find((r) => r.program_id === b.item.program_id);
    expect(fresh?.order_id).toBe(orderId); // the replacement references the ORIGIN order
    const frozen = (fresh?.matched_profile_snapshot_json as { profile_version: number }).profile_version;
    expect(frozen).toBe((orderVersion ?? 0) + 1);
    expect(fresh?.priced_profile_version).toBe(frozen); // the swap's own version, not the order's
    expect(fresh?.priced_at?.getTime()).toBeGreaterThan(orderBefore.created_at.getTime());
    // the origin order is untouched
    const orderAfter = await db()
      .selectFrom('commerce.order')
      .select(['created_at', 'priced_inputs_json'])
      .where('id', '=', orderId)
      .executeTakeFirstOrThrow();
    expect(orderAfter).toEqual(orderBefore);
    expect(await pricedVersion(orderId)).toBe(orderVersion);
  }, 90_000);

  // ---- MEDIUM-5: swap close cancels the deadline timers ------------------------------------------------------
  it('[MEDIUM-5] closing an application for a swap cancels its DEADLINE_* timers in the same transaction; a sibling keeps its own (control)', async () => {
    const { s } = await pay('swap-timers', [await seed('stm')]);
    const rows = await waitFor('both applications resolved', async () => {
      const r = await appOf(s.applicantId);
      return r.length === 2 && r.every((x) => x.status === 'COLLECTING_DOCS') ? r : undefined;
    });
    const [target, sibling] = rows;
    if (target === undefined || sibling === undefined) throw new Error('two applications expected');
    const live = async (id: string) => (await timers(id)).filter((t) => t.cancelled_at === null).length;
    expect(await live(target.id)).toBe(3);
    expect(await live(sibling.id)).toBe(3);
    expect(await runTx(db(), 'DEFAULT', (trx) => closeApplicationForSwapIn(trx, target.id))).toBe(true);
    expect(await live(target.id)).toBe(0);
    expect((await timers(target.id)).every((t) => t.fired_at === null)).toBe(true);
    expect(await live(sibling.id)).toBe(3);
    // a second close is a no-op CAS (already SWAPPED_CLOSED): nothing throws, nothing else is cancelled
    expect(await runTx(db(), 'DEFAULT', (trx) => closeApplicationForSwapIn(trx, target.id))).toBe(false);
    expect(await live(sibling.id)).toBe(3);
  }, 60_000);

  // ---- Q7: an application in ops review is not swappable in T5 -------------------------------------------------
  it('[Q7] a swap of an OPS_REVIEW_REQ application is 409 SWAP_LOCKED and changes nothing (control: the same call on a COLLECTING_DOCS application passes the lock)', async () => {
    const q = await seed('q7', { university: 'QUARANTINED' });
    const target = await seed('q7t');
    const { s } = await pay('q7', [q]);
    const ops = await leaves(s.applicantId);
    expect(ops.status).toBe('OPS_REVIEW_REQ');
    await c.eligible(s.applicantId, [target.item]);
    await waitFor('the filler to resolve', async () =>
      (await appOf(s.applicantId)).every((r) => r.status !== 'PAID_RESOLVING_REQ') ? true : undefined,
    );
    const statuses = async () =>
      (await appOf(s.applicantId))
        .map((r) => [r.id, r.status])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0])));
    const before = { apps: await statuses(), item: (await itemOf(ops.order_item_id)).item_status };
    const locked = await call(h, 'POST', `/api/v1/applications/${ops.id}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: target.item.program_id, admission_season: target.item.admission_season },
    });
    expect([locked.status, locked.body['code']]).toEqual([409, 'SWAP_LOCKED']);
    expect(await statuses()).toEqual(before.apps);
    expect((await itemOf(ops.order_item_id)).item_status).toBe(before.item);
    // control: the DEEP filler of the same order IS swappable (the refusal is about the ops-review status)
    const filler = (await appOf(s.applicantId)).find((r) => r.id !== ops.id);
    expect(filler?.status).toBe('COLLECTING_DOCS');
    const open = await call(h, 'POST', `/api/v1/applications/${filler?.id ?? ''}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: target.item.program_id, admission_season: target.item.admission_season },
    });
    expect(open.body['code']).not.toBe('SWAP_LOCKED');
  }, 60_000);

  // ---- MEDIUM-1: claim race ---------------------------------------------------------------------------------
  describe('[MEDIUM-1] the consolidated-notice CAS', () => {
    const store = () =>
      new KyselyBlueprintStore(
        db(),
        createUuidV7Generator(systemClock),
        () => new Date(),
        () => undefined,
      );

    it('CANCELLED for a pending timer, NO_TIMER for an order that never armed one, LOST once a handler claimed or fired it (the claimed timer is NOT cancelled)', async () => {
      const st = store();
      const order = randomUUID();
      expect(await st.cancelConsolidatedNotice(toUuid(order))).toBe('NO_TIMER');
      await st.scheduleConsolidatedNotice(toUuid(order), new Date(Date.now() + 180_000));
      expect(await st.cancelConsolidatedNotice(toUuid(order))).toBe('CANCELLED');
      expect(await st.cancelConsolidatedNotice(toUuid(order))).toBe('CANCELLED'); // a replay / racing sibling: still ours to notify
      const claimed = randomUUID();
      await st.scheduleConsolidatedNotice(toUuid(claimed), new Date(Date.now() + 180_000));
      await sql`UPDATE apps.due_timer SET claimed_at = now() WHERE dedupe_key = ${`blueprint-consolidate:${claimed}`}`.execute(
        db(),
      );
      expect((await st.siblings(toUuid(claimed))).consolidatedTimerFired).toBe(true); // claimed counts as fired
      expect(await st.cancelConsolidatedNotice(toUuid(claimed))).toBe('LOST');
      const row = await db()
        .selectFrom('apps.due_timer')
        .select('cancelled_at')
        .where('dedupe_key', '=', `blueprint-consolidate:${claimed}`)
        .executeTakeFirstOrThrow();
      expect(row.cancelled_at).toBeNull();
      const fired = randomUUID();
      await st.scheduleConsolidatedNotice(toUuid(fired), new Date(Date.now() - 1_000));
      await sql`UPDATE apps.due_timer SET fired_at = now() WHERE dedupe_key = ${`blueprint-consolidate:${fired}`}`.execute(
        db(),
      );
      expect(await st.cancelConsolidatedNotice(toUuid(fired))).toBe('LOST');
    });

    it('barrier: the handler CLAIMED the timer and has not sent yet; the late application settles -> an individual notice, the timer is not cancelled, no second consolidated send', async () => {
      const slow = await seed('bar-s', { spec: 'BASELINE' });
      const fast = await seed('bar-f');
      const { s, orderId } = await pay('wf02-barrier', [fast, slow]);
      await waitFor('the fast application', async () =>
        (await appOf(s.applicantId)).some((r) => r.status === 'COLLECTING_DOCS') ? true : undefined,
      );
      // the handler's claim, frozen right before its send
      await sql`UPDATE apps.due_timer SET claimed_at = now() WHERE dedupe_key = ${`blueprint-consolidate:${orderId}`}`.execute(
        db(),
      );
      await setNodeDepth('wiki.program_season_spec', { id: slow.specId }, 'DEEP_VERIFIED');
      const late = await waitFor('the slow application', async () => {
        const rows = await appOf(s.applicantId);
        return rows.every((r) => r.status !== 'PAID_RESOLVING_REQ') ? rows : undefined;
      });
      const slowApp = late.find((r) => r.program_id === slow.item.program_id);
      await waitFor(
        'the individual notice',
        () => workflowStatus(`notice:blueprint:${slowApp?.id ?? ''}`) === 'SUCCESS',
      );
      expect(workflowStatus(`notice:blueprint:${orderId}`)).toBe(''); // the claimed handler owns that key: nothing of ours
      const timer = await db()
        .selectFrom('apps.due_timer')
        .select('cancelled_at')
        .where('dedupe_key', '=', `blueprint-consolidate:${orderId}`)
        .executeTakeFirstOrThrow();
      expect(timer.cancelled_at).toBeNull();
    }, 90_000);
  });

  // ---- M-2: commit-then-crash replay -----------------------------------------------------------------------
  describe('[M-2] commit-then-crash replay of apply / markOpsReview', () => {
    /** Pays for [target, filler] WITHOUT starting WF-02; the filler is resolved first so the target is the LAST sibling. */
    const arranged = async (tag: string, target: BlueprintCatalog) => {
      const { s, orderId } = await withheld(() => pay(tag, [target]));
      const rows = await appOf(s.applicantId);
      const t = rows.find((r) => r.program_id === target.item.program_id);
      const f = rows.find((r) => r.program_id !== target.item.program_id);
      if (t === undefined || f === undefined) throw new Error('two applications expected');
      return { s, orderId, target: t, filler: f };
    };

    it('apply: the commit survives, the answer is lost, the replay finishes the job -> ONE consolidated notice for both applications', async () => {
      const { orderId, target, filler } = await arranged('m2-apply', await seed('m2a'));
      const notices: NoticeRequest[] = [];
      const events: Array<Record<string, unknown>> = [];
      const real = new KyselyBlueprintStore(
        db(),
        createUuidV7Generator(systemClock),
        () => new Date(),
        () => undefined,
      );
      let crashed = false;
      const crashing: BlueprintStorePort = Object.create(real) as BlueprintStorePort;
      crashing.applyEligible = async (args) => {
        const r = await real.applyEligible(args);
        if (!crashed) {
          crashed = true;
          throw new Error('crash after commit');
        }
        return r;
      };
      expect(await resolverOver(real, notices, events).resolve(replayIo, toUuid(filler.id))).toBe(
        'COLLECTING_DOCS',
      );
      expect(notices).toEqual([]); // the target is still resolving
      expect(await resolverOver(crashing, notices, events).resolve(replayIo, toUuid(target.id))).toBe(
        'COLLECTING_DOCS',
      );
      expect(crashed).toBe(true);
      expect(notices).toEqual([
        {
          kind: 'CHECKLIST_READY',
          dedupeKey: `notice:blueprint:${orderId}`,
          applicationIds: [filler.id, target.id].sort(),
        },
      ]);
    }, 60_000);

    it('markOpsReview: the commit survives, the answer is lost, the replay still raises the ONE P1 and tells the ready sibling', async () => {
      const { orderId, target, filler } = await arranged(
        'm2-ops',
        await seed('m2o', { university: 'QUARANTINED' }),
      );
      const notices: NoticeRequest[] = [];
      const events: Array<Record<string, unknown>> = [];
      const real = new KyselyBlueprintStore(
        db(),
        createUuidV7Generator(systemClock),
        () => new Date(),
        () => undefined,
      );
      let crashed = false;
      const crashing: BlueprintStorePort = Object.create(real) as BlueprintStorePort;
      crashing.markOpsReview = async (id) => {
        const r = await real.markOpsReview(id);
        if (!crashed) {
          crashed = true;
          throw new Error('crash after commit');
        }
        return r;
      };
      expect(await resolverOver(real, notices, events).resolve(replayIo, toUuid(filler.id))).toBe(
        'COLLECTING_DOCS',
      );
      expect(await resolverOver(crashing, notices, events).resolve(replayIo, toUuid(target.id))).toBe(
        'OPS_QUARANTINED',
      );
      expect(crashed).toBe(true);
      expect(events.filter((e) => e['event'] === 'WIKI_QUARANTINE_BLUEPRINT_BLOCKED')).toHaveLength(1);
      expect(notices).toEqual([
        { kind: 'CHECKLIST_READY', dedupeKey: `notice:blueprint:${orderId}`, applicationIds: [filler.id] },
      ]);
      expect((await appOf(target.applicant_id)).find((r) => r.id === target.id)?.status).toBe(
        'OPS_REVIEW_REQ',
      );
    }, 60_000);
  });

  // ---- M-1: one snapshot for the wiki read ---------------------------------------------------------------
  it('[M-1] the node refs and the heavy columns of a compile come from ONE snapshot: a node promoted/demoted between the two reads cannot put v3 content under a v2 DEEP ref', async () => {
    const cat = await seed('rr');
    const { s } = await pay('rr', [cat]);
    const app = await leaves(s.applicantId);
    const store = new KyselyBlueprintStore(
      db(),
      createUuidV7Generator(systemClock),
      () => new Date(),
      () => undefined,
    );
    const facts = await store.loadFacts(toUuid(app.id));
    if (facts === null) throw new Error('facts expected');
    const plain = new KyselyBlueprintWiki(db());
    const refs = (await plain.resolveRefs(facts)).refs;

    // the curator demotes the UNIVERSITY (new portal url, BASELINE, version + 1) right after the program-spec heavy read returns
    const bump = async (): Promise<void> => {
      const writer: Database = await connectAs('wiki_writer', itConnection('wiki_writer'));
      try {
        await sql`UPDATE wiki.university SET portal_url = 'https://moved.example/apply', verification_depth = 'BASELINE', version = version + 1 WHERE id = ${cat.universityId}`.execute(
          writer,
        );
      } finally {
        await writer.destroy();
      }
    };
    const heavy = new Set<unknown>();
    let fired = false;
    const plugin: KyselyPlugin = {
      transformQuery: (args) => {
        const text = JSON.stringify(args.node);
        if (text.includes('SelectAllNode') && text.includes('program_season_spec')) heavy.add(args.queryId);
        return args.node;
      },
      transformResult: async (args) => {
        if (!fired && heavy.has(args.queryId)) {
          fired = true;
          await bump();
        }
        return args.result;
      },
    };
    const racing = new KyselyBlueprintWiki(db().withPlugin(plugin));
    const loaded = await racing.loadSources(facts, refs);
    expect(fired).toBe(true);
    if (loaded === 'CHANGED') throw new Error('the snapshot must be internally consistent, not CHANGED');
    // v2 DEEP content: the OLD portal url, never the demoted node's
    expect(loaded.sources.university.portalUrl).toBe('https://portal.example.edu.tr/apply');
    expect(loaded.sources.refs.find((r) => r.layer === 'UNIVERSITY')).toMatchObject({
      depth: 'DEEP_VERIFIED',
    });
    // CONTROL: the very next read sees the demotion: the refs moved, so the compile is told CHANGED (and would wait, not compile)
    expect(await plain.loadSources(facts, refs)).toBe('CHANGED');
  }, 60_000);
});
