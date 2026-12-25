import type { ThrottleVerdict } from '../domain/alert-throttle.js';

/** What the throttle needs to know of a ticket (a structural subset of the dispatcher's `ThrottleSubject`). */
export interface ThrottleSubject {
  readonly id: string;
  readonly priority: string;
  readonly applicantId?: string | null;
  readonly raisedByOps: boolean;
}

/**
 * The throttle the dispatcher asks before it pages. `decide` is ONE transaction: a verdict of SUPPRESS has already stamped the ticket as alerted in it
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
