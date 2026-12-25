/** How long one run of a watch job may take (ARCHITECT-R5-C2 ruling (d)): the client side of a connection whose server is gone has no timeout of its own. */
export const WATCH_JOB_DEADLINE_MS = 15_000;

export class WatchDeadlineError extends Error {
  override readonly name = 'WatchDeadlineError';
  constructor() {
    super('a run of the watch job did not end within its deadline');
  }
}

/**
 * `run`, given up on after `deadlineMs`: the caller sees a failure instead of a silence. Giving up does not stop the work, so until it has really ended every further call fails at once and starts
 * nothing: two runs never overlap.
 */
export function withDeadline(run: () => Promise<unknown>, deadlineMs: number): () => Promise<unknown> {
  let working = false;
  return async () => {
    if (working) throw new WatchDeadlineError();
    working = true;
    const work = run().finally(() => {
      working = false;
    });
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new WatchDeadlineError()), deadlineMs);
    });
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
}
