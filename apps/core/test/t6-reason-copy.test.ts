import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { LOCALES, copySha256, copyText } from '@prometheus/copy';
import { DOCUMENT_REASON_COPY } from '@prometheus/copy/document-reasons';
import { DocumentReasonCode } from '@prometheus/contracts';
import { isCopyBoundReason, reasonLabel, UNBOUND_PENDING_COPY } from '../src/modules/apps/index.js';

/**
 * [T6-M-A1][COPY-U1 v1.5] `CLASS_MISMATCH` (the interim document-class refusal of WF-04) binds `doc.issue.wrong_document_class` VERBATIM in az,
 * ru and en. The expected strings are literals copied from the COPY-U1 source (the test would fail on any paraphrase or drift); the
 * sha256 is the one `pnpm copy:check` pins. CONTROL: a code COPY-U1 does not bind still renders as the raw code (never invented text).
 */
const EXPECTED = {
  az: 'Yüklənmiş fayl bu bənd üçün tələb olunan sənəd növünə uyğun gəlmir',
  ru: 'Загруженный файл не соответствует типу документа, требуемому для этого пункта чек-листа',
  en: 'Uploaded file does not match the document type required for this checklist item',
} as const;

describe('[T6-M-A1] CLASS_MISMATCH -> doc.issue.wrong_document_class', () => {
  it.each(LOCALES)('%s: verbatim text and the pinned sha256', (locale) => {
    expect(reasonLabel('CLASS_MISMATCH', locale)).toBe(EXPECTED[locale]);
    expect(createHash('sha256').update(EXPECTED[locale], 'utf8').digest('hex')).toBe(
      copySha256(locale, 'doc.issue.wrong_document_class'),
    );
  });

  it('CONTROL: a reason COPY-U1 does not bind stays the raw code in every locale', () => {
    for (const locale of LOCALES) {
      expect(reasonLabel('LOW_CONFIDENCE', locale)).toBe('LOW_CONFIDENCE');
      expect(reasonLabel('toString', locale)).toBe('toString');
    }
  });
});

/** [TC-25 R-3] every document reason is bound to a COPY-U1 key XOR listed as pending copy; the Tier A text is the imported verbatim string. */
describe('[T6-M-A1b][R-3] document reason copy coverage', () => {
  it('every DocumentReasonCode is in exactly one of the bound reasons and UNBOUND_PENDING_COPY', () => {
    for (const code of DocumentReasonCode.options)
      expect(isCopyBoundReason(code) !== UNBOUND_PENDING_COPY.has(code), code).toBe(true);
    for (const code of UNBOUND_PENDING_COPY)
      expect(DocumentReasonCode.options as readonly string[]).toContain(code);
  });
  it('a bound reason renders the verbatim doc.issue string; a pending one the raw code (control)', () => {
    expect(reasonLabel('PASSPORT_VALIDITY_TOO_SHORT', 'en')).not.toBe('PASSPORT_VALIDITY_TOO_SHORT');
    expect(reasonLabel('PROCESSING_FAILED', 'en')).toBe('PROCESSING_FAILED');
  });
  it('[R5][ARCHITECT M-3] every line of the shared table is a code the vault can send, and a notice says its parked text', () => {
    for (const [reason, copy] of Object.entries(DOCUMENT_REASON_COPY)) {
      expect(DocumentReasonCode.options as readonly string[]).toContain(reason);
      expect(isCopyBoundReason(reason), reason).toBe(copy.parked !== null);
      expect(reasonLabel(reason, 'ru'), reason).toBe(
        copy.parked === null ? reason : copyText('ru', copy.parked),
      );
    }
  });
});
