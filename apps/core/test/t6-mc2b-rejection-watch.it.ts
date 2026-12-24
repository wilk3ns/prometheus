import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import {
  CuratorRejectionWatch,
  KyselyRejectedRequestSource,
  TicketIncidentSink,
} from '../src/modules/ops/index.js';

/**
 * [T6-M-C2b][architect C1 section 5.2, MC2B-PART2 R1][guardrails: ADR-020 step-up] a curator outcome that says the proof does not hold becomes exactly one P1 ticket,
 * raised by the core (T8, migration 0045); a request that merely expired, an applied one and a stale one raise none.
 */
describe('[T6-M-C2b][R1] the curator rejection watch', () => {
  let db: Database;
  const ids: string[] = [];
  const outcome = (kind: string, detail: string | null): string => {
    const id = randomUUID();
    ids.push(id);
    adminSql(
      `INSERT INTO wiki.curator_request_outcome (request_id, outcome, detail_code) VALUES ('${id}', '${kind}', ${detail === null ? 'NULL' : `'${detail}'`})`,
    );
    return id;
  };
  const tickets = (id: string): number =>
    Number(
      adminSql(
        `SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = 'wiki-step-up-rejected:${id}'`,
      ),
    );

  beforeAll(async () => {
    db = await connectAs('app_core', itConnection('app_core'));
  });
  afterAll(async () => {
    const list = ids.map((id) => `'${id}'`).join(', ');
    if (ids.length > 0)
      adminSql(
        `DELETE FROM ops.discrepancy_ticket WHERE split_part(dedupe_key, ':', 2) IN (${list}) AND split_part(dedupe_key, ':', 1) IN ('wiki-step-up-rejected', 'wiki-apply-error', 'wiki-urgent-quarantine-stuck')`,
      );
    await db?.destroy();
  });

  it('raises one P1 per tampered-proof rejection, never again (even after the ticket is resolved), and none for expiry, applied or stale outcomes', async () => {
    const watch = new CuratorRejectionWatch(
      new KyselyRejectedRequestSource(db),
      new TicketIncidentSink(db, createUuidV7Generator(systemClock)),
      () => undefined,
    );
    await watch.tick(); // drain what earlier files left
    const tampered = outcome('REJECTED_STEP_UP', 'PAYLOAD_HASH_MISMATCH');
    const rehomed = outcome('REJECTED_STEP_UP', 'REQUEST_ID_MISMATCH');
    const expired = outcome('REJECTED_STEP_UP', 'INBOX_EXPIRED');
    const applied = outcome('APPLIED', null);
    const stale = outcome('REJECTED_STALE_VERSION', null);
    expect(await watch.tick()).toBe(2);
    expect([tampered, rehomed].map(tickets)).toEqual([1, 1]);
    expect([expired, applied, stale].map(tickets)).toEqual([0, 0, 0]);
    expect(
      adminSql(
        `SELECT priority || ' ' || category FROM ops.discrepancy_ticket WHERE dedupe_key = 'wiki-step-up-rejected:${tampered}'`,
      ),
    ).toBe('P1 WIKI_STEP_UP_REJECTED');
    expect(
      adminSql(
        `SELECT bool_or(raised_by_ops) FROM ops.discrepancy_ticket WHERE dedupe_key IN ('wiki-step-up-rejected:${tampered}', 'wiki-step-up-rejected:${rehomed}')`,
      ),
    ).toBe('f');
    adminSql(
      `UPDATE ops.discrepancy_ticket SET status = 'RESOLVED', resolved_at = now() WHERE dedupe_key = 'wiki-step-up-rejected:${tampered}'`,
    );
    expect(await watch.tick()).toBe(0);
    expect(tickets(tampered)).toBe(1);
  });

  describe('[review C2 N-2] a request the curator could not apply is paged, never dropped silently', () => {
    const requester = randomUUID();
    const request = (kind: string, source: 'BACKOFFICE' | 'CB04_BREAKER', ageMinutes: number): string => {
      const id = randomUUID();
      ids.push(id);
      const payload = JSON.stringify({
        kind,
        request_id: id,
        layer: 'UNIVERSITY',
        node_key: 'it-ae',
        season: '2027-FALL',
      });
      const proof =
        source === 'CB04_BREAKER'
          ? `NULL, NULL, NULL, NULL, NULL`
          : `'${requester}', '${id.replaceAll('-', '').repeat(2)}', '{}'::jsonb, decode('01', 'hex'), 1`;
      adminSql(
        `INSERT INTO apps.wiki_curator_request (id, kind, source, layer, node_key, season, payload_json, payload_sha256, reason, dedupe_key, created_at,
           requested_by_admin_id, step_up_challenge_sha256, step_up_assertion_json, credential_id, asserted_sign_count)
         VALUES ('${id}', '${kind}', '${source}', 'UNIVERSITY', 'it-ae', '2027-FALL', '${payload}'::jsonb, repeat('a', 64), 'refund signal on the node', 'it:${id}',
                 now() - interval '${ageMinutes} minutes', ${proof})`,
      );
      return id;
    };
    const ticketOf = (prefix: string, id: string): string =>
      adminSql(
        `SELECT priority || ' ' || category FROM ops.discrepancy_ticket WHERE dedupe_key = '${prefix}:${id}'`,
      );
    const watch = (): CuratorRejectionWatch =>
      new CuratorRejectionWatch(
        new KyselyRejectedRequestSource(db),
        new TicketIncidentSink(db, createUuidV7Generator(systemClock)),
        () => undefined,
      );

    beforeAll(() => {
      adminSql(
        `INSERT INTO ops.admin_user (id, email, display_name, role) VALUES ('${requester}', 'n2.${requester.slice(0, 8)}@example.test', 'N2', 'WIKI_EDITOR')`,
      );
    });

    it('a request closed as APPLY_ERROR raises one P1 (once, even after it is resolved); CONTROL: an ordinary invalid rejection raises none', async () => {
      const w = watch();
      await w.tick();
      const closed = request('HUMAN_EDIT', 'BACKOFFICE', 1);
      adminSql(
        `INSERT INTO wiki.curator_request_outcome (request_id, outcome, detail_code) VALUES ('${closed}', 'REJECTED_INVALID', 'APPLY_ERROR')`,
      );
      const invalid = request('HUMAN_EDIT', 'BACKOFFICE', 1);
      adminSql(
        `INSERT INTO wiki.curator_request_outcome (request_id, outcome, detail_code) VALUES ('${invalid}', 'REJECTED_INVALID', 'SOURCE_NOT_ALLOWLISTED')`,
      );
      expect(await w.tick()).toBe(1);
      expect(ticketOf('wiki-apply-error', closed)).toBe('P1 WIKI_REQUEST_APPLY_ERROR');
      expect(ticketOf('wiki-apply-error', invalid)).toBe('');
      adminSql(
        `UPDATE ops.discrepancy_ticket SET status = 'RESOLVED', resolved_at = now() WHERE dedupe_key = 'wiki-apply-error:${closed}'`,
      );
      expect(await w.tick()).toBe(0);
    });

    it.each(['CB04_BREAKER', 'BACKOFFICE'] as const)(
      'an urgent quarantine (%s) still without an outcome after 5 minutes raises one P0; CONTROL: a younger one, an applied one and a non-urgent old one raise none',
      async (source) => {
        const w = watch();
        await w.tick();
        const stuck = request('QUARANTINE_URGENT', source, 6);
        const young = request('QUARANTINE_URGENT', source, 2);
        const applied = request('QUARANTINE_URGENT', source, 30);
        adminSql(
          `INSERT INTO wiki.curator_request_outcome (request_id, outcome) VALUES ('${applied}', 'APPLIED')`,
        );
        const ordinary = request('UNQUARANTINE', 'BACKOFFICE', 30);
        expect(await w.tick()).toBe(1);
        expect(ticketOf('wiki-urgent-quarantine-stuck', stuck)).toBe('P0 WIKI_URGENT_QUARANTINE_STUCK');
        for (const id of [young, applied, ordinary])
          expect(ticketOf('wiki-urgent-quarantine-stuck', id)).toBe('');
        expect(await w.tick()).toBe(0);
        // the curator finally applies it: no second ticket
        adminSql(
          `INSERT INTO wiki.curator_request_outcome (request_id, outcome) VALUES ('${stuck}', 'APPLIED')`,
        );
        expect(await w.tick()).toBe(0);
      },
    );

    it('[C3 N-8] a stuck urgent quarantine whose P0 was resolved without the request being applied is re-raised once per 24 h; CONTROL: an OPEN ticket, a ticket younger than 24 h and an applied request are never re-raised', async () => {
      const w = watch();
      await w.tick();
      const stuck = request('QUARANTINE_URGENT', 'CB04_BREAKER', 6);
      const key = `wiki-urgent-quarantine-stuck:${stuck}`;
      const tickets = (): number =>
        Number(adminSql(`SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}'`));
      const open = (): number =>
        Number(
          adminSql(
            `SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}' AND status IN ('OPEN', 'IN_PROGRESS')`,
          ),
        );
      const age = (hours: number): void => {
        adminSql(
          `UPDATE ops.discrepancy_ticket SET created_at = now() - interval '${hours} hours' WHERE dedupe_key = '${key}'`,
        );
      };
      const resolve = (): void => {
        adminSql(
          `UPDATE ops.discrepancy_ticket SET status = 'RESOLVED', resolved_at = now() WHERE dedupe_key = '${key}' AND status = 'OPEN'`,
        );
      };

      expect(await w.tick()).toBe(1);
      expect(tickets()).toBe(1);
      // CONTROL: an OPEN ticket, however old, is never doubled (one open ticket per key)
      age(48);
      expect(await w.tick()).toBe(0);
      expect(tickets()).toBe(1);
      // resolved, but only just: silent inside the window
      age(1);
      resolve();
      expect(await w.tick()).toBe(0);
      expect(tickets()).toBe(1);
      // T+24h: exactly one new P0
      age(25);
      expect(await w.tick()).toBe(1);
      expect(tickets()).toBe(2);
      expect(open()).toBe(1);
      expect(await w.tick()).toBe(0);
      expect(tickets()).toBe(2);
      // the second ticket resolved and aged: a third, never two
      resolve();
      adminSql(
        `UPDATE ops.discrepancy_ticket SET created_at = now() - interval '26 hours' WHERE dedupe_key = '${key}'`,
      );
      expect(await w.tick()).toBe(1);
      expect(tickets()).toBe(3);
      // CONTROL: the curator finally applies it; an aged, resolved ticket is then never re-raised
      resolve();
      adminSql(
        `UPDATE ops.discrepancy_ticket SET created_at = now() - interval '30 hours' WHERE dedupe_key = '${key}'`,
      );
      adminSql(
        `INSERT INTO wiki.curator_request_outcome (request_id, outcome) VALUES ('${stuck}', 'APPLIED')`,
      );
      expect(await w.tick()).toBe(0);
      expect(tickets()).toBe(3);
    });
  });
});
