// T7 M-B4: the student app keeps browser twins of two server decisions it cannot import (ADR-S-T7-01), and this test, outside both,
// proves they agree with apps/core:
//   1. the Art. 9 gate: web-app `isHealthLike` == the vault's `isHealthLike(handlingOf(code))` for every registered code, every health
//      token in an unknown code, and arbitrary codes (a health document is never offered an upload without the COPY-U1 consent);
//   2. the document issue texts: every reason code core's notice labels (`reason-label.ts`) maps to the SAME COPY-U1 key in the app.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { REQUIREMENT_REGISTRY } from '../../../apps/core/src/modules/requirements/registry.ts';
import {
  handlingOf,
  isHealthLike as serverHealthLike,
} from '../../../apps/core/src/modules/vault/domain/requirement-handling.ts';
import {
  HEALTH_TOKENS,
  isHealthLike as clientHealthLike,
  issueKeyOf,
} from '../../../apps/web-app/src/applications/rules.ts';
import { DocumentReasonCode } from '../../../packages/contracts/src/vault.ts';
import { isCopyBoundReason, reasonLabel } from '../../../apps/core/src/modules/apps/app/reason-label.ts';
import { copyString } from '../../../packages/copy/src/strings.ts';

const server = (code: string): boolean => serverHealthLike(handlingOf(code));

describe('Art. 9 health classification: web-app == vault registry', () => {
  it('every registered code', () => {
    for (const code of Object.keys(REQUIREMENT_REGISTRY))
      expect([code, clientHealthLike(code)]).toEqual([code, server(code)]);
  });
  it('every health token inside an unknown code, and arbitrary codes', () => {
    for (const token of HEALTH_TOKENS) {
      const code = `ZZ_${token}_FORM`;
      expect(server(code)).toBe(true);
      expect(clientHealthLike(code)).toBe(true);
    }
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Z][A-Z0-9_]{1,40}$/),
        (code) => clientHealthLike(code) === server(code),
      ),
      { numRuns: 2000 },
    );
    // failing control: a code the registry handles as HUMAN_ONLY is not health data
    expect(clientHealthLike('NFZ_PARENT_CONSENT')).toBe(false);
  });
});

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
