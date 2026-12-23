import { z } from 'zod';
import { APPLICATION_NOTE_CODES } from './admin-resolution-actions.js';

/**
 * The bodies of the M8 safe-slot experiment routes, the M6 channel-spend routes and the M3 re-resolve route (ENG-T7 M-0 item 2; docs/12 safe-slot experiments, ENG-T6
 * F-27 CB-03). `z.strictObject` everywhere. None of them is a step-up: the money-adjacent one (channel spend) is an INPUT to a breaker, never a payment, and every one is
 * audited by the registration with a zero-PII row.
 */

// ---- U-4 safe-slot experiments ------------------------------------------------------------------------------------------------------------------------------
/** The only prefixes a product experiment may run under (`tel.product_experiment.chk_experiment_safe_slot_prefix`, mirrored here). */
export const EXPERIMENT_SAFE_SLOT_PREFIXES = [
  'landing',
  'wiki_ui',
  'onboarding_copy',
  'match_layout',
  'parent_faq',
] as const;
/** A slot that names one of these concerns is never experimented on, whatever its prefix (legal copy, money, consent, identity checks, the vault). */
export const EXPERIMENT_PROTECTED_FRAGMENTS = [
  'legal',
  'pricing',
  'price',
  'promo',
  'vat',
  'refund',
  'otp',
  'turnstile',
  'voice',
  'vault',
  'biometric',
  'consent',
  'disclosure',
  'checkout',
] as const;

const SLOT_SHAPE = new RegExp(`^(${EXPERIMENT_SAFE_SLOT_PREFIXES.join('|')})\\.[a-z0-9_]+$`);

/** The pure twin of the database CHECK: a slot is safe iff it has a safe prefix and names no protected concern. */
export const isSafeExperimentSlot = (slotKey: string): boolean =>
  SLOT_SHAPE.test(slotKey) && !EXPERIMENT_PROTECTED_FRAGMENTS.some((f) => slotKey.includes(f));

const VariantKey = z.string().regex(/^[a-z0-9_]{1,32}$/);

/** `HALTED` is written by WF-15 alone (a patch can neither set nor leave it). */
export const EXPERIMENT_STATUSES = ['DRAFT', 'RUNNING', 'STOPPED', 'HALTED'] as const;
export type ExperimentStatus = (typeof EXPERIMENT_STATUSES)[number];
export const EXPERIMENT_HALT_REASONS = ['SRM', 'ABANDONMENT', 'BREAKER'] as const;
export type ExperimentHaltReason = (typeof EXPERIMENT_HALT_REASONS)[number];

/**
 * `slot_key` is checked for SHAPE here (a malformed key is a 400) and for SAFETY by the service (`isSafeExperimentSlot`: a protected prefix is a 422, the answer the
 * Observatory zone 5 surfaces); the database CHECK is the third and last line.
 */
export const ExperimentCreateInput = z.strictObject({
  experiment_key: z.string().regex(/^[a-z][a-z0-9_]{2,63}$/),
  slot_key: z.string().min(3).max(100),
  variants: z
    .array(VariantKey)
    .min(2)
    .max(4)
    .refine((v) => new Set(v).size === v.length, 'variants must be distinct'),
  traffic_pct: z.number().int().min(0).max(100).default(0),
});
export type ExperimentCreateInput = z.infer<typeof ExperimentCreateInput>;

/** The audit `reason` of an experiment change (ENG-T7 C-4): mandatory, 12-500 characters after trimming (the audit table's own bound is 3-500; a change to live traffic says why). */
export const EXPERIMENT_REASON_MIN = 12;
export const EXPERIMENT_REASON_MAX = 500;

export const ExperimentPatchInput = z
  .strictObject({
    status: z.enum(['RUNNING', 'STOPPED']).optional(),
    traffic_pct: z.number().int().min(0).max(100).optional(),
    reason: z.string().trim().min(EXPERIMENT_REASON_MIN).max(EXPERIMENT_REASON_MAX),
  })
  .refine(
    (v) => v.status !== undefined || v.traffic_pct !== undefined,
    'a status or a traffic_pct is required',
  );
export type ExperimentPatchInput = z.infer<typeof ExperimentPatchInput>;

// ---- CB-03 channel spend ------------------------------------------------------------------------------------------------------------------------------------
/** A daily spend above this (USD, micros) is refused: a typo is not a figure the breaker should trust (USD 100 000 per channel and source per day). */
export const CHANNEL_SPEND_MAX_USD_MICROS = 100_000_000_000;
/** The audit target is `CHANNEL_SPEND:{day}.{channel}.{utm_source}` (64 characters at most), so the API bounds the two free parts tighter than the table does. */
export const CHANNEL_SPEND_MAX_CHANNEL_CHARS = 16;
export const CHANNEL_SPEND_MAX_UTM_CHARS = 32;

export const ChannelSpendInput = z.strictObject({
  day: z.iso.date(),
  channel: z
    .string()
    .regex(/^[a-z][a-z0-9_]*$/)
    .max(CHANNEL_SPEND_MAX_CHANNEL_CHARS)
    .min(2),
  utm_source: z
    .string()
    .regex(/^[a-z0-9_.-]+$/)
    .max(CHANNEL_SPEND_MAX_UTM_CHARS),
  spend_usd_micros: z.number().int().min(0).max(CHANNEL_SPEND_MAX_USD_MICROS),
});
export type ChannelSpendInput = z.infer<typeof ChannelSpendInput>;

/** How many days back the list reads, and how many rows at most. */
export const CHANNEL_SPEND_LIST_DAYS = 90;
export const CHANNEL_SPEND_LIST_MAX_ROWS = 500;

// ---- M3 re-resolve ------------------------------------------------------------------------------------------------------------------------------------------
/** `POST /applications/:id/re-resolve`: the note is a closed code (an application action never carries a sentence). */
export const ReResolveInput = z.strictObject({ note_code: z.enum(APPLICATION_NOTE_CODES) });
export type ReResolveInput = z.infer<typeof ReResolveInput>;
