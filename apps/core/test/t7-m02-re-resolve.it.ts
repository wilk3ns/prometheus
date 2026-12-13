import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_ROLES } from '@prometheus/contracts';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { auditCountOf, auditText, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { seedBlueprintCatalog, type BlueprintCatalog } from './support/blueprint-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { M3Fixtures } from './support/m3-fixtures.js';
import {
  KyselyOperatorTx,
  OperatorReResolveService,
  defaultCapabilitiesOf,
} from '../src/modules/admin/index.js';
import { KyselyBlueprintStore, reResolveIn } from '../src/modules/apps/index.js';
import { parseReResolveArgs, ReResolveUsageError } from '../src/cli/re-resolve-args.js';

/**
 * [T7-M-0.2][ENG-T7 M-0 item 2; docs/08 Module 3 "Re-Resolve"; ENG-T5 WF-02 `blueprint:{application}:{attempt}`][guardrails: only an operator raises the attempt; the Wiki must be servable; zero-PII audit rows; role gate
 * S and O only] `POST /applications/:id/re-resolve` and the `ops:re-resolve` CLI over the REAL database: a stuck PAID_RESOLVING_REQ or a parked OPS_REVIEW_REQ application goes back to PAID_RESOLVING_REQ on the
 * next attempt, and the WF-21 restart sweep starts that attempt.
 */
describe('[T7-M-0.2][M3] re-resolve: POST /applications/:id/re-resolve and the ops:re-resolve CLI', () => {
  let h: RouteHarness;
  let clock: string;
  let cat: BlueprintCatalog;
  const fx = new M3Fixtures();
  const base = '/api/v1/admin/applications';
  const note = { note_code: 'STUDENT_REQUEST' };
  const q = (text: string): string => adminSql(text);
  const state = (id: string): string =>
    q(
      `SELECT status || ',' || blueprint_attempt || ',' || (resolve_requested_at IS NOT NULL)::text FROM apps.application WHERE id = '${id}'`,
    );

  /** An application of a fresh student on the catalogue's REAL spec (the fixture's random spec id is replaced), in `status`, created `ageMinutes` ago. */
  function application(c: BlueprintCatalog, status: string, ageMinutes = 0): string {
    const s = fx.student();
    const app = fx.application(s.id, { status });
    q(
      `SET session_replication_role = replica;
       UPDATE apps.application SET program_season_spec_id = '${c.specId}', program_id = '${c.item.program_id}',
              created_at = now() - interval '${ageMinutes} minutes' WHERE id = '${app.id}'`,
    );
    return app.id;
  }

  beforeAll(async () => {
    clock = fileClock();
    h = await openRouteHarness();
    cat = await seedBlueprintCatalog('rr');
  });
  afterAll(async () => {
    retireStateSince(clock);
    await h?.close();
  });

  it('OPS_REVIEW_REQ -> PAID_RESOLVING_REQ on attempt 2 with the clock restarted; the audit row states two statuses, the attempt and a code, never the applicant', async () => {
    const id = application(cat, 'OPS_REVIEW_REQ');
    expect(state(id)).toBe('OPS_REVIEW_REQ,1,false');
    const res = await h.post('OPS_MANAGER', `${base}/${id}/re-resolve`, note);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ application_id: id, status: 'PAID_RESOLVING_REQ', attempt: 2 });
    expect(state(id)).toBe('PAID_RESOLVING_REQ,2,true');
    const audit = auditText('APPLICATION_RE_RESOLVED', id);
    expect(audit).toContain('"application_status": "OPS_REVIEW_REQ"');
    expect(audit).toContain('"application_status": "PAID_RESOLVING_REQ"');
    expect(audit).toContain('"attempt_count": 2');
    expect(audit).not.toMatch(/Elvin|Mammadov|@|\+994/);
    expect(auditCountOf('APPLICATION_RE_RESOLVED', id)).toBe(1);
  });

  it('a second re-resolve right away is refused (the restarted clock says a run may be working) and the attempt does not move', async () => {
    const id = application(cat, 'OPS_REVIEW_REQ');
    expect((await h.post('SUPER_ADMIN', `${base}/${id}/re-resolve`, note)).status).toBe(200);
    const again = await h.post('SUPER_ADMIN', `${base}/${id}/re-resolve`, note);
    expect([again.status, again.body['code'], again.body['detail']]).toEqual([
      409,
      'STATE_CONFLICT',
      'STILL_RESOLVING',
    ]);
    expect(state(id)).toBe('PAID_RESOLVING_REQ,2,true');
    expect(auditCountOf('APPLICATION_RE_RESOLVED', id)).toBe(1);
  });

  it("a PAID_RESOLVING_REQ application is stuck only past the sweep's own dead line (40 min): younger is STILL_RESOLVING, older is re-driven", async () => {
    const fresh = application(cat, 'PAID_RESOLVING_REQ', 39);
    const young = await h.post('OPS_MANAGER', `${base}/${fresh}/re-resolve`, note);
    expect([young.status, young.body['detail']]).toEqual([409, 'STILL_RESOLVING']);
    expect(state(fresh)).toBe('PAID_RESOLVING_REQ,1,false');
    const stuck = application(cat, 'PAID_RESOLVING_REQ', 41);
    const ok = await h.post('OPS_MANAGER', `${base}/${stuck}/re-resolve`, note);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ status: 'PAID_RESOLVING_REQ', attempt: 2 });
    expect(state(stuck)).toBe('PAID_RESOLVING_REQ,2,true');
  });

  describe('the Wiki must be servable: each broken node refuses, and the SAME application is re-driven once it is repaired', () => {
    it.each([
      ['the spec is QUARANTINED', { spec: 'QUARANTINED' as const }],
      ['the university is QUARANTINED', { university: 'QUARANTINED' as const }],
      ['the city is QUARANTINED', { city: 'QUARANTINED' as const }],
    ])('%s: 409 WIKI_NOT_ACTIVE, nothing changes; repaired, 200', async (_why, options) => {
      const broken = await seedBlueprintCatalog('rrb', options);
      const id = application(broken, 'OPS_REVIEW_REQ');
      const refused = await h.post('OPS_MANAGER', `${base}/${id}/re-resolve`, note);
      expect([refused.status, refused.body['detail']]).toEqual([409, 'WIKI_NOT_ACTIVE']);
      expect(state(id)).toBe('OPS_REVIEW_REQ,1,false');
      expect(auditCountOf('APPLICATION_RE_RESOLVED', id)).toBe(0);
      // CONTROL: the curator repairs the node
      q(
        `UPDATE wiki.program_season_spec SET verification_depth = 'BASELINE' WHERE id = '${broken.specId}' AND verification_depth = 'QUARANTINED';
         UPDATE wiki.university SET verification_depth = 'BASELINE' WHERE id = '${broken.universityId}' AND verification_depth = 'QUARANTINED';
         UPDATE wiki.city_profile SET verification_depth = 'BASELINE' WHERE id = '${broken.cityId}' AND verification_depth = 'QUARANTINED'`,
      );
      expect((await h.post('OPS_MANAGER', `${base}/${id}/re-resolve`, note)).status).toBe(200);
      expect(state(id)).toBe('PAID_RESOLVING_REQ,2,true');
    });

    it('a spec that is not ACTIVE (DRAFT) refuses; ACTIVE again re-drives', async () => {
      const c = await seedBlueprintCatalog('rrd');
      q(`UPDATE wiki.program_season_spec SET wiki_status = 'DRAFT' WHERE id = '${c.specId}'`);
      const id = application(c, 'OPS_REVIEW_REQ');
      expect((await h.post('OPS_MANAGER', `${base}/${id}/re-resolve`, note)).status).toBe(409);
      q(`UPDATE wiki.program_season_spec SET wiki_status = 'ACTIVE' WHERE id = '${c.specId}'`);
      expect((await h.post('OPS_MANAGER', `${base}/${id}/re-resolve`, note)).status).toBe(200);
    });

    it('an application whose spec does not exist in the Wiki (the fixture default) is refused, not re-driven', async () => {
      const s = fx.student();
      const app = fx.application(s.id, { status: 'OPS_REVIEW_REQ' });
      const res = await h.post('OPS_MANAGER', `${base}/${app.id}/re-resolve`, note);
      expect([res.status, res.body['detail']]).toEqual([409, 'WIKI_NOT_ACTIVE']);
    });
  });

  it('any other status is 409 and unchanged; an unknown application is 404; a note outside the closed set is 400', async () => {
    for (const status of ['COLLECTING_DOCS', 'READY_TO_SUBMIT', 'SUBMITTED', 'CANCELLED_INELIGIBLE']) {
      const id = application(cat, status);
      const res = await h.post('SUPER_ADMIN', `${base}/${id}/re-resolve`, note);
      expect([res.status, res.body['detail']], status).toEqual([409, `APPLICATION_IS_${status}`]);
      expect(state(id).startsWith(`${status},1,false`)).toBe(true);
    }
    expect((await h.post('SUPER_ADMIN', `${base}/${randomUUID()}/re-resolve`, note)).status).toBe(404);
    const id = application(cat, 'OPS_REVIEW_REQ');
    for (const bad of [{}, { note_code: 'because' }, { ...note, extra: 1 }])
      expect((await h.post('SUPER_ADMIN', `${base}/${id}/re-resolve`, bad)).status, JSON.stringify(bad)).toBe(
        400,
      );
    expect(state(id)).toBe('OPS_REVIEW_REQ,1,false');
  });

  it.each(ADMIN_ROLES)(
    '%s: re-resolve is APPLICATION_OPS_WORK (SUPER_ADMIN and OPS_MANAGER); every other role is 403 with no effect',
    async (role) => {
      const id = application(cat, 'OPS_REVIEW_REQ');
      const res = await h.post(role, `${base}/${id}/re-resolve`, note);
      const may = defaultCapabilitiesOf(role).has('APPLICATION_OPS_WORK');
      expect(res.status, JSON.stringify(res.body)).toBe(may ? 200 : 403);
      expect(state(id)).toBe(may ? 'PAID_RESOLVING_REQ,2,true' : 'OPS_REVIEW_REQ,1,false');
    },
  );

  describe('the WF-21 restart sweep starts the new attempt (the ops-api holds no durable engine)', () => {
    it('an application re-driven today is in the RESTART window, not the DEAD one, however old it is; an old one nobody re-drove is DEAD (control)', async () => {
      const conn = itConnection('app_core');
      const app: Database = await connectAs('app_core', conn);
      try {
        const store = new KyselyBlueprintStore(
          app,
          createUuidV7Generator(systemClock),
          () => new Date(),
          () => undefined,
        );
        const redriven = application(cat, 'OPS_REVIEW_REQ', 3 * 24 * 60);
        const untouched = application(cat, 'PAID_RESOLVING_REQ', 3 * 24 * 60);
        expect((await h.post('OPS_MANAGER', `${base}/${redriven}/re-resolve`, note)).status).toBe(200);
        const at = Date.now();
        const ids = async (from: number | null, to: number): Promise<string[]> =>
          (
            await store.resolvingWindow(
              { from: from === null ? null : new Date(from), to: new Date(to) },
              null,
              1000,
            )
          ).map((r) => r.id);
        const dead = await ids(null, at - 40 * 60_000);
        const restart = await ids(at - 40 * 60_000, at + 60_000);
        expect(dead).toContain(untouched);
        expect(dead).not.toContain(redriven);
        expect(restart).toContain(redriven);
        expect(restart).not.toContain(untouched);
      } finally {
        await app.destroy();
      }
    });
  });

  describe('the ops:re-resolve CLI', () => {
    let service: OperatorReResolveService;
    beforeAll(() => {
      // the harness's provisioning pool IS the migrator-CLI login (`connectAsMigratorCli`), the way `ops:re-resolve` connects
      service = new OperatorReResolveService({
        tx: new KyselyOperatorTx(h.it$.provisioning),
        reResolve: reResolveIn,
        ids: createUuidV7Generator(systemClock),
      });
    });

    it('re-drives a parked application and writes ONE audit row of a session-less actor (admin_user_id NULL, role PROVISIONING_CLI)', async () => {
      const id = application(cat, 'OPS_REVIEW_REQ');
      const out = await service.run(id, 'OTHER_SEE_TICKET');
      expect(out).toMatchObject({
        kind: 'DONE',
        fromStatus: 'OPS_REVIEW_REQ',
        toStatus: 'PAID_RESOLVING_REQ',
        attempt: 2,
      });
      expect(state(id)).toBe('PAID_RESOLVING_REQ,2,true');
      expect(
        q(
          `SELECT count(*) || ',' || bool_and(admin_user_id IS NULL)::text || ',' || min(admin_role) FROM ops.admin_audit_log WHERE action = 'APPLICATION_RE_RESOLVED' AND target_id = '${id}'`,
        ),
      ).toBe('1,true,PROVISIONING_CLI');
      expect(auditText('APPLICATION_RE_RESOLVED', id)).toContain('"note_code": "OTHER_SEE_TICKET"');
    });

    it('a refusal (Wiki not active, wrong status, unknown) changes nothing and writes no audit row', async () => {
      const broken = await seedBlueprintCatalog('rrc', { spec: 'QUARANTINED' });
      const parked = application(broken, 'OPS_REVIEW_REQ');
      expect(await service.run(parked, 'STUDENT_REQUEST')).toEqual({
        kind: 'REFUSED',
        code: 'WIKI_NOT_ACTIVE',
      });
      const open = application(cat, 'COLLECTING_DOCS');
      expect(await service.run(open, 'STUDENT_REQUEST')).toEqual({
        kind: 'WRONG_STATUS',
        status: 'COLLECTING_DOCS',
      });
      expect(await service.run(randomUUID(), 'STUDENT_REQUEST')).toEqual({ kind: 'NOT_FOUND' });
      expect(state(parked)).toBe('OPS_REVIEW_REQ,1,false');
      expect(
        auditCountOf('APPLICATION_RE_RESOLVED', parked) + auditCountOf('APPLICATION_RE_RESOLVED', open),
      ).toBe(0);
    });

    it('the command line is closed: an application id and a note code, nothing else', () => {
      const id = randomUUID();
      expect(parseReResolveArgs(['--application', id, '--note', 'STUDENT_REQUEST'])).toEqual({
        applicationId: id,
        note: 'STUDENT_REQUEST',
      });
      for (const bad of [
        [],
        ['--application', id],
        ['--note', 'STUDENT_REQUEST'],
        ['--application', 'not-a-uuid', '--note', 'STUDENT_REQUEST'],
        ['--application', id, '--note', 'because'],
        ['--application', id, '--note', 'STUDENT_REQUEST', '--force'],
        [id],
      ])
        expect(() => parseReResolveArgs(bad), JSON.stringify(bad)).toThrow(ReResolveUsageError);
    });
  });
});
