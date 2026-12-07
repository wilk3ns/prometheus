import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { LOCALES, copySha256 } from '@prometheus/copy';
import { reasonLabel } from '../src/modules/apps/index.js';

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
