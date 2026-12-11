import { sql, type QueryExecutorProvider } from 'kysely';
import { ADMIN_ROLES, type AdminRole } from '@prometheus/contracts';
import { pgErrorCode, toKysely, type Database, type TxScope } from '@prometheus/db';
import {
  RolePermissionRefusedError,
  type RoleChange,
  type RolePermissionPort,
  type RolePermissionRefusal,
  type RolePermissionRow,
  type RolePermissionSnapshot,
} from '../app/ops-ports.js';

const isRole = (v: string): v is AdminRole => (ADMIN_ROLES as readonly string[]).includes(v);
const roles = (values: readonly string[]): AdminRole[] => values.filter(isRole);

interface Raw {
  capability: string;
  kind: string;
  roles: string[];
  default_roles: string[];
  ceiling: string[];
  version: string;
  updated_at: Date;
  updated_by_admin_id: string | null;
}

/** The refusals of the two definers, by message (the SQL states them): anything unknown is NOT swallowed, it is rethrown. */
const REFUSAL_OF_MESSAGE: ReadonlyArray<readonly [RegExp, RolePermissionRefusal]> = [
  [/ROLE_PERMISSION_LOCKED/, 'LOCKED'],
  [/ROLE_PERMISSION_NO_CHANGE/, 'NO_CHANGE'],
  [/ROLE_PERMISSION_UNKNOWN/, 'UNKNOWN'],
  [/ROLE_PERMISSION_STALE/, 'STALE'],
  [/ROLE_PERMISSION_ARGS_INVALID/, 'ARGS_INVALID'],
  [
    /STEP_UP_NOT_CONSUMED_IN_TX|CAPABILITY_NOT_GRANTED|ROLE_PERMISSION_PAYLOAD_UNBOUND|ROLE_PERMISSION_ADMIN_ROLE/,
    'STEP_UP_REFUSED',
  ],
];

function asRefusal(error: unknown): RolePermissionRefusedError | undefined {
  const message = error instanceof Error ? error.message : '';
  if (!['42501', '22023', '55000', 'P0002'].includes(pgErrorCode(error) ?? '')) return undefined;
  const hit = REFUSAL_OF_MESSAGE.find(([pattern]) => pattern.test(message));
  return hit === undefined ? undefined : new RolePermissionRefusedError(hit[1]);
}

const toRow = (r: Raw): RolePermissionRow => ({
  capability: r.capability,
  kind: r.kind,
  roles: roles(r.roles),
  defaultRoles: roles(r.default_roles),
  ceiling: roles(r.ceiling),
  version: Number(r.version),
  updatedAt: r.updated_at.toISOString(),
  updatedByAdminId: r.updated_by_admin_id,
});

/** `ops.role_permission` and its two definers on the `ops_api_server` pool (the table is SELECT-only for it; every change goes through a definer that re-checks the proof). */
export class KyselyRolePermissionStore implements RolePermissionPort {
  constructor(private readonly db: Database) {}

  snapshot(): Promise<RolePermissionSnapshot> {
    return read(this.db);
  }

  snapshotIn(tx: TxScope): Promise<RolePermissionSnapshot> {
    return read(toKysely(tx));
  }

  async set(
    tx: TxScope,
    i: Parameters<RolePermissionPort['set']>[1],
  ): Promise<RoleChange & { readonly version: number }> {
    try {
      const out = await sql<{
        out_before: string[];
        out_after: string[];
        out_version: string;
        out_change_id: string;
      }>`
        SELECT * FROM ops.api_set_role_permission(${i.adminId}::uuid, ${i.challengeSha256}::bpchar, ${i.capability}, ${[...i.roles]}::text[],
                                                  ${i.expectedVersion}::bigint, ${i.reason})`.execute(
        toKysely(tx),
      );
      const row = out.rows[0];
      if (row === undefined) throw new Error('ops.api_set_role_permission returned no row');
      return {
        capability: i.capability,
        before: roles(row.out_before),
        after: roles(row.out_after),
        changeId: Number(row.out_change_id),
        version: Number(row.out_version),
      };
    } catch (error) {
      throw asRefusal(error) ?? error;
    }
  }

  async reset(
    tx: TxScope,
    i: Parameters<RolePermissionPort['reset']>[1],
  ): Promise<{ readonly epoch: number; readonly changed: readonly RoleChange[] }> {
    try {
      const out = await sql<{
        out_capability: string;
        out_before: string[];
        out_after: string[];
        out_change_id: string;
      }>`
        SELECT * FROM ops.api_reset_role_permissions(${i.adminId}::uuid, ${i.challengeSha256}::bpchar, ${i.expectedEpoch}::bigint, ${i.reason})`.execute(
        toKysely(tx),
      );
      const epoch = (await read(toKysely(tx))).epoch;
      return {
        epoch,
        changed: out.rows.map((r) => ({
          capability: r.out_capability,
          before: roles(r.out_before),
          after: roles(r.out_after),
          changeId: Number(r.out_change_id),
        })),
      };
    } catch (error) {
      throw asRefusal(error) ?? error;
    }
  }
}

async function read(db: QueryExecutorProvider): Promise<RolePermissionSnapshot> {
  const { rows } = await sql<Raw>`
    SELECT capability, kind, roles, default_roles, ceiling, version::text AS version, updated_at, updated_by_admin_id
      FROM ops.role_permission ORDER BY capability COLLATE "C"`.execute(db);
  const mapped = rows.map(toRow);
  return { epoch: mapped.reduce((sum, r) => sum + r.version, 0), rows: mapped };
}
