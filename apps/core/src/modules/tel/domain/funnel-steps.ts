import { FUNNEL_STEPS } from '@prometheus/contracts';

/**
 * The nine steps of the Observatory waterfall (docs/08 Module 8 Zone 2; docs/12 Zone 2 "Steps 01-09, `Landed >10s` -> `Portal Submitted`"), in order. A step is read from the
 * daily funnel view by its `event_name`. The names are the product's ruling (COMM-ARCH-T7-RULINGS section 2) and live in `@prometheus/contracts` (`FUNNEL_STEPS`), so the web's
 * emitter and this funnel read one list; a step whose `eventName` were ever `null` would be reported as unmapped by the waterfall and contribute to no conversion-killer.
 */
export interface FunnelWaterfallStep {
  /** 1..9, the order of docs/12 Zone 2. */
  readonly ordinal: number;
  /** The `event_name` that counts an actor as having reached the step; `null` while a step has no name. */
  readonly eventName: string | null;
}

export const FUNNEL_WATERFALL_STEPS: readonly FunnelWaterfallStep[] = FUNNEL_STEPS.map((s) => ({
  ordinal: s.ordinal,
  eventName: s.eventName,
}));
