import {
  FLAG_ACTION_BY_KEY,
  isStepUpAction,
  type AdminRole,
  type StepUpActionName,
} from '@prometheus/contracts';
import { capabilityByKey } from './capabilities.js';
import {
  LG_OVERVIEW_DISCLOSURE,
  OBS_CORE_DISCLOSURE,
  OBS_FINANCE_DISCLOSURE,
  type Disclosure,
} from './disclosure.js';

export type { Disclosure } from './disclosure.js';

/**
 * THE canonical permission table of the admin plane (ENG-T6 section 6 item 1, G8; architect M-C1 C1 section 2.3, table v2.4): one row per route. It
 * drives (1) the route registration and the role middleware of the ops-api, (2) the step-up requirement, (3) the audit requirement, and (4) the
 * exhaustive Route x 5-Role integration test, which is GENERATED from this array. A route that is not in it cannot be registered; a row without a
 * handler of its own kind fails the boot. M-C2b appends the M1-M8 routes here and nowhere else.
 *
 *   access  PUBLIC     the pre-session WebAuthn ceremony (anonymous by necessity; the assertion is the credential)
 *           SESSION    an `aud = 'ops'` WebAuthn session whose admin is ACTIVE and whose role currently holds the row's CAPABILITY (below)
 *           DENY_ALL   401 for an anonymous caller, then 403 `denyCode` for EVERY role (a route that exists to say no, e.g. a raw export)
 *   kind    CEREMONY   the WebAuthn / session ceremony itself (allow-listed ids); READ a query; MUTATION an audited change
 *   capability  WHO may call a route is not written here: a row names a capability of `ops.role_permission` (the founder adjusts its role set inside the
 *           ceiling of the capability catalogue, `capabilities.ts`) and the gate asks the LIVE set of the caller's role. A step-up row's capability IS its
 *           action; a READ names a route capability; the three ceremony rows (`ANY_SESSION_IDS`) are open to every session.
 *   stepUp  the mutation additionally carries a WebAuthn assertion (<= 120 s, single use) over `sha256(canonical_json(payload))`; every `targets`
 *           entry binds a payload field to a path parameter, so a signature for one target never moves another.
 *   readAudit / disclosure / grant / rowPolicy  the read-side rules of M-C2b (audited drill-downs, k >= 5 views, break-glass grants, Art. 9 rows);
 *           the table states them and `tableViolations` checks their shape; a row that uses `grant` or `rowPolicy` is refused at registration until
 *           the break-glass pipeline lands.
 */
export type AdminHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type RouteKind = 'CEREMONY' | 'READ' | 'MUTATION';

export type GrantKind = 'APPLICANT_PII' | 'DOCUMENT';
export interface GrantRequirement {
  readonly kind: GrantKind;
  readonly mode: 'UNMASKS' | 'REQUIRED';
}
/** The path parameter that names the target of each grant kind. */
export const GRANT_PARAM: Readonly<Record<GrantKind, string>> = {
  APPLICANT_PII: 'applicantId',
  DOCUMENT: 'docId',
};
/** `ART9_MEDICAL_SUPER_OPS`: a GDPR Art. 9 (health) document is read and decided by SUPER_ADMIN and OPS_MANAGER only (lock L3). */
export type RowPolicyId = 'ART9_MEDICAL_SUPER_OPS';

export interface StepUpTarget {
  /** The payload field... */
  readonly field: string;
  /** ...that must equal this path parameter. */
  readonly param: string;
}

export interface StepUpBinding {
  /** The action of a route with one action; the DEFAULT action of a route that has `byParam`. */
  readonly action: StepUpActionName;
  /**
   * A path parameter that selects the action: `PATCH /flags/:flagKey` is `CRAWLER_PAUSE_SET` for `crawler.paused` and `FLAG_SET` for any other key, so one
   * signature can never move a flag another action governs. The map is a table (`FLAG_ACTION_BY_KEY`), the lookup never reaches the prototype.
   */
  readonly byParam?: { readonly param: string; readonly map: Readonly<Record<string, StepUpActionName>> };
  readonly targets: readonly StepUpTarget[];
}

export interface AdminRouteDef {
  readonly id: string;
  readonly method: AdminHttpMethod;
  readonly path: string;
  readonly access: 'PUBLIC' | 'SESSION' | 'DENY_ALL';
  /** Required iff `access = 'DENY_ALL'`. */
  readonly denyCode?: 'RAW_EXPORT_FORBIDDEN';
  /** The route capability of a SESSION row that is neither a step-up row nor one of `ANY_SESSION_IDS`. */
  readonly capability?: string;
  readonly kind: RouteKind;
  readonly stepUp?: StepUpBinding;
  /**
   * A READ whose selector is PERSONAL (a name, an e-mail) travels in a POST BODY, never in a URL: request URIs reach access logs and proxies (R7 H-2). Only a READ may say so, and only on a POST;
   * the route is read-only, audited like any read and `no-store`.
   */
  readonly readBody?: true;
  /** Required on a READ. */
  readonly readAudit?: 'NEVER' | 'FULL_ONLY' | 'ALWAYS';
  /** Keys set-equal to the capability's ceiling when present (the disclosure of a role is fixed in code: the founder decides who may call, the code what each role sees). */
  readonly disclosure?: Readonly<Partial<Record<AdminRole, Disclosure>>>;
  /**
   * A READ that consults the live `ops.break_glass_grant` of (me, the path's target): `REQUIRED` refuses without one (403 BREAK_GLASS_REQUIRED), `UNMASKS` serves the read
   * masked and lifts the mask for the holder of a grant. The target is the path parameter of the kind: `applicantId` for APPLICANT_PII, `docId` for DOCUMENT.
   */
  readonly grant?: GrantRequirement;
  /** A domain predicate id on the path's `docId`, evaluated in the transaction (a deny is 403, a missing document 404). */
  readonly rowPolicy?: RowPolicyId;
}

/** The session rows that name no capability: every ACTIVE session may call them (the ceremony itself and `/me`). */
export const ANY_SESSION_IDS: readonly string[] = ['AUTH_LOGOUT', 'ME', 'STEP_UP_OPTIONS'];

/** The ceremony rows: the only ones that may be `kind: 'CEREMONY'`. */
export const CEREMONY_IDS: readonly string[] = [
  'AUTH_LOGIN_OPTIONS',
  'AUTH_LOGIN_VERIFY',
  'AUTH_LOGOUT',
  'STEP_UP_OPTIONS',
];

export const ADMIN_ROUTES = [
  {
    id: 'AUTH_LOGIN_OPTIONS',
    method: 'POST',
    path: '/api/v1/admin/auth/login/options',
    access: 'PUBLIC',
    kind: 'CEREMONY',
  },
  {
    id: 'AUTH_LOGIN_VERIFY',
    method: 'POST',
    path: '/api/v1/admin/auth/login/verify',
    access: 'PUBLIC',
    kind: 'CEREMONY',
  },
  {
    // a logout keeps its own audit row (the handler writes it in the same transaction as the revocation)
    id: 'AUTH_LOGOUT',
    method: 'POST',
    path: '/api/v1/admin/auth/logout',
    access: 'SESSION',
    kind: 'CEREMONY',
  },
  {
    id: 'ME',
    method: 'GET',
    path: '/api/v1/admin/me',
    access: 'SESSION',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'STEP_UP_OPTIONS',
    method: 'POST',
    path: '/api/v1/admin/step-up/options',
    access: 'SESSION',
    kind: 'CEREMONY',
  },
  {
    // ENG-T6 section 6 M3 (architect M-C1 C1 A-5)
    id: 'APPLICANT_HUMAN_TAKEOVER',
    method: 'POST',
    path: '/api/v1/admin/applicants/:applicantId/human-takeover',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'HUMAN_TAKEOVER', targets: [{ field: 'applicant_id', param: 'applicantId' }] },
  },
  {
    // the approval queue: ids, category, amounts and ages only (no PII), so it is not an audited read
    id: 'REFUND_REQUESTS_LIST',
    method: 'GET',
    path: '/api/v1/admin/refund-requests',
    access: 'SESSION',
    capability: 'REFUND_LEDGER_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'REFUND_REQUEST_APPROVE',
    method: 'POST',
    path: '/api/v1/admin/refund-requests/:requestId/approve',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'REFUND_APPROVE', targets: [{ field: 'request_id', param: 'requestId' }] },
  },
  {
    // a raw export of student data is refused for every role (security/01); the row exists so that the refusal is a tested, audited-by-metric fact
    // ENG-T6 section 6 M7/M8 and G7: the path is the observatory's
    id: 'EXPORT_RAW',
    method: 'GET',
    path: '/api/v1/admin/observatory/export-raw',
    access: 'DENY_ALL',
    denyCode: 'RAW_EXPORT_FORBIDDEN',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  // ---- RBAC (architect RBAC-CONFIGURABLE section 5): the founder reads and edits the permission table inside the locks ---------------------------------
  {
    id: 'ROLE_PERMISSIONS_GET',
    method: 'GET',
    path: '/api/v1/admin/role-permissions',
    access: 'SESSION',
    capability: 'ROLE_PERMISSIONS_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'ROLE_PERMISSION_PUT',
    method: 'PUT',
    path: '/api/v1/admin/role-permissions/:capability',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'ROLE_PERMISSION_SET', targets: [{ field: 'capability', param: 'capability' }] },
  },
  {
    id: 'ROLE_PERMISSIONS_RESET',
    method: 'POST',
    path: '/api/v1/admin/role-permissions/reset',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'ROLE_PERMISSIONS_RESET', targets: [] },
  },
  {
    // exactly one action per flag: `crawler.paused` is CRAWLER_PAUSE_SET (S/O by default), every other flag FLAG_SET (S only)
    id: 'FLAG_SET',
    method: 'PATCH',
    path: '/api/v1/admin/flags/:flagKey',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: {
      action: 'FLAG_SET',
      byParam: { param: 'flagKey', map: FLAG_ACTION_BY_KEY },
      targets: [{ field: 'flag_key', param: 'flagKey' }],
    },
  },
  {
    // the breaker is named by the path AND by the signed payload (`breaker_id`): one signature clears one breaker
    id: 'BREAKER_CLEAR',
    method: 'POST',
    path: '/api/v1/admin/breakers/:breakerId/clear',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'BREAKER_CLEAR', targets: [{ field: 'breaker_id', param: 'breakerId' }] },
  },
  // ---- M2/M6 economics reads (ENG-T6 section 6; architect M-C3 scope P2 item 4): no PII in any of them, so none is an audited read ----------------------
  {
    id: 'BREAKERS_LIST',
    method: 'GET',
    path: '/api/v1/admin/breakers',
    access: 'SESSION',
    capability: 'TELEMETRY_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'TELEMETRY_AI',
    method: 'GET',
    path: '/api/v1/admin/telemetry/ai',
    access: 'SESSION',
    capability: 'TELEMETRY_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'PAYOUTS_LIST',
    method: 'GET',
    path: '/api/v1/admin/payouts',
    access: 'SESSION',
    capability: 'REFUND_LEDGER_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'AUDIT_LOG_LIST',
    method: 'GET',
    path: '/api/v1/admin/audit-log',
    access: 'SESSION',
    capability: 'AUDIT_LOG_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  // ---- M1 Command Center (ENG-T6 section 6 M1; architect RBAC-MATRIX INBOX_FAMILY_BY_ROLE): the inbox shows each role its own families (`app/inbox-scope.ts`) ----------
  {
    // counts and ages only (no ticket text), filtered by the caller's families: not an audited read
    id: 'OVERVIEW',
    method: 'GET',
    path: '/api/v1/admin/overview',
    access: 'SESSION',
    capability: 'INBOX_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    // a ticket's summary is PII-free by type (`IncidentSinkPort`); an applicant id is a UUID. The Wiki editor sees the Wiki family with the applicant projected away.
    id: 'DISCREPANCIES_LIST',
    method: 'GET',
    path: '/api/v1/admin/discrepancies',
    access: 'SESSION',
    capability: 'INBOX_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'DISCREPANCY_CLAIM',
    method: 'POST',
    path: '/api/v1/admin/discrepancies/:ticketId/claim',
    access: 'SESSION',
    capability: 'INBOX_WORK',
    kind: 'MUTATION',
  },
  {
    id: 'DISCREPANCY_RESOLVE',
    method: 'POST',
    path: '/api/v1/admin/discrepancies/:ticketId/resolve',
    access: 'SESSION',
    capability: 'INBOX_WORK',
    kind: 'MUTATION',
  },
  {
    id: 'DISCREPANCY_DISMISS',
    method: 'POST',
    path: '/api/v1/admin/discrepancies/:ticketId/dismiss',
    access: 'SESSION',
    capability: 'INBOX_WORK',
    kind: 'MUTATION',
  },
  // ---- M2/M6 economics mutations (ENG-T6 section 6; architect RBAC-MATRIX 2c): every one is a step-up bound to its target ---------------------------------------
  {
    // a staff-created refund; self-approved inside the same transaction when the creator's authority covers the amount (`selfApproval`), else queued
    id: 'ORDER_REFUND',
    method: 'POST',
    path: '/api/v1/admin/orders/:orderId/refund',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'MANUAL_REFUND_REQUEST', targets: [{ field: 'order_id', param: 'orderId' }] },
  },
  {
    id: 'SIBLING_HOLD_RESOLVE',
    method: 'POST',
    path: '/api/v1/admin/orders/:orderId/resolve-sibling-hold',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'SIBLING_CARD_OVERRIDE', targets: [{ field: 'order_id', param: 'orderId' }] },
  },
  {
    id: 'ORDER_PII_REDACT',
    method: 'POST',
    path: '/api/v1/admin/orders/:orderId/pii-redact',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'ORDER_PII_REDACT', targets: [{ field: 'order_id', param: 'orderId' }] },
  },
  {
    id: 'PROMO_MINT',
    method: 'POST',
    path: '/api/v1/admin/promos',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'PROMO_MINT', targets: [] },
  },
  {
    id: 'OPS_MAIL_RESEND',
    method: 'POST',
    path: '/api/v1/admin/settlement-obligations/:obligationId/mail-resend',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: {
      action: 'OPS_MAIL_RESEND',
      targets: [{ field: 'source_obligation_id', param: 'obligationId' }],
    },
  },
  {
    id: 'SETTLEMENT_RESOLVE',
    method: 'POST',
    path: '/api/v1/admin/settlement-obligations/:obligationId/resolve',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'SETTLEMENT_RESOLVE', targets: [{ field: 'obligation_id', param: 'obligationId' }] },
  },
  {
    id: 'SETTLEMENT_RETRY_NOW',
    method: 'POST',
    path: '/api/v1/admin/settlement-obligations/:obligationId/retry-now',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'SETTLEMENT_RESOLVE', targets: [{ field: 'obligation_id', param: 'obligationId' }] },
  },
  // ---- M4/M5 reads (ENG-T6 section 6): the Wiki Studio lists and the portal health board; no student data in any of them ------------------------------------
  {
    id: 'WIKI_QUARANTINES_LIST',
    method: 'GET',
    path: '/api/v1/admin/wiki/quarantines',
    access: 'SESSION',
    capability: 'WIKI_STUDIO_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'WIKI_SCHEMA_PROPOSALS_LIST',
    method: 'GET',
    path: '/api/v1/admin/wiki/schema-proposals',
    access: 'SESSION',
    capability: 'WIKI_STUDIO_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'PORTALS_HEALTH',
    method: 'GET',
    path: '/api/v1/admin/portals/health',
    access: 'SESSION',
    capability: 'PORTALS_HEALTH_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  // ---- M3 Student 360 and manual resolution (ENG-T6 section 6 M3; architect RBAC-MATRIX 2b/2c): masked by default, break-glass 300 s, Art. 9 locked to S and O --------
  {
    // ENG-T7 M-0.2b: the student directory (masked identities; the audit row names the query KIND and the row count, never the query text)
    id: 'APPLICANTS_LIST',
    method: 'GET',
    path: '/api/v1/admin/applicants',
    access: 'SESSION',
    capability: 'APPLICANT_360_READ',
    kind: 'READ',
    readAudit: 'ALWAYS',
  },
  {
    // R7 H-2: the search by NAME PREFIX or E-MAIL is a POST body (a URL is logged); the GET list above takes no search term
    id: 'APPLICANTS_SEARCH',
    method: 'POST',
    path: '/api/v1/admin/applicants/search',
    access: 'SESSION',
    capability: 'APPLICANT_360_READ',
    kind: 'READ',
    readBody: true,
    readAudit: 'ALWAYS',
  },
  {
    id: 'PROMOS_LIST',
    method: 'GET',
    path: '/api/v1/admin/promos',
    access: 'SESSION',
    capability: 'REFUND_LEDGER_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'SETTLEMENT_OBLIGATIONS_LIST',
    method: 'GET',
    path: '/api/v1/admin/settlement-obligations',
    access: 'SESSION',
    capability: 'REFUND_LEDGER_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    // ENG-T7 M-R C-12: the order read/search the back-office shows BEFORE an order action (refund, sibling hold, PII redact); the audit row names the query KIND and the row count, never the order or the person
    id: 'ORDERS_LIST',
    method: 'GET',
    path: '/api/v1/admin/orders',
    access: 'SESSION',
    capability: 'REFUND_LEDGER_READ',
    kind: 'READ',
    readAudit: 'ALWAYS',
  },
  {
    id: 'FLAGS_LIST',
    method: 'GET',
    path: '/api/v1/admin/flags',
    access: 'SESSION',
    capability: 'TELEMETRY_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'WIKI_NODES_LIST',
    method: 'GET',
    path: '/api/v1/admin/wiki/nodes',
    access: 'SESSION',
    capability: 'WIKI_STUDIO_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'WIKI_NODE_GET',
    method: 'GET',
    path: '/api/v1/admin/wiki/nodes/:layer/:nodeKey',
    access: 'SESSION',
    capability: 'WIKI_STUDIO_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'APPLICANT_360',
    method: 'GET',
    path: '/api/v1/admin/applicants/:applicantId/360',
    access: 'SESSION',
    capability: 'APPLICANT_360_READ',
    kind: 'READ',
    readAudit: 'ALWAYS',
    grant: { kind: 'APPLICANT_PII', mode: 'UNMASKS' },
  },
  {
    // ENG-T8 H-11: one student's orders for support, who may read none of the global order routes (`REFUND_LEDGER_READ`)
    id: 'APPLICANT_ORDERS',
    method: 'GET',
    path: '/api/v1/admin/applicants/:applicantId/orders',
    access: 'SESSION',
    capability: 'APPLICANT_360_READ',
    kind: 'READ',
    readAudit: 'ALWAYS',
  },
  {
    id: 'APPLICANT_PII_REVEAL',
    method: 'POST',
    path: '/api/v1/admin/applicants/:applicantId/pii-reveal',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: {
      action: 'BREAK_GLASS_APPLICANT_PII',
      targets: [{ field: 'applicant_id', param: 'applicantId' }],
    },
  },
  {
    id: 'DOCUMENT_BREAK_GLASS_OPEN',
    method: 'POST',
    path: '/api/v1/admin/documents/:docId/break-glass',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'BREAK_GLASS_DOCUMENT', targets: [{ field: 'document_id', param: 'docId' }] },
    rowPolicy: 'ART9_MEDICAL_SUPER_OPS',
  },
  {
    id: 'DOCUMENT_BREAK_GLASS_GET',
    method: 'GET',
    path: '/api/v1/admin/documents/:docId/break-glass',
    access: 'SESSION',
    capability: 'DOCUMENT_BREAK_GLASS_READ',
    kind: 'READ',
    readAudit: 'ALWAYS',
    grant: { kind: 'DOCUMENT', mode: 'REQUIRED' },
    rowPolicy: 'ART9_MEDICAL_SUPER_OPS',
  },
  {
    id: 'DOCUMENT_OVERRIDE',
    method: 'POST',
    path: '/api/v1/admin/documents/:docId/override',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'DOC_OVERRIDE', targets: [{ field: 'document_id', param: 'docId' }] },
    rowPolicy: 'ART9_MEDICAL_SUPER_OPS',
  },
  {
    id: 'APPLICANT_PROFILE_CORRECTION',
    method: 'POST',
    path: '/api/v1/admin/applicants/:applicantId/profile-correction',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'PROFILE_CORRECTION', targets: [{ field: 'applicant_id', param: 'applicantId' }] },
  },
  {
    // a staff reply: only while the human takeover is active (the service answers 409 and the row's trigger refuses a write outside one)
    id: 'APPLICANT_MESSAGE',
    method: 'POST',
    path: '/api/v1/admin/applicants/:applicantId/messages',
    access: 'SESSION',
    capability: 'APPLICANT_MESSAGE_SEND',
    kind: 'MUTATION',
  },
  {
    id: 'APPLICATION_RESOLVE_OPS_REVIEW',
    method: 'POST',
    path: '/api/v1/admin/applications/:applicationId/resolve-ops-review',
    access: 'SESSION',
    capability: 'APPLICATION_OPS_WORK',
    kind: 'MUTATION',
  },
  {
    id: 'APPLICATION_UNLOCK_DISPUTE_SWAP',
    method: 'POST',
    path: '/api/v1/admin/applications/:applicationId/unlock-dispute-swap',
    access: 'SESSION',
    capability: 'APPLICATION_OPS_WORK',
    kind: 'MUTATION',
  },
  {
    id: 'APPLICATION_MARK_SUBMITTED',
    method: 'POST',
    path: '/api/v1/admin/applications/:applicationId/mark-submitted',
    access: 'SESSION',
    capability: 'APPLICATION_OPS_WORK',
    kind: 'MUTATION',
  },
  {
    id: 'CHECKLIST_ITEM_WAIVE',
    method: 'POST',
    path: '/api/v1/admin/applications/:applicationId/checklist/:itemId/waive',
    access: 'SESSION',
    capability: 'APPLICATION_OPS_WORK',
    kind: 'MUTATION',
  },
  // ---- M7 Looking Glass and M8 Attention Observatory (ENG-T6 section 6 M7/M8; architect RBAC-MATRIX 2, 2c): what a role SEES is fixed in code (`disclosure.ts`), who may call is the capability's ----
  {
    // aggregates of the feedback cells: S and O read the raw cells (audited), every other role reads the k >= 5 view
    id: 'LG_OVERVIEW',
    method: 'GET',
    path: '/api/v1/admin/looking-glass/overview',
    access: 'SESSION',
    capability: 'LG_AGGREGATE_READ',
    kind: 'READ',
    readAudit: 'FULL_ONLY',
    disclosure: LG_OVERVIEW_DISCLOSURE,
  },
  {
    // the raw event stream names an applicant and shows a comment: no k5 view exists for it (lock L8: S and O only)
    id: 'LG_STREAM',
    method: 'GET',
    path: '/api/v1/admin/looking-glass/stream',
    access: 'SESSION',
    capability: 'LG_FULL_READ',
    kind: 'READ',
    readAudit: 'ALWAYS',
  },
  {
    id: 'LG_REPLAY',
    method: 'GET',
    path: '/api/v1/admin/looking-glass/events/:eventId/replay',
    access: 'SESSION',
    capability: 'LG_FULL_READ',
    kind: 'READ',
    readAudit: 'ALWAYS',
  },
  {
    id: 'LG_ESCALATE',
    method: 'POST',
    path: '/api/v1/admin/looking-glass/events/:eventId/escalate',
    access: 'SESSION',
    capability: 'LG_LOOP_WORK',
    kind: 'MUTATION',
  },
  {
    id: 'LG_RESOLVE_LOOP',
    method: 'POST',
    path: '/api/v1/admin/looking-glass/events/:eventId/resolve-loop',
    access: 'SESSION',
    capability: 'LG_LOOP_WORK',
    kind: 'MUTATION',
  },
  {
    // TQ6: the comment becomes the constant `[REMOVED]`; a second redaction is a no-op that is audited as its own action (review M-7)
    id: 'FEEDBACK_COMMENT_REDACT',
    method: 'POST',
    path: '/api/v1/admin/looking-glass/events/:eventId/redact-comment',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'FEEDBACK_COMMENT_REDACT', targets: [{ field: 'event_id', param: 'eventId' }] },
  },
  {
    id: 'OBS_OVERVIEW',
    method: 'GET',
    path: '/api/v1/admin/observatory/overview',
    access: 'SESSION',
    capability: 'OBS_CORE_READ',
    kind: 'READ',
    readAudit: 'FULL_ONLY',
    disclosure: OBS_CORE_DISCLOSURE,
  },
  {
    id: 'OBS_WATERFALL',
    method: 'GET',
    path: '/api/v1/admin/observatory/waterfall',
    access: 'SESSION',
    capability: 'OBS_CORE_READ',
    kind: 'READ',
    readAudit: 'FULL_ONLY',
    disclosure: OBS_CORE_DISCLOSURE,
  },
  {
    id: 'OBS_DUAL_BUYER',
    method: 'GET',
    path: '/api/v1/admin/observatory/dual-buyer',
    access: 'SESSION',
    capability: 'OBS_FINANCE_READ',
    kind: 'READ',
    readAudit: 'FULL_ONLY',
    disclosure: OBS_FINANCE_DISCLOSURE,
  },
  {
    id: 'OBS_KILLERS',
    method: 'GET',
    path: '/api/v1/admin/observatory/killers',
    access: 'SESSION',
    capability: 'OBS_CORE_READ',
    kind: 'READ',
    readAudit: 'FULL_ONLY',
    disclosure: OBS_CORE_DISCLOSURE,
  },
  // ---- T7 M-0.2: the safe-slot experiments (M8 zone 5), the CB-03 channel spend (M6) and the re-resolve of a stuck application (M3) ------------------------
  {
    id: 'OBS_EXPERIMENTS_LIST',
    method: 'GET',
    path: '/api/v1/admin/observatory/experiments',
    access: 'SESSION',
    capability: 'OBS_CORE_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'OBS_EXPERIMENT_CREATE',
    method: 'POST',
    path: '/api/v1/admin/observatory/experiments',
    access: 'SESSION',
    capability: 'EXPERIMENT_WORK',
    kind: 'MUTATION',
  },
  {
    id: 'OBS_EXPERIMENT_PATCH',
    method: 'PATCH',
    path: '/api/v1/admin/observatory/experiments/:experimentId',
    access: 'SESSION',
    capability: 'EXPERIMENT_WORK',
    kind: 'MUTATION',
  },
  {
    id: 'CHANNEL_SPEND_LIST',
    method: 'GET',
    path: '/api/v1/admin/economics/channel-spend',
    access: 'SESSION',
    capability: 'REFUND_LEDGER_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'CHANNEL_SPEND_SET',
    method: 'POST',
    path: '/api/v1/admin/economics/channel-spend',
    access: 'SESSION',
    capability: 'CHANNEL_SPEND_WORK',
    kind: 'MUTATION',
  },
  // ---- M6 price lists (ENG-T7 M-P, ADR-S-T7-23) -----------------------------------------------------------------------------------------------------
  {
    id: 'PRICING_CATALOGS',
    method: 'GET',
    path: '/api/v1/admin/pricing/catalogs',
    access: 'SESSION',
    capability: 'PRICE_CATALOG_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'PRICING_HISTORY',
    method: 'GET',
    path: '/api/v1/admin/pricing/history',
    access: 'SESSION',
    capability: 'PRICE_CATALOG_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    // a GET with the candidate list in the query: nothing is stored, the form calls it as the admin types
    id: 'PRICING_VALIDATE',
    method: 'GET',
    path: '/api/v1/admin/pricing/validate',
    access: 'SESSION',
    capability: 'PRICE_CATALOG_WORK',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'PRICE_SET_PROPOSE',
    method: 'POST',
    path: '/api/v1/admin/pricing/proposals',
    access: 'SESSION',
    capability: 'PRICE_CATALOG_WORK',
    kind: 'MUTATION',
  },
  {
    id: 'PRICE_SET_WITHDRAW',
    method: 'POST',
    path: '/api/v1/admin/pricing/proposals/:id/withdraw',
    access: 'SESSION',
    capability: 'PRICE_CATALOG_WORK',
    kind: 'MUTATION',
  },
  {
    // not a step-up (a rejection moves no price); the database lets only a holder of PRICE_SET_APPROVE reject
    id: 'PRICE_SET_REJECT',
    method: 'POST',
    path: '/api/v1/admin/pricing/proposals/:id/reject',
    access: 'SESSION',
    capability: 'PRICE_CATALOG_WORK',
    kind: 'MUTATION',
  },
  {
    id: 'PRICE_SET_APPROVE',
    method: 'POST',
    path: '/api/v1/admin/pricing/proposals/:id/approve',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'PRICE_SET_APPROVE', targets: [{ field: 'id', param: 'id' }] },
  },
  {
    id: 'PRICE_SET_CANCEL',
    method: 'POST',
    path: '/api/v1/admin/pricing/sets/:id/cancel',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'PRICE_SET_CANCEL', targets: [{ field: 'id', param: 'id' }] },
  },
  // ---- price campaigns (ENG-T8 ADR-S-T8-10) ---------------------------------------------------------------------------------------------------------
  {
    id: 'CAMPAIGNS_LIST',
    method: 'GET',
    path: '/api/v1/admin/pricing/campaigns',
    access: 'SESSION',
    capability: 'CAMPAIGN_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  // a POST READ: nothing is stored, the form calls it as the admin types
  {
    id: 'CAMPAIGN_VALIDATE',
    method: 'POST',
    path: '/api/v1/admin/pricing/campaigns/validate',
    access: 'SESSION',
    capability: 'CAMPAIGN_PROPOSE',
    kind: 'READ',
    readAudit: 'NEVER',
    readBody: true,
  },
  {
    id: 'CAMPAIGN_PROPOSE',
    method: 'POST',
    path: '/api/v1/admin/pricing/campaigns/proposals',
    access: 'SESSION',
    capability: 'CAMPAIGN_PROPOSE',
    kind: 'MUTATION',
  },
  {
    id: 'CAMPAIGN_WITHDRAW',
    method: 'POST',
    path: '/api/v1/admin/pricing/campaigns/:id/withdraw',
    access: 'SESSION',
    capability: 'CAMPAIGN_WITHDRAW',
    kind: 'MUTATION',
  },
  {
    id: 'CAMPAIGN_REJECT',
    method: 'POST',
    path: '/api/v1/admin/pricing/campaigns/:id/reject',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'CAMPAIGN_REJECT', targets: [{ field: 'id', param: 'id' }] },
  },
  {
    id: 'CAMPAIGN_APPROVE',
    method: 'POST',
    path: '/api/v1/admin/pricing/campaigns/:id/approve',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'CAMPAIGN_APPROVE', targets: [{ field: 'id', param: 'id' }] },
  },
  {
    id: 'CAMPAIGN_CANCEL',
    method: 'POST',
    path: '/api/v1/admin/pricing/campaigns/:id/cancel',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'CAMPAIGN_CANCEL', targets: [{ field: 'id', param: 'id' }] },
  },
  {
    id: 'CAMPAIGN_END',
    method: 'POST',
    path: '/api/v1/admin/pricing/campaigns/:id/end',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'CAMPAIGN_END', targets: [{ field: 'id', param: 'id' }] },
  },
  {
    id: 'APPLICATION_RE_RESOLVE',
    method: 'POST',
    path: '/api/v1/admin/applications/:applicationId/re-resolve',
    access: 'SESSION',
    capability: 'APPLICATION_OPS_WORK',
    kind: 'MUTATION',
  },
  // ---- Wiki Studio (ENG-T6 section 6 M4, C1 5.2): a request to the curator, which re-verifies the signed payload itself ---------------------------------
  {
    id: 'WIKI_NODE_EDIT',
    method: 'POST',
    path: '/api/v1/admin/wiki/nodes/:layer/:nodeKey/edits',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: {
      action: 'WIKI_HUMAN_EDIT',
      targets: [
        { field: 'layer', param: 'layer' },
        { field: 'node_key', param: 'nodeKey' },
      ],
    },
  },
  {
    id: 'WIKI_QUARANTINE_RELEASE',
    method: 'POST',
    path: '/api/v1/admin/wiki/quarantines/:layer/:nodeKey/release',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: {
      action: 'WIKI_UNQUARANTINE',
      targets: [
        { field: 'layer', param: 'layer' },
        { field: 'node_key', param: 'nodeKey' },
      ],
    },
  },
  {
    id: 'WIKI_QUARANTINE_SET',
    method: 'POST',
    path: '/api/v1/admin/wiki/quarantines/:layer/:nodeKey',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: {
      action: 'WIKI_MANUAL_QUARANTINE',
      targets: [
        { field: 'layer', param: 'layer' },
        { field: 'node_key', param: 'nodeKey' },
      ],
    },
  },
  {
    id: 'WIKI_SCHEMA_DECISION',
    method: 'POST',
    path: '/api/v1/admin/wiki/schema-proposals/:candidateId/decision',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'WIKI_SCHEMA_DECISION', targets: [{ field: 'candidate_id', param: 'candidateId' }] },
  },
  {
    id: 'UNIVERSITY_DISPLAY_NAMES_EDIT',
    method: 'PATCH',
    path: '/api/v1/admin/universities/:universityId/display-names',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'WIKI_DISPLAY_NAMES_EDIT', targets: [{ field: 'node_key', param: 'universityId' }] },
  },
  {
    id: 'WIKI_REQUEST_STATUS',
    method: 'GET',
    path: '/api/v1/admin/wiki/requests/:requestId',
    access: 'SESSION',
    capability: 'WIKI_STUDIO_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  // ---- Crawler, seed and allow-list controls (COMM-ARCH-T6-OPTION-B section 3.1) -----------------------------------------------------------------------
  {
    id: 'WIKI_ALLOWLIST_LIST',
    method: 'GET',
    path: '/api/v1/admin/wiki/allowlist',
    access: 'SESSION',
    capability: 'WIKI_CRAWLER_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'WIKI_ALLOWLIST_UPSERT',
    method: 'POST',
    path: '/api/v1/admin/wiki/allowlist',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'WIKI_ALLOWLIST_UPSERT', targets: [] },
  },
  {
    id: 'WIKI_CRAWL_TARGETS_LIST',
    method: 'GET',
    path: '/api/v1/admin/wiki/crawl-targets',
    access: 'SESSION',
    capability: 'WIKI_CRAWLER_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'WIKI_CRAWL_TARGET_UPSERT',
    method: 'POST',
    path: '/api/v1/admin/wiki/crawl-targets',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'WIKI_CRAWL_TARGET_UPSERT', targets: [] },
  },
  {
    id: 'WIKI_CRAWL_RUNS_LIST',
    method: 'GET',
    path: '/api/v1/admin/wiki/crawl-runs',
    access: 'SESSION',
    capability: 'WIKI_CRAWLER_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'WIKI_CRAWL_TRIGGER',
    method: 'POST',
    path: '/api/v1/admin/wiki/crawl-runs',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'WIKI_CRAWL_TRIGGER', targets: [] },
  },
  {
    id: 'WIKI_SEASONAL_BUILD',
    method: 'POST',
    path: '/api/v1/admin/wiki/seasonal-build',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'WIKI_SEASONAL_BUILD', targets: [] },
  },
] as const satisfies readonly AdminRouteDef[];

export type AdminRouteId = (typeof ADMIN_ROUTES)[number]['id'];

export const routeKeyOf = (def: Pick<AdminRouteDef, 'method' | 'path'>): string =>
  `${def.method} ${def.path}`;

type PathParams = Readonly<Record<string, string>>;

/** The action a step-up request of this row is for: `byParam` maps the path parameter to its dedicated action, any other value (and a row without `byParam`) is the default. */
export function resolveAction(binding: StepUpBinding, pathParams: PathParams = {}): StepUpActionName {
  if (binding.byParam === undefined) return binding.action;
  const value = pathParams[binding.byParam.param];
  return value !== undefined && Object.hasOwn(binding.byParam.map, value)
    ? (binding.byParam.map[value] ?? binding.action)
    : binding.action;
}

/** The capability a row is gated by: its (resolved) step-up action, else its route capability; `null` for the rows every session may call and the PUBLIC / DENY_ALL ones. */
export const capabilityOf = (
  def: Pick<AdminRouteDef, 'stepUp' | 'capability'>,
  pathParams: PathParams = {},
): string | null =>
  def.stepUp === undefined ? (def.capability ?? null) : resolveAction(def.stepUp, pathParams);

/** What the role gate needs of the caller: the capabilities its role holds RIGHT NOW (loaded with the session row on every request). */
export interface CapabilityHolder {
  readonly capabilities: ReadonlySet<string>;
}

export function mayCall(
  def: Pick<AdminRouteDef, 'access' | 'stepUp' | 'capability'>,
  principal: CapabilityHolder,
  pathParams: PathParams = {},
): boolean {
  if (def.access === 'DENY_ALL') return false;
  if (def.access === 'PUBLIC') return true;
  const capability = capabilityOf(def, pathParams);
  return capability === null || principal.capabilities.has(capability);
}

const pathParamsOf = (path: string): string[] =>
  [...path.matchAll(/:([A-Za-z][A-Za-z0-9]*)/g)].map((m) => m[1] ?? '');

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x) => b.includes(x));

/** Structural rules of the table; a violation is a programming error that fails the boot and the unit suite. */
export function tableViolations(table: readonly AdminRouteDef[]): string[] {
  const problems: string[] = [];
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  for (const def of table) {
    if (seenIds.has(def.id)) problems.push(`${def.id}: duplicate id`);
    seenIds.add(def.id);
    const key = routeKeyOf(def);
    if (seenKeys.has(key)) problems.push(`${key}: duplicate route`);
    seenKeys.add(key);
    if (!def.path.startsWith('/api/v1/admin/')) problems.push(`${key}: outside /api/v1/admin/`);
    const capability = capabilityOf(def);
    if (def.access === 'SESSION' && capability === null && !ANY_SESSION_IDS.includes(def.id))
      problems.push(`${key}: a session route names a capability or is one of the open ceremony rows`);
    if (def.access === 'SESSION' && capability !== null && ANY_SESSION_IDS.includes(def.id))
      problems.push(`${key}: ${def.id} is open to every session and names no capability`);
    if (def.access !== 'SESSION' && capability !== null)
      problems.push(`${key}: a ${def.access} route names a capability`);
    if (def.stepUp !== undefined && def.capability !== undefined)
      problems.push(`${key}: a step-up row's capability is its action`);
    if (def.capability !== undefined) {
      const known = capabilityByKey(def.capability);
      if (known === undefined) problems.push(`${key}: unknown capability ${def.capability}`);
      else if (known.kind !== 'ROUTE')
        problems.push(`${key}: ${def.capability} is a step-up action, not a route capability`);
    }
    if ((def.access === 'DENY_ALL') !== (def.denyCode !== undefined))
      problems.push(`${key}: denyCode is required exactly when access is DENY_ALL`);
    if (def.access !== 'SESSION' && (def.kind === 'MUTATION' || def.stepUp !== undefined))
      problems.push(`${key}: only a session route may be a mutation or a step-up`);
    if (def.kind === 'CEREMONY' && !CEREMONY_IDS.includes(def.id))
      problems.push(`${key}: ${def.id} is not an allow-listed ceremony`);
    if (CEREMONY_IDS.includes(def.id) && def.kind !== 'CEREMONY')
      problems.push(`${key}: ${def.id} is a ceremony row`);
    if (def.kind === 'MUTATION' && def.method === 'GET') problems.push(`${key}: a mutation is never a GET`);
    if (def.kind === 'READ' && def.method !== 'GET' && !(def.readBody === true && def.method === 'POST'))
      problems.push(`${key}: a read is a GET`);
    if (def.readBody === true && (def.kind !== 'READ' || def.method !== 'POST'))
      problems.push(`${key}: only a READ on a POST may carry its selector in a body`);
    if (def.stepUp !== undefined && def.kind !== 'MUTATION')
      problems.push(`${key}: a step-up route is a mutation`);
    if (def.kind === 'READ' && def.readAudit === undefined)
      problems.push(`${key}: a read states its readAudit`);
    if (def.kind !== 'READ' && def.readAudit !== undefined)
      problems.push(`${key}: only a read states readAudit`);
    if (def.disclosure !== undefined) {
      const ceiling = capability === null ? undefined : capabilityByKey(capability)?.ceiling;
      if (ceiling === undefined || !sameSet(Object.keys(def.disclosure), ceiling))
        problems.push(`${key}: disclosure keys must be exactly the ceiling of the capability`);
    }
    if (def.grant !== undefined && (def.kind !== 'READ' || def.readAudit !== 'ALWAYS'))
      problems.push(`${key}: a grant needs a READ with readAudit ALWAYS`);
    if (def.grant !== undefined && !pathParamsOf(def.path).includes(GRANT_PARAM[def.grant.kind]))
      problems.push(
        `${key}: a ${def.grant.kind} grant names the path parameter ${GRANT_PARAM[def.grant.kind]}`,
      );
    if (def.rowPolicy !== undefined && !pathParamsOf(def.path).includes('docId'))
      problems.push(`${key}: ${def.rowPolicy} is a predicate on the path's docId`);
    if (def.stepUp !== undefined) {
      const action = def.stepUp.action;
      if (!isStepUpAction(action)) problems.push(`${key}: unknown step-up action ${String(action)}`);
      else if (capabilityByKey(action)?.kind !== 'STEP_UP_ACTION')
        problems.push(`${key}: ${action} is not a step-up capability of the catalogue`);
      const params = pathParamsOf(def.path);
      const bound = def.stepUp.targets.map((t) => t.param);
      if (!sameSet(params, bound))
        problems.push(`${key}: step-up targets must bind exactly the path parameters`);
      const byParam = def.stepUp.byParam;
      if (byParam !== undefined) {
        if (!params.includes(byParam.param))
          problems.push(`${key}: byParam names ${byParam.param}, not a path parameter`);
        const mapped = Object.values(byParam.map);
        if (mapped.length === 0) problems.push(`${key}: byParam maps nothing`);
        if (new Set(mapped).size !== mapped.length) problems.push(`${key}: byParam values are not distinct`);
        for (const value of mapped) {
          if (value === action) problems.push(`${key}: byParam value ${value} is the default action`);
          if (capabilityByKey(value)?.kind !== 'STEP_UP_ACTION')
            problems.push(`${key}: byParam value ${value} is not a step-up capability of the catalogue`);
          for (const other of table)
            if (other !== def && actionsOf(other).includes(value))
              problems.push(
                `${key}: ${value} is also used by ${routeKeyOf(other)}: one action governs one route`,
              );
        }
      }
    }
  }
  return problems;
}

/** Every step-up action a row can run: its default and every `byParam` value. */
const actionsOf = (def: AdminRouteDef): readonly string[] =>
  def.stepUp === undefined ? [] : [def.stepUp.action, ...Object.values(def.stepUp.byParam?.map ?? {})];

/** The capabilities (step-up actions and route groups) that at least one row of the table names. */
export const namedCapabilities = (table: readonly AdminRouteDef[]): ReadonlySet<string> =>
  new Set(
    table.flatMap((def) => [...actionsOf(def), ...(def.capability === undefined ? [] : [def.capability])]),
  );
