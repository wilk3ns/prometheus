import type { PromptMeta } from '../prompt-meta.js';

/** Hash lock over system.md + user.tmpl (see registry.ts). Bump `version` with every content change. */
export const meta: PromptMeta = {
  id: 'essay.review',
  version: '1.0.0',
  sha256: 'c78b164834c87c0e899878d846d52fe74edccb030f31357738d760b48f25008b',
};
