import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminCleanupTx, adminSql } from '@prometheus/db/testing';
import { ADMIN_ROLES } from '@prometheus/contracts';
import { openRouteHarness, type RouteHarness } from './support/admin-route-it.js';

/**
 * [T6-M-C3][P3 item 3][ENG-T6 section 6 M4/M5: GET /wiki/quarantines, GET /wiki/schema-proposals, GET /portals/health; architect RBAC-MATRIX rows WIKI_QUARANTINES_LIST /
 * WIKI_SCHEMA_PROPOSALS_LIST (S, O, W: WIKI_STUDIO_READ) and PORTALS_HEALTH (S, O, SS: PORTALS_HEALTH_READ)][guardrails: G8 RBAC rows]
 * the Wiki Studio lists and the portal health board over the REAL database as `ops_api_server`: what each returns, who may call it, and that none of it holds an evidence
 * quote or a student.
 */
describe('[T6-M-C3][M4/M5] GET /wiki/quarantines, /wiki/schema-proposals, /portals/health', () => {
  let h: RouteHarness;
  const tag = `it3s-${randomUUID().slice(0, 8)}`;
  const base = '/api/v1/admin';
  const q = (text: string): string => adminSql(text);
  const uni = `${tag}-uni`;

  const revision = (
    key: string,
    version: number,
    depth: string,
    reason: string | null,
    actor = 'AI_CURATOR',
  ): string =>
    `INSERT INTO wiki.node_revision (id, layer, node_key, version, actor, after_json, reason, quarantine_reason_code)
       VALUES ('${randomUUID()}', 'UNIVERSITY', '${key}', ${version}, '${actor}', '{"verification_depth":"${depth}"}'::jsonb, 'it fixture', ${reason === null ? 'NULL' : `'${reason}'`})`;

  beforeAll(async () => {
    h = await openRouteHarness();
  });
  afterAll(async () => {
    adminCleanupTx([
      `DELETE FROM wiki.node_revision WHERE node_key LIKE '${tag}%'`,
      `DELETE FROM wiki.schema_candidate WHERE field_path LIKE 'it3s_${tag.slice(5).replace('-', '_')}%'`,
      `DELETE FROM wiki.university WHERE id = '${uni}'`,
    ]);
    await h?.close();
  });

  describe('GET /wiki/quarantines', () => {
    it('lists the nodes whose LATEST revision is a quarantine (with its closed reason code), newest first; a node that was unquarantined afterwards is not listed', async () => {
      adminCleanupTx([
        revision(`${tag}-a`, 3, 'QUARANTINED', 'VERIFIER_DISCREPANCY'),
        revision(`${tag}-b`, 1, 'QUARANTINED', 'MANUAL_QUARANTINE', 'HUMAN'),
        revision(`${tag}-b`, 2, 'BASELINE', null, 'HUMAN'),
        revision(`${tag}-c`, 0, 'QUARANTINED', 'QUOTE_MISSING'),
      ]);
      const res = await h.get('WIKI_EDITOR', `${base}/wiki/quarantines?limit=200`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const mine = (
        res.body['quarantines'] as { node_key: string; reason_code: string; version: number; layer: string }[]
      ).filter((x) => x.node_key.startsWith(tag));
      expect(mine.map((x) => `${x.node_key}:${x.version}:${x.reason_code}`).sort()).toEqual([
        `${tag}-a:3:VERIFIER_DISCREPANCY`,
        `${tag}-c:0:QUOTE_MISSING`,
      ]);
      expect(mine.every((x) => x.layer === 'UNIVERSITY')).toBe(true);
    });

    it('is for S, O and W (WIKI_STUDIO_READ); STUDENT_SUPPORT and FINANCE_ANALYST are 403; a malformed page is 400', async () => {
      for (const role of ADMIN_ROLES) {
        const expected = ['SUPER_ADMIN', 'OPS_MANAGER', 'WIKI_EDITOR'].includes(role) ? 200 : 403;
        expect((await h.get(role, `${base}/wiki/quarantines`)).status, role).toBe(expected);
      }
      for (const bad of ['limit=0', 'limit=201', 'limit=x', 'extra=1'])
        expect((await h.get('SUPER_ADMIN', `${base}/wiki/quarantines?${bad}`)).status, bad).toBe(400);
    });
  });

  describe('GET /wiki/schema-proposals', () => {
    it('lists proposals, PROPOSED first, with the evidence COUNT and never the evidence itself (a quote of an official page)', async () => {
      const path = `it3s_${tag.slice(5).replace('-', '_')}`;
      const quote = `verbatim quote ${tag} from an official page`;
      adminCleanupTx([
        `INSERT INTO wiki.schema_candidate (id, layer, field_path, proposed_type, evidence_json, occurrences, status)
           VALUES ('${randomUUID()}', 'UNIVERSITY', '${path}_open', 'STRING', '[{"quote":"${quote}"},{"quote":"second"}]'::jsonb, 4, 'PROPOSED')`,
        `INSERT INTO wiki.schema_candidate (id, layer, field_path, proposed_type, proposed_enum_json, evidence_json, status, decided_at, decision_request_id)
           VALUES ('${randomUUID()}', 'CITY', '${path}_done', 'ENUM', '["a","b"]'::jsonb, '[{"quote":"q"}]'::jsonb, 'ACCEPTED', now(), '${randomUUID()}')`,
      ]);
      const res = await h.get('OPS_MANAGER', `${base}/wiki/schema-proposals?limit=200`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const mine = (
        res.body['proposals'] as {
          field_path: string;
          status: string;
          evidence_count: number;
          occurrences: number;
          proposed_enum: string[] | null;
        }[]
      ).filter((x) => x.field_path.startsWith(path));
      expect(mine.map((x) => x.status)).toEqual(['PROPOSED', 'ACCEPTED']);
      expect(mine[0]).toMatchObject({ evidence_count: 2, occurrences: 4, proposed_enum: null });
      expect(mine[1]).toMatchObject({ evidence_count: 1, proposed_enum: ['a', 'b'] });
      expect(JSON.stringify(res.body)).not.toContain(quote);
      expect(JSON.stringify(res.body)).not.toContain('evidence_json');
    });

    it('is for S, O and W; STUDENT_SUPPORT and FINANCE_ANALYST are 403', async () => {
      for (const role of ADMIN_ROLES) {
        const expected = ['SUPER_ADMIN', 'OPS_MANAGER', 'WIKI_EDITOR'].includes(role) ? 200 : 403;
        expect((await h.get(role, `${base}/wiki/schema-proposals`)).status, role).toBe(expected);
      }
    });
  });

  describe('GET /portals/health', () => {
    it("one row per portal type with COUNTS only: a university of a portal raises that portal's university count and nothing else; no student column is named", async () => {
      const portalOf = (
        body: Record<string, unknown>,
        type: string,
      ): { universities: number; active_applications: number } | undefined =>
        (
          body['portals'] as { portal_type: string; universities: number; active_applications: number }[]
        ).find((p) => p.portal_type === type);
      const before = await h.get('OPS_MANAGER', `${base}/portals/health`);
      expect(before.status, JSON.stringify(before.body)).toBe(200);
      adminCleanupTx([
        `SET session_replication_role = replica`,
        `INSERT INTO wiki.university (id, name_en, country_iso2, city_id, institution_type, official_domain, primary_portal_type, pricing_tier_code, general_rules_json, verification_depth)
           VALUES ('${uni}', 'IT fixture university', 'PL', 'PL-it', 'PUBLIC', 'it.example.edu.pl', 'TURKISH_OBS', 'T1', '{}'::jsonb, 'BASELINE')`,
      ]);
      const after = await h.get('OPS_MANAGER', `${base}/portals/health`);
      expect(portalOf(after.body, 'TURKISH_OBS')?.universities).toBe(
        (portalOf(before.body, 'TURKISH_OBS')?.universities ?? 0) + 1,
      );
      expect(portalOf(after.body, 'TURKISH_OBS')?.active_applications).toBe(
        portalOf(before.body, 'TURKISH_OBS')?.active_applications ?? 0,
      );
      const keys = Object.keys((after.body['portals'] as Record<string, unknown>[])[0] ?? {}).sort();
      expect(keys).toEqual([
        'active_applications',
        'open_tickets',
        'portal_type',
        'ready_to_submit',
        'submitted',
        'universities',
      ]);
      expect(q(`SELECT count(*) FROM ops.admin_audit_log WHERE action LIKE 'PORTAL%'`)).toBe('0');
    });

    it('is for S, O and SS (PORTALS_HEALTH_READ); WIKI_EDITOR and FINANCE_ANALYST are 403', async () => {
      for (const role of ADMIN_ROLES) {
        const expected = ['SUPER_ADMIN', 'OPS_MANAGER', 'STUDENT_SUPPORT'].includes(role) ? 200 : 403;
        expect((await h.get(role, `${base}/portals/health`)).status, role).toBe(expected);
      }
    });
  });
});
