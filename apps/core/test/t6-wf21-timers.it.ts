import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { captureEvents } from './support/voice-it.js';
import { adminSql } from '@prometheus/db/testing';
import {
  call,
  completedAccount,
  openHarness,
  randomIp,
  voiceSessionBody,
  type Harness,
} from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { TIMER_KINDS } from '../src/modules/apps/app/due-timers.js';
import { KyselyBlueprintStore } from '../src/modules/apps/infra/kysely-blueprint-store.js';
import { KyselyDocumentStore } from '../src/modules/vault/infra/kysely-document-store.js';
import { testIds } from './support/ids.js';
import { toUuid } from '../src/durable/durable-types.js';

/**
 * [T6-M-A3b][WF-21] the durable timer suite on a real database: the voice slot cutover (F-25), the deadline / cold-stall escalations, the reminder
 * mute (F-32), the vault purge clocks (F-17) and the Telegram spike ticket (MA3A-C1 ruling 2). Every behaviour has its failing control.
 */
describe('[T6-M-A3b][WF-21] timer suite', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  let startedAt = '';
  beforeAll(async () => {
    startedAt = fileClock();
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    if (startedAt !== '') retireStateSince(startedAt); // this file's tickets, timers and queued blob erasures must not reach the next file
    await h?.close();
  });
  const db = () => h.runtime.db;
  const sweepAt = (offsetMs: number) =>
    h.runtime.commerce.dueTimers.runDueTimersNow(new Date(Date.now() + offsetMs));
  const tickets = (key: string) =>
    db()
      .selectFrom('ops.discrepancy_ticket')
      .select(['priority', 'category', 'status'])
      .where('dedupe_key', '=', key)
      .execute();

  it('[M-01] every kind apps.due_timer_kind_check admits has a TypeScript kind and vice versa (control: an extra kind is detected)', () => {
    const def = adminSql(
      `SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'due_timer_kind_check' AND conrelid = 'apps.due_timer'::regclass`,
    );
    const inDb = [...def.matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1] as string).sort();
    expect(inDb).toEqual([...TIMER_KINDS].sort());
    expect(inDb).not.toEqual([...TIMER_KINDS, 'GHOST_KIND'].sort());
  });

  it('[F-25] the voice slot claim arms ONE VOICE_SESSION_TIMEOUT timer at the slot expiry; its fire releases the slot EXPIRED; before it the slot stays held; a second fire is a no-op', async () => {
    const s = await completedAccount(h, 'voice-timer');
    const r = await call(h, 'POST', '/api/v1/intake/sessions', {
      token: s.accessToken,
      idem: true,
      body: voiceSessionBody(),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const slotId = String(r.body['session_id']);
    const timer = await db()
      .selectFrom('apps.due_timer')
      .select(['id', 'run_at', 'fired_at'])
      .where('kind', '=', 'VOICE_SESSION_TIMEOUT')
      .where('target_id', '=', slotId)
      .execute();
    expect(timer).toHaveLength(1);
    const slot = () =>
      db()
        .selectFrom('intake.voice_slot')
        .select(['released_at', 'release_reason', 'expires_at'])
        .where('id', '=', slotId)
        .executeTakeFirstOrThrow();
    const held = await slot();
    expect(held.released_at).toBeNull();
    expect(timer[0]?.run_at.getTime()).toBe(held.expires_at.getTime());
    await sweepAt(0); // CONTROL: not yet due
    expect((await slot()).released_at).toBeNull();
    // the slot's TTL passes (the database clock is real: both rows are back-dated)
    adminSql(`UPDATE intake.voice_slot SET expires_at = now() - interval '1 minute' WHERE id = '${slotId}'`);
    adminSql(
      `UPDATE apps.due_timer SET run_at = now() - interval '1 minute' WHERE target_id = '${slotId}' AND kind = 'VOICE_SESSION_TIMEOUT'`,
    );
    await sweepAt(0);
    expect(await slot()).toMatchObject({ release_reason: 'EXPIRED' });
    expect((await slot()).released_at).not.toBeNull();
    expect(
      (
        await db()
          .selectFrom('apps.due_timer')
          .select('fired_at')
          .where('target_id', '=', slotId)
          .executeTakeFirstOrThrow()
      ).fired_at,
    ).not.toBeNull();
    const releasedAt = (await slot()).released_at;
    await sweepAt(60_000);
    expect((await slot()).released_at).toEqual(releasedAt); // idempotent: nothing moved
  });

  it('[F-25][M-1] the timer wins the race: a timer-backed slot overdue by less than the reconcile grace is NOT taken by the reconciler (expired 0) and is released by its timer; a slot with no timer (claimed before 0017) is released by the reconciler only after the grace (controls)', async () => {
    const claim = async (tag: string): Promise<string> => {
      const s = await completedAccount(h, tag);
      const r = await call(h, 'POST', '/api/v1/intake/sessions', {
        token: s.accessToken,
        idem: true,
        body: voiceSessionBody(),
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return String(r.body['session_id']);
    };
    const released = (id: string): string =>
      adminSql(`SELECT coalesce(release_reason, 'HELD') FROM intake.voice_slot WHERE id = '${id}'`);
    const backdate = (id: string, interval: string): void =>
      void adminSql(
        `UPDATE intake.voice_slot SET expires_at = now() - interval '${interval}' WHERE id = '${id}'`,
      );
    const timerBacked = await claim('m1-timer');
    const legacy = await claim('m1-legacy');
    const legacyLate = await claim('m1-legacy-late');
    adminSql(
      `UPDATE apps.due_timer SET cancelled_at = now() WHERE target_id IN ('${legacy}', '${legacyLate}') AND kind = 'VOICE_SESSION_TIMEOUT'`,
    );
    backdate(timerBacked, '1 minute');
    adminSql(
      `UPDATE apps.due_timer SET run_at = now() - interval '1 minute' WHERE target_id = '${timerBacked}' AND kind = 'VOICE_SESSION_TIMEOUT'`,
    );
    backdate(legacy, '1 minute'); // inside the grace: the reconciler leaves it alone
    backdate(legacyLate, '1 hour'); // past the grace: the backstop releases it
    const pass = await h.runtime.reconciler.reconcile(); // the sweep order: reconcile BEFORE the timers
    expect(released(timerBacked)).toBe('HELD');
    expect(released(legacy)).toBe('HELD');
    expect(released(legacyLate)).toBe('EXPIRED');
    expect(pass.expired).toBeGreaterThanOrEqual(1);
    await sweepAt(0);
    expect(released(timerBacked)).toBe('EXPIRED');
    expect(
      adminSql(
        `SELECT fired_at IS NOT NULL FROM apps.due_timer WHERE target_id = '${timerBacked}' AND kind = 'VOICE_SESSION_TIMEOUT'`,
      ),
    ).toBe('t');
    expect(released(legacy)).toBe('HELD'); // CONTROL: no timer, inside the grace
  });

  /** A PAID buyer: its T3 application in `status`, with an official deadline, plus the application id. */
  const buyerApp = async (tag: string, status: string, deadline = "now() + interval '14 days'") => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const app = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    await sql
      .raw(
        `UPDATE apps.application SET status = '${status}', official_deadline_at = ${deadline}, updated_at = now() WHERE id = '${app.id}'`,
      )
      .execute(db());
    return { s, appId: app.id };
  };
  const armTimer = (kind: string, targetId: string, key: string): void => {
    adminSql(
      `INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, payload_json, run_at) VALUES (gen_random_uuid(), '${kind}', '${key}:${randomUUID()}', '${targetId}', '{}', now() - interval '1 second')`,
    );
  };

  it('[WF-21] APP_DEADLINE on an unsubmitted application pages a P0 DEADLINE_BREACH and enqueues msg.app_deadline; on a SUBMITTED one nothing (control)', async () => {
    const open = await buyerApp('dl-open', 'COLLECTING_DOCS');
    const done = await buyerApp('dl-done', 'SUBMITTED');
    armTimer('APP_DEADLINE', open.appId, 'dl');
    armTimer('APP_DEADLINE', done.appId, 'dl');
    await sweepAt(0);
    expect(await tickets(`deadline-breach:${open.appId}`)).toMatchObject([
      { priority: 'P0', category: 'DEADLINE_BREACH', status: 'OPEN' },
    ]);
    expect(await tickets(`deadline-breach:${done.appId}`)).toEqual([]);
    // the WF-07 workflow enqueues from its own durable run: poll for the row (bounded) instead of sleeping
    const mailOf = (applicationId: string) =>
      db()
        .selectFrom('msg.outbox')
        .select('template_key')
        .where('application_id', '=', applicationId)
        .where('template_key', '=', 'msg.app_deadline')
        .execute();
    let mail = await mailOf(open.appId);
    for (let i = 0; i < 100 && mail.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      mail = await mailOf(open.appId);
    }
    expect(mail).toHaveLength(1);
    expect(await mailOf(done.appId)).toEqual([]); // CONTROL: a submitted application is told nothing
  });

  it('[WF-21 cold stall] BLUEPRINT_COLD_ESCALATE pages P1 WIKI_COLD_STALL for an application WF-02 never resolved; not for one that is collecting documents (control); the arming is one timer per application', async () => {
    const stuck = await buyerApp('cold-stuck', 'OPS_REVIEW_REQ');
    const fine = await buyerApp('cold-fine', 'COLLECTING_DOCS');
    armTimer('BLUEPRINT_COLD_ESCALATE', stuck.appId, 'cold');
    armTimer('BLUEPRINT_COLD_ESCALATE', fine.appId, 'cold');
    await sweepAt(0);
    expect(await tickets(`wiki-cold-stall:${stuck.appId}`)).toMatchObject([
      { priority: 'P1', category: 'WIKI_COLD_STALL' },
    ]);
    expect(await tickets(`wiki-cold-stall:${fine.appId}`)).toEqual([]);
    const store = new KyselyBlueprintStore(
      db(),
      { next: () => toUuid(randomUUID()) },
      () => new Date(),
      () => undefined,
    );
    const at = new Date(Date.now() + 1_800_000);
    await store.scheduleColdEscalation(toUuid(fine.appId), at);
    await store.scheduleColdEscalation(toUuid(fine.appId), at);
    const rows = await db()
      .selectFrom('apps.due_timer')
      .select('id')
      .where('dedupe_key', '=', `cold-stall:${fine.appId}`)
      .execute();
    expect(rows).toHaveLength(1);
  });

  it('[F-32] the signed mute: the first call mutes (reminders off, PORTAL_CHECK_7D cancelled) even with no outcome; a decision applies only once (CAS); a forged or expired token is a uniform 404', async () => {
    const a = await buyerApp('mute-a', 'SUBMITTED');
    armTimer('PORTAL_CHECK_7D', a.appId, 'mute');
    await sql`UPDATE apps.application SET portal_reminders_enabled = true, sends_email_notifications = false WHERE id = ${a.appId}::uuid`.execute(
      db(),
    );
    const mute = (token: string, outcome?: string) =>
      call(h, 'POST', '/api/v1/public/reminders/mute', {
        body: { token, ...(outcome === undefined ? {} : { outcome }) },
      });
    const token = h.runtime.msg.reminderMute.mintToken(a.appId);
    expect((await mute(`${token}x`)).status).toBe(404);
    expect((await mute('not-a-token')).status).toBe(404);
    const live = () =>
      db()
        .selectFrom('apps.application')
        .select(['portal_reminders_enabled', 'status', 'decision_outcome'])
        .where('id', '=', a.appId)
        .executeTakeFirstOrThrow();
    expect((await live()).portal_reminders_enabled).toBe(true); // CONTROL: the refused calls changed nothing
    const first = await mute(token); // no outcome: the 1-tap mute still happens
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(await live()).toMatchObject({
      portal_reminders_enabled: false,
      status: 'SUBMITTED',
      decision_outcome: null,
    });
    const pending = await db()
      .selectFrom('apps.due_timer')
      .select('cancelled_at')
      .where('target_id', '=', a.appId)
      .where('kind', '=', 'PORTAL_CHECK_7D')
      .execute();
    expect(pending.every((t) => t.cancelled_at !== null)).toBe(true);
    expect((await mute(token, 'STILL_WAITING')).status).toBe(200); // idempotent; STILL_WAITING only mutes
    expect((await live()).decision_outcome).toBeNull();
    expect((await mute(token, 'REJECTED')).status).toBe(200);
    expect(await live()).toMatchObject({ status: 'DECISION_RECEIVED', decision_outcome: 'REJECTED' });
    expect((await mute(token, 'ACCEPTED')).status).toBe(200); // the CAS keeps the first answer
    expect((await live()).decision_outcome).toBe('REJECTED');
  });

  it('[F-32][L-2] a token never replaces a recorded answer: a WAITLISTED application stays WAITLISTED when the token says REJECTED, while the mute still applies (control: the signed-in applicant CAN re-decide it)', async () => {
    const a = await buyerApp('mute-wait', 'SUBMITTED');
    const mute = (token: string, outcome?: string) =>
      call(h, 'POST', '/api/v1/public/reminders/mute', {
        body: { token, ...(outcome === undefined ? {} : { outcome }) },
      });
    const live = () =>
      db()
        .selectFrom('apps.application')
        .select(['portal_reminders_enabled', 'status', 'decision_outcome'])
        .where('id', '=', a.appId)
        .executeTakeFirstOrThrow();
    await sql`UPDATE apps.application SET portal_reminders_enabled = true WHERE id = ${a.appId}::uuid`.execute(
      db(),
    );
    const token = h.runtime.msg.reminderMute.mintToken(a.appId);
    await h.runtime.commerce.apps.stage6.decide(a.s.applicantId, a.appId, 'WAITLISTED');
    expect(await live()).toMatchObject({ status: 'DECISION_RECEIVED', decision_outcome: 'WAITLISTED' });
    expect((await mute(token, 'REJECTED')).status).toBe(200);
    expect(await live()).toMatchObject({
      portal_reminders_enabled: false, // the mute applied
      status: 'DECISION_RECEIVED',
      decision_outcome: 'WAITLISTED', // the answer did not move
    });
    expect((await mute(token, 'ACCEPTED')).status).toBe(200);
    expect((await live()).decision_outcome).toBe('WAITLISTED');
    // CONTROL: the interactive door re-decides a WAITLISTED answer
    await h.runtime.commerce.apps.stage6.decide(a.s.applicantId, a.appId, 'ACCEPTED');
    expect((await live()).decision_outcome).toBe('ACCEPTED');
  });

  it('[F-32] the public mute route is rate limited per client and per token (a different client / token is not throttled: controls)', async () => {
    const a = await buyerApp('mute-rate', 'SUBMITTED');
    const token = h.runtime.msg.reminderMute.mintToken(a.appId);
    const mute = (tok: string, ip: string) =>
      call(h, 'POST', '/api/v1/public/reminders/mute', { body: { token: tok }, ip });
    // per token: 10 calls an hour from distinct clients, the 11th is refused wherever it comes from
    for (let i = 0; i < 10; i += 1) expect((await mute(token, randomIp())).status).toBe(200);
    const refused = await mute(token, randomIp());
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    const other = await buyerApp('mute-rate-2', 'SUBMITTED');
    expect((await mute(h.runtime.msg.reminderMute.mintToken(other.appId), randomIp())).status).toBe(200); // control: another token
    // per client: 30 forged tokens in 10 minutes from ONE address, the 31st is refused; another address is not
    const ip = randomIp(); // Valkey outlives the run: a fixed address would still carry the last run's budget
    for (let i = 0; i < 30; i += 1) expect((await mute(`forged-${i}`, ip)).status).toBe(404);
    expect((await mute('forged-30', ip)).status).toBe(429);
    expect((await mute('forged-31', randomIp())).status).toBe(404);
  });

  /** Seeds an applicant row with one application and one VALIDATED document through the SQL kit (FK checks off for the application row). */
  const seedVault = (opts: { status: string; closedAgo?: string; deadlineAgo?: string; docAgo: string }) => {
    const id = randomUUID();
    adminSql(
      `SET session_replication_role = replica;
       INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status, closed_at, official_deadline_at, priced_profile_version, priced_at, handed_over_at)
         VALUES ('${id}', '${id}', '${id}', '${id}', 'p', '${id}', 's', '${opts.status}',
                 ${opts.closedAgo === undefined ? 'NULL' : `now() - interval '${opts.closedAgo}'`},
                 ${opts.deadlineAgo === undefined ? 'NULL' : `now() - interval '${opts.deadlineAgo}'`}, 1, now(), ${opts.status === 'HANDED_OVER' ? 'now()' : 'NULL'});
       INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json, effects_done_at, created_at)
         VALUES ('${id}', '${id}', '${id}', 'PASSPORT', 'doc/${id}/q', 100, 'application/pdf', '${id.replaceAll('-', '').padEnd(64, '0')}', 'VALIDATED', 'doc/${id}/c', '{}', now(), now() - interval '${opts.docAgo}')`,
    );
    return id;
  };
  const clock = (id: string): string =>
    adminSql(
      `SELECT coalesce(to_char(purge_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS'), 'NULL') FROM vault.document WHERE id = '${id}'`,
    );
  const iso = (agoDays: number, plusDays: number): string =>
    new Date(Math.floor((Date.now() - agoDays * 86_400_000 + plusDays * 86_400_000) / 1000) * 1000)
      .toISOString()
      .slice(0, 19);

  it('[F-17] closed-without-decision: purge_after = last closed_at + 90 d (whole seconds); a decided / handed-over / still-open applicant gets none from this rule (controls)', async () => {
    const store = new KyselyDocumentStore(db(), testIds());
    await store.startUndecidedClocks(100_000, new Date()); // drain other tests' applicants
    const closed = seedVault({ status: 'CANCELLED_INELIGIBLE', closedAgo: '10 days', docAgo: '20 days' });
    const open = seedVault({ status: 'COLLECTING_DOCS', deadlineAgo: '-30 days', docAgo: '20 days' });
    const handed = seedVault({ status: 'HANDED_OVER', closedAgo: '10 days', docAgo: '20 days' });
    expect(await store.startUndecidedClocks(100_000, new Date())).toBeGreaterThanOrEqual(1);
    const got = clock(closed);
    // expected from the row's own closed_at (a wall-clock comparison flaked across a minute boundary): closed_at + 90 d, whole seconds
    const expected = adminSql(
      `SELECT to_char(date_trunc('second', closed_at + interval '90 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') FROM apps.application WHERE id = '${closed}'`,
    );
    expect(got).toBe(expected);
    expect([clock(open), clock(handed)]).toEqual(['NULL', 'NULL']);
  });

  it('[F-17] abandoned: GREATEST(window close + 270 d, document.created_at + 365 d); a window that closed only 100 days ago is not abandoned (control)', async () => {
    const store = new KyselyDocumentStore(db(), testIds());
    const abandoned = seedVault({ status: 'COLLECTING_DOCS', deadlineAgo: '300 days', docAgo: '400 days' });
    const recent = seedVault({ status: 'COLLECTING_DOCS', deadlineAgo: '100 days', docAgo: '400 days' });
    await store.startUndecidedClocks(100_000, new Date());
    // window + 270 d = 30 days ago; created + 365 d = 35 days ago -> the later one: window + 270 d
    expect(clock(abandoned).slice(0, 13)).toBe(iso(300, 270).slice(0, 13));
    expect(clock(recent)).toBe('NULL');
    // the stale-clock pass must NOT clear an abandoned clock (it protects live applications only)
    await store.clearStaleRetentionClocks(100_000);
    expect(clock(abandoned)).not.toBe('NULL');
  });

  it('[F-17] arming: a clock arms a 7-day WARNING and the DUE timer keyed by its epoch second; the DUE fire deletes the document; a clock that moved makes the fire STALE (document kept)', async () => {
    const store = new KyselyDocumentStore(db(), testIds());
    const id = seedVault({ status: 'CANCELLED_INELIGIBLE', closedAgo: '100 days', docAgo: '120 days' });
    await store.startUndecidedClocks(100_000, new Date());
    const epoch = adminSql(
      `SELECT extract(epoch FROM purge_after)::bigint FROM vault.document WHERE id = '${id}'`,
    );
    const timers = await db()
      .selectFrom('apps.due_timer')
      .select(['kind', 'dedupe_key', 'payload_json'])
      .where('target_id', '=', id)
      .orderBy('kind')
      .execute();
    expect(timers.map((t) => [t.kind, t.dedupe_key])).toEqual([
      ['VAULT_PURGE_DUE', `vault-purge:${id}:${epoch}`],
      ['VAULT_PURGE_WARNING_7D', `vault-purge-warn:${id}:${epoch}`],
    ]);
    // STALE: the clock moves one day later before the timers fire
    adminSql(`UPDATE vault.document SET purge_after = purge_after + interval '1 day' WHERE id = '${id}'`);
    await sweepAt(0);
    expect(adminSql(`SELECT count(*) FROM vault.document WHERE id = '${id}'`)).toBe('1');
    // CONTROL: a fresh document whose clock is past and whose timer reads that clock -> the fire hard-purges it
    const gone = seedVault({ status: 'CANCELLED_INELIGIBLE', closedAgo: '100 days', docAgo: '120 days' });
    await store.startUndecidedClocks(100_000, new Date());
    await sweepAt(0);
    expect(adminSql(`SELECT count(*) FROM vault.document WHERE id = '${gone}'`)).toBe('0');
  });

  /** A real buyer whose applications are all closed at `closedAt` and who holds ONE VALIDATED document (the SQL kit: no FK checks on the slot). */
  const closedBuyerWithDocument = async (tag: string, closedAt: string) => {
    const b = await buyerApp(tag, 'COLLECTING_DOCS');
    const docId = randomUUID();
    adminSql(
      `SET session_replication_role = replica;
       INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json, effects_done_at, created_at)
         VALUES ('${docId}', '${b.s.applicantId}', '${docId}', 'PASSPORT', 'doc/${docId}/q', 100, 'application/pdf', '${docId.replaceAll('-', '').padEnd(64, '0')}', 'VALIDATED', 'doc/${docId}/c', '{}', now(), now() - interval '120 days')`,
    );
    const close = (): void =>
      void adminSql(
        `UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE', closed_at = '${closedAt}' WHERE applicant_id = '${b.s.applicantId}'`,
      );
    close();
    return { ...b, docId, close };
  };

  it('[F-17] a cleared clock that recomputes to the SAME epoch re-arms: the cancelled rows come back to life, the warning is sent once and the timer purges the document (control: a DO NOTHING arm leaves the dead rows dead)', async () => {
    const store = new KyselyDocumentStore(db(), testIds());
    const closedAt = new Date(Math.floor((Date.now() - 100 * 86_400_000) / 1000) * 1000).toISOString();
    const t = await closedBuyerWithDocument('rearm', closedAt);
    const epochOf = (): string =>
      adminSql(
        `SELECT coalesce(extract(epoch FROM purge_after)::bigint::text, 'NULL') FROM vault.document WHERE id = '${t.docId}'`,
      );
    const live = (): string =>
      adminSql(
        `SELECT count(*) FROM apps.due_timer WHERE target_id = '${t.docId}' AND fired_at IS NULL AND cancelled_at IS NULL`,
      );
    await store.startUndecidedClocks(100_000, new Date());
    const epoch = epochOf();
    expect(epoch).not.toBe('NULL');
    expect(live()).toBe('2');
    // a new purchase: the clock is cleared and both timers cancelled
    adminSql(
      `UPDATE apps.application SET status = 'COLLECTING_DOCS', closed_at = NULL, official_deadline_at = now() + interval '30 days' WHERE applicant_id = '${t.s.applicantId}'`,
    );
    expect(await store.clearStaleRetentionClocks(100_000)).toBeGreaterThanOrEqual(1);
    expect(epochOf()).toBe('NULL');
    expect(live()).toBe('0');
    // CONTROL (the pre-fix arm): the same keys inserted with DO NOTHING stay dead
    const dead = await db()
      .selectFrom('apps.due_timer')
      .select(['kind', 'dedupe_key', 'run_at'])
      .where('target_id', '=', t.docId)
      .execute();
    expect(dead).toHaveLength(2);
    for (const d of dead)
      await sql`INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, run_at) VALUES (gen_random_uuid(), ${d.kind}, ${d.dedupe_key}, ${t.docId}::uuid, ${d.run_at}) ON CONFLICT (dedupe_key) DO NOTHING`.execute(
        db(),
      );
    expect(live()).toBe('0');
    // the application closes again at the same instant: the clock recomputes to the same second and the timers live again
    t.close();
    await store.startUndecidedClocks(100_000, new Date());
    expect(epochOf()).toBe(epoch);
    expect(live()).toBe('2');
    // the warning fires first (DUE parked in the future), sends ONE notice; then the DUE timer purges the document
    adminSql(
      `UPDATE apps.due_timer SET run_at = now() + interval '1 hour' WHERE target_id = '${t.docId}' AND kind = 'VAULT_PURGE_DUE'`,
    );
    await sweepAt(0);
    const notices = (): string =>
      adminSql(
        `SELECT count(*) FROM msg.outbox WHERE applicant_id = '${t.s.applicantId}' AND template_key = 'msg.vault_purge_7d_notice'`,
      );
    // WF-07 enqueues from its own durable workflow: poll for the row instead of sleeping
    for (let i = 0; i < 100 && notices() === '0'; i += 1) await new Promise((r) => setTimeout(r, 100));
    expect(notices()).toBe('1');
    expect(adminSql(`SELECT count(*) FROM vault.document WHERE id = '${t.docId}'`)).toBe('1');
    adminSql(
      `UPDATE apps.due_timer SET run_at = now() - interval '1 second' WHERE target_id = '${t.docId}' AND kind = 'VAULT_PURGE_DUE'`,
    );
    const events = captureEvents();
    try {
      await sweepAt(0);
    } finally {
      events.restore();
    }
    expect(events.named('VAULT_PURGED').map((e) => [e['documentId'], e['via']])).toContainEqual([
      t.docId,
      'TIMER',
    ]);
    expect(adminSql(`SELECT count(*) FROM vault.document WHERE id = '${t.docId}'`)).toBe('0');
    expect(live()).toBe('0');
    expect(notices()).toBe('1');
  });

  it('[ruling 6] the backstop deletes a document whose clock expired over an hour ago while its DUE timer was cancelled (logged VAULT_PURGED via BACKSTOP); a clock inside the hour and a live application (clock cleared first) are kept (controls)', async () => {
    const store = new KyselyDocumentStore(db(), testIds());
    const closedAt = new Date(Math.floor((Date.now() - 100 * 86_400_000) / 1000) * 1000).toISOString();
    const gone = await closedBuyerWithDocument('backstop-gone', closedAt);
    const fresh = await closedBuyerWithDocument('backstop-fresh', closedAt);
    const live = await closedBuyerWithDocument('backstop-live', closedAt);
    await store.startUndecidedClocks(100_000, new Date());
    adminSql(
      `UPDATE apps.due_timer SET cancelled_at = now() WHERE target_id IN ('${gone.docId}', '${fresh.docId}', '${live.docId}') AND fired_at IS NULL`,
    );
    adminSql(
      `UPDATE vault.document SET purge_after = date_trunc('second', now() - interval '2 hours') WHERE id = '${gone.docId}'`,
    );
    adminSql(
      `UPDATE vault.document SET purge_after = date_trunc('second', now() - interval '10 minutes') WHERE id = '${fresh.docId}'`,
    );
    adminSql(
      `UPDATE vault.document SET purge_after = date_trunc('second', now() - interval '2 hours') WHERE id = '${live.docId}'`,
    );
    // the applications of the two closed buyers last changed days ago: the recompute pass (recently changed applicants only) leaves the hand-set clocks alone
    adminSql(
      `UPDATE apps.application SET updated_at = now() - interval '3 days' WHERE applicant_id IN ('${gone.s.applicantId}', '${fresh.s.applicantId}')`,
    );
    // the live applicant bought again: the reverse pass runs first and clears the clock
    adminSql(
      `UPDATE apps.application SET status = 'COLLECTING_DOCS', closed_at = NULL, official_deadline_at = now() + interval '30 days' WHERE applicant_id = '${live.s.applicantId}'`,
    );
    await store.clearStaleRetentionClocks(100_000);
    // the production sweep: clear, start, then the backstop; its proof of a purge is a VAULT_PURGED line (the row is gone)
    const events = captureEvents();
    try {
      await h.runtime.vault.retentionSweep();
    } finally {
      events.restore();
    }
    const purged = events.named('VAULT_PURGED').map((e) => [e['documentId'], e['via']]);
    expect(purged).toContainEqual([gone.docId, 'BACKSTOP']);
    expect(purged.map((p) => p[0])).not.toContain(fresh.docId);
    expect(purged.map((p) => p[0])).not.toContain(live.docId);
    const present = (id: string): string =>
      adminSql(`SELECT count(*) FROM vault.document WHERE id = '${id}'`);
    expect([present(gone.docId), present(fresh.docId), present(live.docId)]).toEqual(['0', '1', '1']);
    // the blobs of the deleted row went to the erasure outbox (H5)
    expect(
      adminSql(`SELECT count(*) FROM vault.blob_erasure_queue WHERE object_key = 'doc/${gone.docId}/c'`),
    ).toBe('1');
  });

  it('[ruling 2] the Telegram spike: 5 BAD_REQUEST in 10 minutes raise ONE P1 (4 raise none; 20 FORBIDDEN raise none); it resolves when the hour is clean', async () => {
    const insert = (cls: 'BAD_REQUEST' | 'FORBIDDEN', n: number, ageMin = 1): void => {
      const base = Math.floor(Math.random() * 1_000_000_000) + 1_000_000_000;
      adminSql(
        `INSERT INTO msg.telegram_update_dedupe (update_id, received_at, completed_at, undeliverable_class)
         SELECT ${base} + g, now(), now() - interval '${ageMin} minutes', '${cls}' FROM generate_series(1, ${n}) g`,
      );
    };
    const clear = (): void => {
      adminSql(`DELETE FROM msg.telegram_update_dedupe WHERE undeliverable_class IS NOT NULL`);
    };
    const key = 'tg-undeliverable:spike';
    const run = () => h.runtime.msg.telegramSpike.run();
    clear();
    insert('BAD_REQUEST', 4);
    insert('FORBIDDEN', 20);
    expect((await run()).state).toBe('QUIET');
    expect((await tickets(key)).filter((t) => t.status === 'OPEN')).toEqual([]);
    insert('BAD_REQUEST', 1);
    expect((await run()).state).toBe('RAISED');
    await run(); // the 60 s repeat is a no-op (one OPEN ticket per key)
    expect((await tickets(key)).filter((t) => t.status === 'OPEN')).toMatchObject([
      { priority: 'P1', category: 'TELEGRAM_UNDELIVERABLE_SPIKE' },
    ]);
    clear();
    expect((await run()).state).toBe('RESOLVED');
    expect((await tickets(key)).filter((t) => t.status === 'OPEN')).toEqual([]);
  });
});
