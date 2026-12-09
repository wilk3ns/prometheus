import type { PromptMeta } from '../prompt-meta.js';

/** Hash lock over system.md + user.tmpl (see registry.ts). Bump `version` with every content change. */
export const meta: PromptMeta = {
  id: 'doc.vlm',
  version: '1.1.0',
  sha256: '45d800dec40877354f6064fbd5431d767faceb2e73ecc8da40d1ba1ba871818e',
};
