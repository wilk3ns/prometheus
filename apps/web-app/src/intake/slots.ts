import type { SlotKey } from '@prometheus/contracts';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { MOCKUP_CALL, type MockupCallKey } from '../mockup/call-copy';
import { INTAKE_COPY } from './copy';

/**
 * The mockup's 01 -> 07 question list over the SERVER's slot catalog (contracts `SLOT_SCHEMAS`, ENG-T3 §4.3). The mockup's sample stages
 * become: 01 identity (from the Profile Gate: name, birthday, citizenship; read-only here), 02 schooling, 03 grades, 04 exams, 05 goals
 * and budget, 06 open preferences, 07 the delivery channel (the account's `preferred_channel`; Telegram only, read-only). A stage counts as
 * captured once the server holds any of its slots. Values are formatted for display only; every edit is sent as the typed value the
 * catalog accepts (the server re-validates it; a refusal is shown, never guessed around).
 */

export type StageId = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export const STAGE_IDS: readonly StageId[] = [1, 2, 3, 4, 5, 6, 7];

export const STAGE_SLOTS: Readonly<Record<2 | 3 | 4 | 5 | 6, readonly SlotKey[]>> = {
  2: [
    'diploma_country',
    'diploma_type',
    'years_of_schooling',
    'diploma_status',
    'expected_diploma_month',
    'prior_instruction_language',
    'prior_emi_pct',
  ],
  3: ['gpa_normalized_100', 'prior_field_code', 'math_grade_100'],
  4: ['exams'],
  5: [
    'target_degree',
    'target_season',
    'target_fields',
    'preferred_countries',
    'instruction_languages',
    'annual_budget_eur',
    'open_to_scholarships',
    'household_income_under_25k_eur',
    'monthly_living_budget_eur',
  ],
  6: ['unstructured_preferences'],
};

/** The mockup's own label for a slot, where its sample stages name one. */
const MOCKUP_LABEL: Partial<Record<SlotKey, MockupCallKey>> = {
  diploma_type: 'slotLabels.diploma',
  diploma_status: 'slotLabels.status',
  prior_instruction_language: 'slotLabels.instruction',
  gpa_normalized_100: 'slotLabels.gpa',
  prior_field_code: 'slotLabels.track',
  math_grade_100: 'slotLabels.math',
  exams: 'slotLabels.standardized',
  target_degree: 'slotLabels.target',
  target_fields: 'slotLabels.target',
  preferred_countries: 'slotLabels.countries',
  annual_budget_eur: 'slotLabels.budget',
  unstructured_preferences: 'slotLabels.preference',
};

export function slotLabel(locale: UiLocale, key: SlotKey): string {
  const mock = MOCKUP_LABEL[key];
  if (mock !== undefined) return MOCKUP_CALL[locale][mock];
  return INTAKE_COPY[locale].labels[key] ?? key;
}

export type SlotMap = Partial<Record<SlotKey, unknown>>;

/** How a slot is edited: a select over the catalog's values, a number, a month, or text (lists: comma separated). */
export type Editor =
  | { readonly kind: 'select'; readonly options: readonly string[] }
  | { readonly kind: 'number'; readonly min: number; readonly max: number }
  | { readonly kind: 'text'; readonly list: boolean; readonly upper?: boolean }
  | { readonly kind: 'readonly' };

export const EDITORS: Readonly<Record<SlotKey, Editor>> = {
  diploma_country: { kind: 'text', list: false, upper: true },
  diploma_type: {
    kind: 'select',
    options: ['CIS_11YR_ATTESTAT', 'BACHELOR_DEGREE', 'UNI_1YR_COMPLETED', 'IB', 'A_LEVEL'],
  },
  years_of_schooling: { kind: 'number', min: 9, max: 20 },
  diploma_status: { kind: 'select', options: ['ISSUED', 'IN_PROGRESS'] },
  expected_diploma_month: { kind: 'text', list: false },
  prior_instruction_language: { kind: 'select', options: ['az', 'ru', 'en', 'tr'] },
  prior_emi_pct: { kind: 'number', min: 0, max: 100 },
  prior_field_code: { kind: 'text', list: false, upper: true },
  gpa_normalized_100: { kind: 'number', min: 0, max: 100 },
  math_grade_100: { kind: 'number', min: 0, max: 100 },
  target_degree: { kind: 'select', options: ['BACHELOR', 'MASTER'] },
  target_season: { kind: 'text', list: false, upper: true },
  target_fields: { kind: 'text', list: true },
  preferred_countries: { kind: 'text', list: true, upper: true },
  instruction_languages: { kind: 'text', list: true },
  annual_budget_eur: { kind: 'number', min: 0, max: 1_000_000 },
  open_to_scholarships: { kind: 'select', options: ['true', 'false'] },
  household_income_under_25k_eur: { kind: 'select', options: ['YES', 'NO', 'UNKNOWN'] },
  monthly_living_budget_eur: { kind: 'number', min: 0, max: 100_000 },
  exams: { kind: 'readonly' },
  unstructured_preferences: { kind: 'text', list: true },
};

/** A scalar slot value as text (objects are never stringified: they have their own formatter). */
const scalar = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';

const eur = (n: number): string => `€${new Intl.NumberFormat('en-US').format(n)}`;

/** A slot value as the ledger shows it (display only). */
/** A key the server reported (`slot_patches` carries plain strings) that is one of the catalog's slots. */
export const isSlotKey = (key: string): key is SlotKey => Object.hasOwn(EDITORS, key);

export function formatSlot(locale: UiLocale, key: SlotKey, value: unknown): string {
  const copy = INTAKE_COPY[locale];
  const word = (v: unknown): string => copy.values[scalar(v)] ?? scalar(v);
  if (value === undefined || value === null) return '';
  switch (key) {
    case 'gpa_normalized_100':
    case 'math_grade_100':
      return `${scalar(value)} / 100`;
    case 'prior_emi_pct':
      return `${scalar(value)}%`;
    case 'annual_budget_eur':
      return `${eur(Number(value))}${copy.perYear}`;
    case 'monthly_living_budget_eur':
      return `${eur(Number(value))}${copy.perMonth}`;
    case 'exams':
      return Array.isArray(value)
        ? value
            .map((exam: { type?: string; score?: number; status?: string }) =>
              [exam.type, exam.score, exam.status === 'PLANNED' ? `(${copy.planned})` : '']
                .filter((part) => part !== undefined && part !== '')
                .join(' '),
            )
            .join(', ')
        : '';
    case 'instruction_languages':
      return Array.isArray(value) ? value.map(word).join(', ') : word(value);
    default:
      return Array.isArray(value) ? value.map(scalar).join(', ') : word(value);
  }
}

/** The text an editor starts from. */
export function editText(value: unknown): string {
  if (value === undefined || value === null) return '';
  return Array.isArray(value) ? value.map(scalar).join(', ') : scalar(value);
}

/** The typed value an edit sends, or `null` when the text cannot be that slot's type (shown as invalid; nothing is sent). */
export function parseEdit(key: SlotKey, text: string): unknown {
  const editor = EDITORS[key];
  const raw = text.trim();
  if (editor.kind === 'readonly') return null;
  if (editor.kind === 'number') {
    if (!/^-?\d+(\.\d+)?$/.test(raw)) return null;
    const n = Number(raw);
    if (n < editor.min || n > editor.max) return null;
    const integer = !['gpa_normalized_100', 'math_grade_100'].includes(key);
    return integer ? (Number.isInteger(n) ? n : null) : n;
  }
  if (editor.kind === 'select') {
    if (!editor.options.includes(raw)) return null;
    return key === 'open_to_scholarships' ? raw === 'true' : raw;
  }
  const norm = (s: string): string => (editor.upper === true ? s.toUpperCase() : s);
  if (editor.list) {
    const items = raw
      .split(',')
      .map((s) => norm(s.trim()))
      .filter((s) => s !== '');
    return items.length === 0 ? null : items;
  }
  return raw === '' ? null : norm(raw);
}

/** Captured = the server holds any slot of the stage (01 and 07 come from the account and always are). */
export function stageCaptured(stage: StageId, slots: SlotMap): boolean {
  if (stage === 1 || stage === 7) return true;
  return STAGE_SLOTS[stage].some((key) => slots[key] !== undefined);
}

/** The first stage the conversation has not reached yet (the mockup's active row); 7 when everything is captured. */
export function activeStage(slots: SlotMap): StageId {
  return STAGE_IDS.find((stage) => !stageCaptured(stage, slots)) ?? 7;
}

export interface Identity {
  readonly name: string;
  readonly dob: string;
  readonly country: string;
  readonly channel: 'EMAIL' | 'TELEGRAM' | 'WHATSAPP';
}

/** One ledger / rail row: the stage's [label, shown value, slot key | null] entries. */
export function stageEntries(
  locale: UiLocale,
  stage: StageId,
  slots: SlotMap,
  identity: Identity | null,
): readonly (readonly [string, string, SlotKey | null])[] {
  const mock = MOCKUP_CALL[locale];
  if (stage === 1)
    return identity === null
      ? []
      : [
          [mock['slotLabels.name'], identity.name, null],
          [mock['slotLabels.dob'], identity.dob, null],
          [mock['slotLabels.country'], identity.country, null],
        ];
  if (stage === 7) {
    // Telegram only (founder decision 2026-12-15): a stored WhatsApp preference is shown as e-mail, the channel the account has
    const channel =
      identity?.channel === 'TELEGRAM' ? INTAKE_COPY[locale].telegram : mock['phone.emailOnlyLabel'];
    return [[mock['slotLabels.channel'], channel, null]];
  }
  return STAGE_SLOTS[stage]
    .filter((key) => slots[key] !== undefined)
    .map((key) => [slotLabel(locale, key), formatSlot(locale, key, slots[key]), key] as const);
}

export function stageTitle(locale: UiLocale, stage: StageId, variant: 'short' | 'title'): string {
  if (stage === 7) return INTAKE_COPY[locale].channelTitle;
  return MOCKUP_CALL[locale][`stages.${String(stage)}.${variant}` as MockupCallKey];
}
