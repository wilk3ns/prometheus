/**
 * Active Engaged Time (docs/12 §"AET"): time counts only while `document.visibilityState === 'visible'` AND the last interaction is at
 * most 15 s old. `onEngaged` fires once, when AET reaches the threshold (funnel step 1 `landing_engaged_10s`, ordinal 1, CLIENT
 * authority; comm 2026-12-13 waterfall row). [ASSUMPTION] Arriving on the page counts as the first interaction, so a reader who lands and
 * reads without touching anything is active for 15 s (docs/12 defines no other start).
 */
export interface EngagementOptions {
  readonly onEngaged: () => void;
  readonly thresholdMs?: number;
  readonly idleMs?: number;
  readonly tickMs?: number;
  readonly now?: () => number;
  readonly doc?: Document;
  readonly win?: Window;
}

/** Interactions that prove a person is there (passive listeners; none of them reads what was typed or where). */
export const INTERACTIONS = [
  'pointerdown',
  'pointermove',
  'keydown',
  'scroll',
  'wheel',
  'touchstart',
] as const;

/** Starts measuring; returns `stop`. */
export function watchEngagement(options: EngagementOptions): () => void {
  const {
    onEngaged,
    thresholdMs = 10_000,
    idleMs = 15_000,
    tickMs = 1_000,
    now = () => performance.now(),
    doc = document,
    win = window,
  } = options;
  let lastInteraction = now();
  let lastTick = lastInteraction;
  let active = 0;
  let stopped = false;

  const interacted = (): void => {
    lastInteraction = now();
  };
  const visibility = (): void => {
    // time spent hidden never counts: the next tick measures from the moment the page became visible again
    lastTick = now();
  };
  const tick = (): void => {
    const at = now();
    // a background tab's throttled timer can fire late: never credit more than two ticks at once
    const elapsed = Math.min(at - lastTick, 2 * tickMs);
    lastTick = at;
    if (doc.visibilityState !== 'visible' || at - lastInteraction > idleMs) return;
    active += elapsed;
    if (active >= thresholdMs) {
      stop();
      onEngaged();
    }
  };

  const timer = win.setInterval(tick, tickMs);
  for (const type of INTERACTIONS) win.addEventListener(type, interacted, { passive: true, capture: true });
  doc.addEventListener('visibilitychange', visibility);

  function stop(): void {
    if (stopped) return;
    stopped = true;
    win.clearInterval(timer);
    for (const type of INTERACTIONS) win.removeEventListener(type, interacted, { capture: true });
    doc.removeEventListener('visibilitychange', visibility);
  }
  return stop;
}
