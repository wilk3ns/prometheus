// T7 M-B4: the student app keeps a browser twin of a server decision it cannot import (ADR-S-T7-01), and this test, outside both, proves
// it agrees with apps/core: every reason code core's notice labels (`reason-label.ts`) maps to the SAME COPY-U1 key in the app.
// (Since ENG-T7 M-Q B the Art. 9 classification is no twin: every checklist line carries the server's own `handling`.)
import { describe, expect, it } from 'vitest';
import { issueKeyOf } from '../../../apps/web-app/src/applications/rules.ts';
import { DocumentReasonCode } from '../../../packages/contracts/src/vault.ts';
import { isCopyBoundReason, reasonLabel } from '../../../apps/core/src/modules/apps/app/reason-label.ts';
import { copyString } from '../../../packages/copy/src/strings.ts';

describe('document issue texts: web-app == core notice labels', () => {
  it('a document reason core binds reads the same COPY-U1 text in the app in every language; one core leaves unbound has none', () => {
    let labelled = 0;
    for (const reason of DocumentReasonCode.options) {
      const key = issueKeyOf(reason);
      expect([reason, key !== null]).toEqual([reason, isCopyBoundReason(reason)]);
      if (key === null) continue;
      labelled += 1;
      for (const locale of ['az', 'ru', 'en'] as const)
        expect([reason, copyString(locale, key)]).toEqual([reason, reasonLabel(reason, locale)]);
    }
    expect(labelled).toBeGreaterThan(5);
  });
});
