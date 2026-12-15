import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FUNNEL_STEPS } from '@prometheus/contracts';
import { adminSql } from '@prometheus/db/testing';
import { auditCountOf, auditText, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { M3Fixtures } from './support/m3-fixtures.js';
import { restoreRolePermissions, setRolePermission } from './support/step-up-it.js';

/**
 * [T6-M-C3][P4 item 2][ENG-T6 section 6 M7/M8 and L183, Legal 5.5, docs/12, docs/08 Modules 7 and 8; G7, G8][guardrails: k >= 5 SQL-enforced below SUPER_ADMIN / OPS_MANAGER (K5_NO_PII
 * for a Wiki editor), lock L8, raw export 403, step-up bound to its event, M-7 replay row, zero-PII audit, RBAC IT 10] the Looking Glass and the Observatory over the REAL database as
 * `ops_api_server`: what each role gets of the same cells, the audits of the unsuppressed reads, the three loop actions, the comment redaction and its replay.
 */
describe('[T6-M-C3][M7][M8] Looking Glass and Attention Observatory', () => {
  let h: RouteHarness;
  let clock: string;
  const fx = new M3Fixtures();
  const base = '/api/v1/admin';
  const q = (text: string): string => adminSql(text);
  const tag = randomUUID().slice(0, 8);
  const BIG = `it.p4b.${tag}.big`;
  const SMALL = `it.p4b.${tag}.small`;
  const PAY = `it.p4b.${tag}.pay`;
  const STEP_BIG = `itp4b_${tag.replace(/-/g, '')}_big`;
  const STEP_SMALL = `itp4b_${tag.replace(/-/g, '')}_small`;
  const COMMENT = 'the counselor told me to call Rustam about my visa';

  /** One feedback event of its own applicant (so a cell counts its events as respondents). */
  const event = (o: {
    surface: string;
    subject?: string;
    sentiment?: 'UP' | 'DOWN' | 'NEUTRAL';
    comment?: string;
    applicant?: string;
  }): { id: string; applicant: string } => {
    const applicant = o.applicant ?? fx.student().id;
    const id = randomUUID();
    q(
      `INSERT INTO fb.ai_feedback_event (id, applicant_id, respondent_role, subject_type, target_id, surface_code, sentiment, comment_redacted)
       VALUES ('${id}', '${applicant}', 'APPLICANT', '${o.subject ?? 'BLUEPRINT'}', '${randomUUID()}', '${o.surface}', '${o.sentiment ?? 'UP'}',
               ${o.comment === undefined ? 'NULL' : `'${o.comment}'`})`,
    );
    return { id, applicant };
  };
  const cellsOf = (body: Record<string, unknown>, surface: string): Array<Record<string, unknown>> =>
    (body['cells'] as Array<Record<string, unknown>>).filter((c) => c['surface_code'] === surface);
  const auditRows = (action: string, target: string): number => auditCountOf(action, target);
  const stepRows = (rows: Array<Record<string, unknown>>, key: string): Array<Record<string, unknown>> =>
    rows.filter((c) => c['step_key'] === key);

  /** Distinct actors seeded on each of the nine funnel steps (a falling funnel, every step at or above the k = 5 floor). */
  const FUNNEL_ACTORS = [40, 32, 26, 20, 14, 10, 8, 6, 5];
  const funnelEventIds: string[] = [];
  let seeded: {
    big: Array<{ id: string; applicant: string }>;
    small: Array<{ id: string; applicant: string }>;
  };

  beforeAll(async () => {
    clock = fileClock();
    h = await openRouteHarness();
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    // BIG: 6 respondents (visible to everyone), SMALL: 3 (suppressed below FULL), PAY: 6 respondents on a subject Student Support and the Wiki editor never see
    seeded = {
      big: Array.from({ length: 6 }, (_, i) =>
        event({ surface: BIG, sentiment: i < 4 ? 'UP' : 'DOWN', ...(i === 0 ? { comment: COMMENT } : {}) }),
      ),
      small: Array.from({ length: 3 }, () => event({ surface: SMALL })),
    };
    for (let i = 0; i < 6; i += 1) event({ surface: PAY, subject: 'PARENT_PAY' });
    // the funnel's materialised view: 6 distinct actors on one step, 3 on another
    const rows = (step: string, n: number): string =>
      Array.from(
        { length: n },
        () => `(gen_random_uuid(), now(), gen_random_uuid(), '${step}', 'SERVER_AUTHORITATIVE')`,
      ).join(',');
    // T7 M-0.1: the nine ruled step names (COMM-ARCH-T7-RULINGS section 2), each with enough distinct actors to be exposed at k >= 5; the events carry known ids so afterAll removes exactly these
    const funnel = FUNNEL_STEPS.flatMap((step, i) =>
      Array.from({ length: FUNNEL_ACTORS[i] ?? 5 }, () => ({ id: randomUUID(), name: step.eventName })),
    );
    funnelEventIds.push(...funnel.map((e) => e.id));
    const funnelRows = funnel
      .map((e) => `('${e.id}', now(), gen_random_uuid(), '${e.name}', 'SERVER_AUTHORITATIVE')`)
      .join(',');
    q(
      `INSERT INTO tel.user_behavior_event (event_id, occurred_at, session_id, event_name, authority) VALUES ${rows(STEP_BIG, 6)}, ${rows(STEP_SMALL, 3)}, ${funnelRows};
       REFRESH MATERIALIZED VIEW tel.mv_funnel_step_daily`,
    );
  });
  afterAll(async () => {
    q(`DELETE FROM fb.ai_feedback_event WHERE surface_code LIKE 'it.p4b.${tag}.%'`);
    q(
      `DELETE FROM tel.user_behavior_event WHERE event_name LIKE 'itp4b_%'${funnelEventIds.length === 0 ? '' : ` OR event_id IN (${funnelEventIds.map((id) => `'${id}'`).join(',')})`}; REFRESH MATERIALIZED VIEW tel.mv_funnel_step_daily`,
    );
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    retireStateSince(clock);
    await h?.close();
  });

  describe('GET /looking-glass/overview (LG_AGGREGATE_READ): the same cells at the disclosure of each role', () => {
    it('SUPER_ADMIN and OPS_MANAGER read FULL (k >= 1): the 3-respondent cell shows its counts; the read is audited, without a student', async () => {
      const before = auditRows('LOOKING_GLASS_OVERVIEW_READ', 'VIEW:looking-glass.overview');
      for (const role of ['SUPER_ADMIN', 'OPS_MANAGER'] as const) {
        const res = await h.get(role, `${base}/looking-glass/overview`);
        expect(res.status, role).toBe(200);
        expect(res.body).toMatchObject({ disclosure: 'FULL', k_min: 1, window_days: 30 });
        expect(cellsOf(res.body, SMALL)).toEqual([
          expect.objectContaining({ suppressed: false, respondents: 3, up_count: 3, down_count: 0 }),
        ]);
        expect(cellsOf(res.body, BIG)).toEqual([
          expect.objectContaining({ suppressed: false, respondents: 6, up_count: 4, down_count: 2 }),
        ]);
      }
      expect(auditRows('LOOKING_GLASS_OVERVIEW_READ', 'VIEW:looking-glass.overview')).toBe(before + 2);
      const text = auditText('LOOKING_GLASS_OVERVIEW_READ', 'VIEW:looking-glass.overview');
      expect(text).not.toContain(COMMENT);
      for (const a of seeded.big) expect(text).not.toContain(a.applicant);
    });

    it('STUDENT_SUPPORT reads the K5 view: the 3-respondent cell is suppressed with NO measure, the 6-respondent one shows, PARENT_PAY is not in its scope, and the read leaves no audit row', async () => {
      const before = auditRows('LOOKING_GLASS_OVERVIEW_READ', 'VIEW:looking-glass.overview');
      const res = await h.get('STUDENT_SUPPORT', `${base}/looking-glass/overview`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ disclosure: 'K5', k_min: 5 });
      expect(cellsOf(res.body, SMALL)).toEqual([
        {
          day: expect.any(String),
          subject_type: 'BLUEPRINT',
          surface_code: SMALL,
          suppressed: true,
          respondents: null,
          up_count: null,
          down_count: null,
          neutral_count: null,
        },
      ]);
      expect(cellsOf(res.body, BIG)).toEqual([
        expect.objectContaining({ suppressed: false, respondents: 6 }),
      ]);
      expect(cellsOf(res.body, PAY)).toEqual([]);
      expect(auditRows('LOOKING_GLASS_OVERVIEW_READ', 'VIEW:looking-glass.overview')).toBe(before);
      expect(JSON.stringify(res.body)).not.toContain(COMMENT);
    });

    it('FINANCE_ANALYST reads K5_NO_PII over ALL subjects (PARENT_PAY included), WIKI_EDITOR K5_NO_PII over Blueprint and Match only; neither answer holds an applicant or a comment', async () => {
      const f = await h.get('FINANCE_ANALYST', `${base}/looking-glass/overview`);
      expect(f.body).toMatchObject({ disclosure: 'K5_NO_PII', k_min: 5 });
      expect(cellsOf(f.body, PAY)).toEqual([expect.objectContaining({ suppressed: false, respondents: 6 })]);
      expect(cellsOf(f.body, SMALL)).toEqual([
        expect.objectContaining({ suppressed: true, respondents: null }),
      ]);
      const w = await h.get('WIKI_EDITOR', `${base}/looking-glass/overview`);
      expect(w.body).toMatchObject({ disclosure: 'K5_NO_PII', k_min: 5 });
      expect(cellsOf(w.body, BIG)).toHaveLength(1);
      expect(cellsOf(w.body, PAY)).toEqual([]);
      for (const res of [f, w]) {
        const text = JSON.stringify(res.body);
        expect(text).not.toContain(COMMENT);
        for (const a of seeded.big) expect(text).not.toContain(a.applicant);
        expect(text).not.toMatch(/applicant_id|application_id|comment/);
      }
    });

    it('a malformed window is 400', async () => {
      for (const bad of ['days=0', 'days=91', 'days=x', 'extra=1'])
        expect((await h.get('OPS_MANAGER', `${base}/looking-glass/overview?${bad}`)).status, bad).toBe(400);
    });
  });

  describe('GET /looking-glass/stream and /events/:id/replay (LG_FULL_READ, lock L8)', () => {
    it('SUPER_ADMIN and OPS_MANAGER read the raw stream (applicant and scrubbed comment), audited every time; the other three roles are 403', async () => {
      const before = auditRows('LOOKING_GLASS_STREAM_READ', 'VIEW:looking-glass.stream');
      const res = await h.get('OPS_MANAGER', `${base}/looking-glass/stream?limit=100&unresolved=true`);
      expect(res.status).toBe(200);
      const events = res.body['events'] as Array<Record<string, unknown>>;
      const mine = events.find((e) => e['id'] === seeded.big[0]?.id);
      expect(mine).toMatchObject({
        applicant_id: seeded.big[0]?.applicant,
        comment: COMMENT,
        subject_type: 'BLUEPRINT',
      });
      expect((await h.get('SUPER_ADMIN', `${base}/looking-glass/stream`)).status).toBe(200);
      expect(auditRows('LOOKING_GLASS_STREAM_READ', 'VIEW:looking-glass.stream')).toBe(before + 2);
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect((await h.get(role, `${base}/looking-glass/stream`)).status, role).toBe(403);
    });

    it('pages by a (created_at, id) cursor with no repeat and no gap, and filters by sentiment', async () => {
      const first = await h.get('SUPER_ADMIN', `${base}/looking-glass/stream?limit=2`);
      const next = first.body['next_before'] as { before_created_at: string; before_id: string };
      expect(next).not.toBeNull();
      const second = await h.get(
        'SUPER_ADMIN',
        `${base}/looking-glass/stream?limit=2&before_created_at=${encodeURIComponent(next.before_created_at)}&before_id=${next.before_id}`,
      );
      const ids = [
        ...(first.body['events'] as Array<{ id: string }>),
        ...(second.body['events'] as Array<{ id: string }>),
      ].map((e) => e.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(4);
      const down = await h.get('SUPER_ADMIN', `${base}/looking-glass/stream?limit=100&sentiment=DOWN`);
      for (const e of down.body['events'] as Array<{ sentiment: string }>) expect(e.sentiment).toBe('DOWN');
      expect(
        (await h.get('SUPER_ADMIN', `${base}/looking-glass/stream?before_id=${randomUUID()}`)).status,
      ).toBe(400);
      expect((await h.get('SUPER_ADMIN', `${base}/looking-glass/stream?limit=101`)).status).toBe(400);
    });

    it('a replay shows the event with the signals of the same applicant on the same target, audited against the event; an unknown event is 404; the three other roles are 403', async () => {
      const ev = event({ surface: BIG });
      const target = q(`SELECT target_id FROM fb.ai_feedback_event WHERE id = '${ev.id}'`);
      q(
        `INSERT INTO fb.ai_implicit_signal (id, applicant_id, signal_kind, subject_type, target_id, value_num)
         VALUES ('${randomUUID()}', '${ev.applicant}', 'REGENERATE', 'BLUEPRINT', '${target}', 1), ('${randomUUID()}', '${ev.applicant}', 'DWELL', 'BLUEPRINT', '${target}', 12.5),
                ('${randomUUID()}', '${ev.applicant}', 'COPY', 'BLUEPRINT', '${randomUUID()}', NULL)`,
      );
      const res = await h.get('OPS_MANAGER', `${base}/looking-glass/events/${ev.id}/replay`);
      expect(res.status).toBe(200);
      expect(res.body['event']).toMatchObject({ id: ev.id, applicant_id: ev.applicant });
      expect((res.body['signals'] as Array<{ kind: string }>).map((s) => s.kind).sort()).toEqual([
        'DWELL',
        'REGENERATE',
      ]);
      expect(auditRows('LOOKING_GLASS_REPLAY_READ', ev.id)).toBe(1);
      expect((await h.get('OPS_MANAGER', `${base}/looking-glass/events/${randomUUID()}/replay`)).status).toBe(
        404,
      );
      expect((await h.get('OPS_MANAGER', `${base}/looking-glass/events/not-a-uuid/replay`)).status).toBe(404);
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect((await h.get(role, `${base}/looking-glass/events/${ev.id}/replay`)).status, role).toBe(403);
    });
  });

  describe('POST /looking-glass/events/:id/{escalate,resolve-loop} (LG_LOOP_WORK)', () => {
    it('escalate raises ONE P1 FEEDBACK_ESCALATION ticket (ids and subject only, no comment) and an audit row; the Student Support role, which sees the STUDENT family, can read the ticket but not call the route', async () => {
      const ev = event({ surface: BIG, comment: COMMENT });
      const res = await h.post('OPS_MANAGER', `${base}/looking-glass/events/${ev.id}/escalate`, {});
      expect([res.status, res.body['escalated']], JSON.stringify(res.body)).toEqual([200, true]);
      const ticket = q(
        `SELECT priority || '|' || category || '|' || applicant_id || '|' || summary_struct::text FROM ops.discrepancy_ticket WHERE dedupe_key = 'feedback-escalation:${ev.id}'`,
      );
      expect(ticket).toContain(`P1|FEEDBACK_ESCALATION|${ev.applicant}`);
      expect(ticket).not.toContain(COMMENT);
      expect(auditRows('LOOKING_GLASS_ESCALATE', ev.id)).toBe(1);
      // [L-4] a second escalation of the same event raises no ticket and is audited as the REPLAY, never as a second escalation
      const rolls = q(
        `SELECT count(*) || '|' || min(tg_digest_roll_count) FROM ops.discrepancy_ticket WHERE dedupe_key = 'feedback-escalation:${ev.id}'`,
      );
      expect((await h.post('OPS_MANAGER', `${base}/looking-glass/events/${ev.id}/escalate`, {})).status).toBe(
        200,
      );
      expect(auditRows('LOOKING_GLASS_ESCALATE', ev.id)).toBe(1);
      expect(auditRows('LOOKING_GLASS_ESCALATE_REPLAY', ev.id)).toBe(1);
      expect(
        q(
          `SELECT count(*) || '|' || min(tg_digest_roll_count) FROM ops.discrepancy_ticket WHERE dedupe_key = 'feedback-escalation:${ev.id}'`,
        ),
      ).toBe(rolls);
      expect(
        (await h.post('STUDENT_SUPPORT', `${base}/looking-glass/events/${ev.id}/escalate`, {})).status,
      ).toBe(403);
      expect(
        (await h.post('OPS_MANAGER', `${base}/looking-glass/events/${randomUUID()}/escalate`, {})).status,
      ).toBe(404);
      expect(
        (await h.post('OPS_MANAGER', `${base}/looking-glass/events/${ev.id}/escalate`, { extra: 1 })).status,
      ).toBe(400);
    });

    it('resolve-loop: the first resolver wins (200, the admin and the instant are stored), the second is 409, two concurrent calls make exactly one 200; a closed loop cannot be escalated', async () => {
      const ev = event({ surface: BIG });
      const path = `${base}/looking-glass/events/${ev.id}/resolve-loop`;
      const [a, b] = await Promise.all([
        h.post('SUPER_ADMIN', path, { note_code: 'HANDLED_BY_SUPPORT' }),
        h.post('OPS_MANAGER', path, { note_code: 'HANDLED_BY_SUPPORT' }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect(
        q(
          `SELECT (loop_resolved_at IS NOT NULL) || '|' || (loop_resolved_by_admin_id IS NOT NULL) FROM fb.ai_feedback_event WHERE id = '${ev.id}'`,
        ),
      ).toBe('true|true');
      expect(auditRows('LOOKING_GLASS_LOOP_RESOLVE', ev.id)).toBe(1);
      expect((await h.post('OPS_MANAGER', path, { note_code: 'HANDLED_BY_SUPPORT' })).status).toBe(409);
      expect((await h.post('OPS_MANAGER', `${base}/looking-glass/events/${ev.id}/escalate`, {})).status).toBe(
        409,
      );
      for (const bad of [{}, { note_code: 'free text' }, { note_code: 'OK_CODE', extra: 1 }])
        expect((await h.post('OPS_MANAGER', path, bad)).status, JSON.stringify(bad)).toBe(400);
      expect(
        (
          await h.post('OPS_MANAGER', `${base}/looking-glass/events/${randomUUID()}/resolve-loop`, {
            note_code: 'DONE_CODE',
          })
        ).status,
      ).toBe(404);
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect((await h.post(role, path, { note_code: 'DONE_CODE' })).status, role).toBe(403);
    });
  });

  describe('POST /looking-glass/events/:id/redact-comment (FEEDBACK_COMMENT_REDACT, step-up bound to the event)', () => {
    const path = (id: string): string => `${base}/looking-glass/events/${id}/redact-comment`;
    const payload = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
      event_id: id,
      reason: 'the comment names a third party',
      ...over,
    });
    const commentOf = (id: string): string =>
      q(`SELECT coalesce(comment_redacted, '<null>') FROM fb.ai_feedback_event WHERE id = '${id}'`);
    const unconsumed = (adminId: string): number =>
      Number(
        q(
          `SELECT count(*) FROM ops.admin_webauthn_challenge WHERE admin_user_id = '${adminId}' AND action_type = 'FEEDBACK_COMMENT_REDACT' AND consumed_at IS NULL`,
        ),
      );

    it('the first redaction replaces the comment with the constant and writes one zero-PII audit row; the SECOND is a no-op audited as its own action (M-7 REPLAY row), the comment unchanged', async () => {
      const ev = event({ surface: BIG, comment: COMMENT });
      const first = await h.signed(
        'OPS_MANAGER',
        'POST',
        path(ev.id),
        'FEEDBACK_COMMENT_REDACT',
        payload(ev.id),
      );
      expect([first.status, first.body['redacted']], JSON.stringify(first.body)).toEqual([200, true]);
      expect(commentOf(ev.id)).toBe('[REMOVED]');
      expect(auditRows('FEEDBACK_COMMENT_REDACT', ev.id)).toBe(1);
      expect(auditRows('FEEDBACK_COMMENT_REDACT_REPLAY', ev.id)).toBe(0);
      const second = await h.signed(
        'SUPER_ADMIN',
        'POST',
        path(ev.id),
        'FEEDBACK_COMMENT_REDACT',
        payload(ev.id),
      );
      expect([second.status, second.body['redacted']]).toEqual([200, false]);
      expect(commentOf(ev.id)).toBe('[REMOVED]');
      expect(auditRows('FEEDBACK_COMMENT_REDACT', ev.id)).toBe(1);
      expect(auditRows('FEEDBACK_COMMENT_REDACT_REPLAY', ev.id)).toBe(1);
      for (const action of ['FEEDBACK_COMMENT_REDACT', 'FEEDBACK_COMMENT_REDACT_REPLAY'])
        for (const leak of [COMMENT, 'Rustam', 'visa', ev.applicant])
          expect(auditText(action, ev.id)).not.toContain(leak);
    });

    it('CONTROL (tampered payload): a signature over one reason cannot carry another: 403, the comment stays, the challenge stays unconsumed', async () => {
      const ev = event({ surface: BIG, comment: COMMENT });
      const before = unconsumed(h.admin('OPS_MANAGER').id);
      const res = await h.signed(
        'OPS_MANAGER',
        'POST',
        path(ev.id),
        'FEEDBACK_COMMENT_REDACT',
        payload(ev.id),
        payload(ev.id, { reason: 'a different reason after signing' }),
      );
      expect(res.status).toBe(403);
      expect(commentOf(ev.id)).toBe(COMMENT);
      expect(unconsumed(h.admin('OPS_MANAGER').id)).toBeGreaterThanOrEqual(before);
      expect(auditRows('FEEDBACK_COMMENT_REDACT', ev.id)).toBe(0);
    });

    it('CONTROL (another target): a signature for one event cannot redact another event named by the path', async () => {
      const a = event({ surface: BIG, comment: COMMENT });
      const b = event({ surface: BIG, comment: COMMENT });
      const res = await h.signed('OPS_MANAGER', 'POST', path(b.id), 'FEEDBACK_COMMENT_REDACT', payload(a.id));
      expect([400, 403]).toContain(res.status);
      expect(commentOf(a.id)).toBe(COMMENT);
      expect(commentOf(b.id)).toBe(COMMENT);
    });

    it('an event with no comment is 409 and the consumed challenge rolls back; an unknown event is 404; STUDENT_SUPPORT, WIKI_EDITOR and FINANCE_ANALYST are refused before any challenge exists', async () => {
      const bare = event({ surface: BIG });
      const res = await h.signed(
        'OPS_MANAGER',
        'POST',
        path(bare.id),
        'FEEDBACK_COMMENT_REDACT',
        payload(bare.id),
      );
      expect(res.status).toBe(409);
      expect(
        auditRows('FEEDBACK_COMMENT_REDACT', bare.id) + auditRows('FEEDBACK_COMMENT_REDACT_REPLAY', bare.id),
      ).toBe(0);
      const ghost = randomUUID();
      expect(
        (await h.signed('OPS_MANAGER', 'POST', path(ghost), 'FEEDBACK_COMMENT_REDACT', payload(ghost)))
          .status,
      ).toBe(404);
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const) {
        const denied = await h.signed(
          role,
          'POST',
          path(bare.id),
          'FEEDBACK_COMMENT_REDACT',
          payload(bare.id),
        );
        expect([denied.status, denied.stage], role).toEqual([403, 'options']);
      }
    });
  });

  describe('GET /observatory/{overview,waterfall,dual-buyer,killers} (OBS_CORE_READ, OBS_FINANCE_READ)', () => {
    it('OBS_OVERVIEW: SUPER_ADMIN and OPS_MANAGER read the raw funnel (k >= 1: the 3-actor step shows) and are audited; STUDENT_SUPPORT and FINANCE_ANALYST read the K5 view (that step is suppressed, no measure) and are not; WIKI_EDITOR is 403', async () => {
      const before = auditRows('OBSERVATORY_READ', 'VIEW:observatory.overview');
      const s = await h.get('SUPER_ADMIN', `${base}/observatory/overview`);
      expect(s.body).toMatchObject({ view: 'overview', disclosure: 'FULL', k_min: 1 });
      const cells = s.body['cells'] as Array<Record<string, unknown>>;
      expect(stepRows(cells, STEP_SMALL)).toEqual([
        expect.objectContaining({ suppressed: false, distinct_actors: 3, events: 3 }),
      ]);
      expect(stepRows(cells, STEP_BIG)).toEqual([
        expect.objectContaining({ suppressed: false, distinct_actors: 6 }),
      ]);
      expect((await h.get('OPS_MANAGER', `${base}/observatory/overview`)).status).toBe(200);
      expect(auditRows('OBSERVATORY_READ', 'VIEW:observatory.overview')).toBe(before + 2);
      for (const role of ['STUDENT_SUPPORT', 'FINANCE_ANALYST'] as const) {
        const res = await h.get(role, `${base}/observatory/overview`);
        expect(res.body, role).toMatchObject({ disclosure: 'K5', k_min: 5 });
        const k = res.body['cells'] as Array<Record<string, unknown>>;
        expect(stepRows(k, STEP_SMALL), role).toEqual([
          {
            day: expect.any(String),
            step_key: STEP_SMALL,
            suppressed: true,
            distinct_actors: null,
            events: null,
          },
        ]);
        expect(stepRows(k, STEP_BIG), role).toEqual([
          expect.objectContaining({ suppressed: false, distinct_actors: 6 }),
        ]);
      }
      expect(auditRows('OBSERVATORY_READ', 'VIEW:observatory.overview')).toBe(before + 2);
      expect((await h.get('WIKI_EDITOR', `${base}/observatory/overview`)).status).toBe(403);
    });

    it('the other three aggregates answer 200 with their own shape for every role the table lets in (W has none by default), and the raw export stays 403 for all five', async () => {
      // F2: the waterfall and the killers are derived from the funnel cells (docs/12 names no event for any of the nine steps, so every step is reported unmapped and nothing is ranked); only dual-buyer has cells of its own
      for (const [route, key] of [
        ['waterfall', 'unmapped_steps'],
        ['dual-buyer', 'cells'],
        ['killers', 'killers'],
      ] as const) {
        // architect ruling (a): waterfall and killers are the core funnel (docs/08 L55: Student Support "Read-Only Core Funnel (k>=5)"); only dual-buyer carries money
        const roles =
          route === 'dual-buyer'
            ? (['SUPER_ADMIN', 'OPS_MANAGER', 'FINANCE_ANALYST'] as const)
            : (['SUPER_ADMIN', 'OPS_MANAGER', 'STUDENT_SUPPORT', 'FINANCE_ANALYST'] as const);
        for (const role of roles) {
          const res = await h.get(role, `${base}/observatory/${route}`);
          expect(res.status, `${route} ${role}`).toBe(200);
          expect(res.body['view']).toBe(route);
          expect(res.body, `${route} ${role}`).toHaveProperty(key);
          for (const forbidden of ['cohort_week', 'utm_source', 'gross_eur_cents'])
            if (route !== 'dual-buyer')
              expect(JSON.stringify(res.body), `${route} ${role}`).not.toContain(forbidden);
        }
        expect((await h.get('WIKI_EDITOR', `${base}/observatory/${route}`)).status).toBe(403);
      }
      // T7 M-0.1: the nine steps are mapped (COMM-ARCH-T7-RULINGS section 2), so the waterfall and the killers now derive from the funnel cells. Counts are lower bounds: other files of the run may
      // add actors to the same real event names, never remove one.
      for (const role of ['SUPER_ADMIN', 'FINANCE_ANALYST'] as const) {
        const waterfall = (await h.get(role, `${base}/observatory/waterfall`)).body;
        expect(waterfall['unmapped_steps'], role).toEqual([]);
        const today = (waterfall['cells'] as Array<Record<string, unknown>>).filter(
          (c) => c['step'] !== undefined && c['suppressed'] === false,
        );
        for (const [i, step] of FUNNEL_STEPS.entries()) {
          const cell = today.find(
            (c) =>
              c['step_key'] === step.eventName && (c['distinct_actors'] as number) >= (FUNNEL_ACTORS[i] ?? 0),
          );
          expect(cell, `${role} ${step.eventName}`).toBeDefined();
          if (i > 0) expect(cell?.['retention_from_prev_pct'], `${role} ${step.eventName}`).not.toBeNull();
        }
      }
      const killers = (await h.get('FINANCE_ANALYST', `${base}/observatory/killers`)).body;
      expect(killers).toMatchObject({ disclosure: 'K5' });
      const ranked = killers['killers'] as Array<Record<string, number>>;
      expect(ranked.length).toBeGreaterThan(0);
      expect(ranked.length).toBeLessThanOrEqual(6);
      for (const k of ranked) {
        expect(k['to_step']).toBe((k['from_step'] ?? 0) + 1);
        expect(k['dropped_actors']).toBeGreaterThan(0);
      }
      expect(ranked.map((k) => k['dropped_actors'])).toEqual(
        [...ranked.map((k) => k['dropped_actors'] ?? 0)].sort((a, b) => b - a),
      );
      expect((await h.get('STUDENT_SUPPORT', `${base}/observatory/dual-buyer`)).status).toBe(403);
      for (const role of [
        'SUPER_ADMIN',
        'OPS_MANAGER',
        'STUDENT_SUPPORT',
        'WIKI_EDITOR',
        'FINANCE_ANALYST',
      ] as const) {
        const res = await h.get(role, `${base}/observatory/export-raw`);
        expect([res.status, res.body['code']], role).toEqual([403, 'RAW_EXPORT_FORBIDDEN']);
      }
    });
  });

  describe('RBAC IT 10 (disclosure stays fixed in code)', () => {
    it('WIKI_EDITOR granted OBS_FINANCE_READ reads K5_NO_PII, never FULL; the founder grant is in the history; and granted OBS_CORE_READ it reads the funnel with the small step suppressed', async () => {
      const w = h.admin('WIKI_EDITOR');
      expect((await h.get('WIKI_EDITOR', `${base}/observatory/dual-buyer`)).status).toBe(403);
      await setRolePermission(h.it$, h.admin('SUPER_ADMIN'), 'OBS_FINANCE_READ', [
        'FINANCE_ANALYST',
        'OPS_MANAGER',
        'SUPER_ADMIN',
        'WIKI_EDITOR',
      ]);
      const res = await h.get('WIKI_EDITOR', `${base}/observatory/dual-buyer`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ disclosure: 'K5_NO_PII', k_min: 5 });
      // the killers are the core funnel (OBS_CORE_READ, ruling (a)): the FINANCE grant does not open them (control) ...
      expect((await h.get('WIKI_EDITOR', `${base}/observatory/killers`)).status).toBe(403);
      // the grant is in the history (its audit row and its P1 page belong to the route and are proved by t6-mc2b-routes: this helper edits through the definer)
      expect(
        Number(q(`SELECT count(*) FROM ops.role_permission_change WHERE capability = 'OBS_FINANCE_READ'`)),
      ).toBeGreaterThanOrEqual(1);
      await setRolePermission(h.it$, h.admin('SUPER_ADMIN'), 'OBS_CORE_READ', [
        'FINANCE_ANALYST',
        'OPS_MANAGER',
        'STUDENT_SUPPORT',
        'SUPER_ADMIN',
        'WIKI_EDITOR',
      ]);
      // ... the core grant does, at the no-money K5_NO_PII disclosure
      const killers = await h.get('WIKI_EDITOR', `${base}/observatory/killers`);
      expect([killers.status, killers.body['disclosure']]).toEqual([200, 'K5_NO_PII']);
      const core = await h.get('WIKI_EDITOR', `${base}/observatory/overview`);
      expect(core.body).toMatchObject({ disclosure: 'K5_NO_PII', k_min: 5 });
      expect(stepRows(core.body['cells'] as Array<Record<string, unknown>>, STEP_SMALL)).toEqual([
        expect.objectContaining({ suppressed: true, distinct_actors: null }),
      ]);
      // an editor's read leaves no audit row of its own (only a FULL read is audited)
      expect(auditCountOf('OBSERVATORY_READ', 'VIEW:observatory.dual-buyer')).toBe(
        Number(
          q(
            `SELECT count(*) FROM ops.admin_audit_log WHERE action = 'OBSERVATORY_READ' AND admin_user_id <> '${w.id}' AND target_id = 'VIEW:observatory.dual-buyer'`,
          ),
        ),
      );
      restoreRolePermissions(h.admin('SUPER_ADMIN').id);
      expect((await h.get('WIKI_EDITOR', `${base}/observatory/dual-buyer`)).status).toBe(403);
    });

    it("FINANCE_ANALYST granted INBOX_READ sees an EMPTY list, never a 403 and never another team's ticket", async () => {
      expect((await h.get('FINANCE_ANALYST', `${base}/discrepancies`)).status).toBe(403);
      await setRolePermission(h.it$, h.admin('SUPER_ADMIN'), 'INBOX_READ', [
        'FINANCE_ANALYST',
        'OPS_MANAGER',
        'STUDENT_SUPPORT',
        'SUPER_ADMIN',
        'WIKI_EDITOR',
      ]);
      const res = await h.get('FINANCE_ANALYST', `${base}/discrepancies?limit=100`);
      expect([res.status, res.body['tickets']]).toEqual([200, []]);
      restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    });
  });
});
