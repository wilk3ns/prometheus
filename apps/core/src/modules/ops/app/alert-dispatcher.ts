import { renderTicketAlert } from '../domain/alert-text.js';
import type { AlertThrottle } from './alert-throttle.js';

export interface UnalertedTicket {
  readonly id: string;
  readonly priority: string;
  readonly category: string;
  readonly rollCount: number;
  /** The applicant the ticket is about (the per-applicant page rule); absent or `null` for a ticket about nothing personal. */
  readonly applicantId?: string | null;
  /** Raised by the ops-api login (0045): its page has its own budget, so it cannot hold back one of the core. */
  readonly raisedByOps: boolean;
}

/** The open P0 / P1 tickets nobody was told about yet, and the stamp that says they were. */
export interface TicketAlertStore {
  unalerted(limit: number): Promise<readonly UnalertedTicket[]>;
  markAlerted(ids: readonly string[]): Promise<void>;
}

/** Where an alert text goes (the ops chat). The composition root adapts the send-only ops bot to this. */
export interface AlertSink {
  send(text: string): Promise<void>;
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

/** How long one replica's claim on a ticket's page lasts: a replica that dies mid-send frees the page for the next sweep after this. */
export const ALERT_CLAIM_MS = 2 * 60_000;

export interface AlertReport {
  readonly sent: number;
  readonly failed: number;
}

/**
 * Pages the ops chat about new P0 / P1 tickets (TC-19 F-26): one message per ticket, rendered from enum tokens only. A ticket is stamped
 * `tg_alert_sent_at` only AFTER its message was accepted, so an outage re-sends on the next sweep instead of losing the page; a repeat of
 * the same problem rolls the ticket's counter and is not paged again.
 *
 * Several replicas sweep at once: each ticket is CLAIMED (`claim` returns true for exactly one caller within `ALERT_CLAIM_MS`) before it is sent, so two
 * replicas cannot page the same ticket twice (TC-19 architect F6). The stamp, not the claim, is the record that the page happened.
 *
 * A ticket whose verdict or stamp fails does not stop the others (the ops-api login can hold the lock of one): the pass goes on and then fails with the first such error.
 */
export class TicketAlertDispatcher {
  constructor(
    private readonly d: {
      readonly store: TicketAlertStore;
      readonly sink: AlertSink;
      /** True for exactly one caller per ticket per claim window. */
      readonly claim: (ticketId: string) => Promise<boolean>;
      /** Gives back THIS caller's claim after a failed send, so the next sweep (on any replica) pages the ticket at once, not after the claim window. */
      readonly release: (ticketId: string) => Promise<void>;
      readonly log: (event: Record<string, unknown>) => void;
      /** The page-rate policy (P0 always pages; five non-P0 pages per ten minutes; one per applicant per two hours). Absent = every ticket pages. */
      readonly throttle?: AlertThrottle;
    },
    private readonly batch = 20,
  ) {}

  async run(): Promise<AlertReport> {
    let sent = 0;
    const errors: unknown[] = [];
    const ticketFailed = (error: unknown): void => {
      errors.push(error);
      this.d.log({ event: 'OPS_ALERT_TICKET_FAILED', severity: 'P2', error: errorName(error) });
    };
    for (const ticket of await this.d.store.unalerted(this.batch)) {
      if (!(await this.d.claim(ticket.id))) continue;
      try {
        if (this.d.throttle !== undefined && (await this.decide(this.d.throttle, ticket)) === 'SUPPRESS')
          continue;
      } catch (error) {
        ticketFailed(error);
        continue;
      }
      try {
        await this.d.sink.send(renderTicketAlert(ticket));
      } catch (error) {
        await this.d.release(ticket.id);
        await this.d.throttle?.giveBack(ticket);
        // the channel is down: stop the pass (the rest would fail the same way) and let the next sweep retry from the oldest
        this.d.log({
          event: 'OPS_ALERT_SEND_FAILED',
          severity: 'P2',
          error: errorName(error),
        });
        return { sent, failed: 1 };
      }
      sent += 1;
      try {
        await this.d.store.markAlerted([ticket.id]);
      } catch (error) {
        // the page is out: the claim stays, so it is not repeated before the claim window ends
        ticketFailed(error);
      }
    }
    await this.sendDigests();
    if (errors.length > 0) throw errors[0];
    return { sent, failed: 0 };
  }

  /** The throttle's verdict; a throttle that fails gives the claim back, so the page is delayed by the next sweep, not by the claim window. */
  private async decide(
    throttle: AlertThrottle,
    ticket: UnalertedTicket,
  ): ReturnType<AlertThrottle['decide']> {
    try {
      return await throttle.decide(ticket);
    } catch (error) {
      await this.d.release(ticket.id);
      throw error;
    }
  }

  /** One digest line per closed window that held pages back; a channel failure leaves the digest due for the next sweep. */
  private async sendDigests(): Promise<void> {
    const throttle = this.d.throttle;
    if (throttle === undefined) return;
    try {
      await throttle.sendDueDigests((text) => this.d.sink.send(text));
      await throttle.purge();
    } catch (error) {
      this.d.log({
        event: 'OPS_ALERT_DIGEST_FAILED',
        severity: 'P2',
        error: errorName(error),
      });
    }
  }
}
