import type { MaterialBaseline } from '../domain/material-change.js';

/**
 * The apps module's door to the frozen baseline (apps never imports commerce: commerce implements this port, the composition root wires it).
 * `null`: no baseline was frozen for the item.
 */
export interface MaterialBaselinePort {
  baselineOf(orderItemId: string): Promise<MaterialBaseline | null>;
}
