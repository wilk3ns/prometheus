import type { ThrottleVerdict } from '../domain/alert-throttle.js';
import type { IncidentCategory } from './incident.js';

/** What the throttle needs to know of a ticket (a structural subset of the dispatcher's `ThrottleSubject`). */
export interface ThrottleSubject {
  readonly id: string;
  readonly priority: string;
  readonly category: string;
  readonly applicantId?: string | null;
  readonly raisedByOps: boolean;
}

/** The alerts of the core about the ops plane itself: a login that misuses it raises them. */
const ABOUT_THE_OPS_PLANE: ReadonlySet<string> = new Set<IncidentCategory>([
  'WIKI_STEP_UP_REJECTED',
  'STEP_UP_ASSERTION_INVALID',
  'OPS_LOCK_HOLDER_TERMINATED',
  'OPS_LOCK_HOGGED',
]);

/**
 * A page no budget holds back or counts: a P0, and what the core says about the ops plane. Whoever has the ops-api login can cause any number of the latter; counted, five of them would turn every other P1
 * of the core into a number in a digest. The same category on a ticket the ops-api raised is that login's own word and buys nothing.
 */
export const pagesUncounted = (t: ThrottleSubject): boolean =>
  t.priority === 'P0' || (!t.raisedByOps && ABOUT_THE_OPS_PLANE.has(t.category));

/**
 * The throttle the dispatcher asks before it pages. `decide` is ONE transaction: a verdict of SUPPRESS has already recorded the page as settled in it
 * (nobody is paged for it later, the digest accounts for it), a verdict of SEND has already counted the page.
 */
export interface AlertThrottle {
  decide(ticket: ThrottleSubject): Promise<ThrottleVerdict>;
  /** The send failed: the page does not count against the windows (the claim is released by the dispatcher). */
  giveBack(ticket: ThrottleSubject): Promise<void>;
  /** Sends the digest of every closed window that held pages back, once each (`send` runs inside the row lock; a failed send leaves the digest due). */
  sendDueDigests(send: (text: string) => Promise<void>): Promise<number>;
  /** Deletes buckets older than 24 hours. */
  purge(): Promise<number>;
}
