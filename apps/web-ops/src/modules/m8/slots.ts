/**
 * The safe-slot rule of the experiments (`@prometheus/contracts` EXPERIMENT_SAFE_SLOT_PREFIXES / EXPERIMENT_PROTECTED_FRAGMENTS, mirrored by
 * `tel.product_experiment.chk_experiment_safe_slot_prefix`), copied so the ops bundle stays free of zod (contracts is a runtime zod module).
 * `test/mc1.test.tsx` pins both lists equal to the contracts' own, so they cannot drift.
 */
export const EXPERIMENT_SAFE_SLOT_PREFIXES = [
  'landing',
  'wiki_ui',
  'onboarding_copy',
  'match_layout',
  'parent_faq',
] as const;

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
