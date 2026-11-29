import type { PromptMeta } from '../prompt-meta.js';

/** Hash lock over system.md + user.tmpl (see registry.ts). Bump `version` with every content change. */
export const meta: PromptMeta = {
  id: 'intake.extract_slots',
  version: '1.0.0',
  sha256: '4e80b0a5036983836784fa42c5d71c3d646149d661659e09325f9f8568695969',
};
