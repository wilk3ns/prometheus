import type { ApplicationNoteCode } from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { auditState, cleanAudit, type CleanAudit } from '../domain/audit.js';
import type { ApplicationActionOutcome } from './resolution-ports.js';

/**
 * `pnpm --filter @prometheus/core ops:re-resolve` (ENG-T7 M-0 item 2): the operator's way to re-drive WF-02 on a stuck application when the ops-api (and its WebAuthn session) is not the tool
 * at hand. It runs the SAME statement as `POST /applications/:id/re-resolve` (the apps module's `reResolveIn`, handed in) under the migrator login, with its own zero-PII audit row in the
 * same transaction: `admin_user_id` is NULL and `admin_role` is the CLI sentinel, because no admin session exists.
 */
export interface OperatorTx {
  /** One transaction on the CLI login (the adapter re-asserts the login before anything is written). */
  run<T>(work: (tx: TxScope) => Promise<T>): Promise<T>;
  appendAudit(tx: TxScope, audit: CleanAudit & { readonly eventUuid: string }): Promise<void>;
}

export type OperatorReResolveOutcome = ApplicationActionOutcome<{ readonly attempt: number }>;

export class OperatorReResolveService {
  constructor(
    private readonly d: {
      readonly tx: OperatorTx;
      readonly reResolve: (tx: TxScope, applicationId: string) => Promise<OperatorReResolveOutcome>;
      readonly ids: IdGen;
    },
  ) {}

  run(applicationId: string, note: ApplicationNoteCode): Promise<OperatorReResolveOutcome> {
    return this.d.tx.run(async (tx) => {
      const out = await this.d.reResolve(tx, applicationId);
      if (out.kind !== 'DONE') return out;
      await this.d.tx.appendAudit(tx, {
        eventUuid: this.d.ids.next(),
        ...cleanAudit({
          action: 'APPLICATION_RE_RESOLVED',
          targetType: 'APPLICATION',
          targetId: applicationId,
          before: auditState({ application_status: out.fromStatus }),
          after: auditState({
            application_status: out.toStatus,
            attempt_count: out.attempt,
            note_code: note,
          }),
          reason: `WF-02 re-driven by the operator CLI (${note})`,
        }),
      });
      return out;
    });
  }
}
