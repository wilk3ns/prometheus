import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, connectAsTelemetryWriter, runTx, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { KyselyTelemetrySink } from '../src/modules/tel/index.js';
import type { TelemetryRecord } from '../src/modules/tel/domain/rules.js';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const telPassword = (): string => {
  const file = join(process.env['SECRETS_DIR'] ?? `${REPO}.secrets`, 'tel_ingest_login_db_password');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : 'dev_tel_ingest_login';
};

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * [T6 M-C2a][architect M-B2 C2 section 4][guardrails: U-2 erasure vs the telemetry drain, GDPR Art. 17] the drain locks the applicants it is about to
 * write about (`tel.fn_lock_live_applicants`, FOR KEY SHARE) inside its write transaction. Two orders, both must leave NO row of an erased applicant:
 *   A  the drain holds the gate first: the erasure (`identity.delete_account_cascade`, the real account erasure) WAITS for the drain's transaction, then removes what the drain wrote
 *   B  the erasure commits first: the gate returns no row for the applicant and the record is dropped (`erased`)
 * The FAILING CONTROL is the pre-gate code: an existence read followed by an unlocked insert leaves an event behind an erased applicant.
 */
describe('[T6-M-C2a][U-2] the drain gate and the erasure never interleave into an orphan', () => {
  let erasure: Database;
  let tel: Database;
  const applicants: string[] = [];

  beforeAll(async () => {
    erasure = await connectAs('app_core', { ...itConnection('app_core'), maxConnections: 3 });
    const c = itConnection('app_core');
    tel = await connectAsTelemetryWriter({
      host: c.host,
      port: c.port,
      database: c.database,
      user: 'tel_ingest_login',
      password: telPassword(),
      maxConnections: 3,
    });
  });
  afterAll(async () => {
    for (const id of applicants) adminSql(`DELETE FROM identity.applicant WHERE id = '${id}'`);
    await erasure?.destroy();
    await tel?.destroy();
  });

  const newApplicant = (): string => {
    const id = randomUUID();
    adminSql(
      `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
         VALUES ('${id}', 'u2.${id.slice(0, 8)}@example.test', '${id.replaceAll('-', '')}${'a'.repeat(32)}', '${id.replaceAll('-', '')}${'b'.repeat(32)}')`,
    );
    applicants.push(id);
    return id;
  };
  const record = (applicantId: string): TelemetryRecord => {
    const at = new Date().toISOString();
    return {
      session: {
        sessionId: randomUUID(),
        startedAt: at,
        applicantId,
        isParentSession: false,
        locale: null,
        countryIso2: null,
        deviceClass: 'UNKNOWN',
        utmSource: null,
        utmMedium: null,
        utmCampaign: null,
        landingPathNorm: null,
        referrerHost: null,
      },
      event: {
        eventId: randomUUID(),
        occurredAt: at,
        applicantId,
        name: 'page_view',
        authority: 'CLIENT',
        pathNorm: null,
        props: {},
      },
    };
  };
  const rowsOf = (id: string): number =>
    Number(
      adminSql(
        `SELECT (SELECT count(*) FROM tel.user_behavior_event WHERE applicant_id = '${id}') + (SELECT count(*) FROM tel.analytics_session WHERE applicant_id = '${id}')`,
      ),
    );
  const erase = (id: string): Promise<unknown> =>
    runTx(erasure, 'DEFAULT', async (trx) =>
      sql`SELECT identity.delete_account_cascade(${id}::uuid)`.execute(trx),
    );

  it('order A (through KyselyTelemetrySink.write itself): the sink holds the gate, the erasure waits for its transaction and then removes what the sink wrote', async () => {
    const id = newApplicant();
    const r = record(id);
    // a SECOND, uncommitted transaction holds the session id the sink is about to insert: the sink's INSERT blocks on it AFTER the sink took its
    // applicant lock (L-1: the interleaving is driven through the production sink, not through hand-written SQL)
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding: () => void = () => undefined;
    const holdingStarted = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const blocker = runTx(
      tel,
      'DEFAULT',
      async (trx) => {
        await sql`INSERT INTO tel.analytics_session (session_id, started_at) VALUES (${r.session.sessionId}::uuid, ${r.session.startedAt}::timestamptz)`.execute(
          trx,
        );
        holding();
        await held;
        throw new Error('release the held session id');
      },
      { localRole: 'telemetry_writer' },
    ).catch(() => undefined);
    await holdingStarted;
    const sink = new KyselyTelemetrySink(() => Promise.resolve(tel));
    let written = false;
    const writing = sink.write([r]).then((out) => {
      written = true;
      return out;
    });
    await pause(400); // the sink holds FOR KEY SHARE on the applicant and waits on the held session id
    let erased = false;
    const erasing = erase(id).then(() => {
      erased = true;
    });
    await pause(400);
    expect(written, 'the sink finished although its insert is blocked').toBe(false);
    expect(erased, 'the erasure ran past the sink gate').toBe(false);
    release();
    await blocker;
    expect(await writing).toEqual({ rejected: 0, erased: 0 });
    // the sink committed: only now can the erasure's row lock be granted
    await erasing;
    expect(erased).toBe(true);
    expect(adminSql(`SELECT count(*) FROM identity.applicant WHERE id = '${id}'`)).toBe('0');
    expect(rowsOf(id)).toBe(0);
  });

  it('order B: the erasure commits first, the gate returns nothing and the sink drops the record as erased (nothing is written)', async () => {
    const id = newApplicant();
    await erase(id);
    const sink = new KyselyTelemetrySink(() => Promise.resolve(tel));
    const out = await sink.write([record(id)]);
    expect(out).toEqual({ rejected: 0, erased: 1 });
    expect(rowsOf(id)).toBe(0);
  });

  it('a live applicant and an anonymous record in the same batch are written; the erased one is not (the three-way batch)', async () => {
    const live = newApplicant();
    const gone = newApplicant();
    await erase(gone);
    const anon = {
      ...record(live),
      event: { ...record(live).event, applicantId: null },
      session: { ...record(live).session, applicantId: null },
    };
    const sink = new KyselyTelemetrySink(() => Promise.resolve(tel));
    const out = await sink.write([record(live), record(gone), anon]);
    expect(out).toEqual({ rejected: 0, erased: 1 });
    expect(rowsOf(live)).toBe(2);
  });

  it('CONTROL (the pre-gate code): an existence read followed by an unlocked insert leaves an event of an erased applicant behind the erasure', async () => {
    const id = newApplicant();
    const r = record(id);
    // the old order: read "still alive" ... the account is erased ... insert without a lock
    const alive = await runTx(
      tel,
      'DEFAULT',
      async (trx) => {
        return (
          (
            await sql`SELECT 1 FROM tel.fn_lock_live_applicants(${sql.val([id])}::uuid[]) AS t(id)`.execute(
              trx,
            )
          ).rows.length === 1
        );
      },
      { localRole: 'telemetry_writer' },
    );
    expect(alive).toBe(true);
    await erase(id);
    await runTx(
      tel,
      'DEFAULT',
      async (trx) => {
        await sql`INSERT INTO tel.analytics_session (session_id, started_at, applicant_id) VALUES (${r.session.sessionId}::uuid, ${r.session.startedAt}::timestamptz, ${id}::uuid)`.execute(
          trx,
        );
      },
      { localRole: 'telemetry_writer' },
    );
    // no foreign key stands between the two tables: only the lock held across the insert (order A) or the gate's answer (order B) keeps this out
    expect(rowsOf(id)).toBe(1);
    adminSql(`DELETE FROM tel.analytics_session WHERE session_id = '${r.session.sessionId}'`);
  });
});
