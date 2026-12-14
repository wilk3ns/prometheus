import { sql } from 'kysely';

/**
 * `next_attempt_at` of a FRESH outbox row: the epoch, i.e. due since forever. A fresh row used to be stamped with the database's `now()` and claimed against the dispatcher's own clock
 * (`next_attempt_at <= :now`): two clocks, so a drift of a few milliseconds (or seconds on a loaded Docker host) made a row enqueued a moment ago "not yet due" and the drain found nothing
 * (the t6-msg-outbox flake: rows left QUEUED, no error). A fresh row is due by definition, so it carries no instant at all; only a retry or a backoff writes a real one (from the dispatcher's clock).
 * Claim order stays first-in first-out: ties break by `id`, a UUID v7.
 */
export const FRESH_ROW_DUE = sql`'epoch'::timestamptz`;
