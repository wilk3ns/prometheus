import { afterAll, beforeAll, expect } from 'vitest';
import { newDepartures, readDepartures, type Departure } from './global-state.js';

/**
 * Setup file of the `it` project (R1 HIGH-3): after EVERY integration file, no breaker, feature flag, role permission or scheduled price set may depart from the clean state more than it did before the file. The file that left them changed
 * fails, and its path is in the message; it is never the next file that fails for it. Registered first, so its `afterAll` runs after the file's own cleanup.
 */
let before: readonly Departure[] | undefined;

beforeAll(() => {
  before = readDepartures();
});

afterAll(() => {
  if (before === undefined) return;
  const left = newDepartures(before, readDepartures());
  const file = expect.getState().testPath ?? '<unknown file>';
  if (left.length > 0)
    throw new Error(
      `${file} left global database state changed (breakers, feature flags, role permissions, scheduled price sets); restore it in afterAll:\n  ${left.join('\n  ')}`,
    );
});
