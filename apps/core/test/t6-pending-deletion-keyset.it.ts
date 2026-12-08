import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { adminSql } from '@prometheus/db/testing';
import { openHarness, type Harness } from './support/core-it.js';

/**
 * [T6-M-A1c][U-T4-1] the paused-erasure listing is a KEYSET walk: every pending request is returned exactly once. The cursor travels as a JS
 * `Date` (millisecond precision) while `first_deletion_requested_at = now()` carries microseconds, so a raw-column comparison re-returns the
 * cursor row on the next page (the page-boundary row was processed twice and, when it sat last, the walk re-read it until the scan cap). Found
 * as the order-dependent flake of `t5-mutants` "M-C-3 control" (6 events instead of 3): the number of pending rows in the shared database decides
 * whether the boundary is hit. The listing now orders and compares on the millisecond-truncated value, which is what the cursor can carry.
 */
describe('[T6-M-A1c] pending-deletion keyset paging', () => {
  let h: Harness;
  const ids: string[] = [];
  beforeAll(async () => {
    h = await openHarness({ MAIL_FAKE_EVENTS: 'off' });
    // five requests inside two milliseconds: several share a millisecond, none has a zero microsecond part
    const stamps = [
      '2030-01-01 00:00:00.100101+00',
      '2030-01-01 00:00:00.100707+00',
      '2030-01-01 00:00:00.100909+00',
      '2030-01-01 00:00:00.101303+00',
      '2030-01-01 00:00:00.101808+00',
    ];
    for (const at of stamps) {
      const id = randomUUID();
      ids.push(id);
      adminSql(
        `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac, first_deletion_requested_at)
         VALUES ('${id}', 'keyset.${id}@example.test', '${id.replaceAll('-', '').padEnd(64, 'a')}', '${id.replaceAll('-', '').padEnd(64, 'b')}', '${at}')`,
      );
    }
  });
  afterAll(async () => {
    adminSql(
      `UPDATE identity.applicant SET first_deletion_requested_at = NULL WHERE id IN (${ids.map((i) => `'${i}'`).join(',')})`,
    );
    for (const id of ids) adminSql(`DELETE FROM identity.applicant WHERE id = '${id}'`);
    await h?.close();
  });

  const walk = async (
    page: (
      after: { firstRequestedAt: Date; applicantId: string } | undefined,
    ) => Promise<Array<{ applicantId: string; firstRequestedAt: Date }>>,
  ): Promise<string[]> => {
    const seen: string[] = [];
    let cursor: { firstRequestedAt: Date; applicantId: string } | undefined;
    for (let i = 0; i < 200; i += 1) {
      const rows = await page(cursor);
      if (rows.length === 0) break;
      for (const r of rows) seen.push(r.applicantId);
      cursor = rows.at(-1);
    }
    return seen;
  };

  it('a page-size-2 walk returns every pending request exactly once (ours, and everyone else in the shared database)', async () => {
    const seen = await walk((after) => h.runtime.identityStore.listPendingDeletion(2, after));
    expect(new Set(seen).size).toBe(seen.length);
    for (const id of ids) expect(seen.filter((s) => s === id)).toHaveLength(1);
    // ordered by the request time truncated to the millisecond (what a Date cursor carries), then id
    const msOf = [0, 0, 0, 1, 1] as const;
    const expected = ids
      .map((id, i) => ({ id, ms: msOf[i] ?? 0 }))
      .sort((a, b) => a.ms - b.ms || (a.id < b.id ? -1 : 1))
      .map((x) => x.id);
    expect(seen.filter((s) => ids.includes(s))).toEqual(expected);
  });

  it('CONTROL: the old raw-column comparison with the same cursor re-returns the boundary row', async () => {
    const legacy = (limit: number, after?: { firstRequestedAt: Date; applicantId: string }) =>
      sql<{ id: string; first_deletion_requested_at: Date }>`
        SELECT id, first_deletion_requested_at FROM identity.applicant
         WHERE first_deletion_requested_at IS NOT NULL
           AND (${after === undefined} OR (first_deletion_requested_at, id) > (${after?.firstRequestedAt ?? null}::timestamptz, ${after?.applicantId ?? null}::uuid))
         ORDER BY first_deletion_requested_at, id LIMIT ${limit}`
        .execute(h.runtime.db)
        .then((r) =>
          r.rows.map((x) => ({ applicantId: x.id, firstRequestedAt: x.first_deletion_requested_at })),
        );
    const seen: string[] = [];
    let cursor: { firstRequestedAt: Date; applicantId: string } | undefined;
    for (let i = 0; i < 12; i += 1) {
      const rows = await legacy(2, cursor);
      if (rows.length === 0) break;
      for (const r of rows) seen.push(r.applicantId);
      cursor = rows.at(-1);
    }
    expect(new Set(seen).size).toBeLessThan(seen.length); // a duplicate: the defect the keyset fix removes
  });
});
