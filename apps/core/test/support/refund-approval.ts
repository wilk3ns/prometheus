import { randomUUID } from 'node:crypto';
import { adminSql } from '@prometheus/db/testing';
import { DRIVE_TIMER } from '../../src/modules/commerce/domain/obligations.js';
import {
  APPROVE_ALL_PENDING_SQL,
  ENSURE_TESTKIT_CREATOR_SQL,
  TESTKIT_CREATOR,
  releaseOneSql,
} from './refund-release.js';

/**
 * Refund-approval testkit (TC-21 B-3). Fixtures that need a refund obligation in some status go THROUGH the gate: the request row, the legs
 * born `AWAITING_APPROVAL`, `commerce.approve_refund_request` (a fixture admin and a challenge consumed in the same transaction) for the release, then the ordinary UPDATEs the code makes on the way.
 * The trigger is never loosened: no `DISABLE TRIGGER`, no `session_replication_role`, no dropped constraint (a fitness test greps for it).
 * Deviation from the TC sketch: it takes no Kysely handle; every fixture of this suite already goes through `adminSql` (the `*_it`-guarded
 * superuser path), so the kit emits ONE statement string per call (one implicit transaction).
 */
export interface SeedRefundRequest {
  readonly category: 'SCENARIO_A_BUYER' | 'SCENARIO_A_AUTO_14D' | 'PAYMENT_INTEGRITY' | 'OPS_MANUAL';
  readonly orderId: string;
  readonly orderItemId?: string | null;
  /** Default: the sum of the leg amounts (SCENARIO_A / OPS_MANUAL); PAYMENT_INTEGRITY: NULL (SUPER_ADMIN only). */
  readonly amountCents?: number | bigint | null;
  /** A SQL interval ("73 hours") the request is back-dated by, for SLA and escalation tests. */
  readonly createdAgo?: string;
  /** OPS_MANUAL only: the staff member that created the request (default: the testkit creator, never the testkit approver). */
  readonly createdByAdminId?: string;
}

export interface SeedRefundLeg {
  readonly id?: string;
  readonly kind: 'FULL_REFUND' | 'PARTIAL_REFUND';
  readonly dedupeKey?: string;
  readonly orderId?: string;
  readonly orderItemId?: string | null;
  readonly paymentIntentId: string;
  readonly amountCents?: number | bigint | null;
  readonly reasonCode?: string;
  readonly status:
    'AWAITING_APPROVAL' | 'PENDING' | 'VENDOR_PENDING' | 'SUCCEEDED' | 'MANUAL_PAYOUT_REQUIRED';
  /** Columns the code sets on the way (SQL literals already quoted by the caller), applied by one UPDATE after the release. */
  readonly after?: Readonly<Record<string, string>>;
  /** An ops resolution (the audit row first, then the guarded UPDATE). */
  readonly opsResolution?: {
    readonly action: 'CLAIM' | 'SETTLE';
    readonly resolution?: string;
    readonly operator: string;
  };
}

export interface SeededRefund {
  readonly requestId: string;
  readonly obligationIds: readonly string[];
}

const lit = (v: string | number | bigint | null | undefined): string =>
  v === null || v === undefined ? 'NULL' : typeof v === 'string' ? `'${v.replaceAll("'", "''")}'` : String(v);

const AWAIT = 'AWAITING_APPROVAL';

function groupKeyOf(r: SeedRefundRequest, requestId: string, legs: readonly SeedRefundLeg[]): string {
  if (r.category === 'PAYMENT_INTEGRITY') return `pi:${legs[0]?.paymentIntentId ?? ''}`;
  if (r.category === 'OPS_MANUAL') return `ops:${requestId}`;
  if (r.orderItemId === undefined || r.orderItemId === null)
    throw new Error('a SCENARIO_A request needs orderItemId');
  return `item:${r.orderItemId}`;
}

/** The statement sequence of one seed (exported so a test can run a deliberately wrong variant as its failing control). */
export function seedRefundStatements(
  r: SeedRefundRequest,
  legs: readonly SeedRefundLeg[],
): SeededRefund & { readonly sql: string } {
  const requestId = randomUUID();
  const sum = legs.reduce((a, l) => a + BigInt(l.amountCents ?? 0), 0n);
  const amount =
    r.amountCents !== undefined ? r.amountCents : r.category === 'PAYMENT_INTEGRITY' ? null : sum;
  const out: string[] = [];
  const manual = r.category === 'OPS_MANUAL';
  if (manual) out.push(ENSURE_TESTKIT_CREATOR_SQL);
  out.push(
    `INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, order_item_id, amount_eur_cents, created_at, created_by_admin_id)
     VALUES (${lit(requestId)}, ${lit(groupKeyOf(r, requestId, legs))}, ${lit(r.category)}, ${lit(r.orderId)},
             ${lit(r.orderItemId ?? null)}, ${lit(amount === null ? null : BigInt(amount))},
             now() - ${lit(r.createdAgo ?? '0 seconds')}::interval, ${manual ? lit(r.createdByAdminId ?? TESTKIT_CREATOR) : 'NULL'})`,
  );
  const ids = legs.map((l) => l.id ?? randomUUID());
  legs.forEach((l, i) => {
    out.push(
      `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, order_item_id, payment_intent_id, amount_eur_cents,
                                                  reason_code, status, refund_approval_request_id)
       VALUES (${lit(ids[i])}, ${lit(l.dedupeKey ?? `refund:testkit:${ids[i] ?? ''}`)}, ${lit(l.kind)}, ${lit(l.orderId ?? r.orderId)},
               ${lit(l.orderItemId ?? r.orderItemId ?? null)}, ${lit(l.paymentIntentId)},
               ${lit(l.amountCents === undefined || l.amountCents === null ? null : BigInt(l.amountCents))},
               ${lit(l.reasonCode ?? (manual ? 'GOODWILL_DELAY' : 'TEST'))}, '${AWAIT}', ${lit(requestId)})`,
    );
  });
  const released = legs.some((l) => l.status !== AWAIT);
  if (released && legs.some((l) => l.status === AWAIT))
    throw new Error(
      'approval releases every leg of a request: a request cannot mix AWAITING_APPROVAL with released legs',
    );
  if (released) {
    out.push(
      releaseOneSql(requestId, groupKeyOf(r, requestId, legs), amount === null ? null : BigInt(amount)),
    );
    legs.forEach((l, i) => {
      const sets = [
        ...(l.status === 'PENDING' ? [] : [`status = ${lit(l.status)}`]),
        ...Object.entries(l.after ?? {}).map(([c, v]) => `${c} = ${v}`),
      ];
      const o = l.opsResolution;
      if (o !== undefined) {
        const resolution = o.resolution ?? 'PAID_MANUALLY';
        sets.push(`ops_resolution = ${lit(o.action === 'CLAIM' ? 'CLAIM_IN_PROGRESS' : resolution)}`);
        // the guard (`guard_obligation_ops_resolution`) demands the audit row first
        out.push(
          `INSERT INTO commerce.settlement_resolution_audit (obligation_id, action, operator_id, resolution, external_ref, note_code, payee_verified_same_as_payer, created_at)
           VALUES (${lit(ids[i])}, ${lit(o.action)}, ${lit(o.operator)}, ${lit(o.action === 'SETTLE' ? resolution : null)},
                   ${lit(o.action === 'SETTLE' ? 'wise:123456789' : null)},
                   ${lit(o.action === 'SETTLE' ? 'BANK_TRANSFER_CONFIRMED_BY_FINANCE' : 'CLAIM_FOR_WIRE_EXECUTION')}, ${o.action === 'SETTLE' ? 'true' : 'false'}, now())`,
        );
      }
      if (sets.length > 0)
        out.push(`UPDATE commerce.settlement_obligation SET ${sets.join(', ')} WHERE id = ${lit(ids[i])}`);
    });
  }
  return { requestId, obligationIds: ids, sql: `${out.join(';\n')}` };
}

/** One transaction (a multi-statement `psql -c`): request, legs, the optional approval and the post-release updates. */
export function seedRefundObligations(r: SeedRefundRequest, legs: readonly SeedRefundLeg[]): SeededRefund {
  const s = seedRefundStatements(r, legs);
  adminSql(s.sql);
  return { requestId: s.requestId, obligationIds: s.obligationIds };
}

/**
 * Approves every PENDING_APPROVAL request through `commerce.approve_refund_request` (see `refund-release.ts`), then arms one `drive:` timer per
 * released leg (what the ops-api approval does). Returns the released obligation ids.
 */
export function approvePendingRefunds(): readonly string[] {
  const since = adminSql('SELECT clock_timestamp()');
  adminSql(APPROVE_ALL_PENDING_SQL);
  adminSql(`INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, payload_json, run_at)
        SELECT gen_random_uuid(), '${DRIVE_TIMER.kind}', ${lit(DRIVE_TIMER.dedupeKey(''))} || s.id, s.id, ${lit(DRIVE_TIMER.payloadJson)}, now()
          FROM commerce.settlement_obligation s
         WHERE s.released_at >= '${since}'::timestamptz AND s.status IN ('PENDING','VENDOR_PENDING')
        ON CONFLICT (dedupe_key) DO NOTHING`);
  const ids = adminSql(
    `SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '') FROM commerce.settlement_obligation WHERE released_at >= '${since}'::timestamptz`,
  );
  return ids === '' ? [] : ids.split(',');
}
