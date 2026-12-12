import { ApiError, type STEP_UP_ACTIONS } from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';
import type { z } from 'zod';
import { auditState } from '../domain/audit.js';
import { capabilityByKey, permissionChangeViolations, type LockId } from '../domain/capabilities.js';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import { ADMIN_ROUTES, type AdminRouteDef } from '../domain/permissions.js';
import { StepUpRefusedError, type ActionOutcome } from './action-runner.js';
import {
  RolePermissionRefusedError,
  type RoleChange,
  type RolePermissionPort,
  type RolePermissionSnapshot,
} from './ops-ports.js';
import type { AdminPrincipal, AdminTx, StepUpProof } from './ports.js';

type SetPayload = z.output<(typeof STEP_UP_ACTIONS)['ROLE_PERMISSION_SET']['payload']>;
type ResetPayload = z.output<(typeof STEP_UP_ACTIONS)['ROLE_PERMISSIONS_RESET']['payload']>;

/** The routes that name a capability (itself, or through `byParam`), for the GET view: what a founder sees before editing it. */
const routesNaming = (capability: string, table: readonly AdminRouteDef[]): AdminRouteDef[] =>
  table.filter(
    (d) =>
      d.capability === capability ||
      d.stepUp?.action === capability ||
      Object.values(d.stepUp?.byParam?.map ?? {}).includes(capability as never),
  );

/**
 * The founder-adjustable permission table (architect RBAC-CONFIGURABLE sections 4 and 5; locks L1-L9). The database holds the decision: the two definers re-check
 * the step-up proof, the payload hash, the version and every lock. This service reads the table for the GET view, answers the preflight of `/step-up/options`
 * with the same locks (so a refused edit never stores a challenge) and maps the definers' refusals to the API.
 */
export class RolePermissionService {
  constructor(
    private readonly port: RolePermissionPort,
    private readonly incidents: IncidentSinkPort,
    private readonly table: readonly AdminRouteDef[] = ADMIN_ROUTES,
  ) {}

  async list(tx: TxScope) {
    return this.view(await this.port.snapshotIn(tx));
  }

  private view(snapshot: RolePermissionSnapshot) {
    return {
      epoch: snapshot.epoch,
      capabilities: snapshot.rows.map((row) => {
        const entry = capabilityByKey(row.capability);
        const routes = routesNaming(row.capability, this.table);
        return {
          capability: row.capability,
          kind: row.kind,
          roles: row.roles,
          default_roles: row.defaultRoles,
          ceiling: row.ceiling,
          locks: entry?.locks ?? ([] as readonly LockId[]),
          version: row.version,
          updated_at: row.updatedAt,
          updated_by_admin_id: row.updatedByAdminId,
          routes: routes.map((d) => d.id),
          // what each role SEES is fixed in code, not adjustable: the table lists it so the founder knows what a grant exposes
          disclosure: routes.find((d) => d.disclosure !== undefined)?.disclosure ?? null,
        };
      }),
    };
  }

  /**
   * The answer to a `ROLE_PERMISSION_SET` / `ROLE_PERMISSIONS_RESET` request BEFORE a challenge is stored (architect RBAC-CONFIGURABLE section 4 table): the same
   * facts the definer will check, read from the committed table. 404 unknown capability, 409 version / epoch mismatch, 422 lock or no-op.
   */
  async preflight(action: string, payload: unknown): Promise<void> {
    if (action === 'ROLE_PERMISSIONS_RESET') {
      const p = payload as ResetPayload;
      if ((await this.port.snapshot()).epoch !== p.expected_epoch)
        throw new ApiError('ROLE_PERMISSION_STALE');
      return;
    }
    if (action !== 'ROLE_PERMISSION_SET') return;
    const p = payload as SetPayload;
    const row = (await this.port.snapshot()).rows.find((r) => r.capability === p.capability);
    const entry = capabilityByKey(p.capability);
    if (row === undefined || entry === undefined) throw new ApiError('NOT_FOUND', 'unknown capability');
    if (row.version !== p.expected_version) throw new ApiError('ROLE_PERMISSION_STALE');
    const broken = permissionChangeViolations(entry, p.roles);
    if (broken.length > 0) throw new ApiError('ROLE_PERMISSION_LOCKED', broken.join(','));
    if (p.roles.length === row.roles.length && p.roles.every((r, i) => r === row.roles[i]))
      throw new ApiError('ROLE_PERMISSION_NO_CHANGE');
  }

  async put(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: SetPayload,
    capabilityParam: string,
  ): Promise<
    ActionOutcome<{ capability: string; roles: readonly string[]; version: number; change_id: number }>
  > {
    if (p.capability !== capabilityParam)
      throw new ApiError('VALIDATION_FAILED', 'payload.capability must equal the path');
    const change = await this.refusalsToApi(() =>
      this.port.set(tx.scope, {
        adminId: principal.adminId,
        challengeSha256: proof.challengeSha256,
        capability: p.capability,
        roles: p.roles,
        expectedVersion: p.expected_version,
        reason: p.reason,
      }),
    );
    await this.page(tx.scope, change);
    return {
      result: {
        capability: change.capability,
        roles: change.after,
        version: change.version,
        change_id: change.changeId,
      },
      audit: {
        action: 'ROLE_PERMISSION_SET',
        targetType: 'ROLE_PERMISSION',
        targetId: `ROLE_PERMISSION:${p.capability}`,
        before: auditState({ role_count: change.before.length, permission_version: change.version - 1 }),
        after: auditState({ role_count: change.after.length, permission_version: change.version }),
        reason: p.reason,
      },
    };
  }

  async reset(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: ResetPayload,
  ): Promise<
    ActionOutcome<{
      epoch: number;
      changed: ReadonlyArray<{ capability: string; roles: readonly string[]; change_id: number }>;
    }>
  > {
    const out = await this.refusalsToApi(() =>
      this.port.reset(tx.scope, {
        adminId: principal.adminId,
        challengeSha256: proof.challengeSha256,
        expectedEpoch: p.expected_epoch,
        reason: p.reason,
      }),
    );
    for (const change of out.changed) await this.page(tx.scope, change);
    return {
      result: {
        epoch: out.epoch,
        changed: out.changed.map((c) => ({
          capability: c.capability,
          roles: c.after,
          change_id: c.changeId,
        })),
      },
      // a reset that changes nothing still writes a row: every consumed step-up has an audit row
      audit: {
        action: 'ROLE_PERMISSIONS_RESET',
        targetType: 'ROLE_PERMISSION',
        targetId: 'ROLE_PERMISSION:*',
        before: auditState({ permission_version: p.expected_epoch }),
        after: auditState({ permission_version: out.epoch, changed_count: out.changed.length }),
        reason: p.reason,
      },
    };
  }

  /** Every change of who may run what is a P1 ticket (architect RBAC-CONFIGURABLE section 6), raised in the SAME transaction: a rolled-back change leaves no ticket. */
  private async page(tx: TxScope, change: RoleChange): Promise<void> {
    await this.incidents.raiseIn(tx, {
      priority: 'P1',
      category: 'ROLE_PERMISSION_CHANGED',
      dedupeKey: incidentKey('role-permission-changed', String(change.changeId)),
      summary: {
        capability: change.capability,
        added: change.after.filter((r) => !change.before.includes(r)),
        removed: change.before.filter((r) => !change.after.includes(r)),
        changeId: change.changeId,
      },
    });
  }

  private async refusalsToApi<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof RolePermissionRefusedError)) throw error;
      switch (error.refusal) {
        case 'LOCKED':
          throw new ApiError('ROLE_PERMISSION_LOCKED');
        case 'NO_CHANGE':
          throw new ApiError('ROLE_PERMISSION_NO_CHANGE');
        case 'UNKNOWN':
          throw new ApiError('NOT_FOUND');
        case 'STALE':
          throw new ApiError('ROLE_PERMISSION_STALE');
        case 'ARGS_INVALID':
          throw new ApiError('VALIDATION_FAILED');
        case 'STEP_UP_REFUSED':
          // refused INSIDE the database after the verifier accepted: the runner records the security event
          throw new StepUpRefusedError('CAPABILITY_NOT_GRANTED');
      }
    }
  }
}
