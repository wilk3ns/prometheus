/**
 * Registry of every PostgreSQL advisory-lock key the application takes (ENG-T4 §4.1, L-7). Keys are two int4s:
 * `(class, object)`. A key lives here or nowhere, so two lock mechanisms can never be mixed by accident.
 */

/** L0 — the transaction-scoped commerce settlement mutex (candidate (i), bound 2026-12-06). */
export const L0_ADVISORY_KEY = { classId: 7401, objectId: 1 } as const;

/** SQL taking L0 for the rest of the transaction (statement #1 of every COMMERCE-class transaction). */
export const L0_ACQUIRE_SQL = `SELECT pg_catalog.pg_advisory_xact_lock(${L0_ADVISORY_KEY.classId}, ${L0_ADVISORY_KEY.objectId})`;
