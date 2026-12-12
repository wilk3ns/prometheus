import type { MaterialBaselinePort } from './material-change-port.js';
import type { ResolutionEventsPort } from './resolution-events-port.js';

/** What the composition root hands the apps wiring from commerce (apps never imports commerce: commerce implements these ports). */
export interface CommerceFacing {
  readonly baselines: MaterialBaselinePort;
  readonly resolution: ResolutionEventsPort;
}
