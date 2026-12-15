// Journey seeding on a SCRATCH database only (T7 M-B1 app journey): puts an account into the state a paused U-2 deletion leaves
// (`identity.applicant.first_deletion_requested_at`, set by the eraser when a D3a block, e.g. a manual refund still owed, pauses the
// request). The browser cannot reach that state in M-B1 (no order, no refund UI yet); apps/core's ITs cover how it is entered, the
// journey covers what the student sees and the one-tap cancel. Never the shared `prometheus` / `prometheus_it` databases.
//   node --import tsx support/scratch-db.ts <database> pause-deletion <journey e-mail address>
// T7 M-B5 M-34: `ready-to-submit <application id>` puts a journey student's application at Stage 6 (READY_TO_SUBMIT) the way apps/core's
// smoke-t6 s3.5 does; the pack, the confirmation and the mark-submitted then run through the real student routes.
// G5 smoke: `ops-review <application id>` puts a journey student's application in OPS_REVIEW_REQ, where ops is offered the re-resolve.
// G5 smoke #6: `wiki-quarantine <program id>` QUARANTINEs every season spec of one catalogue programme (the state the recorded wiki API was
// taken in, support/wiki-api-record.ts) and prints the depths it replaced as JSON; `wiki-restore '<that JSON>'` puts them back. smoke:t7
// brackets the live-core wiki specs with the two, so the journeys after them match against the catalogue exactly as seeded.
import { createRequire } from 'node:module';
import { adminUrl, applyLocalDefaults } from '../../../scripts/env.mjs';
import { assertLocalScratch } from './local-scratch.ts';

const [database, action, subject] = process.argv.slice(2);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
interface SpecDepth {
  readonly id: string;
  readonly depth: 'BASELINE' | 'DEEP_VERIFIED';
}
const specDepths = (json: string): readonly SpecDepth[] | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  const ok =
    Array.isArray(parsed) &&
    parsed.length > 0 &&
    parsed.every(
      (row: unknown) =>
        typeof row === 'object' &&
        row !== null &&
        typeof (row as { id?: unknown }).id === 'string' &&
        UUID.test((row as { id: string }).id) &&
        ['BASELINE', 'DEEP_VERIFIED'].includes((row as { depth?: unknown }).depth as string),
    );
  return ok ? (parsed as SpecDepth[]) : undefined;
};
if (
  database === undefined ||
  !/^prometheus_[a-z0-9_]+_it$/.test(database) ||
  database === 'prometheus_it' ||
  subject === undefined ||
  !(
    (action === 'pause-deletion' && /^journey\.[a-z0-9.-]+@example\.test$/.test(subject)) ||
    ((action === 'ready-to-submit' || action === 'ops-review') && UUID.test(subject)) ||
    (action === 'wiki-quarantine' && /^[a-z0-9]+:[a-z0-9-]+$/.test(subject)) ||
    (action === 'wiki-restore' && specDepths(subject) !== undefined)
  )
)
  throw new Error(
    'usage: scratch-db.ts <prometheus_<scratch>_it> pause-deletion <journey.*@example.test> | ready-to-submit <application id> | ops-review <application id> | wiki-quarantine <program id> | wiki-restore <json> (scratch databases only)',
  );

applyLocalDefaults();
assertLocalScratch(database);
const pg = createRequire(new URL('../../../packages/db/package.json', import.meta.url))('pg') as {
  Client: new (options: { connectionString: string }) => {
    connect(): Promise<void>;
    query(
      sql: string,
      values: readonly unknown[],
    ): Promise<{ rowCount: number | null; rows: Record<string, unknown>[] }>;
    end(): Promise<void>;
  };
};
const client = new pg.Client({ connectionString: adminUrl(database) });
await client.connect();
try {
  if (action === 'pause-deletion') {
    const result = await client.query(
      'UPDATE identity.applicant SET first_deletion_requested_at = now() WHERE personal_email = $1',
      [subject],
    );
    if (result.rowCount !== 1) throw new Error(`no applicant for ${subject}`);
    console.log('paused');
  } else if (action === 'wiki-quarantine') {
    await client.query('BEGIN', []);
    const before = await client.query(
      "SELECT id, verification_depth AS depth FROM wiki.program_season_spec WHERE program_id = $1 AND verification_depth <> 'QUARANTINED' FOR UPDATE",
      [subject],
    );
    if (before.rows.length === 0) {
      await client.query('ROLLBACK', []);
      throw new Error(`no servable season spec for ${subject}`);
    }
    await client.query(
      "UPDATE wiki.program_season_spec SET verification_depth = 'QUARANTINED' WHERE id = ANY($1::uuid[])",
      [before.rows.map((row) => row['id'])],
    );
    await client.query('COMMIT', []);
    console.log(JSON.stringify(before.rows.map((row) => ({ id: row['id'], depth: row['depth'] }))));
  } else if (action === 'wiki-restore') {
    await client.query('BEGIN', []);
    for (const { id, depth } of specDepths(subject) ?? []) {
      const res = await client.query(
        "UPDATE wiki.program_season_spec SET verification_depth = $2 WHERE id = $1 AND verification_depth = 'QUARANTINED'",
        [id, depth],
      );
      if (res.rowCount !== 1) {
        await client.query('ROLLBACK', []);
        throw new Error(`season spec ${id} is not quarantined`);
      }
    }
    await client.query('COMMIT', []);
    console.log('restored');
  } else if (action === 'ops-review') {
    // G5 smoke (ops re-resolve): one journey application in OPS_REVIEW_REQ, the state in which ops is offered the re-resolve (as a stuck
    // resolution leaves it); only for an application of a journey-seeded student
    const res = await client.query(
      "UPDATE apps.application SET status = 'OPS_REVIEW_REQ' WHERE id = $1 AND applicant_id IN (SELECT id FROM identity.applicant WHERE personal_email LIKE 'apps.%@example.test')",
      [subject],
    );
    if (res.rowCount !== 1) throw new Error(`no journey application ${subject}`);
    console.log('ops-review');
  } else {
    // M-B5 M-34 (the seeding apps/core's smoke-t6 s3.5 uses): every mandatory SUBMISSION line VALIDATED, the application READY_TO_SUBMIT; only
    // for an application of a journey-seeded student (support/apps-seed.ts addresses), so nothing else on the scratch database is touched
    const owner =
      "application_id IN (SELECT a.id FROM apps.application a JOIN identity.applicant p ON p.id = a.applicant_id WHERE a.id = $1 AND p.personal_email LIKE 'apps.%@example.test')";
    await client.query('BEGIN', []);
    await client.query(
      `UPDATE apps.checklist_item SET status = 'VALIDATED' WHERE phase = 'SUBMISSION' AND ${owner}`,
      [subject],
    );
    const ready = await client.query(
      `UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = $1 AND ${owner.replace('application_id', 'id')}`,
      [subject],
    );
    if (ready.rowCount !== 1) {
      await client.query('ROLLBACK', []);
      throw new Error(`no journey application ${subject}`);
    }
    await client.query('COMMIT', []);
    console.log('ready');
  }
} finally {
  await client.end();
}
