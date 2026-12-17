import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const SCRATCH = /^prometheus_[a-z0-9_]+_it$/;

/**
 * A fresh, fully migrated SCRATCH database next to the shared `prometheus_it` (`db.mjs reset`: drop, dbmate up, DBOS schemas). The name must be `prometheus_<tag>_it` and is never
 * `prometheus_it` itself, so a test that needs a database of its own state (a deployment marker that is true, a missing marker row) cannot touch the database the other files share.
 * The coordinates (`PG_HOST`, `PG_PORT`, `PG_CONTAINER`) are the environment's own.
 */
export function createScratchDatabase(name: string): string {
  if (!SCRATCH.test(name) || name === 'prometheus_it')
    throw new Error(`scratch database '${name}' must be named prometheus_<tag>_it`);
  execFileSync(process.execPath, [`${REPO}scripts/db.mjs`, 'reset'], {
    env: { ...process.env, PG_DATABASE: name },
    stdio: 'pipe',
  });
  return name;
}
