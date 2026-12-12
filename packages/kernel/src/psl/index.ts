import { createPslMatcher, type PublicSuffixLookup } from './matcher.js';
import { PSL_ICANN_RULES, PSL_PRIVATE_RULES } from './psl-data.js';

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

/** The kernel's public suffix lookup, over the vendored list (`psl-data.ts`, generated from `public_suffix_list.dat`): the only source. */
export const publicSuffixOf: PublicSuffixLookup = createPslMatcher({
  icann: PSL_ICANN_RULES,
  private: PSL_PRIVATE_RULES,
});
