import { registryHandlingOf, type RegistryHandling } from './registry.js';

/**
 * How a student-facing line is classified for the upload gate (ENG-T7 M-Q A): the ONE place the registry's handling turns into what a client needs to know. Health data (GDPR Art. 9) is a
 * HEALTH_ART9 slot, or an UNKNOWN code that looks health-like; a health slot whose every checklist item is presented ON ARRIVAL is never uploaded (TC-18 7).
 *  - `HEALTH`     takes an upload, with the explicit Art. 9 consent bound to the upload request; withheld from every model
 *  - `IN_PERSON`  takes no upload at all (presented on arrival)
 *  - `NORMAL`     everything else
 * Pure: no I/O, no clock, no environment.
 */
export type LineHandlingClass = 'NORMAL' | 'HEALTH' | 'IN_PERSON';

/** Health data: a HEALTH_ART9 slot, or an UNCLASSIFIED code that looks health-like. It is never previewed and never sent to a model. */
export const isHealthHandling = (h: RegistryHandling): boolean =>
  h.kind === 'HEALTH_ART9' || (h.kind === 'UNCLASSIFIED' && h.healthLike);

/** Is an upload to this slot refused outright? Health data whose every bound checklist item is ON ARRIVAL; an empty phase list is a frozen slot, decided elsewhere. */
export const isInPersonOnlySlot = (h: RegistryHandling, phases: readonly string[]): boolean =>
  isHealthHandling(h) && phases.length > 0 && phases.every((p) => p === 'ON_ARRIVAL');

export function lineHandlingClass(requirementCode: string, phases: readonly string[]): LineHandlingClass {
  const handling = registryHandlingOf(requirementCode);
  if (isInPersonOnlySlot(handling, phases)) return 'IN_PERSON';
  return isHealthHandling(handling) ? 'HEALTH' : 'NORMAL';
}
