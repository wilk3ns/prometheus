import type { PromptMeta } from '../prompt-meta.js';

/** Hash lock over system.md + user.tmpl (see registry.ts). Bump `version` with every content change. */
export const meta: PromptMeta = {
  id: 'intake.chat',
  version: '1.0.0',
  sha256: '2d4c96a14389ef00cf1511b4054a4f62511c2ffd964a8fb8d213b1839a80e53e',
};
