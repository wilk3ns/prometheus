import { z } from 'zod';
import { ADMIN_ROLES } from './admin.js';

/**
 * The payloads of the step-up actions that change the admin plane itself or an operational switch (architect RBAC-CONFIGURABLE revision 2 section 4,
 * C1 section 5.3): the founder-adjustable permission table, the feature flags and the circuit breakers, and the break-glass grants. `z.strictObject`
 * everywhere; the payload an admin signs is exactly what these accept (`parse(x)` deep-equals `x`).
 */
const noControlCharacters = (s: string): boolean => {
  for (const ch of s) {
    const point = ch.codePointAt(0) ?? 0;
    if (point < 0x20 || point === 0x7f) return false;
  }
  return true;
};
export const StaffReason = z.string().min(3).max(500).refine(noControlCharacters, 'no control characters');
const BreakGlassReason = z.string().min(20).max(500).refine(noControlCharacters, 'no control characters');

/** A role set as the database stores it: unique, in code-point order, with SUPER_ADMIN in it (lock L4). */
const CanonRoles = z
  .array(z.enum(ADMIN_ROLES))
  .min(1)
  .max(5)
  .refine((roles) => {
    for (let i = 1; i < roles.length; i += 1) if (!((roles[i - 1] ?? '') < (roles[i] ?? ''))) return false;
    return roles.includes('SUPER_ADMIN');
  }, 'sorted, unique, includes SUPER_ADMIN');

export const RolePermissionSetPayload = z.strictObject({
  capability: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/),
  roles: CanonRoles,
  expected_version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  reason: StaffReason,
});
export const RolePermissionsResetPayload = z.strictObject({
  expected_epoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  reason: StaffReason,
});

/**
 * A feature-flag key: lower-case `snake_case` segments, at most one dot (`crawler.paused`). It is deliberately NOT `TelemetryEventName`, and it is the same
 * shape the relaxed `system_feature_flag_flag_key_check` of migration 0022 enforces.
 */
export const FlagKey = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$/);

/** The flags that have an action of their own: exactly ONE action per flag, so a `FLAG_SET` signature can never move a flag that `CRAWLER_PAUSE_SET` governs. */
export const FLAG_ACTION_BY_KEY = { 'crawler.paused': 'CRAWLER_PAUSE_SET' } as const;
export const isDedicatedFlag = (key: string): key is keyof typeof FLAG_ACTION_BY_KEY =>
  Object.hasOwn(FLAG_ACTION_BY_KEY, key);

export const FlagSetPayload = z.strictObject({
  flag_key: FlagKey.refine((key) => !isDedicatedFlag(key), 'this flag has its own action'),
  enabled: z.boolean(),
  reason: StaffReason,
});
export const CrawlerPauseSetPayload = z.strictObject({
  flag_key: z.literal('crawler.paused'),
  enabled: z.boolean(),
  reason: StaffReason,
});

export const BREAKER_IDS = ['CB-01', 'CB-02', 'CB-03', 'CB-04', 'CB-05', 'CB-06'] as const;
export const BreakerClearPayload = z.strictObject({
  breaker_id: z.enum(BREAKER_IDS),
  reason: StaffReason,
});

export const BreakGlassApplicantPiiPayload = z.strictObject({
  applicant_id: z.uuid(),
  reason: BreakGlassReason,
});
export const BreakGlassDocumentPayload = z.strictObject({ document_id: z.uuid(), reason: BreakGlassReason });

/** How long a break-glass grant lives (docs/08: 300 s, never extended). */
export const BREAK_GLASS_TTL_SECONDS = 300;
