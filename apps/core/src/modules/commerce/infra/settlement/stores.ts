import type { Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import type {
  AuditStore,
  DeletionAuditStore,
  IntentConfirmationStore,
  OrphanIntentStore,
  RefundWatchStore,
  ReservationHealStore,
  ResolutionStore,
  WebhookStore,
} from '../../settlement/ports.js';
import type { CommerceRunner } from '../commerce-runner.js';
import type { ObligationWriter } from '../obligation-store.js';
import { KyselyAuditStore } from './kysely-audit-store.js';
import { KyselyDeletionAuditStore } from './kysely-deletion-audit-store.js';
import { KyselyOrphanIntentStore } from './kysely-orphan-intent-store.js';
import { KyselyRefundWatchStore } from './kysely-refund-watch-store.js';
import { KyselyReservationHealStore } from './kysely-reservation-heal-store.js';
import { KyselyResolutionStore } from './kysely-resolution-store.js';
import { KyselyIntentConfirmationStore } from './kysely-intent-confirmation-store.js';
import { KyselyWebhookStore } from './kysely-webhook-store.js';

export interface SettlementStoreDeps {
  readonly db: Database;
  readonly writer: ObligationWriter;
  readonly runner: Pick<CommerceRunner, 'driver'>;
  readonly ids: IdGen;
  readonly log: (event: Record<string, unknown>) => void;
}

export interface SettlementStores {
  readonly audit: AuditStore;
  readonly deletionAudit: DeletionAuditStore;
  readonly intentConfirmation: IntentConfirmationStore;
  readonly orphanIntent: OrphanIntentStore;
  readonly reservationHeal: ReservationHealStore;
  readonly refundWatch: RefundWatchStore;
  readonly resolution: ResolutionStore;
  readonly webhook: WebhookStore;
}

/** The ops CLI's one store: it holds no driver lane, so it builds the resolution store alone. */
export function createResolutionStore(
  d: Pick<SettlementStoreDeps, 'db' | 'writer' | 'ids' | 'log'>,
): ResolutionStore {
  return new KyselyResolutionStore(d.db, d.writer, d.ids, d.log);
}

/** The one place the settlement orchestrators' Kysely adapters are built; composition roots call it, orchestrators never import infra. */
export function createSettlementStores(d: SettlementStoreDeps): SettlementStores {
  return {
    audit: new KyselyAuditStore(d.db, d.writer),
    deletionAudit: new KyselyDeletionAuditStore(d.db),
    intentConfirmation: new KyselyIntentConfirmationStore(d.db),
    orphanIntent: new KyselyOrphanIntentStore(d.db),
    reservationHeal: new KyselyReservationHealStore(d.db, d.runner, d.ids),
    refundWatch: new KyselyRefundWatchStore(d.db),
    resolution: createResolutionStore(d),
    webhook: new KyselyWebhookStore(d.db, d.writer, d.log),
  };
}
