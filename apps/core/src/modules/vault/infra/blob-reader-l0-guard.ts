import { assertNoL0 } from '@prometheus/db';
import type { VaultBlobReaderPort } from '@prometheus/infra-ports';

/** Reviewer P9 M-5: no vendor port is called while L0 is held. The composition root wraps the reader, so a call under the commerce mutex throws in tests and in production alike. */
export function guardBlobReaderAgainstL0(inner: VaultBlobReaderPort): VaultBlobReaderPort {
  return {
    readLink: (request) => {
      assertNoL0('vault.readLink');
      return inner.readLink(request);
    },
  };
}
