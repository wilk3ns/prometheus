/**
 * What may leave a durable step (TECH_CONSULT-18 1.2). A step failure is recorded in `dbos_core.operation_outputs.error`
 * and survives U-2 erasure, so only errors from an explicit PII-free registry (constant messages, no cause) pass through
 * unchanged; anything else becomes {@link DurableStepFailed}: the step name and a SQLSTATE, nothing else.
 *
 * An `Error` (subclass) is deliberately NOT a Durable value (`Durable<T>` rejects it): a step may not RETURN one. This registry governs what a
 * step may THROW, which the engine records in the error column. A registered class must have a constant message; the fitness test
 * (`dbos-durable-shapes.test.ts`, M-4) enforces that every `new <RegisteredClass>(...)` takes literal-typed arguments only.
 */
export class DurableStepFailed extends Error {
  override readonly name = 'DurableStepFailed';
  constructor(
    readonly step: string,
    readonly sqlState: string | null,
  ) {
    super(`durable step failed: ${step}`);
  }
}

/** The durable engine interrupted a workflow (cancel, shutdown, a checkpoint it could not write): never a verdict about data. */
export class WorkflowInterrupted extends Error {
  override readonly name = 'WorkflowInterrupted';
  constructor() {
    super('durable engine interrupted');
  }
}

type ErrorClass = abstract new (...args: never[]) => Error;

/** The classes of this module that are PII-free by construction. A binder adds the constant-message domain errors of its workflow. */
export const BASE_PII_FREE_ERRORS: readonly ErrorClass[] = [DurableStepFailed, WorkflowInterrupted];

const SQLSTATE = /^[0-9A-Z]{5}$/;

export function sqlStateOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  const code = (error as { readonly code: unknown }).code;
  return typeof code === 'string' && SQLSTATE.test(code) ? code : null;
}

export function sanitizeStepError(name: string, error: unknown, registry: readonly ErrorClass[]): Error {
  if (error instanceof Error && [...BASE_PII_FREE_ERRORS, ...registry].some((c) => error instanceof c))
    return error;
  return new DurableStepFailed(name, sqlStateOf(error));
}
