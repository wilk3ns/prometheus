/** What an operator on the host is told about the ticket queue (`pnpm selfhost:status`): counts only, no ticket content. */
export interface TicketCounts {
  readonly openP0: number;
  readonly openP1: number;
  /** Open P0 and P1 tickets whose page has not been sent. */
  readonly unsentPages: number;
}
