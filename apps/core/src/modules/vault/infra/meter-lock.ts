import { sql } from 'kysely';

/** `pg_advisory_xact_lock` key of one applicant's metering (a lock space of its own, apart from the commerce L0 `(7401, 1)`). */
export const meterLockKey = (applicantId: string) => sql`hashtextextended(${`meter:${applicantId}`}, 0)`;
