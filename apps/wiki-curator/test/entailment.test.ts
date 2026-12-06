import { describe, expect, it } from 'vitest';
import { dateEntailed, numberEntailed, numbersInQuote, valueEntailment } from '../src/curator/entailment.js';

describe('[T3-G8] Q2 value entailment (numbers, ISO dates; booleans / enums not checked)', () => {
  it('normalises thousands separators and currency symbols', () => {
    expect(numberEntailed(5520, '€ 5 520 per year')).toBe(true);
    expect(numberEntailed(5520, 'EUR 5,520 per year')).toBe(true);
    expect(numberEntailed(5520, 'fee: 5.520 €')).toBe(true);
    expect(numberEntailed(5520, 'fee 5 520')).toBe(true);
    expect(numberEntailed(6.5, 'IELTS 6.5 or higher')).toBe(true);
    expect(numberEntailed(6.5, 'IELTS 6,5')).toBe(true);
  });

  it('a real quote never backs a different number (the € 5 520 vs 4680 case)', () => {
    expect(numberEntailed(4680, 'Tuition: € 5 520 per year')).toBe(false);
    expect(numberEntailed(520, '€ 5 520')).toBe(false);
    expect(numbersInQuote('2026 2027')).toEqual(expect.arrayContaining([2026, 2027]));
  });

  it('dates need the year plus a month name or a numeric day/month', () => {
    expect(dateEntailed('2027-07-15T23:59:00+02:00', 'Deadline: 15 July 2027')).toBe(true);
    expect(dateEntailed('2027-07-15', 'termin: 15 lipca 2027')).toBe(true);
    expect(dateEntailed('2027-07-15', 'scadenza 15/07/2027')).toBe(true);
    expect(dateEntailed('2027-07-15', 'Deadline: 15 July')).toBe(false);
    expect(dateEntailed('2027-07-15', 'Deadline: 15 June 2027')).toBe(false);
  });

  it('[T4-G8][folded-T3-fix-1] JSON containers are not value-checked (scalar leaves only; no over-quarantine)', () => {
    const english = {
      min_cefr: 'B2',
      accepted_tests: [
        { exam: 'IELTS_ACADEMIC', min_score: 6.5, valid_from: null },
        { exam: 'TOEFL_IBT', min_score: 87, valid_from: null },
      ],
    };
    expect(valueEntailment(english, 'Applicants must hold an English B2 certificate.')).toBe('NOT_CHECKED');
    expect(valueEntailment({ deadline: '2027-07-15' }, 'Applications close in summer')).toBe('NOT_CHECKED');
    expect(valueEntailment([6.5, 87], 'IELTS or TOEFL')).toBe('NOT_CHECKED');
    // a scalar leaf cited on its own path is still checked
    expect(valueEntailment(6.5, 'IELTS Academic 6.5')).toBe('ENTAILED');
    expect(valueEntailment(6.5, 'IELTS Academic 5.5')).toBe('NOT_ENTAILED');
    expect(valueEntailment('2027-07-15', 'Applications close in summer')).toBe('NOT_ENTAILED');
  });

  it('booleans and enums are left to quote presence + Agent B (negated prose is never false-quarantined)', () => {
    expect(valueEntailment(false, 'Payment by credit card is currently unavailable')).toBe('NOT_CHECKED');
    expect(valueEntailment('MASTER', 'Laurea Magistrale')).toBe('NOT_CHECKED');
  });
});
