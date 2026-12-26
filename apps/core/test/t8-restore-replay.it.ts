import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadAiConfig, type VendorMode } from '@prometheus/config';
import { loadCoreConfig } from '@prometheus/config/dev';
import { connectAs, type Database } from '@prometheus/db';
import { adminSqlOn, createScratchDatabase, itConnection } from '@prometheus/db/testing';
import { FsErasuresExportStore } from '@prometheus/infra-adapters/fs-erasures';
import { openDevRuntime } from '../src/composition/dev.js';
import { restoreCheck } from '@prometheus/boot';
import { erasuresToReplay, replayRestoredErasures } from '../src/composition/restore-replay.js';
import {
  FieldDigester,
  KyselyErasuresSource,
  writeErasuresExport,
  type ErasuresExportAccess,
} from '../src/modules/compliance/index.js';
import { testIds } from './support/ids.js';
import { hex64 } from './support/money-fixtures.js';
import { restoreWindows } from './support/restore-window-it.js';

/**
 * [ENG-T8 P17.3][R2C2-M-1][R2C2-M-2][ADR-S-T8-08][GDPR Art. 17] a restored database reads the exports itself: who was erased after the backup is erased again with the original instant, a request that was
 * waiting waits again, and nothing serves the database before. On a scratch database, over real export files and the core's own login.
 */
const DB = 'prometheus_p173_restore_it';
const HOUR = 3_600_000;
const q = (text: string): string => adminSqlOn(DB, text);
const windows = restoreWindows(q);

describe('[ENG-T8 P17.3] the replay of a restore from the exports', () => {
  let db: Database;
  let dir = '';
  let access: ErasuresExportAccess;
  const digester = new FieldDigester(randomBytes(32).toString('base64url'));

  beforeAll(async () => {
    createScratchDatabase(DB);
    db = await connectAs('app_core', { ...itConnection('app_core'), database: DB });
  }, 240_000);
  afterAll(async () => {
    await db?.destroy();
  });
  afterEach(() => {
    windows.closeAll();
    if (dir !== '') rmSync(dir, { recursive: true, force: true });
    dir = '';
  });
  const folder = (): void => {
    dir = mkdtempSync(join(tmpdir(), 'restore-replay-'));
    access = { store: new FsErasuresExportStore(dir), passphrase: 'p'.repeat(43) };
  };

  const applicant = (): string => {
    const id = randomUUID();
    q(
      `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac) VALUES ('${id}', '${id}@example.test', '${hex64()}', '${hex64()}')`,
    );
    return id;
  };
  const exists = (id: string): boolean =>
    q(`SELECT count(*) FROM identity.applicant WHERE id = '${id}'`) === '1';
  const instantOf = (id: string): string =>
    q(
      `SELECT coalesce(max(to_char(erased_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US')), '') FROM compliance.erasure_ledger WHERE subject_id = '${id}'`,
    );
  const ago = (hours: number): Date => new Date(Date.now() - hours * HOUR);
  const accept = { acceptMissing: false, acceptStale: false };
  const run = async (options = accept) => {
    const emitted: Record<string, unknown>[] = [];
    const since = await erasuresToReplay(db, access, options, new Date());
    const verified = await replayRestoredErasures(
      { db, ids: testIds(), digester, emit: (line) => emitted.push(line) },
      since,
      since.newest !== undefined,
    );
    return { verified, emitted };
  };
  const payload = (erased: string[], pending: string[] = [], documents: string[] = []) => ({
    read: () =>
      Promise.resolve({
        ledger: [
          ...erased.map((subjectId) => ({ kind: 'ACCOUNT' as const, subjectId, erasedAt: AT })),
          ...documents.map((subjectId) => ({ kind: 'ART9_DOCUMENT' as const, subjectId, erasedAt: AT })),
        ],
        pending: pending.map((applicantId) => ({ applicantId, requestedAt: ASKED })),
      }),
  });
  const AT = '2026-12-20 10:00:00.123456+00';
  const ASKED = '2026-12-19 09:00:00.500000+00';

  it('the export holds what the database says: the ledger and the requests that wait, instants to the microsecond', async () => {
    const [waits, quiet] = [applicant(), applicant()];
    const erased = randomUUID();
    q(`UPDATE identity.applicant SET first_deletion_requested_at = '${ASKED}' WHERE id = '${waits}'`);
    q(
      `INSERT INTO compliance.erasure_ledger (kind, subject_id, erased_at) VALUES ('ACCOUNT', '${erased}', '${AT}')`,
    );
    const read = await new KyselyErasuresSource(db).read();
    expect(read.ledger).toContainEqual({ kind: 'ACCOUNT', subjectId: erased, erasedAt: AT });
    expect(read.pending).toContainEqual({ applicantId: waits, requestedAt: ASKED });
    expect(JSON.stringify(read)).not.toContain(quiet);
  });

  it('who was erased after the backup is erased again with the original instant, and who was waiting waits again since the day they asked', async () => {
    folder();
    const [erased, waits, stays] = [applicant(), applicant(), applicant()];
    const document = randomUUID(); // of an account uploaded after the backup: only its record comes
    await writeErasuresExport(payload([erased], [waits, randomUUID()], [document]), access, ago(1));
    windows.open(ago(30).toISOString());
    const { verified, emitted } = await run();
    expect(verified).toBe(true);
    expect([exists(erased), exists(waits), exists(stays)]).toEqual([false, true, true]);
    expect([instantOf(erased), instantOf(document)]).toEqual([
      '2026-12-20 10:00:00.123456',
      '2026-12-20 10:00:00.123456',
    ]);
    expect(
      q(
        `SELECT to_char(first_deletion_requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || (deletion_requested_at = first_deletion_requested_at) FROM identity.applicant WHERE id = '${waits}'`,
      ),
    ).toBe('2026-12-19 09:00:00.500000true');
    expect(emitted).toContainEqual({ pending: waits, requeued: true });
    expect(windows.rows()).toBe('true|false');
  });

  it('CONTROL: without the replay the erased person is back, and the core says so instead of starting', async () => {
    folder();
    const erased = applicant();
    await writeErasuresExport(payload([erased]), access, ago(1));
    windows.open(ago(30).toISOString());
    expect(exists(erased)).toBe(true);
    await expect(restoreCheck('rehearsal')(db)).rejects.toMatchObject({ codes: ['RESTORE_REPLAY_PENDING'] });
  });

  it('a run that stopped half-way is finished by the next one', async () => {
    folder();
    const [first, second] = [applicant(), applicant()];
    await writeErasuresExport(payload([first, second]), access, ago(1));
    windows.open(ago(30).toISOString());
    // the second erasure fails in the database, the first is committed
    q(
      `CREATE FUNCTION public.it_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.id = '${second}' THEN RAISE EXCEPTION 'IT_STOPPED'; END IF; RETURN OLD; END $$;
       CREATE TRIGGER it_refuse BEFORE DELETE ON identity.applicant FOR EACH ROW EXECUTE FUNCTION public.it_refuse();`,
    );
    try {
      await expect(run()).rejects.toThrow('IT_STOPPED');
    } finally {
      q('DROP TRIGGER it_refuse ON identity.applicant; DROP FUNCTION public.it_refuse();');
    }
    expect([exists(first), exists(second), instantOf(second)]).toEqual([false, true, '']);
    expect(windows.rows()).toBe('false|false');
    expect((await run()).verified).toBe(true);
    expect([exists(second), instantOf(second)]).toEqual([false, '2026-12-20 10:00:00.123456']);
  });

  describe('a request the restored data has and the newest export does not is named, because the service would execute it', () => {
    /** A person who had asked when the backup was made. */
    const askedBefore = (): string => {
      const id = applicant();
      q(
        `UPDATE identity.applicant SET deletion_requested_at = '${ASKED}', first_deletion_requested_at = '${ASKED}' WHERE id = '${id}'`,
      );
      return id;
    };
    const unlistedOf = (emitted: Record<string, unknown>[], id: string): Record<string, unknown>[] =>
      emitted.filter((line) => line['unlisted'] === id);

    it('[P17.3-A] taken back after the backup, with a newer export: `exportSeen: true`, and it is not executed here', async () => {
      folder();
      const takenBack = askedBefore();
      await writeErasuresExport(payload([]), access, ago(1));
      windows.open(ago(30).toISOString());
      const { emitted } = await run();
      expect(unlistedOf(emitted, takenBack)).toEqual([{ unlisted: takenBack, exportSeen: true }]);
      expect(exists(takenBack)).toBe(true);
    });

    it('[P17.3-A] CONTROL: the same request listed as waiting in that export is no unlisted line', async () => {
      folder();
      const waits = askedBefore();
      await writeErasuresExport(payload([], [waits]), access, ago(1));
      windows.open(ago(30).toISOString());
      const { emitted } = await run();
      expect(unlistedOf(emitted, waits)).toEqual([]);
      expect(emitted).toContainEqual({ pending: waits, requeued: true });
    });

    it('[P17.3-A] a restore that was accepted without any newer export says so: `exportSeen: false`', async () => {
      folder();
      const unknown = askedBefore();
      windows.open(ago(30).toISOString());
      const { emitted } = await run({ ...accept, acceptMissing: true });
      expect(unlistedOf(emitted, unknown)).toEqual([{ unlisted: unknown, exportSeen: false }]);
    });
  });

  it('no window, no export, an export too old, one that cannot be read: each is refused by name and nobody is erased', async () => {
    folder();
    const erased = applicant();
    const refused = (options = accept) =>
      run(options).then(
        () => 'APPLIED',
        (error: { code?: string }) => error.code,
      );
    expect(await refused()).toBe('RESTORE_WINDOW_CLOSED');
    windows.open(ago(100).toISOString());
    await writeErasuresExport(payload([erased]), access, ago(101)); // older than the backup
    expect(await refused()).toBe('ERASURES_EXPORT_MISSING');
    await writeErasuresExport(payload([erased]), access, ago(50));
    expect(await refused()).toBe('ERASURES_EXPORT_STALE');
    const right = access;
    access = { ...right, passphrase: 'q'.repeat(43) };
    expect(await refused({ ...accept, acceptStale: true })).toBe('ERASURES_EXPORT_UNREADABLE');
    access = right;
    expect(exists(erased)).toBe(true);
    // CONTROL: the same data with the flag of its own
    expect(await refused({ ...accept, acceptStale: true })).toBe('APPLIED');
    expect(exists(erased)).toBe(false);
  });

  it('compliance records that do not verify leave the window open', async () => {
    folder();
    await writeErasuresExport(payload([]), access, ago(1));
    windows.open(ago(30).toISOString());
    q(
      `SET session_replication_role = replica;
       INSERT INTO compliance.checkout_attestation_log (id, order_id, kind, locale, field_digests_json, prev_record_sha256, record_sha256)
       VALUES ('${randomUUID()}', '${randomUUID()}', 'ATTESTATION', 'en', '{}', '${hex64()}', '${hex64()}')`,
    );
    try {
      expect((await run()).verified).toBe(false);
      expect(windows.rows()).toBe('false|false');
    } finally {
      q('SET session_replication_role = replica; DELETE FROM compliance.checkout_attestation_log');
    }
    expect((await run()).verified).toBe(true); // CONTROL
  });

  describe('the core itself', () => {
    const open = async (mode: VendorMode): Promise<string> => {
      const env = {
        ...process.env,
        CLIENT_IP_HEADER: 'x-prom-client-ip',
        MAIL_FAKE_EVENTS: 'off',
        PG_DATABASE: DB,
      };
      try {
        const runtime = await openDevRuntime(loadCoreConfig(env), loadAiConfig(env), () => undefined, {
          bootChecks: restoreCheck(mode),
        });
        await runtime.close();
        return 'STARTED';
      } catch (error) {
        return (error as { codes?: readonly string[] }).codes?.join() ?? String(error);
      }
    };

    it('is refused in each state of a restore, and starts once it is over (CONTROL)', async () => {
      folder();
      await writeErasuresExport(payload([]), access, ago(1));
      windows.open(ago(30).toISOString());
      expect(await open('rehearsal')).toBe('RESTORE_REPLAY_PENDING');
      expect(await open('live')).toBe('RESTORE_REPLAY_PENDING');
      expect((await run()).verified).toBe(true);
      expect(await open('live')).toBe('RESTORE_AWAITING_CONFIRMATION');
      expect(await open('rehearsal')).toBe('STARTED');
      windows.confirm();
      expect(await open('live')).toBe('STARTED');
    });
  });
});
