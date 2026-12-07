import { DBOS, Error as DBOSErrors } from '@dbos-inc/dbos-sdk';
import type { AssertDurable, AssertDurableArgs, DurableIo, StepRetry } from './durable-types.js';
import { sanitizeStepError, WorkflowInterrupted } from './errors.js';

/**
 * DBOS Transact lifecycle of apps/core (ENG-T3 Q5, ENG-T4 consult item 4): system schema `dbos_core`, owned by its own
 * role `dbos_sys` and reached through its own direct connection. The schema is created by migration 0007 and its
 * tables by the migrator (`scripts/dbos-migrate.mjs`); the runtime launches with `runMigrations: false`, so no
 * application role ever runs DBOS DDL. Durable here: the voice post-call workflow (WF-11) and, since T5 M-B, the
 * Blueprint Compiler WF-02 and the WF-07 notices. The commerce workflows moved to the obligation machine, so the
 * application version was bumped (epoch 2) and runs of epoch 1 are never recovered by this code.
 * Workflows must be registered before `launchCoreDurable`.
 */
export const CORE_DBOS_APPLICATION_VERSION = 'core-wf-epoch-3';

export async function launchCoreDurable(
  systemDatabaseUrl: string,
  /** Only an IT that proves timers survive an application-version bump passes another version. */
  applicationVersion: string = CORE_DBOS_APPLICATION_VERSION,
): Promise<void> {
  DBOS.setConfig({
    name: 'prometheus-core',
    systemDatabaseUrl,
    systemDatabaseSchemaName: 'dbos_core',
    applicationVersion,
    runMigrations: false,
    logLevel: 'warn',
  });
  await DBOS.launch();
}

export async function shutdownCoreDurable(): Promise<void> {
  await DBOS.shutdown({ deregister: true });
}

type ErrorClass = abstract new (...args: never[]) => Error;

interface StepOptions {
  readonly retry?: StepRetry;
  readonly piiFree?: readonly ErrorClass[];
}

function runStep<T>(name: string, fn: () => Promise<T>, options: StepOptions): Promise<T> {
  const { retry, piiFree = [] } = options;
  return DBOS.runStep(
    async () => {
      try {
        return await fn();
      } catch (error) {
        throw sanitizeStepError(name, error, piiFree);
      }
    },
    retry === undefined
      ? { name }
      : {
          name,
          retriesAllowed: true,
          maxAttempts: retry.maxAttempts,
          intervalSeconds: retry.intervalSeconds,
          backoffRate: retry.backoffRate,
        },
  );
}

/**
 * The single funnel of durable steps (TECH_CONSULT-18 1.2): the output must be a Durable shape (compile-time) and a failure is
 * sanitised INSIDE the step so the error DBOS records (and every retry's) is PII-free. `piiFree` lists the constant-message domain
 * errors of the calling workflow that may pass unchanged.
 */
export function durableStep<T>(
  name: string,
  fn: () => Promise<T>,
  options: StepOptions = {},
  ..._durable: AssertDurable<T>
): Promise<T> {
  return runStep(name, fn, options);
}

/**
 * Registers a workflow whose arguments and result are Durable shapes (compile-time). Every binder registers through this, never
 * through `DBOS.registerWorkflow` directly (the fitness test fails on a direct call).
 */
export function durableWorkflow<A extends unknown[], R>(
  name: string,
  fn: (...args: A) => Promise<R>,
  ..._durable: [...AssertDurableArgs<A>, ...AssertDurable<R>]
): (...args: A) => Promise<R> {
  return DBOS.registerWorkflow(fn, { name });
}

/**
 * A {@link DurableIo} over DBOS. A step whose retries ran out surfaces its LAST (sanitised) error; any other engine failure
 * (cancel, shutdown, a checkpoint it could not write) is an interruption, never a statement about the data.
 */
export function dbosIo(
  retryFor: (stepName: string) => StepRetry,
  piiFree: readonly ErrorClass[] = [],
): DurableIo {
  return {
    step: async <T>(name: string, fn: () => Promise<T>, ..._durable: AssertDurable<T>): Promise<T> => {
      try {
        return await runStep(name, fn, { retry: retryFor(name), piiFree });
      } catch (error) {
        if (error instanceof DBOSErrors.DBOSMaxStepRetriesError)
          throw error.errors.at(-1) ?? new WorkflowInterrupted();
        if (error instanceof Error && sanitizeStepError(name, error, piiFree) === error) throw error;
        throw new WorkflowInterrupted();
      }
    },
    sleep: (ms) => DBOS.sleep(ms),
  };
}
