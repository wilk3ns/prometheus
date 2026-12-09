import { seedRefundObligations } from './support/refund-approval.js';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { S3BlobStoreAdapter } from '@prometheus/infra-adapters/local';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BlobErasureDrainer, CLAIM_MS } from '../src/modules/vault/infra/blob-erasure-drainer.js';
import type { BlobEraserPort } from '@prometheus/infra-ports';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T5-G3][ENG-T5 H5 / H11] the transactional blob-erasure outbox and the U-2 vault cleanup, against REAL MinIO objects:
 * (a) a refused D3b leaves every object and queues nothing, (b) a successful U-2 + a drain at +11 min removes every
 * object and leaves zero rows in vault.*, apps.*, vault.cdr_*, (c) a hash shared with a sibling document keeps its
 * cdr_output row, the identity `afterErasure` listener drains, WF-21 drains, a failing delete backs off and pages.
 */
describe('[T5-G3][H5][H11] blob-erasure outbox and vault residue', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  let quarantine: S3BlobStoreAdapter;
  let cleanVault: S3BlobStoreAdapter;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
    const secretAccessKey = await h.runtime.adapters.secrets.getSecret('s3_secret_access_key');
    const base = {
      endpoint: process.env['S3_ENDPOINT'] ?? 'http://localhost:9000',
      region: process.env['S3_REGION'] ?? 'eu-central-1',
      accessKeyId: process.env['S3_ACCESS_KEY_ID'] ?? 'minio-dev',
      secretAccessKey,
    };
    quarantine = new S3BlobStoreAdapter({ ...base, bucket: 'quarantine' });
    cleanVault = new S3BlobStoreAdapter({ ...base, bucket: 'clean-vault' });
  });
  afterAll(async () => {
    quarantine?.destroy();
    cleanVault?.destroy();
    await h?.close();
  });
  const db = () => h.runtime.db;
  const del = (s: Session) =>
    call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } });
  const sha = (n: string) => n.repeat(64).slice(0, 64);

  interface SeededDoc {
    readonly id: string;
    readonly keys: { readonly quarantine: string[]; readonly clean: string[] };
  }

  /** A slot group + a document with an object in each place the vault keeps one (quarantine, clean, a 2-page preview). */
  const seedDoc = async (applicantId: string, out: string, preview: string): Promise<SeededDoc> => {
    const slot = randomUUID();
    await db()
      .insertInto('apps.slot_group')
      .values({ id: slot, applicant_id: applicantId, requirement_code: `DOC_${slot.slice(0, 8)}` })
      .execute();
    const id = randomUUID();
    const q = `doc/${id}/q`;
    const clean = `doc/${id}/clean`;
    const prefix = `doc/${id}/preview`;
    const bytes = new TextEncoder().encode('sandbox output');
    await quarantine.putIfAbsent(q, bytes, 'application/pdf');
    await cleanVault.putIfAbsent(clean, bytes, 'application/pdf');
    await cleanVault.putIfAbsent(`${prefix}/0.jpg`, bytes, 'image/jpeg');
    await cleanVault.putIfAbsent(`${prefix}/1.jpg`, bytes, 'image/jpeg');
    await sql`INSERT INTO vault.cdr_output (out_sha256, input_sha256) VALUES (${out}, ${sha('1')}) ON CONFLICT DO NOTHING`.execute(
      db(),
    );
    await sql`INSERT INTO vault.cdr_preview (preview_sha256, input_sha256) VALUES (${preview}, ${sha('1')}) ON CONFLICT DO NOTHING`.execute(
      db(),
    );
    await db()
      .insertInto('vault.document')
      .values({
        id,
        applicant_id: applicantId,
        slot_group_id: slot,
        document_type: 'PASSPORT_BIO',
        quarantine_blob: q,
        clean_blob: clean,
        preview_blob: prefix,
        out_sha256: out,
        preview_sha256: preview,
        size_bytes: '100',
        mime: 'application/pdf',
        validation_status: 'VALIDATED',
      })
      .execute();
    return { id, keys: { quarantine: [q], clean: [clean, `${prefix}/0.jpg`, `${prefix}/1.jpg`] } };
  };
  const present = async (d: SeededDoc): Promise<boolean[]> => [
    ...(await Promise.all(d.keys.quarantine.map(async (k) => (await quarantine.get(k)) !== undefined))),
    ...(await Promise.all(d.keys.clean.map(async (k) => (await cleanVault.get(k)) !== undefined))),
  ];
  const queueFor = (docId: string): number =>
    Number(adminSql(`SELECT count(*) FROM vault.blob_erasure_queue WHERE object_key LIKE 'doc/${docId}/%'`));
  const paid = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t2, cat.t3]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    return { s, ...placed };
  };

  it('[review MEDIUM] a blob key that the erasure outbox could not queue never enters vault.document (CHECK on all three columns); well-formed keys are accepted', async () => {
    const { s } = await paid('v-keycheck');
    const slot = randomUUID();
    await db()
      .insertInto('apps.slot_group')
      .values({ id: slot, applicant_id: s.applicantId, requirement_code: `DOC_${slot.slice(0, 8)}` })
      .execute();
    const insert = (over: Record<string, string>) => {
      const id = randomUUID();
      return db()
        .insertInto('vault.document')
        .values({
          id,
          applicant_id: s.applicantId,
          slot_group_id: slot,
          document_type: 'PASSPORT_BIO',
          size_bytes: '100',
          mime: 'application/pdf',
          validation_status: 'VALIDATED',
          ...over,
        })
        .execute();
    };
    for (const column of ['quarantine_blob', 'clean_blob', 'preview_blob'] as const) {
      for (const bad of ['upload.pdf', 'doc/short/x', '../doc/00000000-0000-0000-0000-000000000000/x', '']) {
        await expect(insert({ [column]: bad }), `${column}=${bad}`).rejects.toMatchObject({ code: '23514' });
      }
    }
    const good = randomUUID();
    await insert({
      quarantine_blob: `doc/${good}/q`,
      clean_blob: `doc/${good}/clean`,
      preview_blob: `doc/${good}/preview`,
    }); // control: a conforming key is stored (and the document removed with the account)
    expect((await del(s)).status).toBe(204);
  });

  it('(a) a refused D3b leaves EVERY object in place and the queue empty; control: a pre-D3b hook that deleted the blobs would have destroyed them', async () => {
    const { s, orderId } = await paid('v-refused');
    const d = await seedDoc(s.applicantId, sha('a'), sha('b'));
    seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId }, [
      {
        kind: 'FULL_REFUND',
        paymentIntentId: `pi_testkit_${randomUUID().replaceAll('-', '')}`,
        status: 'MANUAL_PAYOUT_REQUIRED',
      },
    ]);
    const r = await del(s);
    expect(r.status).toBe(409);
    expect(await present(d)).toEqual([true, true, true, true]);
    expect(queueFor(d.id)).toBe(0);
    expect(await h.runtime.profile.cancelDeletion(s.applicantId)).toEqual({ cancelled: true });

    // control: the design the outbox replaced (a vault hook that deletes BEFORE D3b) loses the blobs of a refused erasure
    const hook = vi.fn(async () => {
      for (const k of d.keys.quarantine) await h.runtime.adapters.vaultBlobs.quarantine.deleteObject(k);
      for (const k of d.keys.clean) await h.runtime.adapters.vaultBlobs.cleanVault.deleteObject(k);
    });
    await h.runtime.commerce.eraser.prepare(s.applicantId).catch(() => undefined);
    await hook();
    await expect(
      h.runtime.commerce.eraser.finalize(s.applicantId, () => Promise.resolve(true)),
    ).rejects.toThrow();
    expect(await present(d)).toEqual([false, false, false, false]); // the destructive hook ran, the account stayed: data loss
    expect(hook).toHaveBeenCalledOnce();
  });

  it('(b) a successful U-2: documents cascade, the trigger queues every key, the clean ones drain at once, the quarantine ones after 10 min; zero rows left in vault.*, apps.*, cdr_*', async () => {
    const { s, orderId } = await paid('v-erased');
    const d = await seedDoc(s.applicantId, sha('c'), sha('d'));
    // an unrelated application row + checklist row of the same applicant must disappear too
    const appRow = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .executeTakeFirstOrThrow();
    const slot = await db()
      .selectFrom('apps.slot_group')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .executeTakeFirstOrThrow();
    await db()
      .insertInto('apps.checklist_item')
      .values({
        id: randomUUID(),
        application_id: appRow.id,
        slot_group_id: slot.id,
        requirement_code: 'PASSPORT',
      })
      .execute();
    expect(orderId).toBeDefined();
    const r = await del(s);
    expect(r.status, JSON.stringify(r.body)).toBe(204);
    // afterErasure kicked the drainer: the clean-vault keys are gone, the quarantine key waits its 10 minutes
    expect(await present(d)).toEqual([true, false, false, false]);
    expect(queueFor(d.id)).toBe(1);
    adminSql(
      `UPDATE vault.blob_erasure_queue SET not_before = now() - interval '1 minute' WHERE object_key LIKE 'doc/${d.id}/%'`,
    ); // the clock moves +11 min
    // the sweep drains a bounded batch of the WHOLE queue: sweep until THIS document's own keys are gone (never depend on the totals)
    for (let i = 0; i < 20 && queueFor(d.id) > 0; i += 1) await h.runtime.sweep();
    expect(await present(d)).toEqual([false, false, false, false]);
    expect(queueFor(d.id)).toBe(0);
    const residue = (table: string, where: string): number =>
      Number(adminSql(`SELECT count(*) FROM ${table} WHERE ${where}`));
    for (const t of [
      'vault.document',
      'vault.essay_review',
      'vault.metered_call',
      'apps.slot_group',
      'apps.application',
    ]) {
      expect(residue(t, `applicant_id = '${s.applicantId}'`), t).toBe(0);
    }
    expect(residue('apps.checklist_item', `application_id = '${appRow.id}'`)).toBe(0);
    expect(residue('vault.cdr_output', `out_sha256 = '${sha('c')}'`)).toBe(0);
    expect(residue('vault.cdr_preview', `preview_sha256 = '${sha('d')}'`)).toBe(0);
  });

  it('(c) a hash shared with a sibling document keeps its cdr_output / cdr_preview row until the LAST referencing document is gone', async () => {
    const a = await paid('v-shared-a');
    const b = await paid('v-shared-b');
    await seedDoc(a.s.applicantId, sha('e'), sha('f'));
    await seedDoc(b.s.applicantId, sha('e'), sha('f'));
    expect((await del(a.s)).status).toBe(204);
    expect(Number(adminSql(`SELECT count(*) FROM vault.cdr_output WHERE out_sha256 = '${sha('e')}'`))).toBe(
      1,
    );
    expect(
      Number(adminSql(`SELECT count(*) FROM vault.cdr_preview WHERE preview_sha256 = '${sha('f')}'`)),
    ).toBe(1);
    expect((await del(b.s)).status).toBe(204);
    expect(Number(adminSql(`SELECT count(*) FROM vault.cdr_output WHERE out_sha256 = '${sha('e')}'`))).toBe(
      0,
    );
    expect(
      Number(adminSql(`SELECT count(*) FROM vault.cdr_preview WHERE preview_sha256 = '${sha('f')}'`)),
    ).toBe(0);
  });

  it('the trigger also queues a key dropped by an UPDATE (retention purge / WF-04 quarantine cleanup), never a key that is unchanged', async () => {
    const { s } = await paid('v-update');
    const d = await seedDoc(s.applicantId, sha('7'), sha('8'));
    adminSql(`UPDATE vault.document SET size_bytes = 101 WHERE id = '${d.id}'`);
    expect(queueFor(d.id)).toBe(0);
    await db().updateTable('vault.document').set({ quarantine_blob: null }).where('id', '=', d.id).execute();
    expect(
      Number(
        adminSql(
          `SELECT count(*) FROM vault.blob_erasure_queue WHERE bucket = 'quarantine' AND object_key = '${d.keys.quarantine[0]}'`,
        ),
      ),
    ).toBe(1);
    await db()
      .updateTable('vault.document')
      .set({ clean_blob: null, preview_blob: null })
      .where('id', '=', d.id)
      .execute();
    expect(queueFor(d.id)).toBe(3); // quarantine + clean + the preview prefix
  });

  it('app_core cannot enqueue (no INSERT): only the SECURITY DEFINER trigger can', async () => {
    await expect(
      sql`INSERT INTO vault.blob_erasure_queue (bucket, object_key) VALUES ('clean-vault', ${`doc/${randomUUID()}/x`})`.execute(
        db(),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('a failing delete backs off least(2^attempts, 60) minutes, counts attempts and pages P1 from attempt 5; success removes the row', async () => {
    const id = randomUUID();
    const key = `doc/${id}/clean`;
    await cleanVault.putIfAbsent(key, new TextEncoder().encode('x'), 'application/pdf');
    adminSql(`INSERT INTO vault.blob_erasure_queue (bucket, object_key) VALUES ('clean-vault', '${key}')`);
    const fail = vi
      .spyOn(h.runtime.adapters.vaultBlobs.cleanVault, 'deleteObject')
      .mockRejectedValue(new Error('object store down'));
    const events = captureEvents();
    try {
      for (let i = 1; i <= 5; i += 1) {
        adminSql(
          `UPDATE vault.blob_erasure_queue SET not_before = now() - interval '1 minute' WHERE object_key = '${key}'`,
        );
        await h.runtime.sweep();
        const row = adminSql(
          `SELECT attempts || ',' || round(extract(epoch FROM (not_before - now())) / 60) FROM vault.blob_erasure_queue WHERE object_key = '${key}'`,
        );
        const [attempts, minutes] = row.split(',').map(Number);
        expect(attempts).toBe(i);
        expect(minutes).toBeGreaterThanOrEqual(Math.min(2 ** (i - 1), 60) - 1);
        expect(minutes).toBeLessThanOrEqual(Math.min(2 ** (i - 1), 60));
      }
    } finally {
      events.restore();
      fail.mockRestore();
    }
    expect(events.named('BLOB_ERASURE_STUCK')).toHaveLength(1);
    adminSql(
      `UPDATE vault.blob_erasure_queue SET not_before = now() - interval '1 minute' WHERE object_key = '${key}'`,
    );
    await h.runtime.sweep();
    expect(queueFor(id)).toBe(0);
    expect(await cleanVault.get(key)).toBeUndefined();
  });

  it('[H5] SKIP LOCKED claim: two concurrent drain() calls never delete the same key; a claimed row is invisible until its claim expires', async () => {
    const ids = Array.from({ length: 8 }, () => randomUUID());
    const keys = ids.map((id) => `doc/${id}/claim`);
    const mine = new Set(keys);
    for (const key of keys)
      adminSql(`INSERT INTO vault.blob_erasure_queue (bucket, object_key) VALUES ('clean-vault', '${key}')`);
    const dueMine = () =>
      Number(
        adminSql(
          `SELECT count(*) FROM vault.blob_erasure_queue WHERE object_key LIKE 'doc/%/claim' AND not_before <= now() AND object_key IN (${keys.map((k) => `'${k}'`).join(',')})`,
        ),
      );
    const deletions: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slowClean: BlobEraserPort = {
      bucket: 'clean-vault',
      deleteObject: async (key: string) => {
        if (mine.has(key)) deletions.push(key);
        await gate; // hold every claimant mid-flight so the two drains genuinely overlap
        return 'ABSENT';
      },
      listKeys: () => Promise.resolve([] as string[]),
    };
    const drainer = new BlobErasureDrainer(
      db(),
      {
        quarantine: h.runtime.adapters.vaultBlobs.quarantine,
        cleanVault: slowClean,
        exports: h.runtime.adapters.vaultBlobs.exports,
      },
      () => undefined,
    );

    expect(dueMine()).toBe(8); // control: before any claim every row is due, i.e. visible to a second drainer
    const a = drainer.drain();
    const b = drainer.drain();
    await vi.waitFor(() => expect(dueMine()).toBe(0), { timeout: 10_000 }); // both claims are placed; claimed rows are invisible
    await new Promise((r) => setTimeout(r, 300));
    release();
    const [ra, rb] = await Promise.all([a, b]);

    expect(new Set(deletions).size).toBe(deletions.length); // never the same key twice
    expect(new Set(deletions)).toEqual(mine); // and every key exactly once
    expect(deletions).toHaveLength(8);
    expect(ra.deleted + rb.deleted).toBeGreaterThanOrEqual(8); // other tests' leftover due rows may add to the total
    expect(queueFor(ids[0] as string)).toBe(0);

    // expiry: a claim (not_before = now + CLAIM_MS) hides the row; once it lapses the row is claimable again
    const key = `doc/${randomUUID()}/claim`;
    adminSql(
      `INSERT INTO vault.blob_erasure_queue (bucket, object_key, not_before) VALUES ('clean-vault', '${key}', now() + interval '${CLAIM_MS} milliseconds')`,
    );
    mine.add(key);
    const before = deletions.length;
    await drainer.drain();
    expect(deletions).toHaveLength(before); // still claimed by a (simulated) other drainer
    adminSql(
      `UPDATE vault.blob_erasure_queue SET not_before = now() - interval '1 second' WHERE object_key = '${key}'`,
    );
    await drainer.drain();
    expect(deletions.slice(before)).toEqual([key]);
  });

  it('WF-21: every sweep tick drains due rows even when no erasure happened (a crash between commit and delete only delays it)', async () => {
    const id = randomUUID();
    const key = `doc/${id}/q`;
    await quarantine.putIfAbsent(key, new TextEncoder().encode('x'), 'application/pdf');
    adminSql(
      `INSERT INTO vault.blob_erasure_queue (bucket, object_key, not_before) VALUES ('quarantine', '${key}', now() + interval '10 minutes')`,
    );
    await h.runtime.sweep();
    expect(await quarantine.get(key)).toBeDefined(); // the 10 minute wait: a late presigned PUT may still land
    adminSql(
      `UPDATE vault.blob_erasure_queue SET not_before = now() - interval '1 second' WHERE object_key = '${key}'`,
    );
    await h.runtime.sweep();
    expect(await quarantine.get(key)).toBeUndefined();
  });

  it('WF-21 prunes wiki_verify_request rows older than 7 days (the curator inbox) and keeps the recent ones', async () => {
    adminSql(
      `INSERT INTO apps.wiki_verify_request (layer, node_key, season, expected_version, requested_at) VALUES
         ('CITY', 'prune-old', '2027-FALL', 1, now() - interval '8 days'), ('CITY', 'prune-new', '2027-FALL', 1, now() - interval '2 days')`,
    );
    await h.runtime.commerce.audit.run(new Date());
    const left = adminSql(
      `SELECT string_agg(node_key, ',' ORDER BY node_key) FROM apps.wiki_verify_request WHERE node_key LIKE 'prune-%'`,
    );
    expect(left).toBe('prune-new');
  });

  it('(a2)(a3) a D3b refusal AFTER the hooks ran (D-CLEAR withdrew the flag; a dispute webhook landed) leaves every object and queues nothing', async () => {
    const eraser = h.runtime.commerce.eraser;
    // D-CLEAR vs D3b
    const x = await paid('v-dclear');
    const dx = await seedDoc(x.s.applicantId, sha('3'), sha('4'));
    await eraser.prepare(x.s.applicantId);
    adminSql(`UPDATE identity.applicant SET deletion_requested_at = NULL WHERE id = '${x.s.applicantId}'`);
    await expect(eraser.finalize(x.s.applicantId, () => Promise.resolve(true))).rejects.toThrow();
    expect(await present(dx)).toEqual([true, true, true, true]);
    expect(queueFor(dx.id)).toBe(0);
    // webhook vs D3b refusal
    const y = await paid('v-webhook');
    const dy = await seedDoc(y.s.applicantId, sha('5'), sha('6'));
    await eraser.prepare(y.s.applicantId);
    await c.webhook(c.fake().signedDispute(y.intentId, { status: 'needs_response', amountCents: 9500n }));
    await expect(eraser.finalize(y.s.applicantId, () => Promise.resolve(true))).rejects.toThrow();
    expect(await present(dy)).toEqual([true, true, true, true]);
    expect(queueFor(dy.id)).toBe(0);
    expect(
      (await db().selectFrom('identity.applicant').select('id').where('id', '=', y.s.applicantId).execute())
        .length,
    ).toBe(1);
  });
});
