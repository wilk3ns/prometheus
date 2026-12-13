import { z } from 'zod';
import { CrawlTargetKey } from './seed.js';
import { DestinationCountry, FetchMode, LayerHint, OrgKind } from './wiki-enums.js';

/**
 * The FULL payloads of the nine `WIKI_*` step-up actions (architect option-B memo section 1, C1 section 5.2; ADR-020). What the admin signs is the whole
 * mutation: `apps.wiki_curator_request.payload_json` stores these bytes verbatim and the wiki-curator re-verifies `sha256(JCS(payload_json))` against
 * the request and the challenge, so a compromised ops-api cannot change a host, a value or a node after the signature.
 *
 * Rules shared by every payload: `z.strictObject` (an unknown key is a refusal); `request_id` (client-generated uuid, becomes the row id); `kind` (a
 * literal that names the curator request kind); `reason` (3..500); optional keys are OMITTED, never null (JCS hashes a null); a string never carries
 * U+0000 (PostgreSQL text cannot store it, and a hash over it would diverge from the row).
 */
const NoNul = (s: string): boolean => !s.includes('\u0000');
const Text = (min: number, max: number) =>
  z.string().min(min).max(max).refine(NoNul, 'must not contain U+0000');
const Reason = Text(3, 500);
const Uuid = z.uuid();
const SafeInt = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const WIKI_LAYERS = [
  'COUNTRY',
  'CITY',
  'ORIGIN_EQUIVALENCY',
  'UNIVERSITY',
  'HOUSING',
  'PROGRAM_SPEC',
] as const;
const WikiLayer = z.enum(WIKI_LAYERS);
const NodeKey = Text(1, 200);
const Season = z.string().regex(/^[0-9]{4}-(FALL|SPRING)$/);
/** The `field_path` shape the receipt CHECK enforces (`human_edit_receipt_field_path_check`). */
const FieldPath = z
  .string()
  .max(200)
  .regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/);
/** A string the WHATWG URL parser accepts (`https://a:b/x`, a port above 65535 or a bad percent-escape in the host pass the shape check and do not parse). */
const parsesAsUrl = (value: string): boolean => URL.canParse(value);
/** `https://` and no userinfo / whitespace: the receipt's `source_url` CHECK; and a URL the parser accepts. */
const HttpsUrl = z
  .string()
  .max(2048)
  .regex(/^https:\/\/[^/@\s]+(\/\S*)?$/)
  .refine(NoNul, 'must not contain U+0000')
  .refine(parsesAsUrl, 'must be a URL');

/** A JSON value the Wiki field may hold: at most 16 KB serialised (the canonical form is never longer than the plain one by more than escapes). */
const MAX_VALUE_BYTES = 16 * 1024;
const JsonValue = z.json().refine((v) => JSON.stringify(v).length <= MAX_VALUE_BYTES, {
  message: 'value is at most 16 KB',
});

/**
 * Curator outcomes that are `REJECTED_STEP_UP` yet raise no ticket: the request merely waited in the inbox past its 24 hours (nothing was tampered with).
 * Every other step-up rejection means the proof does not hold and is a P1 (architect C1 section 5.2, COMM-ARCH-T6-OPTION-B section 4 G8).
 */
export const WIKI_REJECTIONS_WITHOUT_TICKET = ['INBOX_EXPIRED'] as const;

/** The detail code of a request the curator closed after it kept failing to apply (`REJECTED_INVALID`): the ops-api raises a P1 for each. */
export const WIKI_APPLY_ERROR_DETAIL = 'APPLY_ERROR';

/** An urgent quarantine (the CB-04 refund signal) still without an outcome this long after it was filed is a P0: the node keeps feeding answers meanwhile. */
export const URGENT_QUARANTINE_STUCK_AFTER_MINUTES = 5;

/** The curator-request `kind` of each Wiki action; the curator derives the action from the kind, never the other way. */
export const WIKI_ACTION_KIND = {
  WIKI_HUMAN_EDIT: 'HUMAN_EDIT',
  WIKI_UNQUARANTINE: 'UNQUARANTINE',
  WIKI_SCHEMA_DECISION: 'SCHEMA_DECISION',
  WIKI_DISPLAY_NAMES_EDIT: 'DISPLAY_NAMES_EDIT',
  WIKI_MANUAL_QUARANTINE: 'QUARANTINE_URGENT',
  WIKI_ALLOWLIST_UPSERT: 'ALLOWLIST_UPSERT',
  WIKI_CRAWL_TARGET_UPSERT: 'CRAWL_TARGET_UPSERT',
  WIKI_CRAWL_TRIGGER: 'CRAWL_RUN_TRIGGER',
  WIKI_SEASONAL_BUILD: 'SEASONAL_BUILD_TRIGGER',
} as const;
export type WikiActionName = keyof typeof WIKI_ACTION_KIND;
/**
 * The kinds only the SYSTEM files (`source = 'CB04_BREAKER'`: no admin, no step-up; the row's CHECKs bind the source to these kinds). `PAID_FLAG_REAUDIT` is the CB-04
 * paid-flag branch: three distinct paid households called one spec wrong inside 14 days, so the curator re-runs the dual-pass verification of that spec (never a quarantine).
 */
export const WIKI_SYSTEM_REQUEST_KINDS = ['PAID_FLAG_REAUDIT'] as const;
export type WikiSystemRequestKind = (typeof WIKI_SYSTEM_REQUEST_KINDS)[number];
export type WikiRequestKind = (typeof WIKI_ACTION_KIND)[WikiActionName] | WikiSystemRequestKind;

const node = {
  request_id: Uuid,
  layer: WikiLayer,
  node_key: NodeKey,
  season: Season.optional(),
  reason: Reason,
} as const;

export const WikiHumanEditPayload = z.strictObject({
  ...node,
  kind: z.literal('HUMAN_EDIT'),
  expected_version: SafeInt,
  field_path: FieldPath,
  value: JsonValue,
  source_url: HttpsUrl,
  verbatim_quote: Text(1, 2000),
  lock: z.literal(true),
});
export const WikiUnquarantinePayload = z.strictObject({
  ...node,
  kind: z.literal('UNQUARANTINE'),
  expected_version: SafeInt,
});
export const WikiManualQuarantinePayload = z.strictObject({
  ...node,
  kind: z.literal('QUARANTINE_URGENT'),
});
export const WikiPaidFlagReauditPayload = z.strictObject({
  request_id: Uuid,
  kind: z.literal('PAID_FLAG_REAUDIT'),
  layer: z.literal('PROGRAM_SPEC'),
  node_key: NodeKey,
  season: Season,
  reason: Reason,
});
export type WikiPaidFlagReauditPayload = z.infer<typeof WikiPaidFlagReauditPayload>;
export const WikiSchemaDecisionPayload = z.strictObject({
  request_id: Uuid,
  kind: z.literal('SCHEMA_DECISION'),
  candidate_id: Uuid,
  decision: z.enum(['ACCEPTED', 'REJECTED']),
  reason: Reason,
});
export const WikiDisplayNamesPayload = z.strictObject({
  request_id: Uuid,
  kind: z.literal('DISPLAY_NAMES_EDIT'),
  layer: z.literal('UNIVERSITY'),
  node_key: NodeKey,
  expected_version: SafeInt,
  display_names: z.strictObject({ az: Text(1, 200), ru: Text(1, 200), en: Text(1, 200) }),
  reason: Reason,
});

/** Option B (COMM-ARCH-T6-OPTION-B section 3.1): the crawler, seed and allow-list payloads. They omit `layer`, `node_key` and `expected_version`. */
const HostLabelChars = /^[a-z0-9.-]+$/;
export const WikiAllowlistUpsertPayload = z.strictObject({
  request_id: Uuid,
  kind: z.literal('ALLOWLIST_UPSERT'),
  /** ASCII (punycode) and lower case: the form the SQL CHECK and the matcher use. The policy (public suffix, shared hosting, base domain) is `validateAllowlistHost`. */
  host: z.string().min(4).max(253).regex(HostLabelChars),
  country_iso2: DestinationCountry,
  org_kind: OrgKind,
  allow_subdomains: z.boolean(),
  default_fetch_mode: FetchMode,
  active: z.boolean(),
  notes: Text(1, 500).optional(),
  reason: Reason,
});

/** The key shape of `wiki.crawl_target` (the seed files' `org:program:season`): lower-case segments separated by `:`, at most 120 characters. */
const TargetKey = CrawlTargetKey.max(120);
export const CRAWL_MODES = ['CRAWL_ONLY', 'BASELINE_EXTRACT', 'DEEP_VERIFY'] as const;
const SeedUrl = z
  .string()
  .max(1024)
  .refine(NoNul, 'must not contain U+0000')
  .regex(/^https?:\/\/[^\s]+$/);
export const WikiCrawlTargetUpsertPayload = z
  .strictObject({
    request_id: Uuid,
    kind: z.literal('CRAWL_TARGET_UPSERT'),
    target_key: TargetKey,
    country_iso2: DestinationCountry,
    layer_hint: LayerHint,
    seed_urls: z.array(SeedUrl).min(1).max(20),
    max_depth: z.number().int().min(0).max(3),
    max_pages: z.number().int().min(1).max(50),
    active: z.boolean(),
    bound_layer: WikiLayer.optional(),
    bound_node_key: NodeKey.optional(),
    season: Season.optional(),
    reason: Reason,
  })
  .refine((p) => (p.bound_layer === undefined) === (p.bound_node_key === undefined), {
    message: 'bound_layer and bound_node_key are given together or not at all',
    path: ['bound_layer'],
  });

export const WikiCrawlTriggerPayload = z.strictObject({
  request_id: Uuid,
  kind: z.literal('CRAWL_RUN_TRIGGER'),
  target_key: TargetKey,
  mode: z.enum(CRAWL_MODES),
  season: Season.optional(),
  reason: Reason,
});

export const WikiSeasonalBuildPayload = z.strictObject({
  request_id: Uuid,
  kind: z.literal('SEASONAL_BUILD_TRIGGER'),
  season: Season,
  country_iso2: DestinationCountry.optional(),
  reason: Reason,
});
