import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import {
  REFUND_ERASURE_FOUNDER_MS,
  REFUND_OVERDUE_MS,
  REFUND_STALE_MS,
  SYSTEM_REFUND_SLA_WARN_MS,
} from '../domain/refund-approval.js';
import type { RefundWatchStore } from './ports.js';

export interface RefundWatchDeps {
  readonly store: RefundWatchStore;
  readonly incidents: IncidentSinkPort;
}

/**
 * The escalation ladder of the approve-only refund gate (TC-21 B-7), run by the 60 s `SettlementAudit` sweep. The system can escalate, it
 * can never approve: nothing here touches a request or an obligation. Every ticket is auto-resolvable, PII-free (ids, category, ages and
 * deadlines) and keyed so a repeat sweep rolls the digest instead of paging again. Tickets close on approval (in the approval transaction);
 * the erasure tickets also close here, when the block clears.
 *
 *   >= 40 h unapproved, system-created      -> P1 SYSTEM_REFUND_PENDING_SLA_BREACH (once per request; never for a staff OPS_MANUAL request)
 *   >= 72 h unapproved                       -> P0 REFUND_APPROVAL_OVERDUE
 *   >= 20 d unapproved                       -> P0 REFUND_APPROVAL_STALE_20D (founder)
 *   deletion requested + awaiting leg        -> P0 REFUND_BLOCKS_ERASURE (Art. 12(3) deadline: first request + 1 calendar month, in SQL)
 *   ... and the first deletion request is 20 d old -> P0 REFUND_BLOCKS_ERASURE_D20 (founder; keyed on first_deletion_requested_at,
 *                                              not on the request's age)
 */
export class RefundApprovalWatch {
  constructor(private readonly d: RefundWatchDeps) {}

  async run(): Promise<{ readonly raised: number; readonly closed: number }> {
    const { store, incidents } = this.d;
    let raised = 0;
    for (const r of await store.pendingRequests()) {
      const summary = { requestId: r.id, category: r.category, amountCents: r.amountCents };
      if (r.category !== 'OPS_MANUAL' && r.ageS * 1000 >= SYSTEM_REFUND_SLA_WARN_MS) {
        await incidents.raise({
          priority: 'P1',
          category: 'SYSTEM_REFUND_PENDING_SLA_BREACH',
          dedupeKey: incidentKey('refund-sla40', r.id),
          summary: { ...summary, ageS: r.ageS },
        });
        raised += 1;
      }
      if (r.ageS * 1000 >= REFUND_STALE_MS) {
        await incidents.raise({
          priority: 'P0',
          category: 'REFUND_APPROVAL_STALE_20D',
          dedupeKey: incidentKey('refund-stale20', r.id),
          summary: { ...summary, ageS: r.ageS, escalation: 'FOUNDER' },
        });
        raised += 1;
      }
      if (r.ageS * 1000 >= REFUND_OVERDUE_MS) {
        await incidents.raise({
          priority: 'P0',
          category: 'REFUND_APPROVAL_OVERDUE',
          dedupeKey: incidentKey('refund-overdue', r.id),
          summary: { ...summary, ageS: r.ageS },
        });
        raised += 1;
      }
    }
    const blocked = await store.blockedErasures();
    for (const b of blocked) {
      const dsrDeadlineAt = b.dsrDeadlineAt.toISOString();
      await incidents.raise({
        priority: 'P0',
        category: 'REFUND_BLOCKS_ERASURE',
        dedupeKey: incidentKey('refund-erasure', b.applicantId),
        applicantId: b.applicantId,
        summary: { requestIds: b.requestIds, dsrDeadlineAt },
      });
      raised += 1;
      if (b.ageS * 1000 >= REFUND_ERASURE_FOUNDER_MS) {
        await incidents.raise({
          priority: 'P0',
          category: 'REFUND_BLOCKS_ERASURE_D20',
          dedupeKey: incidentKey('refund-erasure-d20', b.applicantId),
          applicantId: b.applicantId,
          summary: { requestIds: b.requestIds, dsrDeadlineAt, escalation: 'FOUNDER' },
        });
        raised += 1;
      }
    }
    const stillBlocked = new Set(blocked.map((b) => b.applicantId));
    let closed = 0;
    for (const applicantId of await store.applicantsWithOpenErasureTickets()) {
      if (stillBlocked.has(applicantId)) continue;
      for (const kind of ['refund-erasure', 'refund-erasure-d20'] as const)
        closed += await incidents.resolve(incidentKey(kind, applicantId), 'REFUND_ERASURE_BLOCK_CLEARED');
    }
    return { raised, closed };
  }
}
