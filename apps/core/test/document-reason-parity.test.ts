import { describe, expect, it } from 'vitest';
import { DocumentReasonCode } from '@prometheus/contracts';
import { copyText } from '@prometheus/copy';
import { DOCUMENT_REASON_COPY, documentReasonCopyKey } from '@prometheus/copy/document-reasons';
import { issueKeyOf, refusalKeyOf } from '../../web-app/src/applications/rules.js';
import { isCopyBoundReason, reasonLabel } from '../src/modules/apps/index.js';

/**
 * [ENG-T8 gate R5][ARCHITECT M-3] One table says which COPY-U1 text a document reason has, parked and refused (`packages/copy`). The core's notices read it; the web app keeps a copy of it, and this test
 * holds the copy to the table, for every code the vault knows and every code either side names.
 */
type KeyOf = (reason: string) => string | null;
const REASONS = [...new Set([...DocumentReasonCode.options, ...Object.keys(DOCUMENT_REASON_COPY)])];
/** The reasons for which `web` says something else than the table. */
const differs = (web: KeyOf, outcome: 'parked' | 'refused'): string[] =>
  REASONS.filter((reason) => web(reason) !== documentReasonCopyKey(reason, outcome));

describe('[R5][ARCHITECT M-3] the text of a document reason is the same everywhere', () => {
  it('the web app says what the table says, of a parked document and of a refused one', () => {
    expect(differs(issueKeyOf, 'parked')).toEqual([]);
    expect(differs(refusalKeyOf, 'refused')).toEqual([]);
  });

  it('FAILING CONTROL: a pair the app changed, dropped or added is named', () => {
    const changed =
      (reason: string, key: string | null): KeyOf =>
      (r) =>
        r === reason ? key : refusalKeyOf(r);
    expect(differs(changed('NAME_MISMATCH', 'doc.issue.name_or_dob_mismatch'), 'refused')).toContain(
      'NAME_MISMATCH',
    );
    expect(differs(changed('MRZ_UNREADABLE', null), 'refused')).toContain('MRZ_UNREADABLE');
    expect(differs(changed('INFECTED', 'doc.refusal.untrusted_or_altered_file'), 'refused')).toContain(
      'INFECTED',
    );
  });

  it('every line of the table is a code the vault can send, and the core notices render its parked text', () => {
    for (const [reason, copy] of Object.entries(DOCUMENT_REASON_COPY)) {
      expect(DocumentReasonCode.options as readonly string[]).toContain(reason);
      expect(isCopyBoundReason(reason), reason).toBe(copy.parked !== null);
      expect(reasonLabel(reason, 'ru'), reason).toBe(
        copy.parked === null ? reason : copyText('ru', copy.parked),
      );
    }
  });
});
