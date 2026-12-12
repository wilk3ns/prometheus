import { asTxScope, runTx, type Database, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import type { EnqueueRequest } from '../../msg/index.js';
import type { NoticeOutbox } from '../app/notices.js';

/**
 * The notice sender's outbox door: one transaction per notice. For the READY notice the `ready_notified_at` stamp is a CAS in that same
 * transaction (TC-18 6.5, TC-20 M-12): the first completion stamps and enqueues, every other one finds the stamp and enqueues nothing.
 */
export class KyselyNoticeOutbox implements NoticeOutbox {
  constructor(
    private readonly db: Database,
    private readonly enqueueIn: (tx: TxScope, req: EnqueueRequest) => Promise<'ENQUEUED' | 'DUPLICATE'>,
  ) {}

  enqueue(req: EnqueueRequest, opts?: { readonly readyStamp: string }): Promise<'ENQUEUED' | 'DUPLICATE'> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      if (opts !== undefined) {
        const stamped = await sql<{ id: string }>`
          UPDATE apps.application SET ready_notified_at = now()
           WHERE id = ${opts.readyStamp}::uuid AND ready_notified_at IS NULL RETURNING id`.execute(trx);
        if (stamped.rows.length === 0) return 'DUPLICATE' as const;
      }
      return this.enqueueIn(asTxScope(trx), req);
    });
  }
}
