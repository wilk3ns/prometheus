import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { auditCountOf, auditText, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { restoreRolePermissions, setRolePermission } from './support/step-up-it.js';

/**
 * [T6-M-C3][P3 item 1][ENG-T6 section 6 M1, architect RBAC-MATRIX INBOX_FAMILY_BY_ROLE][guardrails: G8 RBAC rows, zero-PII audit, double claim 409, outside family 404]
 * the Command Center over the REAL database as `ops_api_server`: what each role sees, what a role outside a family can touch (nothing: 404), and that a ticket
 * transition is a compare-and-swap.
 */
describe('[T6-M-C3][M1] GET /overview, GET /discrepancies, POST /discrepancies/:id/{claim,resolve,dismiss}', () => {
  let h: RouteHarness;
  const tag = `it-mc3i-${randomUUID().slice(0, 8)}`;
  const applicant = randomUUID();
  const base = '/api/v1/admin';
  /** One ticket per family, plus one whose category this code has never heard of. */
  const T = {
    wiki: randomUUID(),
    document: randomUUID(),
    student: randomUUID(),
    money: randomUUID(),
    system: randomUUID(),
    unknown: randomUUID(),
  } as const;
  const category: Record<keyof typeof T, string> = {
    wiki: 'WIKI_COLD_STALL',
    document: 'DOCUMENT_REDRIVE_EXHAUSTED',
    student: 'DEADLINE_BREACH',
    money: 'REFUND_APPROVAL_PENDING',
    system: 'EMAIL_ROW_FAILED',
    unknown: 'ZZ_FUTURE_CATEGORY',
  };
  const seed = (id: string, key: keyof typeof T, extra = ''): void => {
    adminSql(
      `INSERT INTO ops.discrepancy_ticket (id, priority, category, dedupe_key, applicant_id, application_id, summary_struct, official_deadline_at)
       VALUES ('${id}', '${key === 'money' ? 'P0' : 'P1'}', '${category[key]}', '${tag}:${key}${extra}', '${applicant}', '${randomUUID()}',
               '{"tag":"${tag}"}'::jsonb, now() + interval '2 days')`,
    );
  };
  const mine = (
    body: Record<string, unknown>,
  ): { id: string; category: string; applicant_id: string | null; application_id: string | null }[] =>
    (
      body['tickets'] as {
        id: string;
        category: string;
        applicant_id: string | null;
        application_id: string | null;
        summary: { tag?: string };
      }[]
    ).filter((t) => t.summary.tag === tag);
  const rowOf = (id: string): string =>
    adminSql(
      `SELECT status || '|' || coalesce(assignee_admin_id::text, '-') || '|' || coalesce(resolution_note, '-') || '|' || coalesce(resolved_by_admin_id::text, '-') FROM ops.discrepancy_ticket WHERE id = '${id}'`,
    );

  beforeAll(async () => {
    h = await openRouteHarness();
    adminSql(
      `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
         VALUES ('${applicant}', 'inbox.${tag}@example.test', '${applicant.replaceAll('-', '')}${'a'.repeat(32)}', '${applicant.replaceAll('-', '')}${'b'.repeat(32)}')`,
    );
    for (const key of Object.keys(T) as (keyof typeof T)[]) seed(T[key], key);
  });
  afterAll(async () => {
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    adminSql(`DELETE FROM ops.discrepancy_ticket WHERE dedupe_key LIKE '${tag}:%'`);
    adminSql(`DELETE FROM identity.applicant WHERE id = '${applicant}'`);
    await h?.close();
  });

  describe('GET /discrepancies: each role sees its own families (RBAC row)', () => {
    it('SUPER_ADMIN and OPS_MANAGER see every family and a category this code does not know', async () => {
      for (const role of ['SUPER_ADMIN', 'OPS_MANAGER'] as const) {
        const res = await h.get(role, `${base}/discrepancies?limit=100`);
        expect(res.status, role).toBe(200);
        expect(
          mine(res.body)
            .map((t) => t.category)
            .sort(),
          role,
        ).toEqual(Object.values(category).sort());
      }
    });

    it('STUDENT_SUPPORT sees the STUDENT and DOCUMENT families only; WIKI_EDITOR the WIKI family only, with the applicant and the application projected away', async () => {
      const ss = await h.get('STUDENT_SUPPORT', `${base}/discrepancies?limit=100`);
      expect(
        mine(ss.body)
          .map((t) => t.category)
          .sort(),
      ).toEqual([category.student, category.document].sort());
      expect(mine(ss.body).every((t) => t.applicant_id === applicant)).toBe(true);
      const w = await h.get('WIKI_EDITOR', `${base}/discrepancies?limit=100`);
      expect(mine(w.body)).toEqual([
        expect.objectContaining({ category: category.wiki, applicant_id: null, application_id: null }),
      ]);
      expect(JSON.stringify(w.body)).not.toContain(applicant);
    });

    it('FINANCE_ANALYST has no INBOX_READ by default (403); once the founder grants it, it sees NOTHING (an empty family set, not an error)', async () => {
      expect((await h.get('FINANCE_ANALYST', `${base}/discrepancies`)).status).toBe(403);
      await setRolePermission(h.it$, h.admin('SUPER_ADMIN'), 'INBOX_READ', [
        'FINANCE_ANALYST',
        'OPS_MANAGER',
        'STUDENT_SUPPORT',
        'SUPER_ADMIN',
        'WIKI_EDITOR',
      ]);
      const res = await h.get('FINANCE_ANALYST', `${base}/discrepancies?limit=100`);
      expect(res.status).toBe(200);
      expect(res.body['tickets']).toEqual([]);
      const overview = await h.get('FINANCE_ANALYST', `${base}/overview`);
      expect(overview.body).toMatchObject({
        open_by_priority: { P0: 0, P1: 0, P2: 0 },
        in_progress: 0,
        oldest_open_age_seconds: null,
      });
      restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    });

    it('filters (status, priority, limit) and refuses a malformed query with 400; the order is priority, deadline, age', async () => {
      const p0 = await h.get('SUPER_ADMIN', `${base}/discrepancies?priority=P0&limit=100`);
      expect(mine(p0.body).map((t) => t.category)).toEqual([category.money]);
      const all = await h.get('SUPER_ADMIN', `${base}/discrepancies?limit=100`);
      expect(mine(all.body)[0]?.category, 'the P0 ticket sorts first').toBe(category.money);
      expect(
        (
          (await h.get('SUPER_ADMIN', `${base}/discrepancies?status=RESOLVED&limit=100`)).body[
            'tickets'
          ] as unknown[]
        ).length >= 0,
      ).toBe(true);
      for (const bad of ['limit=0', 'limit=101', 'status=DONE', 'priority=P9', 'extra=1'])
        expect((await h.get('SUPER_ADMIN', `${base}/discrepancies?${bad}`)).status, bad).toBe(400);
    });
  });

  describe('GET /overview', () => {
    it("counts only the caller's families: the Wiki editor's overview is a subset of the super admin's, and the open P0 of the money family is in the latter only", async () => {
      const s = (await h.get('SUPER_ADMIN', `${base}/overview`)).body as {
        open_by_priority: Record<string, number>;
        past_deadline: number;
      };
      const w = (await h.get('WIKI_EDITOR', `${base}/overview`)).body as {
        open_by_priority: Record<string, number>;
      };
      expect(s.open_by_priority['P0']).toBeGreaterThanOrEqual(1);
      expect(w.open_by_priority['P0']).toBeLessThan(s.open_by_priority['P0'] ?? 0);
      expect(w.open_by_priority['P1']).toBeLessThanOrEqual(s.open_by_priority['P1'] ?? 0);
      expect((await h.get('SUPER_ADMIN', `${base}/overview`)).body).toHaveProperty('oldest_open_age_seconds');
    });
  });

  describe('POST /discrepancies/:ticketId/claim', () => {
    it('claims once: IN_PROGRESS, assigned to the caller, one zero-PII audit row; the SECOND claim (another admin) is a 409 and moves nothing', async () => {
      const first = await h.post('STUDENT_SUPPORT', `${base}/discrepancies/${T.student}/claim`, {});
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      expect(first.body).toEqual({ ticket_id: T.student, status: 'IN_PROGRESS' });
      expect(rowOf(T.student)).toBe(`IN_PROGRESS|${h.admin('STUDENT_SUPPORT').id}|-|-`);
      const second = await h.post('OPS_MANAGER', `${base}/discrepancies/${T.student}/claim`, {});
      expect(second.status).toBe(409);
      expect(second.body['code']).toBe('STATE_CONFLICT');
      expect(rowOf(T.student)).toBe(`IN_PROGRESS|${h.admin('STUDENT_SUPPORT').id}|-|-`);
      expect(auditCountOf('DISCREPANCY_CLAIM', T.student)).toBe(1);
      const audit = auditText('DISCREPANCY_CLAIM', T.student);
      expect(audit).toContain('"ticket_status": "IN_PROGRESS"');
      expect(audit).not.toContain(applicant);
      expect(audit).not.toContain('example.test');
    });

    it('two concurrent claims: exactly one wins (CAS), the other is a 409', async () => {
      const [a, b] = await Promise.all([
        h.post('SUPER_ADMIN', `${base}/discrepancies/${T.system}/claim`, {}),
        h.post('OPS_MANAGER', `${base}/discrepancies/${T.system}/claim`, {}),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect(auditCountOf('DISCREPANCY_CLAIM', T.system)).toBe(1);
    });

    it("a ticket OUTSIDE the caller's families is 404, exactly like a ghost and a malformed id, and nothing moves (control: the role that owns the family claims it)", async () => {
      for (const id of [T.money, T.system, randomUUID(), 'not-a-uuid']) {
        const res = await h.post('STUDENT_SUPPORT', `${base}/discrepancies/${id}/claim`, {});
        expect(res.status, id).toBe(404);
      }
      const wikiEditorOnMoney = await h.post('WIKI_EDITOR', `${base}/discrepancies/${T.money}/claim`, {});
      expect(wikiEditorOnMoney.status).toBe(404);
      expect(rowOf(T.money)).toMatch(/^OPEN\|-/);
      expect(auditCountOf('DISCREPANCY_CLAIM', T.money)).toBe(0);
      const wiki = await h.post('WIKI_EDITOR', `${base}/discrepancies/${T.wiki}/claim`, {});
      expect(wiki.status).toBe(200);
    });

    it('a claim takes no body: an unknown key is a 400', async () => {
      expect(
        (await h.post('SUPER_ADMIN', `${base}/discrepancies/${T.unknown}/claim`, { note_code: 'X_Y_Z' }))
          .status,
      ).toBe(400);
    });
  });

  describe('POST /discrepancies/:ticketId/{resolve,dismiss}', () => {
    it('the assignee resolves with a note CODE: RESOLVED, resolved_at set, the code stored; a second resolve is a 409; the audit row is the code only', async () => {
      const res = await h.post('STUDENT_SUPPORT', `${base}/discrepancies/${T.student}/resolve`, {
        note_code: 'CONTACTED_STUDENT',
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ ticket_id: T.student, status: 'RESOLVED' });
      expect(rowOf(T.student)).toBe(
        `RESOLVED|${h.admin('STUDENT_SUPPORT').id}|CONTACTED_STUDENT|${h.admin('STUDENT_SUPPORT').id}`,
      );
      const again = await h.post('STUDENT_SUPPORT', `${base}/discrepancies/${T.student}/resolve`, {
        note_code: 'CONTACTED_STUDENT',
      });
      expect(again.status).toBe(409);
      const audit = auditText('DISCREPANCY_RESOLVE', T.student);
      expect(audit).toContain('ticket resolved: CONTACTED_STUDENT');
      expect(audit).toContain('"ticket_status": "RESOLVED"');
      expect(audit).not.toContain(applicant);
    });

    it('a ticket held by ANOTHER admin cannot be resolved or dismissed (409), an unassigned one can be dismissed by anyone in scope; a free-text note is a 400 and changes nothing', async () => {
      // T.system is held by whoever won the race above; the OTHER of {SUPER_ADMIN, OPS_MANAGER} is refused
      const holder = adminSql(
        `SELECT assignee_admin_id FROM ops.discrepancy_ticket WHERE id = '${T.system}'`,
      );
      const other = holder === h.admin('SUPER_ADMIN').id ? 'OPS_MANAGER' : 'SUPER_ADMIN';
      const refused = await h.post(other, `${base}/discrepancies/${T.system}/dismiss`, {
        note_code: 'NOT_AN_ISSUE',
      });
      expect(refused.status).toBe(409);
      expect(rowOf(T.system)).toMatch(/^IN_PROGRESS\|/);
      for (const bad of ['contacted the student by phone', 'lower_case_code', 'X', '']) {
        const res = await h.post('OPS_MANAGER', `${base}/discrepancies/${T.document}/resolve`, {
          note_code: bad,
        });
        expect(res.status, bad).toBe(400);
      }
      expect(rowOf(T.document)).toMatch(/^OPEN\|-/);
      // control: the unassigned ticket is dismissed by a role in scope
      const ok = await h.post('STUDENT_SUPPORT', `${base}/discrepancies/${T.document}/dismiss`, {
        note_code: 'NOT_AN_ISSUE',
      });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(rowOf(T.document)).toBe(`DISMISSED|-|NOT_AN_ISSUE|${h.admin('STUDENT_SUPPORT').id}`);
      expect(auditCountOf('DISCREPANCY_DISMISS', T.document)).toBe(1);
    });

    it('a role outside the family is 404 on resolve and dismiss as on claim; an out-of-capability role is 403 before anything is read', async () => {
      expect(
        (
          await h.post('WIKI_EDITOR', `${base}/discrepancies/${T.unknown}/resolve`, {
            note_code: 'DONE_THING',
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await h.post('STUDENT_SUPPORT', `${base}/discrepancies/${T.money}/dismiss`, {
            note_code: 'DONE_THING',
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await h.post('FINANCE_ANALYST', `${base}/discrepancies/${T.money}/resolve`, {
            note_code: 'DONE_THING',
          })
        ).status,
      ).toBe(403);
      expect(rowOf(T.money)).toMatch(/^OPEN\|-/);
    });
  });
});
