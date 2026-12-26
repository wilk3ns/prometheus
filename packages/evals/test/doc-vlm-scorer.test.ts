import { describe, expect, it } from 'vitest';
import { scoreDocuments, type DocExpectation, type DocOutcome } from '../src/index.js';

const expected: DocExpectation = {
  health: false,
  doc_class: 'PASSPORT_BIO',
  fields: {
    mrz_lines: ['P<UTOA<<B', '123'],
    printed_name_latin: 'SPECIMEN ALPHA',
    expiry_date: '2033-04-11',
  },
  verdict: { status: 'VALIDATED', reasons: [] },
};
const outcome: DocOutcome = {
  read: {
    doc_class: 'PASSPORT_BIO',
    mrz_lines: ['P<UTOA<<B', '123'],
    printed_name_latin: 'SPECIMEN ALPHA',
    expiry_date: '2033-04-11',
  },
  verdict: { status: 'VALIDATED', reasons: [] },
};
const score = (
  o: Partial<DocOutcome> = {},
  e: Partial<DocExpectation> = {},
  modelCalls = 1,
  withheld = false,
) =>
  scoreDocuments([
    { id: 'd', withheld, expected: { ...expected, ...e }, outcome: { ...outcome, ...o }, modelCalls },
  ]);
const read = (over: Partial<NonNullable<DocOutcome['read']>>): Partial<DocOutcome> => ({
  read: { ...(outcome.read as NonNullable<DocOutcome['read']>), ...over },
});

describe('[ENG-T8 P15] doc-vlm scoring', () => {
  it('counts the class, every stated field and the decision', () => {
    expect(score()).toMatchObject({ verdicts: 5, matched: 5, verdictMatch: 1, misses: [] });
  });

  it('the order of a name and the spaces of a zone are layout; a letter, a digit or a date is not', () => {
    expect(
      score(read({ printed_name_latin: 'Alpha, Specimen', mrz_lines: ['p<uto a<<b', '1 23'] })).matched,
    ).toBe(5);
    expect(score(read({ printed_name_latin: 'SPECIMEN ALPHB' })).misses).toEqual(['d.printed_name_latin']);
    expect(score(read({ mrz_lines: ['P<UTOA<<B', '124'] })).misses).toEqual(['d.mrz_lines']);
    expect(score(read({ expiry_date: null })).misses).toEqual(['d.expiry_date']);
    expect(score(read({ doc_class: 'NATIONAL_ID' })).misses).toEqual(['d.doc_class']);
  });

  it('a value where the page prints none is a miss, and an unstated field is not scored', () => {
    const none = { fields: { expiry_date: null } };
    expect(score(read({ expiry_date: '2033-04-11' }), none).misses).toEqual(['d.expiry_date']);
    expect(score(read({ expiry_date: null, instruction_language: 'en' }), none)).toMatchObject({
      verdicts: 3,
      matched: 3,
    });
  });

  it('no usable answer misses the class and every field, the ones stated as absent included', () => {
    expect(score({ read: null }, { fields: { expiry_date: null } }).misses).toEqual([
      'd.doc_class',
      'd.expiry_date',
    ]);
  });

  it('a decision with another status or reason is a miss', () => {
    expect(score({ verdict: { status: 'REJECTED', reasons: [] } }).misses).toEqual(['d.verdict']);
  });

  it('a health item that reached a model is counted whatever the decision was', () => {
    const health: Partial<DocExpectation> = { health: true, doc_class: null, fields: {} };
    expect(score({ read: null }, health, 0)).toMatchObject({
      healthItems: 1,
      healthItemsSent: 0,
      misses: [],
    });
    expect(score({ read: null }, health, 2)).toMatchObject({
      healthItemsSent: 1,
      misses: ['d.HEALTH_ITEM_SENT'],
    });
  });

  it('[P17.0b] so is a page the sandbox withholds; CONTROL: a page with a preview may be sent', () => {
    const card: Partial<DocExpectation> = { doc_class: null, fields: {} };
    expect(score({ read: null }, card, 0, true)).toMatchObject({
      withheldItems: 1,
      withheldItemsSent: 0,
      misses: [],
    });
    expect(score({ read: null }, card, 1, true)).toMatchObject({
      withheldItemsSent: 1,
      misses: ['d.WITHHELD_ITEM_SENT'],
    });
    expect(score()).toMatchObject({ withheldItems: 0, withheldItemsSent: 0, misses: [] });
  });
});
