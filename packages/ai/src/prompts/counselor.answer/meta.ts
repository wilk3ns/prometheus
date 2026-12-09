import type { PromptMeta } from '../prompt-meta.js';

/** Hash lock over system.md + user.tmpl (see registry.ts). Bump `version` with every content change. */
export const meta: PromptMeta = {
  id: 'counselor.answer',
  version: '1.0.0',
  sha256: '36f8d98608e8a90075160be12b13a57ddae88bf5d52bd044e7ad3cd5f868b1a4',
};
