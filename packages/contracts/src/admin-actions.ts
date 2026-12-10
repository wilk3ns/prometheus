import { z } from 'zod';
import { TakeoverPayload, type AdminRole } from './admin.js';

/**
 * THE catalogue of step-up actions (architect M-C1 C1 A-3, G8): one definition of which roles may perform an action and what its payload is. The ops-api
 * route gate, `/step-up/options`, the table's own consistency check and the wiki-curator's re-verification (TC-19 F-15 step 3(a)) all read THIS object,
 * so a second copy cannot drift. The payload is validated at `/step-up/options` (before a challenge is stored) AND before the assertion is verified.
 */
export interface StepUpActionDef<P extends z.ZodType = z.ZodType> {
  /** The ONLY role set of the action. */
  readonly roles: readonly AdminRole[];
  readonly payload: P;
  readonly isolation?: 'DEFAULT' | 'SERIALIZABLE';
}

const defineAction = <P extends z.ZodType>(def: StepUpActionDef<P>): StepUpActionDef<P> => def;

const Reason = z.string().min(3).max(500);
const Uuid = z.uuid();

/** TC-19 F-15 3(a): who may drive the curator's Wiki actions. */
const WIKI_EDIT_ROLES = ['WIKI_EDITOR', 'OPS_MANAGER', 'SUPER_ADMIN'] as const satisfies readonly AdminRole[];
const WIKI_QUARANTINE_ROLES = ['OPS_MANAGER', 'SUPER_ADMIN'] as const satisfies readonly AdminRole[];
/** The Wiki actions name one curator request and the staff's note; the curator inbox (M-C2b) is the only consumer. */
const WikiRequestPayload = z.strictObject({ request_id: Uuid, reason: Reason });
/** The approvers of the refund gate: `commerce.approve_refund_request` accepts exactly these three roles. */
const REFUND_APPROVER_ROLES = [
  'SUPER_ADMIN',
  'OPS_MANAGER',
  'FINANCE_ANALYST',
] as const satisfies readonly AdminRole[];
/** [ASSUMPTION] the two supervising roles for every ops_admin capability that has no role named in ENG-T6 section 6 (flagged upstream: docs/08 matrix). */
const SUPERVISOR_ROLES = ['SUPER_ADMIN', 'OPS_MANAGER'] as const satisfies readonly AdminRole[];

export const STEP_UP_ACTIONS = {
  /** [ASSUMPTION] the roles that sit with a student's conversation (docs/08 is not read by the studio). */
  HUMAN_TAKEOVER: defineAction({
    roles: ['SUPER_ADMIN', 'OPS_MANAGER', 'STUDENT_SUPPORT'],
    payload: TakeoverPayload,
  }),
  /** The payload equals the JCS the SQL function recomputes: `{amount_eur_cents, group_key, request_id}` (TC-21 section 6). */
  REFUND_APPROVE: defineAction({
    roles: REFUND_APPROVER_ROLES,
    payload: z.strictObject({
      request_id: Uuid,
      group_key: z.string().min(3).max(120),
      amount_eur_cents: z.number().int().positive().nullable(),
    }),
  }),
  PROFILE_CORRECTION: defineAction({
    roles: SUPERVISOR_ROLES,
    payload: z.strictObject({
      applicant_id: Uuid,
      dob: z.iso.date(),
      citizenship_country: z.string().regex(/^[A-Z]{2}$/),
      residence_country: z.string().regex(/^[A-Z]{2}$/),
      minor_notice_ack_at: z.iso.datetime().nullable(),
      minor_notice_copy_sha256: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .nullable(),
      reason: Reason,
    }),
  }),
  ORDER_PII_REDACT: defineAction({
    roles: SUPERVISOR_ROLES,
    payload: z.strictObject({ order_id: Uuid, reason: z.string().min(10).max(500) }),
  }),
  OPS_MAIL_RESEND: defineAction({
    roles: SUPERVISOR_ROLES,
    payload: z.strictObject({
      source_obligation_id: Uuid,
      template: z.enum(['manual', 'failed-refund']),
    }),
  }),
  SETTLEMENT_RESOLVE: defineAction({
    roles: ['SUPER_ADMIN', 'FINANCE_ANALYST'],
    payload: z.strictObject({
      obligation_id: Uuid,
      action: z.enum(['CLAIM', 'ABORT_CLAIM', 'SETTLE']),
      resolution: z
        .enum([
          'PAID_MANUALLY',
          'SETTLED_VIA_CHARGEBACK',
          'DISPUTE_WON_REFUND_ISSUED',
          'UNKNOWN_ORDER_REFUNDED',
          'UNKNOWN_ORDER_RETAINED',
        ])
        .nullable(),
      external_ref: z.string().min(6).max(80).nullable(),
      note_code: z.enum([
        'CLAIM_FOR_WIRE_EXECUTION',
        'CLAIM_RELEASED_BY_OPERATOR',
        'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
        'STRIPE_REFUND_CONFIRMED_ON_DASHBOARD',
        'CHARGEBACK_LOSS_ACCEPTED',
        'DUPLICATE_OR_TEST_UNKNOWN_ORDER',
      ]),
      ticket_ref: z
        .string()
        .regex(/^OPS-[0-9]{1,8}$/)
        .nullable(),
      payee_verified_same_as_payer: z.boolean(),
    }),
  }),
  FEEDBACK_COMMENT_REDACT: defineAction({
    roles: SUPERVISOR_ROLES,
    payload: z.strictObject({ event_id: Uuid, reason: Reason }),
  }),
  WIKI_HUMAN_EDIT: defineAction({
    roles: WIKI_EDIT_ROLES,
    payload: WikiRequestPayload,
    isolation: 'SERIALIZABLE',
  }),
  WIKI_UNQUARANTINE: defineAction({
    roles: WIKI_EDIT_ROLES,
    payload: WikiRequestPayload,
    isolation: 'SERIALIZABLE',
  }),
  WIKI_SCHEMA_DECISION: defineAction({
    roles: WIKI_EDIT_ROLES,
    payload: WikiRequestPayload,
    isolation: 'SERIALIZABLE',
  }),
  WIKI_DISPLAY_NAMES_EDIT: defineAction({
    roles: WIKI_EDIT_ROLES,
    payload: WikiRequestPayload,
    isolation: 'SERIALIZABLE',
  }),
  WIKI_MANUAL_QUARANTINE: defineAction({
    roles: WIKI_QUARANTINE_ROLES,
    payload: WikiRequestPayload,
    isolation: 'SERIALIZABLE',
  }),
} as const;

export type StepUpActionName = keyof typeof STEP_UP_ACTIONS;

export const isStepUpAction = (name: string): name is StepUpActionName =>
  Object.hasOwn(STEP_UP_ACTIONS, name);
