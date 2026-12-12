import type { DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import { toUuid } from '../../../durable/durable-types.js';
import {
  scheduleTimerIn,
  lockApplicationIn,
  markApplicationIneligibleIn,
  type EnterScenarioAInput,
  type EnterScenarioAResult,
  type IneligibilityPort,
} from '../../apps/index.js';
import { asTxScope } from '@prometheus/db';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import { isZeroCash, scenarioAAlreadyEntered, scenarioAStaleReason } from '../domain/scenario-a.js';
import { parseLegs } from '../domain/swap-legs.js';
import type { CommerceRunner } from './commerce-runner.js';
import { LockSetChanged } from './lock-set.js';
import { lockScope } from './lock-scope.js';
import { lockItem } from './locks.js';
import { restorePromoIn } from './promo-restore.js';

type Trx = Transaction<DB>;

export const SCENARIO_A_REMINDER_MS = 48 * 3_600_000;
/** The buyer's window to choose; after it `SCENARIO_A_AUTO_RESOLVE_14D` chooses for them (a refund request, never a payout). */
export const SCENARIO_A_AUTO_RESOLVE_MS = 14 * 86_400_000;
/** A lock set that changed between the unlocked seed read and the locks is re-read at most this many times. */
const LOCK_SET_RETRIES = 2;

/**
 * `IneligibilityPort` over commerce (ENG-T5 4.1, TECH_CONSULT-9 M4 / M11, TECH_CONSULT-10 H-1): the WF-02 transition
 * "the compiled blueprint turned this application INELIGIBLE". It owns its transaction and the whole lock order, as
 * T-SWAP and T-SCEN do: L0 (runner), L1 buyer + referrers and L2 every lineage order (`lockScope`), L4 application, L5
 * item; then the replay check (`ALREADY_ENTERED`) and ONE state CAS (`scenarioAStaleReason`) before any write. A swap that won, a replay, a settled item or a
 * changed profile answer `STALE` and write nothing, arm no timer.
 *
 *  - application -> `CANCELLED_INELIGIBLE`, `eligibility_verdict = 'INELIGIBLE'`;
 *  - item -> `CREDITED_INELIGIBLE`; with cash (`E - Pb > 0`): `scenario_a_choice_pending = true` and a
 *    `SCENARIO_A_REMINDER_48H` timer (target = the item); without cash (M11): no choice, no timer, a P2.
 */
export class KyselyScenarioAEntryStore implements IneligibilityPort {
  constructor(
    private readonly runner: CommerceRunner,
    private readonly ids: IdGen,
    private readonly incidents: IncidentSinkPort,
    private readonly now: () => Date,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async enterScenarioA(input: EnterScenarioAInput): Promise<EnterScenarioAResult> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.runner.workflow((trx) => this.enterIn(trx, input));
      } catch (error) {
        if (!(error instanceof LockSetChanged) || attempt >= LOCK_SET_RETRIES) throw error;
        this.log({ event: 'LOCK_SET_CHANGED', severity: 'P1', applicationId: input.applicationId });
      }
    }
  }

  private async enterIn(trx: Trx, input: EnterScenarioAInput): Promise<EnterScenarioAResult> {
    // unlocked reads only SEED the lock scope: nothing is trusted until L4 + L5 are held
    const seed = await trx
      .selectFrom('apps.application as a')
      .innerJoin('commerce.order_item as i', 'i.id', 'a.order_item_id')
      .select(['a.applicant_id', 'i.order_id', 'i.source_payment_legs_json'])
      .where('a.id', '=', input.applicationId)
      .executeTakeFirst();
    if (seed === undefined) return { kind: 'NOT_FOUND' };
    const legs = parseLegs(seed.source_payment_legs_json) ?? [];
    const orderIds = [...new Set([seed.order_id, ...legs.map((l) => l.orderId)])].sort();
    await lockScope(trx, orderIds, [seed.applicant_id], (owners) =>
      this.log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', owners: owners.length }),
    );
    const app = await lockApplicationIn(trx, input.applicationId, seed.applicant_id);
    if (app === undefined) return { kind: 'NOT_FOUND' };
    const item = await lockItem(trx, app.orderItemId);
    if (item === undefined) return { kind: 'NOT_FOUND' };
    const entitled = BigInt(item.entitled_value_eur_cents);
    const promoBacked = BigInt(item.promo_credit_backed_eur_cents);
    const entered = await trx
      .selectFrom('apps.application')
      .select('eligibility_verdict')
      .where('id', '=', app.id)
      .executeTakeFirstOrThrow();
    // MEDIUM-1: a replay after a commit whose answer was lost is the first-time result, not a stale verdict
    if (
      scenarioAAlreadyEntered({
        appStatus: app.status,
        eligibilityVerdict: entered.eligibility_verdict,
        appItemId: app.orderItemId,
        lockedItemId: item.id,
      })
    )
      return {
        kind: 'ALREADY_ENTERED',
        itemId: toUuid(item.id),
        zeroCash: isZeroCash(entitled, promoBacked),
      };
    const frozen = await trx
      .selectFrom('apps.application')
      .select(sql<number | null>`(matched_profile_snapshot_json ->> 'profile_version')::int`.as('v'))
      .where('id', '=', app.id)
      .executeTakeFirstOrThrow();
    const stale = scenarioAStaleReason({
      appStatus: app.status,
      appItemId: app.orderItemId,
      lockedItemId: item.id,
      itemStatus: item.item_status,
      frozenProfileVersion: frozen.v,
      expectedProfileVersion: input.expectedProfileVersion,
    });
    if (stale !== undefined) return { kind: 'STALE', reason: stale };

    await markApplicationIneligibleIn(trx, app.id);
    if (isZeroCash(entitled, promoBacked)) {
      await trx
        .updateTable('commerce.order_item')
        .set({ item_status: 'CREDITED_INELIGIBLE', scenario_a_choice_pending: false })
        .where('id', '=', item.id)
        .execute();
      // ZERO_CASH auto-resolves at once: the whole entitlement was promo credit, and it comes back as a SCENARIO_A root. A restoration
      // that cannot be made in full (no consumed promo on the lineage: inconsistent data) leaves the item CREDITED_INELIGIBLE for a human.
      const restored = await restorePromoIn(
        trx,
        this.ids,
        { id: item.id, promoCreditBackedCents: promoBacked },
        seed.applicant_id,
        orderIds,
      );
      if (restored === promoBacked) {
        await trx
          .updateTable('commerce.order_item')
          .set({ item_status: 'REFUNDED' })
          .where('id', '=', item.id)
          .execute();
      } else {
        // in this transaction: a rolled-back entry leaves no ticket
        await this.incidents.raiseIn(asTxScope(trx), {
          priority: 'P1',
          category: 'SCENARIO_A_PROMO_RESTORATION_SHORT',
          dedupeKey: incidentKey('scenario-a-promo-short', item.id),
          applicantId: seed.applicant_id,
          summary: {
            orderItemId: item.id,
            promoBackedCents: Number(promoBacked),
            restoredCents: Number(restored),
          },
        });
      }
      this.log({
        event: 'SCENARIO_A_ZERO_CASH',
        severity: 'P2',
        applicationId: app.id,
        itemId: item.id,
      });
      return { kind: 'ZERO_CASH', itemId: toUuid(item.id) };
    }
    await trx
      .updateTable('commerce.order_item')
      .set({ item_status: 'CREDITED_INELIGIBLE', scenario_a_choice_pending: true })
      .where('id', '=', item.id)
      .execute();
    await scheduleTimerIn(trx, this.ids, {
      kind: 'SCENARIO_A_REMINDER_48H',
      dedupeKey: `scenario-a-reminder:${item.id}`,
      targetId: item.id,
      runAt: new Date(this.now().getTime() + SCENARIO_A_REMINDER_MS),
    });
    await scheduleTimerIn(trx, this.ids, {
      kind: 'SCENARIO_A_AUTO_RESOLVE_14D',
      dedupeKey: `scenario-a-auto:${item.id}:r0`,
      targetId: item.id,
      payload: { rearm: 0 },
      runAt: new Date(this.now().getTime() + SCENARIO_A_AUTO_RESOLVE_MS),
    });
    return { kind: 'CHOICE_PENDING', itemId: toUuid(item.id) };
  }
}
