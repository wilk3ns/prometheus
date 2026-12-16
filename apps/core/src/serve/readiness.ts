import { pingDatabase, type Database } from '@prometheus/db';
import type { ReadinessCheck } from '@prometheus/serve';

/** `SELECT 1` as the process's own login: the pool is up and the database answers. */
export function databaseCheck(db: Database): ReadinessCheck {
  return {
    name: 'database',
    check: () => pingDatabase(db),
  };
}

/** A Valkey PING (ephemeral state only: a failing Valkey makes the process unready, never wrong). */
export function valkeyCheck(cache: { ping(): Promise<void> }): ReadinessCheck {
  return { name: 'valkey', check: () => cache.ping() };
}

/** The dev entry's checks (no Valkey handle on the dev adapters' public type). */
export function devReadiness(runtime: { readonly db: Database }): readonly ReadinessCheck[] {
  return [databaseCheck(runtime.db)];
}
