import type { PromptMeta } from '../prompt-meta.js';

/** Hash lock over system.md + user.tmpl (see registry.ts). Bump `version` with every content change. */
export const meta: PromptMeta = {
  id: 'counselor.answer',
  version: '1.0.0',
  sha256: '23dcd1acc8582f396ec28b60bbe8169b5711606e0a5ff3c227a387b2911e53a6',
};
