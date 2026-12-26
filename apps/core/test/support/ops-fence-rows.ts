import { randomUUID } from 'node:crypto';
import { payloadSha256, sha256Hex } from '@prometheus/kernel';

/** Rows and statements as SQL text, for the tests that ask the fences of the ops-api login (`session-as.ts` runs them). */
export type Cell = string | boolean | null;

export const lit = (v: Cell): string =>
  v === null ? 'NULL' : typeof v === 'boolean' ? String(v) : `'${v.replaceAll("'", "''")}'`;

export const insertInto = (table: string, row: Readonly<Record<string, Cell>>): string =>
  `INSERT INTO ${table} (id, ${Object.keys(row).join(', ')}) VALUES (gen_random_uuid(), ${Object.values(row).map(lit).join(', ')})`;

export const adminRow = (id: string, over: { status?: string; role?: string } = {}): string =>
  `INSERT INTO ops.admin_user (id, email, display_name, role, status) VALUES ('${id}', '${id}@it.example.eu', 'IT', '${over.role ?? 'SUPER_ADMIN'}', '${over.status ?? 'ACTIVE'}')`;

/** The consumed step-up of an admin, as `ops.consume_webauthn_challenge` leaves it: in this transaction unless `over` says otherwise. */
export const consumedStepUp = (
  adminId: string,
  action: string,
  payload: Record<string, unknown>,
  over: { consumedAt?: string; sha?: string } = {},
): string =>
  `INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
     VALUES ('${over.sha ?? sha256Hex(randomUUID())}', '${adminId}', 'STEP_UP', '${action}', '${payloadSha256(payload)}', now() + interval '60 seconds', ${over.consumedAt ?? 'now()'})`;
