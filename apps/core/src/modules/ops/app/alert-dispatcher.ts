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

export interface AlertReport {
  readonly sent: number;
  readonly failed: number;
}

/**
 * Pages the ops chat about new P0 / P1 tickets (TC-19 F-26): one message per ticket, rendered from enum tokens only. A ticket is stamped
 * `tg_alert_sent_at` only AFTER its message was accepted, so an outage re-sends on the next sweep instead of losing the page; a repeat of
 * the same problem rolls the ticket's counter and is not paged again.
 */
export class TicketAlertDispatcher {
  constructor(
    private readonly d: {
      readonly store: TicketAlertStore;
      readonly sink: AlertSink;
      readonly log: (event: Record<string, unknown>) => void;
    },
    private readonly batch = 20,
  ) {}

  async run(): Promise<AlertReport> {
    let sent = 0;
    for (const ticket of await this.d.store.unalerted(this.batch)) {
      try {
        await this.d.sink.send(renderTicketAlert(ticket));
      } catch (error) {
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
