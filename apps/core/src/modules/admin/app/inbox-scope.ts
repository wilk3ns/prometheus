import type { AdminRole } from '@prometheus/contracts';
import type { IncidentCategory } from '../../ops/index.js';

/**
 * The row scopes of the admin plane (architect RBAC-MATRIX "Scope maps", docs/08 L47). The founder decides WHO may call a route (`ops.role_permission`); the code
 * decides WHAT each role sees of it, so a widened capability never widens a disclosure. Pure.
 *
 * INBOX_FAMILY_BY_ROLE: each incident category belongs to exactly one family, and a role sees the tickets of its families only. A ticket outside the caller's
 * families is NOT FOUND (404, not 403): the inbox does not confirm that another team's ticket exists.
 */
export const INBOX_FAMILIES = ['WIKI', 'DOCUMENT', 'STUDENT', 'MONEY', 'SYSTEM'] as const;
export type InboxFamily = (typeof INBOX_FAMILIES)[number];

/** `Record<IncidentCategory, ...>`: a new incident category does not compile until it is given a family. */
export const INBOX_FAMILY_BY_CATEGORY: Readonly<Record<IncidentCategory, InboxFamily>> = {
  COUNSELOR_WIKI_REPORT: 'WIKI',
  WIKI_COLD_STALL: 'WIKI',
  WIKI_DISCREPANCY_LOCK: 'WIKI',
  WIKI_PAID_FLAG_REAUDIT: 'WIKI',
  WIKI_REQUEST_APPLY_ERROR: 'WIKI',
  WIKI_STEP_UP_REJECTED: 'WIKI',
  WIKI_URGENT_QUARANTINE_STUCK: 'WIKI',
  DOCUMENT_REDRIVE_EXHAUSTED: 'DOCUMENT',
  REQUIREMENT_CODE_UNCLASSIFIED: 'DOCUMENT',
  COUNSELOR_ESCALATION: 'STUDENT',
  COUNSELOR_SEASON_CAP_REACHED: 'STUDENT',
  FEEDBACK_ESCALATION: 'STUDENT',
  DEADLINE_BREACH: 'STUDENT',
  NOTICE_SEND_EXHAUSTED: 'STUDENT',
  REFUND_APPROVAL_PENDING: 'MONEY',
  SYSTEM_REFUND_PENDING_SLA_BREACH: 'MONEY',
  REFUND_APPROVAL_OVERDUE: 'MONEY',
  REFUND_APPROVAL_STALE_20D: 'MONEY',
  REFUND_BLOCKS_ERASURE: 'MONEY',
  REFUND_BLOCKS_ERASURE_D20: 'MONEY',
  RECEIPT_NOT_SENT: 'MONEY',
  RECEIPT_NO_RECIPIENT: 'MONEY',
  RECEIPT_RECIPIENT_UNDELIVERED: 'MONEY',
  RECEIPT_UNDELIVERED: 'MONEY',
  ORDER_MAIL_BOUNCED: 'MONEY',
  MINOR_CORRECTION_PAID_ORDER: 'MONEY',
  SCENARIO_A_AUTO_RESOLVE_STUCK: 'MONEY',
  SCENARIO_A_PROMO_RESTORATION_SHORT: 'MONEY',
  CFO_GUARD_ORIGIN_MISSING: 'MONEY',
  REWARD_VEST_STALLED_30D: 'MONEY',
  REWARD_VEST_STALLED_OPS_14D: 'MONEY',
  TELEGRAM_UNDELIVERABLE_SPIKE: 'SYSTEM',
  EMAIL_ROW_FAILED: 'SYSTEM',
  EMAIL_HARD_BOUNCE: 'SYSTEM',
  MATERIAL_CHANGE_BASELINE_MISSING: 'SYSTEM',
  BREAKER_TRIPPED: 'SYSTEM',
  AI_BUDGET_OVERSPEND: 'SYSTEM',
  SUBMITTED_DOCUMENT_ERASED: 'DOCUMENT',
  VOICE_CALL_BUDGET_BREACH: 'SYSTEM',
  ADMIN_REFUSAL_SPIKE: 'SYSTEM',
  SCANNER_SIGNATURES_STALE: 'SYSTEM',
  CURATOR_DOWN: 'SYSTEM',
  ERASURES_EXPORT_STALE: 'SYSTEM',
  EXPERIMENT_HALTED: 'SYSTEM',
  OPS_LOCK_HOGGED: 'SYSTEM',
  OPS_LOCK_HOLDER_TERMINATED: 'SYSTEM',
  ROLE_PERMISSION_CHANGED: 'SYSTEM',
  STEP_UP_ASSERTION_INVALID: 'SYSTEM',
};

const CATEGORY_NAMES = Object.keys(INBOX_FAMILY_BY_CATEGORY);

/** `ALL`: every family and every category, the ones a ticket row may carry that this code has not heard of included. */
export const INBOX_FAMILY_BY_ROLE: Readonly<Record<AdminRole, 'ALL' | readonly InboxFamily[]>> = {
  SUPER_ADMIN: 'ALL',
  OPS_MANAGER: 'ALL',
  WIKI_EDITOR: ['WIKI'],
  STUDENT_SUPPORT: ['STUDENT', 'DOCUMENT'],
  FINANCE_ANALYST: [],
};

/** What a role's inbox query filters by: no filter at all (`ALL`), or exactly these category names (possibly none). */
export type InboxScope =
  { readonly kind: 'ALL' } | { readonly kind: 'CATEGORIES'; readonly categories: readonly string[] };

export function inboxScopeOf(role: AdminRole): InboxScope {
  const families = INBOX_FAMILY_BY_ROLE[role];
  if (families === 'ALL') return { kind: 'ALL' };
  return {
    kind: 'CATEGORIES',
    categories: CATEGORY_NAMES.filter((c) =>
      families.includes(INBOX_FAMILY_BY_CATEGORY[c as IncidentCategory]),
    ),
  };
}

/** The Wiki editor works the Wiki tickets and has no business with a student: the applicant and application ids are projected away for the roles that return `true`. */
export const hidesApplicantFromInbox = (role: AdminRole): boolean => role === 'WIKI_EDITOR';
