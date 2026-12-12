/**
 * The text of an ops alert (TC-19 F-26, ENG-T6 section 4): rendered ONLY from closed tokens, so no student text can reach the ops chat. The
 * four fields are the ticket priority (P0 / P1 / P2), its category (an UPPER_SNAKE enum token), the first eight hex characters of the ticket
 * id and its digest count. Anything that does not fit its shape is replaced by a fixed placeholder; the ticket summary, the dedupe key, the
 * applicant and every free-text field are never read here.
 */
export interface TicketAlertFacts {
  readonly id: string;
  readonly priority: string;
  readonly category: string;
  readonly rollCount: number;
}

const PRIORITY = /^P[0-2]$/;
const CATEGORY = /^[A-Z][A-Z0-9_]{2,63}$/;
const UUID = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function renderTicketAlert(t: TicketAlertFacts): string {
  const priority = PRIORITY.test(t.priority) ? t.priority : 'P?';
  const category = CATEGORY.test(t.category) ? t.category : 'UNKNOWN_CATEGORY';
  const shortId = UUID.exec(t.id)?.[1] ?? '????????';
  const count = Number.isSafeInteger(t.rollCount) && t.rollCount >= 1 ? t.rollCount : 1;
  return `[${priority}] ${category} | ticket ${shortId} | count ${count}`;
}
