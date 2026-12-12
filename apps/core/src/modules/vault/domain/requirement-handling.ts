import { registryHandlingOf, type RegistryHandling } from '../../requirements/index.js';

/**
 * How the vault HANDLES a document, decided from the Wiki requirement code of its slot by the REGISTRY (`requirement-registry.ts`,
 * ENG-T6 TECH_CONSULT-18 3.1): an exhaustive table, never a token guess. A code the registry does not know is UNCLASSIFIED: withheld
 * from every model, raised to engineering as a P1, parked for a human glance. The sandbox and the judge speak the closed set of
 * handling kinds below.
 *
 * Pure: no I/O, no clock, no environment.
 */
export type Handling = RegistryHandling;

export const handlingOf = registryHandlingOf;

/** What the sandbox is told. Invariant: `'PASSPORT_BIO'` if and only if the handling is PASSPORT (the run's registry snapshot). */
export function sandboxDeclaredType(requirementCode: string, handling: Handling): string {
  return handling.kind === 'PASSPORT' ? 'PASSPORT_BIO' : requirementCode;
}

/** Does the sandbox build a preview and the vision model read it? Only a passport (TD3-masked) and a general document. */
export const readsPreview = (h: Handling): boolean => h.kind === 'PASSPORT' || h.kind === 'GENERAL_VLM';

/**
 * Health data (GDPR Art. 9): a HEALTH_ART9 slot, or an UNKNOWN code that looks health-like. It is never previewed, never sent to a model,
 * and a slot whose every checklist item is ON_ARRIVAL takes no upload at all.
 */
export const isHealthLike = (h: Handling): boolean =>
  h.kind === 'HEALTH_ART9' || (h.kind === 'UNCLASSIFIED' && h.healthLike);

/**
 * Does the ADMIN PLANE lock this document to SUPER_ADMIN / OPS_MANAGER (docs/08 L56 `ART9_MEDICAL_SUPER_OPS`)? A health-like slot, and every code the registry could not classify
 * (fail closed: an unknown code is a document nobody has judged, and the lock errs toward the founder roles). Distinct from `isHealthLike`, which is the model firewall's question.
 */
export const isAdminArt9Locked = (h: Handling): boolean => h.kind === 'UNCLASSIFIED' || isHealthLike(h);

/**
 * Is an upload to this slot refused outright (TC-18 7)? Health data whose every bound checklist item is presented ON ARRIVAL is never
 * uploaded: there is nothing to validate and nothing to keep. A health-like slot with a SUBMISSION-phase item still takes an upload
 * (it is withheld from every model and parked for a human glance); an empty phase list is a frozen slot, decided before this.
 */
export const isInPersonOnly = (h: Handling, phases: readonly string[]): boolean =>
  isHealthLike(h) && phases.length > 0 && phases.every((p) => p === 'ON_ARRIVAL');
