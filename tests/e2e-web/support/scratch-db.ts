// Journey seeding on a SCRATCH database only (T7 M-B1 app journey): puts an account into the state a paused U-2 deletion leaves
// (`identity.applicant.first_deletion_requested_at`, set by the eraser when a D3a block, e.g. a manual refund still owed, pauses the
// request). The browser cannot reach that state in M-B1 (no order, no refund UI yet); apps/core's ITs cover how it is entered, the
// journey covers what the student sees and the one-tap cancel. Never the shared `prometheus` / `prometheus_it` databases.
//   node --import tsx support/scratch-db.ts <database> pause-deletion <journey e-mail address>
import { createRequire } from 'node:module';
import { adminUrl, applyLocalDefaults } from '../../../scripts/env.mjs';

const [database, action, email] = process.argv.slice(2);
if (
  database === undefined ||
  !/^prometheus_[a-z0-9_]+_it$/.test(database) ||
  database === 'prometheus_it' ||
  action !== 'pause-deletion' ||
  email === undefined ||
  !/^journey\.[a-z0-9.-]+@example\.test$/.test(email)
)
  throw new Error(
    'usage: scratch-db.ts <prometheus_<scratch>_it> pause-deletion <journey.*@example.test> (scratch databases only)',
  );

applyLocalDefaults();
const pg = createRequire(new URL('../../../packages/db/package.json', import.meta.url))('pg') as {
  Client: new (options: { connectionString: string }) => {
    connect(): Promise<void>;
    query(sql: string, values: readonly unknown[]): Promise<{ rowCount: number | null }>;
    end(): Promise<void>;
  };
};
const client = new pg.Client({ connectionString: adminUrl(database) });
await client.connect();
try {
  const result = await client.query(
    'UPDATE identity.applicant SET first_deletion_requested_at = now() WHERE personal_email = $1',
    [email],
  );
  if (result.rowCount !== 1) throw new Error(`no applicant for ${email}`);
  console.log('paused');
} finally {
  await client.end();
}
