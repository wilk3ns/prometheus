import type { z } from 'zod';
import type { STEP_UP_ACTIONS, StepUpActionName } from '@prometheus/contracts';
import type { ActionOutcome } from '../app/action-runner.js';
import type { AdminTx } from '../app/ports.js';
import type { ActionCtx, AdminRouteHandler, GatherCtx, SuccessStatus } from './admin-route-table.js';

/** The handlers one `routes-*.ts` file provides: exactly the table ids it names (the registration refuses a missing or an extra one). */
export type AdminHandlerPart<Id extends string> = Readonly<Record<Id, AdminRouteHandler>>;

/** The parsed payload of a step-up action (the registration parsed it against `STEP_UP_ACTIONS[A].payload` before `work` runs). */
export type StepUpPayload<A extends StepUpActionName> = z.output<(typeof STEP_UP_ACTIONS)[A]['payload']>;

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
