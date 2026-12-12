import { DSR_ESCALATION_DAYS } from '../domain/erasure.js';
import type { DeletionAuditStore } from './ports.js';

/** `D-CLEAR`: an erasure request that never completed stops blocking the account after this long (ENG-T4 §5). */
export const DELETION_FLAG_TTL_MS = 10 * 60_000;

export interface DeletionAuditOutcome {
  readonly flagsCleared: number;
  readonly dsrEscalations: number;
}

/**
 * The U-2 part of the 60 s `settlementAudit` sweep (ENG-T4 §5):
 *  - `D-CLEAR`: `deletion_requested_at` older than 10 min is withdrawn, so a refused or abandoned request does not freeze
 *    the account (new quotes, orders and checkouts are refused only while the flag is set);
 *  - the sticky GDPR Art. 12(3) clock `first_deletion_requested_at` (M-k) is NOT reset here any more (ENG-T5 U-T4-1):
 *    once no block holds, `ProfileService.autoErasePending` executes the paused erasure itself (and announces the P1
 *    `ACCOUNT_DELETE_BLOCK_RESOLVED` once); a new quote / order or `POST /account/delete-cancel` withdraw the request;
 *  - while it is still owed, a P0 per applicant per UTC day from day 20 (the answer is due within one month).
 * Alert dedupe is in process memory (a repeated P0 after a restart is harmless, a lost one is not).
 */
export class DeletionAudit {
  private readonly escalatedOn = new Map<string, string>();

  constructor(
    private readonly store: DeletionAuditStore,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async run(now: Date): Promise<DeletionAuditOutcome> {
    const cleared = await this.store.clearStaleDeletionFlags(new Date(now.getTime() - DELETION_FLAG_TTL_MS));
    const day = now.toISOString().slice(0, 10);
    const due = await this.store.dsrOverdue(now, new Date(now.getTime() - DSR_ESCALATION_DAYS * 86_400_000));
    const live = new Set(due.map((r) => r.id));
    for (const id of this.escalatedOn.keys()) if (!live.has(id)) this.escalatedOn.delete(id);
    let escalations = 0;
    for (const r of due) {
      if (this.escalatedOn.get(r.id) === day) continue;
      this.escalatedOn.set(r.id, day);
      escalations += 1;
      this.log({
        event: 'ACCOUNT_DELETE_DSR_ESCALATION',
        severity: 'P0',
        applicantId: r.id,
        daysSinceFirstRequest: r.days,
        slaDays: 30,
      });
    }
    return {
      flagsCleared: cleared,
      dsrEscalations: escalations,
    };
  }
}
