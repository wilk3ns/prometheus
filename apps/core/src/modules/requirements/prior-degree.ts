import type { RegisteredRequirementCode } from './registry.js';

/**
 * The Wiki requirement codes that are the official translation of the prior degree. Typed by the registry's own keys: a renamed or removed row is a
 * compile error here, not a waiver that silently stops working.
 */
export const TRANSLATION_OF_PRIOR_DEGREE_CODES: readonly RegisteredRequirementCode[] = [
  'OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT',
];

/**
 * The only requirement slot whose DIPLOMA-class document is evidence of the prior degree's language (architect M-A4 C1 H-1). A school certificate,
 * a transcript or a translation may also read as class DIPLOMA, but they say nothing about the language of the prior degree.
 */
export const PRIOR_DEGREE_DIPLOMA_CODES: readonly RegisteredRequirementCode[] = [
  'BACHELOR_DIPLOMA_OR_ENROLLMENT',
];
