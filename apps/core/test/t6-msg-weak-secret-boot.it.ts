import { describe, expect, it } from 'vitest';
import { WeakSecretError } from '../src/composition/msg-secrets.js';
import { openHarness } from './support/core-it.js';

/**
 * [T6-M-A1 cycle 2][reviewer M-3] the whole composition (not just the validator) refuses to boot with a weak msg secret. Its own file: a
 * file can launch DBOS once, and this boot is meant to fail. CONTROL: every other IT of the msg module boots with the real, generated secrets.
 */
describe('[T6-M-A1][M-3] boot with a weak msg secret', () => {
  it('[M-3] the composition does not boot with a weak msg secret', async () => {
    await expect(
      openHarness({}, undefined, {
        wrapAdapters: (real) => ({
          ...real,
          secrets: {
            getSecret: (name) =>
              name === 'unsubscribe_token_key' ? Promise.resolve('') : real.secrets.getSecret(name),
          },
        }),
        quiesceOrphans: false,
      }),
    ).rejects.toBeInstanceOf(WeakSecretError);
  });
});
