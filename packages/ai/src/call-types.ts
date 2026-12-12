import type { CallOutcome, DataClass, ModelFamily, ModelTier, RouteId } from '@prometheus/contracts';
import type { z } from 'zod';
import type { ImageInput } from './adapters/types.js';
import type { UntrustedDocument } from './untrusted.js';

export interface GenerateCall<T> {
  readonly route: RouteId;
  readonly dataClass: DataClass;
  /** Stable per logical call (workflow id + step); ledger rows are idempotent on it. */
  readonly idempotencyKey: string;
  /** Budget key shared by calls that must fit one cap (e.g. deep_extract + deep_verify). Defaults to idempotencyKey. */
  readonly callKey?: string;
  readonly excludeFamily?: ModelFamily;
  /** Caller template variables (must match the prompt's placeholders exactly). */
  readonly vars: Readonly<Record<string, unknown>>;
  readonly untrusted?: readonly UntrustedDocument[];
  /** Rasters of the user turn (RTE-doc.vlm). Their bytes are budgeted and sent, their SHA-256 keys the cassette. */
  readonly images?: readonly ImageInput[];
  readonly schema: z.ZodType<T>;
  readonly schemaName: string;
}

export interface EmbedCall {
  readonly dataClass: DataClass;
  readonly idempotencyKey: string;
  readonly text: string;
}

export interface Served {
  readonly family: ModelFamily;
  readonly tier: ModelTier;
  readonly model: string;
  readonly provider: string;
}

export interface AttemptRecord {
  readonly tier: ModelTier;
  readonly family: ModelFamily;
  readonly outcome: CallOutcome;
  readonly detail: string;
  readonly costUsd: number;
}

export type FailureOutcome = Exclude<CallOutcome, 'OK'>;

export type ModelResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly served: Served;
      readonly costUsd: number;
      /** MEDIUM-1: spend beyond the call key's cap caused by this call (0 normally; > 0 is a breaker signal). */
      readonly overCapUsd: number;
      readonly attempts: readonly AttemptRecord[];
    }
  | {
      readonly ok: false;
      readonly outcome: FailureOutcome;
      readonly detail: string;
      readonly costUsd: number;
      readonly overCapUsd: number;
      readonly attempts: readonly AttemptRecord[];
    };

export type EmbedResult =
  | {
      readonly ok: true;
      readonly embedding: readonly number[];
      readonly served: Served;
      readonly costUsd: number;
    }
  | { readonly ok: false; readonly outcome: FailureOutcome; readonly detail: string };
