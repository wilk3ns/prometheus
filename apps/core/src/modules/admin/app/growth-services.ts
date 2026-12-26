import {
  ApiError,
  CHANNEL_SPEND_LIST_DAYS,
  CHANNEL_SPEND_LIST_MAX_ROWS,
  isSafeExperimentSlot,
  type ChannelSpendInput,
  type ExperimentCreateInput,
  type ExperimentPatchInput,
} from '@prometheus/contracts';
import { auditState } from '../domain/audit.js';
import type { ActionOutcome } from './action-runner.js';
import type {
  ChannelSpendPort,
  ChannelSpendRecord,
  ExperimentAdminPort,
  ExperimentRecord,
} from './growth-ports.js';
import type { AdminPrincipal, AdminReadTx, AdminTx } from './ports.js';

/** A cent is 10 000 micros: the audit log states a spend in whole cents (`_cents`, a bounded integer), the table in micros. */
const MICROS_PER_CENT = 10_000;
const centsOf = (micros: number): number => Math.round(micros / MICROS_PER_CENT);

const UNSAFE_SLOT = (): ApiError =>
  new ApiError('VALIDATION_FAILED', 'slot_key is outside the safe experiment slots', {
    status: 422,
    fieldErrors: [{ path: 'slot_key', message: 'not a safe experiment slot' }],
  });

export const experimentView = (e: ExperimentRecord) => ({
  experiment_key: e.experimentKey,
  slot_key: e.slotKey,
  variants: e.variants,
  status: e.status,
  traffic_pct: e.trafficPct,
  created_at: e.createdAt,
  started_at: e.startedAt,
  stopped_at: e.stoppedAt,
  halted_at: e.halt?.at ?? null,
  halt_reason: e.halt?.reason ?? null,
  halt_stats: e.halt?.stats ?? null,
});
export type ExperimentView = ReturnType<typeof experimentView>;

/**
 * The M8 safe-slot experiments (docs/12; ENG-T7 U-4). A slot outside the allow-listed prefixes, or naming a protected concern (legal copy, pricing, consent, checkout, ...), is a 422
 * VALIDATION_FAILED: the pure rule answers first, the database CHECK is the backstop. A STOPPED experiment is final; DRAFT -> RUNNING -> STOPPED is the only direction.
 * HALTED is WF-15's own stop (ADR-S-T8-13) and as final: a restart is a new experiment key.
 */
export class ExperimentService {
  constructor(private readonly experiments: ExperimentAdminPort) {}

  async list(
    tx: Pick<AdminReadTx, 'scope'>,
  ): Promise<{ readonly result: { experiments: ExperimentView[] } }> {
    return { result: { experiments: (await this.experiments.list(tx.scope)).map(experimentView) } };
  }

  async create(
    tx: AdminTx,
    principal: AdminPrincipal,
    input: ExperimentCreateInput,
  ): Promise<ActionOutcome<ExperimentView>> {
    if (!isSafeExperimentSlot(input.slot_key)) throw UNSAFE_SLOT();
    const out = await this.experiments.insert(tx.scope, {
      experimentKey: input.experiment_key,
      slotKey: input.slot_key,
      variants: input.variants,
      trafficPct: input.traffic_pct,
      adminId: principal.adminId,
    });
    if (out === 'UNSAFE_SLOT') throw UNSAFE_SLOT();
    if (out === 'EXISTS') throw new ApiError('STATE_CONFLICT', 'EXPERIMENT_EXISTS');
    return {
      result: experimentView(out),
      audit: {
        action: 'EXPERIMENT_CREATED',
        targetType: 'EXPERIMENT',
        targetId: `EXPERIMENT:${out.experimentKey}`,
        after: auditState({
          experiment_status: out.status,
          traffic_pct: out.trafficPct,
          variant_count: out.variants.length,
        }),
        reason: 'safe-slot experiment created as a draft',
      },
    };
  }

  async patch(
    tx: AdminTx,
    experimentKey: string,
    input: ExperimentPatchInput,
  ): Promise<ActionOutcome<ExperimentView>> {
    const before = await this.experiments.lock(tx.scope, experimentKey);
    if (before === undefined) throw new ApiError('NOT_FOUND');
    if (before.status === 'STOPPED') throw new ApiError('STATE_CONFLICT', 'EXPERIMENT_STOPPED');
    if (before.status === 'HALTED') throw new ApiError('STATE_CONFLICT', 'EXPERIMENT_HALTED');
    const status = input.status ?? before.status;
    const trafficPct = input.traffic_pct ?? before.trafficPct;
    const after = await this.experiments.update(tx.scope, experimentKey, { status, trafficPct });
    return {
      result: experimentView(after),
      audit: {
        action: 'EXPERIMENT_UPDATED',
        targetType: 'EXPERIMENT',
        targetId: `EXPERIMENT:${experimentKey}`,
        before: auditState({ experiment_status: before.status, traffic_pct: before.trafficPct }),
        after: auditState({ experiment_status: after.status, traffic_pct: after.trafficPct }),
        reason: input.reason,
      },
    };
  }
}

export const channelSpendView = (r: ChannelSpendRecord) => ({
  day: r.day,
  channel: r.channel,
  utm_source: r.utmSource,
  spend_usd_micros: r.spendUsdMicros,
  entered_by_admin_id: r.enteredByAdminId,
  created_at: r.createdAt,
});

/**
 * The M6 channel-spend entry (CB-03, ENG-T6 F-27): one figure per (day, channel, utm_source), corrected in place. A day in the future is refused (a spend that has not happened is not an input
 * of a breaker); the audit row states the old and the new spend in whole cents and the target names the cell, never a person.
 */
export class ChannelSpendService {
  constructor(
    private readonly spend: ChannelSpendPort,
    private readonly now: () => Date,
  ) {}

  async list(tx: Pick<AdminReadTx, 'scope'>): Promise<{
    readonly result: { entries: ReturnType<typeof channelSpendView>[]; window_days: number };
  }> {
    const rows = await this.spend.list(tx.scope, CHANNEL_SPEND_LIST_DAYS, CHANNEL_SPEND_LIST_MAX_ROWS);
    return { result: { entries: rows.map(channelSpendView), window_days: CHANNEL_SPEND_LIST_DAYS } };
  }

  async set(
    tx: AdminTx,
    principal: AdminPrincipal,
    input: ChannelSpendInput,
  ): Promise<
    ActionOutcome<{
      day: string;
      channel: string;
      utm_source: string;
      spend_usd_micros: number;
      created: boolean;
    }>
  > {
    if (input.day > this.now().toISOString().slice(0, 10))
      throw new ApiError('VALIDATION_FAILED', 'day must not be in the future', {
        fieldErrors: [{ path: 'day', message: 'in the future' }],
      });
    const { previousMicros } = await this.spend.upsert(tx.scope, {
      day: input.day,
      channel: input.channel,
      utmSource: input.utm_source,
      spendUsdMicros: input.spend_usd_micros,
      adminId: principal.adminId,
    });
    return {
      result: {
        day: input.day,
        channel: input.channel,
        utm_source: input.utm_source,
        spend_usd_micros: input.spend_usd_micros,
        created: previousMicros === null,
      },
      audit: {
        action: 'CHANNEL_SPEND_SET',
        targetType: 'CHANNEL_SPEND',
        targetId: `CHANNEL_SPEND:${input.day}.${input.channel}.${input.utm_source}`,
        ...(previousMicros === null ? {} : { before: auditState({ spend_cents: centsOf(previousMicros) }) }),
        after: auditState({ spend_cents: centsOf(input.spend_usd_micros) }),
        reason: previousMicros === null ? 'daily channel spend entered' : 'daily channel spend corrected',
      },
    };
  }
}
