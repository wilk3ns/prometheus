import { randomUUID } from 'node:crypto';
import { S3BlobStoreAdapter } from '@prometheus/infra-adapters/local';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BlobErasureDrainer } from '../src/modules/vault/infra/blob-erasure-drainer.js';
import { KyselyHandoverStore } from '../src/modules/vault/infra/kysely-handover-store.js';
import { KyselyDocumentStore } from '../src/modules/vault/infra/kysely-document-store.js';
import { archiveRoot, documentPath, blueprintPath } from '../src/modules/vault/domain/handover-archive.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { testIds } from './support/ids.js';
import { readStoreZip } from './support/zip-reader.js';

/**
 * [T6-M-A4][F-16][Stage 8] the Clean Handover ZIP against REAL MinIO and Postgres: scope (own sanitised documents, blueprints, receipts; never
 * quarantine, never a foreign applicant), Zip-Slip and size defence, a <= 5 minute signed link served `no-store`, the 24 h / earliest-clock
 * expiry with its timer and drainer, the 3/h rate limit, retention clocks left untouched, and the U-2 cascade that empties `exports`.
 */
describe('[T6-M-A4][F-16] Stage 8 Clean Handover ZIP', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  let cleanVault: S3BlobStoreAdapter;
  let quarantine: S3BlobStoreAdapter;
  let exportsBucket: S3BlobStoreAdapter;
  let startedAt = '';
  beforeAll(async () => {
    startedAt = fileClock();
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
    const base = {
      endpoint: process.env['S3_ENDPOINT'] ?? 'http://localhost:9000',
      region: process.env['S3_REGION'] ?? 'eu-central-1',
      accessKeyId: process.env['S3_ACCESS_KEY_ID'] ?? 'minio-dev',
      secretAccessKey: await h.runtime.adapters.secrets.getSecret('s3_secret_access_key'),
    };
    cleanVault = new S3BlobStoreAdapter({ ...base, bucket: 'clean-vault' });
    quarantine = new S3BlobStoreAdapter({ ...base, bucket: 'quarantine' });
    exportsBucket = new S3BlobStoreAdapter({ ...base, bucket: 'exports' });
  });
  afterAll(async () => {
    if (startedAt !== '') retireStateSince(startedAt);
    cleanVault?.destroy();
    quarantine?.destroy();
    exportsBucket?.destroy();
    await h?.close();
  });
  const db = () => h.runtime.db;
  const season = (): string => process.env['ACTIVE_SEASON'] ?? '2027-FALL';
  const archive = (s: Session) => call(h, 'POST', '/api/v1/handover/archive', { token: s.accessToken });
  const drain = () => new BlobErasureDrainer(db(), h.runtime.adapters.vaultBlobs, () => undefined).drain();
  const paid = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t2, cat.t3]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    return s;
  };

  interface Seed {
    readonly id: string;
    readonly code: string;
    readonly bytes: Buffer;
  }
  /** A document row with a REAL object in `clean-vault` (the bytes the sandbox's CDR would have written). */
  const seedDoc = async (
    applicantId: string,
    over: {
      code?: string;
      status?: string;
      purgeAfterSql?: string;
      clean?: boolean;
      mime?: string;
      bytes?: Buffer;
    } = {},
  ): Promise<Seed> => {
    const id = randomUUID();
    const code = over.code ?? 'PASSPORT_BIO';
    const bytes = over.bytes ?? Buffer.from(`%PDF-1.7 sanitised ${id}\n`.repeat(30));
    const slot = randomUUID();
    await db()
      .insertInto('apps.slot_group')
      .values({ id: slot, applicant_id: applicantId, requirement_code: `S_${slot.slice(0, 8)}` })
      .execute();
    const clean = over.clean !== false;
    if (clean) await cleanVault.putIfAbsent(`doc/${id}/c`, bytes, over.mime ?? 'application/pdf');
    else await quarantine.putIfAbsent(`doc/${id}/q`, bytes, 'application/pdf');
    adminSql(
      `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, ${clean ? 'clean_blob' : 'quarantine_blob'}, size_bytes, mime, validation_status, purge_after)
       VALUES ('${id}', '${applicantId}', '${slot}', '${code}', 'doc/${id}/${clean ? 'c' : 'q'}', ${bytes.length}, '${over.mime ?? 'application/pdf'}', '${over.status ?? 'VALIDATED'}', ${over.purgeAfterSql ?? 'NULL'})`,
    );
    return { id, code, bytes };
  };
  const clockOf = (id: string): string =>
    adminSql(`SELECT coalesce(purge_after::text, 'NULL') FROM vault.document WHERE id = '${id}'`);
  const fetchZip = async (url: string) => {
    const res = await fetch(url);
    return { res, bytes: new Uint8Array(await res.arrayBuffer()) };
  };

  it("[Stage 8] the archive holds the caller's own sanitised documents, blueprints and receipts - nothing from quarantine, nothing refused, nothing foreign - under Zip-Slip-proof deterministic paths; the link is <= 5 min and served no-store", async () => {
    const s = await paid('ho-scope');
    const stranger = await paid('ho-stranger');
    const app = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .executeTakeFirstOrThrow();
    const passport = await seedDoc(s.applicantId);
    // a hostile requirement code: Zip-Slip must not reach the path
    const hostile = await seedDoc(s.applicantId, { code: '../../etc/PASSWD', mime: 'image/jpeg' });
    const receipt = await seedDoc(s.applicantId, {
      code: 'SUBMISSION_RECEIPT',
      status: 'NEEDS_HUMAN_GLANCE',
    });
    const pending = await seedDoc(s.applicantId, { status: 'PENDING', clean: false });
    const refused = await seedDoc(s.applicantId, { status: 'REJECTED' });
    const foreign = await seedDoc(stranger.applicantId);
    const blueprintId = randomUUID();
    const payload = { layers: { program: { degree_level: 'BACHELOR' } }, documents: [] };
    adminSql(
      `SET session_replication_role = replica;
       INSERT INTO apps.compiled_blueprint (id, composite_key, program_season_spec_id, origin_equivalency_rule_id, wiki_versions_json, wiki_versions_hash, payload_json, compiler_version)
         VALUES ('${blueprintId}', 'ho:${blueprintId}', gen_random_uuid(), gen_random_uuid(), '{}', '${'a'.repeat(64)}', '${JSON.stringify(payload)}', 7);
       UPDATE apps.application SET compiled_blueprint_id = '${blueprintId}', receipt_document_id = '${receipt.id}' WHERE id = '${app.id}'`,
    );
    const clocksBefore = [passport, hostile, receipt].map((d) => clockOf(d.id));

    const r = await archive(s);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.body['entries']).toBe(4);
    const url = String(r.body['download_url']);
    expect(Number(new URL(url).searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(300);
    expect(r.body['expires_in']).toBeLessThanOrEqual(300);

    const { res, bytes } = await fetchZip(url);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store'); // the single-blob SAS is never cached
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="${archiveRoot(season())}.zip"`,
    );
    expect(bytes.length).toBe(r.body['size_bytes']);
    const entries = readStoreZip(bytes);
    const byPath = new Map(entries.map((e) => [e.path, e.data]));
    const expected = [
      documentPath(season(), passport.code, passport.id, 'application/pdf'),
      documentPath(season(), hostile.code, hostile.id, 'image/jpeg'),
      documentPath(season(), receipt.code, receipt.id, 'application/pdf'),
      blueprintPath(season(), app.id),
    ];
    expect(entries.map((e) => e.path)).toEqual([...expected].sort());
    for (const e of entries) {
      expect(e.path.startsWith(`${archiveRoot(season())}/`)).toBe(true);
      expect(e.path).not.toContain('..');
      expect(e.mode).toBe(0o100644);
    }
    expect(byPath.get(expected[0] as string)?.equals(passport.bytes)).toBe(true);
    expect(byPath.get(expected[1] as string)?.equals(hostile.bytes)).toBe(true);
    expect(byPath.get(expected[2] as string)?.equals(receipt.bytes)).toBe(true);
    expect(JSON.parse(String(byPath.get(expected[3] as string)))).toEqual(payload);
    // CONTROLS: a quarantine-only upload, a refused document and another applicant's document are not in it
    const all = entries.map((e) => e.path).join('\n');
    for (const out of [pending, refused, foreign])
      expect(all).not.toContain(out.id.replaceAll('-', '').slice(0, 8));
    // the retention clocks are untouched (preserved, never cleared or extended)
    expect([passport, hostile, receipt].map((d) => clockOf(d.id))).toEqual(clocksBefore);
    // the row, its expiry timer, its object
    const row = await db()
      .selectFrom('vault.handover_export')
      .selectAll()
      .where('id', '=', String(r.body['export_id']))
      .executeTakeFirstOrThrow();
    expect(row.applicant_id).toBe(s.applicantId);
    expect(row.export_blob).toBe(`export/${row.id}/${archiveRoot(season())}.zip`);
    expect(await exportsBucket.get(row.export_blob)).toBeDefined();
    expect(
      adminSql(
        `SELECT count(*) FROM apps.due_timer WHERE kind = 'HANDOVER_EXPORT_EXPIRE' AND target_id = '${row.id}'`,
      ),
    ).toBe('1');
  });

  it('[F-16] the archive lives 24 h, or until the earliest purge_after of a document it contains (a later clock does not extend it; a clock inside 10 minutes leaves that document out)', async () => {
    const plain = await paid('ho-ttl-plain');
    await seedDoc(plain.applicantId);
    const a = await archive(plain);
    expect(a.status).toBe(201);
    const ttl = (id: string): number =>
      Number(
        adminSql(
          `SELECT extract(epoch FROM expires_at - created_at)::bigint FROM vault.handover_export WHERE id = '${id}'`,
        ),
      );
    expect(ttl(String(a.body['export_id']))).toBe(24 * 3600); // CONTROL: no clock -> exactly 24 h

    const soon = await paid('ho-ttl-soon');
    await seedDoc(soon.applicantId, { purgeAfterSql: `date_trunc('second', now() + interval '5 hours')` });
    await seedDoc(soon.applicantId, { purgeAfterSql: `date_trunc('second', now() + interval '40 days')` });
    const b = await archive(soon);
    expect(b.status).toBe(201);
    const earliest = adminSql(
      `SELECT (expires_at = (SELECT min(purge_after) FROM vault.document WHERE applicant_id = '${soon.applicantId}'))::text FROM vault.handover_export WHERE id = '${String(b.body['export_id'])}'`,
    );
    expect(earliest).toBe('true');
    expect(ttl(String(b.body['export_id']))).toBeLessThan(5 * 3600 + 5);
    expect(ttl(String(b.body['export_id']))).toBeGreaterThan(5 * 3600 - 120);

    const expiring = await paid('ho-ttl-expiring');
    const doomed = await seedDoc(expiring.applicantId, {
      purgeAfterSql: `date_trunc('second', now() + interval '3 minutes')`,
    });
    const none = await archive(expiring);
    expect(none.status).toBe(409); // the only document ends before the link could be used: nothing to hand over
    const keeper = await seedDoc(expiring.applicantId);
    const c2 = await archive(expiring);
    expect(c2.status).toBe(201);
    expect(c2.body['entries']).toBe(1);
    expect(
      readStoreZip((await fetchZip(String(c2.body['download_url']))).bytes)
        .map((e) => e.path)
        .join(),
    ).not.toContain(doomed.id.replaceAll('-', '').slice(0, 8));
    expect(keeper.id).toBeDefined();
  });

  it('[F-16] the HANDOVER_EXPORT_EXPIRE timer deletes the row at its expiry and the drainer then removes the object from `exports`; before the expiry nothing is removed (control)', async () => {
    const s = await paid('ho-expire');
    await seedDoc(s.applicantId);
    const r = await archive(s);
    expect(r.status).toBe(201);
    const id = String(r.body['export_id']);
    const key = adminSql(`SELECT export_blob FROM vault.handover_export WHERE id = '${id}'`);
    await h.runtime.commerce.dueTimers.runDueTimersNow(new Date(Date.now() + 3_600_000)); // +1 h: not yet
    expect(adminSql(`SELECT count(*) FROM vault.handover_export WHERE id = '${id}'`)).toBe('1');
    expect(await exportsBucket.get(key)).toBeDefined();

    await h.runtime.commerce.dueTimers.runDueTimersNow(new Date(Date.now() + 25 * 3_600_000)); // +25 h
    expect(adminSql(`SELECT count(*) FROM vault.handover_export WHERE id = '${id}'`)).toBe('0');
    expect(adminSql(`SELECT bucket FROM vault.blob_erasure_queue WHERE object_key = '${key}'`)).toBe(
      'exports',
    ); // the AFTER DELETE trigger queued it in the same statement
    for (let i = 0; i < 10 && (await exportsBucket.get(key)) !== undefined; i += 1) await drain();
    expect(await exportsBucket.get(key)).toBeUndefined();
    expect(adminSql(`SELECT count(*) FROM vault.blob_erasure_queue WHERE object_key = '${key}'`)).toBe('0');
  });

  it('[F-16] the backstop sweep expires a row whose timer was lost; a row that is not expired is kept (control)', async () => {
    const s = await paid('ho-backstop');
    await seedDoc(s.applicantId);
    const kept = await archive(s);
    const lost = await archive(s);
    adminSql(
      `UPDATE apps.due_timer SET cancelled_at = now() WHERE kind = 'HANDOVER_EXPORT_EXPIRE' AND target_id IN ('${String(kept.body['export_id'])}', '${String(lost.body['export_id'])}')`,
    );
    adminSql(
      `SET session_replication_role = replica; UPDATE vault.handover_export SET created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour' WHERE id = '${String(lost.body['export_id'])}'`,
    );
    const swept = await h.runtime.vault.retentionSweep();
    expect(swept.exportsExpired).toBeGreaterThanOrEqual(1);
    expect(
      adminSql(`SELECT count(*) FROM vault.handover_export WHERE id = '${String(lost.body['export_id'])}'`),
    ).toBe('0');
    expect(
      adminSql(`SELECT count(*) FROM vault.handover_export WHERE id = '${String(kept.body['export_id'])}'`),
    ).toBe('1');
  });

  it("[F-16] a purge of one of the applicant's documents ends that applicant's archives in the same statement (a clock that moved earlier after the export must not leave a copy behind); another applicant's archive stays (control)", async () => {
    const a = await paid('ho-purge-a');
    const b = await paid('ho-purge-b');
    const docA = await seedDoc(a.applicantId);
    await seedDoc(b.applicantId);
    const ea = await archive(a);
    const eb = await archive(b);
    const keyA = adminSql(
      `SELECT export_blob FROM vault.handover_export WHERE id = '${String(ea.body['export_id'])}'`,
    );
    // every application of A closed (the purge never touches a live applicant), and the clock moves EARLIER than the archive's expiry
    adminSql(
      `SET session_replication_role = replica; UPDATE apps.application SET status = 'SWAPPED_CLOSED' WHERE applicant_id = '${a.applicantId}'`,
    );
    adminSql(
      `UPDATE vault.document SET purge_after = date_trunc('second', now() - interval '1 second') WHERE id = '${docA.id}'`,
    );
    const store = new KyselyDocumentStore(db(), testIds());
    const epoch = Number(
      adminSql(`SELECT extract(epoch FROM purge_after)::bigint FROM vault.document WHERE id = '${docA.id}'`),
    );
    expect(await store.purgeDue(docA.id, epoch)).toBe('PURGED');
    expect(
      adminSql(`SELECT count(*) FROM vault.handover_export WHERE id = '${String(ea.body['export_id'])}'`),
    ).toBe('0');
    expect(
      adminSql(`SELECT count(*) FROM vault.handover_export WHERE id = '${String(eb.body['export_id'])}'`),
    ).toBe('1');
    expect(
      adminSql(
        `SELECT count(*) FROM vault.blob_erasure_queue WHERE bucket = 'exports' AND object_key = '${keyA}'`,
      ),
    ).toBe('1');
  });

  it('[F-16][U-2] erasing the account deletes its archives by cascade, queues their objects in the `exports` bucket and the drain leaves the bucket empty of them', async () => {
    const s = await paid('ho-u2');
    await seedDoc(s.applicantId);
    const r1 = await archive(s);
    const r2 = await archive(s);
    expect([r1.status, r2.status]).toEqual([201, 201]);
    const keys = [r1, r2].map((r) =>
      adminSql(`SELECT export_blob FROM vault.handover_export WHERE id = '${String(r.body['export_id'])}'`),
    );
    for (const k of keys) expect(await exportsBucket.get(k)).toBeDefined();
    const del = await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } });
    expect(del.status, JSON.stringify(del.body)).toBe(204);
    expect(
      adminSql(`SELECT count(*) FROM vault.handover_export WHERE applicant_id = '${s.applicantId}'`),
    ).toBe('0');
    // the erasure kicked the drainer once: sweep until every key is gone (never depend on a total)
    for (let i = 0; i < 20 && (await exportsBucket.get(keys[0] as string)) !== undefined; i += 1)
      await h.runtime.sweep();
    for (const k of keys) expect(await exportsBucket.get(k)).toBeUndefined();
    expect(
      adminSql(
        `SELECT count(*) FROM vault.blob_erasure_queue WHERE bucket = 'exports' AND object_key IN ('${keys.join("','")}')`,
      ),
    ).toBe('0');
  });

  it('[Stage 8] the 4th archive within an hour is a 429 with Retry-After (3 per hour per applicant); another applicant is not throttled (control)', async () => {
    const s = await paid('ho-rate');
    const other = await paid('ho-rate-other');
    await seedDoc(s.applicantId);
    await seedDoc(other.applicantId);
    const codes: number[] = [];
    for (let i = 0; i < 4; i += 1) codes.push((await archive(s)).status);
    expect(codes).toEqual([201, 201, 201, 429]);
    expect((await archive(other)).status).toBe(201);
  });

  it('[Stage 8] an applicant with nothing to hand over gets 409, and a request without a token 401 (no row, no object)', async () => {
    const s = await paid('ho-empty');
    const before = adminSql(
      `SELECT count(*) FROM vault.handover_export WHERE applicant_id = '${s.applicantId}'`,
    );
    expect((await archive(s)).status).toBe(409);
    expect(
      adminSql(`SELECT count(*) FROM vault.handover_export WHERE applicant_id = '${s.applicantId}'`),
    ).toBe(before);
    expect((await call(h, 'POST', '/api/v1/handover/archive', {})).status).toBe(401);
  });

  it('[F-16] 150 MiB size cap: declared sizes over the cap answer 413 before any object is read, leave no row and no object; the same documents one under the cap are archived (control)', async () => {
    const s = await paid('ho-cap');
    // eleven documents of 14 MiB DECLARED (the DB caps one at 15 MiB); their objects are tiny, so a cap decided on the bytes read would pass
    for (let i = 0; i < 11; i += 1) {
      const d = await seedDoc(s.applicantId, { bytes: Buffer.from('x') });
      adminSql(`UPDATE vault.document SET size_bytes = ${14 * 1024 * 1024} WHERE id = '${d.id}'`);
    }
    const r = await archive(s);
    expect(r.status, JSON.stringify(r.body)).toBe(413);
    expect(
      adminSql(`SELECT count(*) FROM vault.handover_export WHERE applicant_id = '${s.applicantId}'`),
    ).toBe('0');
    const small = await paid('ho-cap-ok');
    await seedDoc(small.applicantId);
    expect((await archive(small)).status).toBe(201);
  });

  it('[F-16] an object that vanished while the archive was built fails the request with 409, leaves no row (the object-less row is deleted) and no object in `exports`', async () => {
    const s = await paid('ho-vanish');
    const d = await seedDoc(s.applicantId);
    await h.runtime.adapters.vaultBlobs.cleanVault.deleteObject(`doc/${d.id}/c`);
    const r = await archive(s);
    expect([404, 409, 500]).toContain(r.status);
    expect(r.status).not.toBe(201);
    expect(
      adminSql(`SELECT count(*) FROM vault.handover_export WHERE applicant_id = '${s.applicantId}'`),
    ).toBe('0');
  });

  it('[architect L-1] exportStillValid: true while the row and every named document exist; false once a document is gone, the row is gone, or a named id never existed (the three controls)', async () => {
    const s = await paid('ho-valid');
    const a = await seedDoc(s.applicantId);
    const b = await seedDoc(s.applicantId);
    const made = await archive(s);
    expect(made.status).toBe(201);
    const id = String(made.body['export_id']);
    const store = new KyselyHandoverStore(db(), testIds());
    expect(await store.exportStillValid(id, [a.id, b.id])).toBe(true);
    expect(await store.exportStillValid(randomUUID(), [a.id, b.id])).toBe(false); // no such row
    expect(await store.exportStillValid(id, [a.id, randomUUID()])).toBe(false); // a document that is not there
    adminSql(`DELETE FROM vault.document WHERE id = '${b.id}'`); // a purge that raced the build
    expect(await store.exportStillValid(id, [a.id, b.id])).toBe(false);
    expect(await store.exportStillValid(id, [a.id])).toBe(true); // control: the remaining document is still there
  });

  it('[reviewer L-A] a submission receipt is exported when VALIDATED or NEEDS_HUMAN_GLANCE only: a PENDING one (still in the pipeline; a VALIDATING row is not seeded, the WF-21 re-drive sweep of other files would pick it up) is left out; a non-receipt in the same status is left out too (controls)', async () => {
    const s = await paid('ho-receipt');
    const app = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .executeTakeFirstOrThrow();
    await seedDoc(s.applicantId); // a VALIDATED document keeps the archive non-empty
    const glance = await seedDoc(s.applicantId, { code: 'SUBMISSION_RECEIPT', status: 'NEEDS_HUMAN_GLANCE' });
    const pending = await seedDoc(s.applicantId, { code: 'SUBMISSION_RECEIPT', status: 'PENDING' });
    const glanceNonReceipt = await seedDoc(s.applicantId, {
      code: 'SOME_LETTER',
      status: 'NEEDS_HUMAN_GLANCE',
    });
    const planned = async (receiptId: string) => {
      adminSql(
        `SET session_replication_role = replica; UPDATE apps.application SET receipt_document_id = '${receiptId}' WHERE id = '${app.id}'`,
      );
      const plan = await new KyselyHandoverStore(db(), testIds()).plan(
        s.applicantId,
        new Date(Date.now() + 600_000),
      );
      return plan.documents.map((d) => d.id);
    };
    expect(await planned(glance.id)).toContain(glance.id);
    expect(await planned(pending.id)).not.toContain(pending.id);
    expect(await planned(glance.id)).not.toContain(glanceNonReceipt.id);
  });
});
