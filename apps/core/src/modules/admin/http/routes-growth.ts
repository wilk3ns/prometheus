import {
  ApiError,
  ChannelSpendInput,
  ExperimentCreateInput,
  ExperimentPatchInput,
} from '@prometheus/contracts';
import type { ChannelSpendService, ExperimentService } from '../app/growth-services.js';
import type { AdminHandlerPart } from './handler-kit.js';

export interface GrowthHandlerDeps {
  readonly experiments: ExperimentService;
  readonly channelSpend: ChannelSpendService;
}

type GrowthId =
  | 'OBS_EXPERIMENTS_LIST'
  | 'OBS_EXPERIMENT_CREATE'
  | 'OBS_EXPERIMENT_PATCH'
  | 'CHANNEL_SPEND_LIST'
  | 'CHANNEL_SPEND_SET';

const EXPERIMENT_KEY = /^[a-z][a-z0-9_]{2,63}$/;

/**
 * M8 zone 5 safe-slot experiments and the M6 channel-spend entry (ENG-T7 M-0 item 2). A handler never checks a role: the table's capability rows do. A path that cannot name an
 * experiment is a 404 (it names nothing), never a 400.
 */
export function growthHandlers(d: GrowthHandlerDeps): AdminHandlerPart<GrowthId> {
  return {
    OBS_EXPERIMENTS_LIST: { kind: 'READ', query: (tx) => d.experiments.list(tx) },
    OBS_EXPERIMENT_CREATE: {
      kind: 'MUTATION',
      input: ExperimentCreateInput,
      successStatus: 201,
      work: (tx, input, ctx) => d.experiments.create(tx, ctx.principal, input as ExperimentCreateInput),
    },
    OBS_EXPERIMENT_PATCH: {
      kind: 'MUTATION',
      input: ExperimentPatchInput,
      work: (tx, input, ctx) => {
        const key = ctx.pathParams['experimentId'] ?? '';
        if (!EXPERIMENT_KEY.test(key)) throw new ApiError('NOT_FOUND');
        return d.experiments.patch(tx, key, input as ExperimentPatchInput);
      },
    },
    CHANNEL_SPEND_LIST: { kind: 'READ', query: (tx) => d.channelSpend.list(tx) },
    CHANNEL_SPEND_SET: {
      kind: 'MUTATION',
      input: ChannelSpendInput,
      successStatus: (result) => ((result as { created: boolean }).created ? 201 : 200),
      work: (tx, input, ctx) => d.channelSpend.set(tx, ctx.principal, input as ChannelSpendInput),
    },
  };
}
