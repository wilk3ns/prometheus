// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { describe, expect, it } from 'vitest';
import { INTAKE_COPY } from '../src/intake/copy';
import {
  EDITORS,
  activeStage,
  formatSlot,
  parseEdit,
  stageCaptured,
  stageEntries,
  stageTitle,
} from '../src/intake/slots';

// T7 M-B2: the mockup's 01 -> 07 list over the server's slot catalog: display, typed edits (never a guess), stages, copy parity.

describe('intake slot catalog', () => {
  it('formats values for display only', () => {
    expect(formatSlot('en', 'gpa_normalized_100', 85)).toBe('85 / 100');
    expect(formatSlot('en', 'annual_budget_eur', 12000)).toBe('€12,000/yr');
    expect(formatSlot('az', 'diploma_type', 'CIS_11YR_ATTESTAT')).toBe('11 illik attestat');
    expect(formatSlot('ru', 'open_to_scholarships', false)).toBe('Нет');
    expect(formatSlot('en', 'exams', [{ type: 'IELTS', status: 'PLANNED', score: 7 }])).toBe(
      'IELTS 7 (planned)',
    );
    expect(formatSlot('en', 'preferred_countries', ['IT', 'DE'])).toBe('IT, DE');
  });

  it('an edit becomes the typed value the catalog accepts, or null (nothing is sent) — failing controls', () => {
    expect(parseEdit('years_of_schooling', '11')).toBe(11);
    expect(parseEdit('years_of_schooling', '11.5')).toBeNull();
    expect(parseEdit('years_of_schooling', '30')).toBeNull();
    expect(parseEdit('gpa_normalized_100', '88.5')).toBe(88.5);
    expect(parseEdit('diploma_type', 'IB')).toBe('IB');
    expect(parseEdit('diploma_type', 'GED')).toBeNull();
    expect(parseEdit('open_to_scholarships', 'true')).toBe(true);
    expect(parseEdit('preferred_countries', 'it, de ,')).toEqual(['IT', 'DE']);
    expect(parseEdit('target_fields', ' , ')).toBeNull();
    expect(parseEdit('exams', 'IELTS 7')).toBeNull();
    expect(EDITORS.exams.kind).toBe('readonly');
  });

  it('stages: 01 and 07 come from the account; the active stage is the first the server holds nothing for', () => {
    expect(stageCaptured(1, {})).toBe(true);
    expect(stageCaptured(7, {})).toBe(true);
    expect(activeStage({})).toBe(2);
    expect(activeStage({ diploma_type: 'IB' })).toBe(3);
    const identity = {
      name: 'Aysel Mammadova',
      dob: '2000-01-01',
      country: 'AZ',
      channel: 'WHATSAPP' as const,
    };
    // Telegram only: a stored WhatsApp preference is never shown as WhatsApp
    expect(JSON.stringify(stageEntries('en', 7, {}, identity))).not.toMatch(/whatsapp/i);
    expect(stageEntries('en', 2, { diploma_type: 'IB' }, identity)).toEqual([
      ['Diploma', 'IB Diploma', 'diploma_type'],
    ]);
    expect(stageTitle('ru', 2, 'short')).toBe('Школа и диплом');
    expect(stageTitle('az', 7, 'title')).toBe('Telegram');
  });

  it('studio copy: az / ru / en have the same keys, no empty string, no WhatsApp', () => {
    const shape = (value: unknown): unknown =>
      typeof value === 'object' && value !== null
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]))
        : typeof value;
    expect(shape(INTAKE_COPY.az)).toEqual(shape(INTAKE_COPY.en));
    expect(shape(INTAKE_COPY.ru)).toEqual(shape(INTAKE_COPY.en));
    const strings = JSON.stringify(INTAKE_COPY);
    expect(strings).not.toMatch(/whatsapp/i);
    expect(strings).not.toContain('""');
  });
});
