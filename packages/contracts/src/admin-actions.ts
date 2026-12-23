import { z } from 'zod';
import { ADMIN_ROLES, TakeoverPayload, type AdminRole } from './admin.js';
import {
  BreakerClearPayload,
  BreakGlassApplicantPiiPayload,
  BreakGlassDocumentPayload,
  CrawlerPauseSetPayload,
  FlagSetPayload,
  RolePermissionSetPayload,
  RolePermissionsResetPayload,
} from './admin-ops-actions.js';
import { DocOverridePayload } from './admin-resolution-actions.js';
import { PriceSetApprovePayload, PriceSetCancelPayload } from './admin-pricing-actions.js';
import {
  CampaignApprovePayload,
  CampaignCancelPayload,
  CampaignEndPayload,
  CampaignRejectPayload,
} from './admin-campaigns.js';
import { ManualRefundPayload, PromoMintPayload, SiblingOverridePayload } from './admin-money-actions.js';
import {
  WikiAllowlistUpsertPayload,
  WikiCrawlTargetUpsertPayload,
  WikiCrawlTriggerPayload,
  WikiDisplayNamesPayload,
  WikiHumanEditPayload,
  WikiManualQuarantinePayload,
  WikiSchemaDecisionPayload,
  WikiSeasonalBuildPayload,
  WikiUnquarantinePayload,
} from './admin-wiki-actions.js';

/**
 * THE catalogue of step-up actions (architect M-C1 C1 A-3, G8): one definition of each action's payload and of the roles it STARTS with. The roles of
 * an action are not fixed here: the founder adjusts them in `ops.role_permission` (architect RBAC-CONFIGURABLE revision 2), inside the `ceiling`
 * (the roles a lock allows at all) and never without SUPER_ADMIN. `defaultRoles` is the seed of that table (docs/08 matrix), the boot check compares
 * it with the database, and the live set is read from the database on every request. The ops-api role gate, `/step-up/options`, the table's own
 * consistency check and the wiki-curator's re-verification (TC-19 F-15 step 3(a)) all read THIS object for the payload, so a second copy cannot drift.
 * The payload is validated at `/step-up/options` (before a challenge is stored) AND before the assertion is verified.
 */
export interface StepUpActionDef<P extends z.ZodType = z.ZodType> {
  /** The roles of the seed row in `ops.role_permission` (docs/08). */
  readonly defaultRoles: readonly AdminRole[];
  /** The roles the action may EVER be granted to (the locks L3, L6-L9 narrow it; the shape of the table never lets it change). */
  readonly ceiling: readonly AdminRole[];
  readonly payload: P;
}

const defineAction = <P extends z.ZodType>(def: StepUpActionDef<P>): StepUpActionDef<P> => def;

const Reason = z.string().min(3).max(500);
const Uuid = z.uuid();

/**
 * L7: the Wiki actions are ceilinged at the three roles the receipt's `admin_role` CHECK (`wiki.human_edit_receipt`) admits. The curator also
 * hard-codes this set (a table edit cannot widen it).
 */
export const WIKI_WRITER_CEILING = [
  'OPS_MANAGER',
  'SUPER_ADMIN',
  'WIKI_EDITOR',
] as const satisfies readonly AdminRole[];
const WIKI_DEFAULT_ROLES = WIKI_WRITER_CEILING;
const EVERY_ROLE = ADMIN_ROLES;
/** The default approvers of the refund gate and of every ops_admin capability that has no role named in ENG-T6 section 6 (docs/08, seed of `ops.role_permission`). */
const SUPERVISOR_ROLES = ['OPS_MANAGER', 'SUPER_ADMIN'] as const satisfies readonly AdminRole[];

export const STEP_UP_ACTIONS = {
  HUMAN_TAKEOVER: defineAction({
    defaultRoles: ['OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN'],
    ceiling: EVERY_ROLE,
    payload: TakeoverPayload,
  }),
  /** The payload equals the JCS the SQL function recomputes: `{amount_eur_cents, group_key, request_id}` (TC-21 section 6). */
  REFUND_APPROVE: defineAction({
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: EVERY_ROLE,
    payload: z.strictObject({
      request_id: Uuid,
      group_key: z.string().min(3).max(120),
      amount_eur_cents: z.number().int().positive().nullable(),
    }),
  }),
  /**
   * A staff-created refund (docs/08 L57): the same passkey is its own approval when the creator's role may approve and the amount is within its cap
   * (`selfApproval`), otherwise the request queues for `REFUND_APPROVE`. Roles are the docs/08 seed; STUDENT_SUPPORT is request-only.
   */
  MANUAL_REFUND_REQUEST: defineAction({
    defaultRoles: ['OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN'],
    ceiling: EVERY_ROLE,
    payload: ManualRefundPayload,
  }),
  /**
   * ADR-S-T7-23: approving a proposed price list, and cancelling a scheduled one. SUPER_ADMIN only, and the ceiling says the same (the founder cannot widen it): the price of the
   * product is the one money decision no other role signs. The SQL recomputes both payloads from the stored row (what is signed is what is scheduled).
   */
  PRICE_SET_APPROVE: defineAction({
    defaultRoles: ['SUPER_ADMIN'],
    ceiling: ['SUPER_ADMIN'],
    payload: PriceSetApprovePayload,
  }),
  PRICE_SET_CANCEL: defineAction({
    defaultRoles: ['SUPER_ADMIN'],
    ceiling: ['SUPER_ADMIN'],
    payload: PriceSetCancelPayload,
  }),
  /**
   * ENG-T8 ADR-S-T8-10 campaigns: rejecting and approving a proposal, cancelling a scheduled campaign and ending a running one. SUPER_ADMIN only, and the ceiling says the same: what a student
   * pays is not the founder's to delegate. Approve signs the terms; the others sign the id. The SQL recomputes every payload from the stored row.
   */
  CAMPAIGN_REJECT: defineAction({
    defaultRoles: ['SUPER_ADMIN'],
    ceiling: ['SUPER_ADMIN'],
    payload: CampaignRejectPayload,
  }),
  CAMPAIGN_APPROVE: defineAction({
    defaultRoles: ['SUPER_ADMIN'],
    ceiling: ['SUPER_ADMIN'],
    payload: CampaignApprovePayload,
  }),
  CAMPAIGN_CANCEL: defineAction({
    defaultRoles: ['SUPER_ADMIN'],
    ceiling: ['SUPER_ADMIN'],
    payload: CampaignCancelPayload,
  }),
  CAMPAIGN_END: defineAction({
    defaultRoles: ['SUPER_ADMIN'],
    ceiling: ['SUPER_ADMIN'],
    payload: CampaignEndPayload,
  }),
  /** The third distinct passport on one card in a season is refused by the database (`SIBLING_OVERRIDE_CAP_REACHED`). */
  SIBLING_CARD_OVERRIDE: defineAction({
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: EVERY_ROLE,
    payload: SiblingOverridePayload,
  }),
  PROMO_MINT: defineAction({
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: EVERY_ROLE,
    payload: PromoMintPayload,
  }),
  PROFILE_CORRECTION: defineAction({
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: EVERY_ROLE,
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
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: EVERY_ROLE,
    payload: z.strictObject({ order_id: Uuid, reason: z.string().min(10).max(500) }),
  }),
  OPS_MAIL_RESEND: defineAction({
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: EVERY_ROLE,
    payload: z.strictObject({
      source_obligation_id: Uuid,
      template: z.enum(['manual', 'failed-refund']),
    }),
  }),
  SETTLEMENT_RESOLVE: defineAction({
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: EVERY_ROLE,
    payload: z.strictObject({
      obligation_id: Uuid,
      /** `RETRY_NOW` (ENG-T8 P13) belongs to `POST .../retry-now`, the others to `POST .../resolve`; one capability and one signed shape for both. */
      action: z.enum(['CLAIM', 'ABORT_CLAIM', 'SETTLE', 'RETRY_NOW']),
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
        'RETRY_AFTER_CAUSE_FIXED',
      ]),
      ticket_ref: z
        .string()
        .regex(/^OPS-[0-9]{1,8}$/)
        .nullable(),
      payee_verified_same_as_payer: z.boolean(),
    }),
  }),
  /** Approve or refuse a document the pipeline parked for a human (docs/08 Module 3). Student Support may call it, but never on an Art. 9 document (lock L3, the row policy). */
  DOC_OVERRIDE: defineAction({
    defaultRoles: ['OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN'],
    ceiling: EVERY_ROLE,
    payload: DocOverridePayload,
  }),
  FEEDBACK_COMMENT_REDACT: defineAction({
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: EVERY_ROLE,
    payload: z.strictObject({ event_id: Uuid, reason: Reason }),
  }),
  WIKI_HUMAN_EDIT: defineAction({
    defaultRoles: WIKI_DEFAULT_ROLES,
    ceiling: WIKI_WRITER_CEILING,
    payload: WikiHumanEditPayload,
  }),
  WIKI_UNQUARANTINE: defineAction({
    defaultRoles: WIKI_DEFAULT_ROLES,
    ceiling: WIKI_WRITER_CEILING,
    payload: WikiUnquarantinePayload,
  }),
  WIKI_SCHEMA_DECISION: defineAction({
    defaultRoles: WIKI_DEFAULT_ROLES,
    ceiling: WIKI_WRITER_CEILING,
    payload: WikiSchemaDecisionPayload,
  }),
  WIKI_DISPLAY_NAMES_EDIT: defineAction({
    defaultRoles: WIKI_DEFAULT_ROLES,
    ceiling: WIKI_WRITER_CEILING,
    payload: WikiDisplayNamesPayload,
  }),
  WIKI_MANUAL_QUARANTINE: defineAction({
    defaultRoles: WIKI_DEFAULT_ROLES,
    ceiling: WIKI_WRITER_CEILING,
    payload: WikiManualQuarantinePayload,
  }),
  /** L9: the allow-list is the crawler's SSRF reach and the counselor's phishing boundary: SUPER_ADMIN only, and the table can never widen it. */
  WIKI_ALLOWLIST_UPSERT: defineAction({
    defaultRoles: ['SUPER_ADMIN'],
    ceiling: ['SUPER_ADMIN'],
    payload: WikiAllowlistUpsertPayload,
  }),
  WIKI_CRAWL_TARGET_UPSERT: defineAction({
    defaultRoles: WIKI_DEFAULT_ROLES,
    ceiling: WIKI_WRITER_CEILING,
    payload: WikiCrawlTargetUpsertPayload,
  }),
  WIKI_CRAWL_TRIGGER: defineAction({
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: WIKI_WRITER_CEILING,
    payload: WikiCrawlTriggerPayload,
  }),
  WIKI_SEASONAL_BUILD: defineAction({
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: WIKI_WRITER_CEILING,
    payload: WikiSeasonalBuildPayload,
  }),
  ROLE_PERMISSION_SET: defineAction({
    defaultRoles: ['SUPER_ADMIN'],
    ceiling: ['SUPER_ADMIN'],
    payload: RolePermissionSetPayload,
  }),
  ROLE_PERMISSIONS_RESET: defineAction({
    defaultRoles: ['SUPER_ADMIN'],
    ceiling: ['SUPER_ADMIN'],
    payload: RolePermissionsResetPayload,
  }),
  /** Every flag but the ones in `FLAG_ACTION_BY_KEY`; the payload refuses those, so one action governs one flag. */
  FLAG_SET: defineAction({ defaultRoles: ['SUPER_ADMIN'], ceiling: EVERY_ROLE, payload: FlagSetPayload }),
  CRAWLER_PAUSE_SET: defineAction({
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: EVERY_ROLE,
    payload: CrawlerPauseSetPayload,
  }),
  BREAKER_CLEAR: defineAction({
    defaultRoles: ['SUPER_ADMIN'],
    ceiling: EVERY_ROLE,
    payload: BreakerClearPayload,
  }),
  BREAK_GLASS_APPLICANT_PII: defineAction({
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: SUPERVISOR_ROLES,
    payload: BreakGlassApplicantPiiPayload,
  }),
  BREAK_GLASS_DOCUMENT: defineAction({
    defaultRoles: SUPERVISOR_ROLES,
    ceiling: SUPERVISOR_ROLES,
    payload: BreakGlassDocumentPayload,
  }),
} as const;

export type StepUpActionName = keyof typeof STEP_UP_ACTIONS;

/** C-7: the payload an admin signs for action `A`, typed from the catalogue (the object a WYSIWYS modal renders, hashes and sends). A client renderer map is `{ [A in StepUpActionName]: (p: StepUpPayloadOf<A>) => ... }`. */
export type StepUpPayloadOf<A extends StepUpActionName> = z.output<(typeof STEP_UP_ACTIONS)[A]['payload']>;

export const isStepUpAction = (name: string): name is StepUpActionName =>
  Object.hasOwn(STEP_UP_ACTIONS, name);
