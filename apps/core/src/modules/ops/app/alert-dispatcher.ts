import { renderTicketAlert } from '../domain/alert-text.js';

export interface UnalertedTicket {
  readonly id: string;
  readonly priority: string;
  readonly category: string;
  readonly rollCount: number;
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
    },
    private readonly batch = 20,
  ) {}

  async run(): Promise<AlertReport> {
    let sent = 0;
    for (const ticket of await this.d.store.unalerted(this.batch)) {
      if (!(await this.d.claim(ticket.id))) continue;
      try {
        await this.d.sink.send(renderTicketAlert(ticket));
      } catch (error) {
        await this.d.release(ticket.id);
        // the channel is down: stop the pass (the rest would fail the same way) and let the next sweep retry from the oldest
        this.d.log({
          event: 'OPS_ALERT_SEND_FAILED',
          severity: 'P2',
          error: error instanceof Error ? error.name : 'unknown',
        });
        return { sent, failed: 1 };
      }
      await this.d.store.markAlerted([ticket.id]);
      sent += 1;
    }
    return { sent, failed: 0 };
  }
}
