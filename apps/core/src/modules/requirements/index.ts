/**
 * The requirement registry as a LEAF module (architect M-A4 C1 deviation 2 / carry C-2): pure data about the Wiki requirement codes, imported by the
 * vault (how a document is handled) and by the apps module (the translation waiver) without either importing the other. It imports nothing of the
 * application.
 */
export {
  REQUIREMENT_REGISTRY,
  REQUIREMENT_REGISTRY_VERSION,
  registryHandlingOf,
  type RegisteredRequirementCode,
  type RegistryHandling,
} from './registry.js';
export {
  isHealthHandling,
  isInPersonOnlySlot,
  lineHandlingClass,
  type LineHandlingClass,
} from './handling-class.js';
export { PRIOR_DEGREE_DIPLOMA_CODES, TRANSLATION_OF_PRIOR_DEGREE_CODES } from './prior-degree.js';
