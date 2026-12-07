import type { PromptMeta } from '../prompt-meta.js';

/** Hash lock over system.md + user.tmpl (see registry.ts). Bump `version` with every content change. */
export const meta: PromptMeta = {
  id: 'doc.vlm',
  version: '1.0.0',
  sha256: '6a8e028be97f9bf9407709acac9ac2c174dead99a508e0a8aab4b4cb0350a863',
};
