import { createPslMatcher, type PublicSuffixLookup } from './matcher.js';
import { PSL_ICANN_RULES, PSL_PRIVATE_RULES } from './psl-data.js';
import { approximatePublicSuffix } from './psl-fallback.js';

export {
  createPslMatcher,
  PslRuleError,
  type PslMatch,
  type PslRuleSet,
  type PslSection,
  type PublicSuffixLookup,
} from './matcher.js';
export { parsePublicSuffixList } from './parse.js';
export { renderPslData, pslAgeVerdict, type PslSourceInfo, type PslAgeVerdict } from './render.js';

/** The kernel's public suffix lookup: the vendored list when it is generated, the embedded approximation (TODO(PSL-VENDOR)) until then. */
export const publicSuffixOf: PublicSuffixLookup =
  PSL_ICANN_RULES.length > 0
    ? createPslMatcher({ icann: PSL_ICANN_RULES, private: PSL_PRIVATE_RULES })
    : approximatePublicSuffix;
