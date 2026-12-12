/**
 * The nine steps of the Observatory waterfall (docs/08 Module 8 Zone 2; docs/12 Zone 2 "Steps 01-09, `Landed >10s` -> `Portal Submitted`"), in order. A step is read from the
 * daily funnel view by its `event_name`.
 *
 * [UPSTREAM GAP, architect PR_ARCH_REVIEW F2] docs/12 names the two ENDS of the waterfall in words and gives no `event_name` for any of the nine steps (its Stage 0-8 map in
 * section 1.1 is by stage, not by event). A name is never guessed here: every `eventName` is `null` until the owning team (product / analytics) supplies the mapping, and an
 * unmapped step is reported as such by the waterfall and contributes to no conversion-killer. Filling a name in is the whole change.
 */
export interface FunnelWaterfallStep {
  /** 1..9, the order of docs/12 Zone 2. */
  readonly ordinal: number;
  /** The `event_name` that counts an actor as having reached the step; `null` while docs/12 does not name it. */
  readonly eventName: string | null;
}

export const FUNNEL_WATERFALL_STEPS: readonly FunnelWaterfallStep[] = [
  { ordinal: 1, eventName: null },
  { ordinal: 2, eventName: null },
  { ordinal: 3, eventName: null },
  { ordinal: 4, eventName: null },
  { ordinal: 5, eventName: null },
  { ordinal: 6, eventName: null },
  { ordinal: 7, eventName: null },
  { ordinal: 8, eventName: null },
  { ordinal: 9, eventName: null },
];
