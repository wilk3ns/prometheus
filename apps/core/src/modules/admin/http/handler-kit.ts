import { z } from 'zod';
import { ApiError, type STEP_UP_ACTIONS, type StepUpActionName } from '@prometheus/contracts';
import type { ActionOutcome } from '../app/action-runner.js';
import type { AdminTx, StepUpProof } from '../app/ports.js';
import type { ActionCtx, AdminRouteHandler, GatherCtx, SuccessStatus } from './admin-route-table.js';

/** The handlers one `routes-*.ts` file provides: exactly the table ids it names (the registration refuses a missing or an extra one). */
export type AdminHandlerPart<Id extends string> = Readonly<Record<Id, AdminRouteHandler>>;

/** The parsed payload of a step-up action (the registration parsed it against `STEP_UP_ACTIONS[A].payload` before `work` runs). */
export type StepUpPayload<A extends StepUpActionName> = z.output<(typeof STEP_UP_ACTIONS)[A]['payload']>;

/** Any value Postgres reads as a `uuid` (versions are not judged); anything else would reach the query and answer 500. */
const RowId = z.guid();

/** The row a `/:id/...` route acts on; a malformed id names no row. */
export const targetOf = (ctx: ActionCtx): string => {
  const id = RowId.safeParse(ctx.pathParams['id']);
  if (!id.success) throw new ApiError('NOT_FOUND');
  return id.data;
};

/** The step-up this request consumed. The registration refuses a step-up route without one; a handler that gets here without it is refused too. */
export const proofOf = (ctx: ActionCtx): StepUpProof => {
  if (ctx.stepUp === undefined) throw new ApiError('STEP_UP_REQUIRED');
  return ctx.stepUp;
};

/** A step-up mutation typed by its action's catalogue schema; `successStatus` is the HTTP status of the accepted answer (or a function of the result). */
export function stepUpHandler<A extends StepUpActionName>(
  _action: A,
  work: (tx: AdminTx, input: StepUpPayload<A>, ctx: ActionCtx) => Promise<ActionOutcome<unknown>>,
  successStatus?: SuccessStatus | ((result: unknown) => SuccessStatus),
  /** Runs BEFORE the transaction (see `AdminRouteHandler.gather`): a vendor read the work must not hold a transaction open for. */
  gather?: (input: StepUpPayload<A>, ctx: GatherCtx) => Promise<unknown>,
): AdminRouteHandler {
  return {
    kind: 'MUTATION',
    ...(successStatus === undefined ? {} : { successStatus }),
    ...(gather === undefined ? {} : { gather: (input, ctx) => gather(input as StepUpPayload<A>, ctx) }),
    work: (tx, input, ctx) => work(tx, input as StepUpPayload<A>, ctx),
  };
}

/** A path parameter of the matched route. */
export const param = (ctx: { readonly pathParams: Readonly<Record<string, string>> }, name: string): string =>
  ctx.pathParams[name] ?? '';
