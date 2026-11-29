import { fileURLToPath } from 'node:url';
import { IntakeChatResult, type Locale } from '@prometheus/contracts';
import { cassetteKey, cassetteMaterialFor, type Cassette } from '@prometheus/ai';
import { intakeChatVars } from '../../src/modules/intake/index.js';

/**
 * Deterministic chat-intake scenarios ([T3-G6]). A fresh applicant (no slots yet) sends one message; the scripted
 * RTE-intake.chat reply extracts every matcher slot. Profiles mirror the T2 Gate 7 golden profiles P1 (PoliMi MSc)
 * and P2 (WUT BSc, <18; budget raised to EUR 12,000 so the CS Networks programme itself is affordable). `synthesizeIntakeCassettes()` builds the replay cassettes with the SAME template variables
 * the router adapter sends, so the committed cassettes key exactly to the live calls.
 */
export const CASSETTE_DIR = fileURLToPath(new URL('../../../../cassettes/', import.meta.url));

export interface ChatScenario {
  readonly name: 'polimi' | 'wut';
  readonly language: Locale;
  readonly text: string;
  readonly reply: string;
  readonly patches: ReadonlyArray<{ readonly key: string; readonly value: unknown }>;
}

export const CHAT_SCENARIOS: Readonly<Record<'polimi' | 'wut', ChatScenario>> = {
  polimi: {
    name: 'polimi',
    language: 'en',
    text:
      'I am finishing a BSc in computer science at ADA in Baku (4 years, 15 years of schooling, all in English), ' +
      'graduating June 2027 with GPA 84/100. I want an MSc in computer science for fall 2027, any country, ' +
      'budget 2000 EUR per year, open to scholarships, no exams yet, family income unknown.',
    reply: 'Thanks! I have your academic profile. Is there anything you would like to change?',
    patches: [
      { key: 'diploma_country', value: 'AZ' },
      { key: 'diploma_type', value: 'BACHELOR_DEGREE' },
      { key: 'years_of_schooling', value: 15 },
      { key: 'diploma_status', value: 'IN_PROGRESS' },
      { key: 'expected_diploma_month', value: '2027-06' },
      { key: 'prior_instruction_language', value: 'en' },
      { key: 'prior_emi_pct', value: 100 },
      { key: 'prior_field_code', value: 'CS_IT' },
      { key: 'gpa_normalized_100', value: 84 },
      { key: 'target_degree', value: 'MASTER' },
      { key: 'target_season', value: '2027-FALL' },
      { key: 'target_fields', value: ['computer science'] },
      { key: 'preferred_countries', value: [] },
      { key: 'instruction_languages', value: ['en'] },
      { key: 'annual_budget_eur', value: 2000 },
      { key: 'open_to_scholarships', value: true },
      { key: 'household_income_under_25k_eur', value: 'UNKNOWN' },
      { key: 'exams', value: [] },
    ],
  },
  wut: {
    name: 'wut',
    language: 'en',
    text:
      'I am in 11th grade at a Russian-sector school in Baku, attestat in June 2027, GPA 88, math 95, IELTS ' +
      'Academic 6.5 already. I want a BSc in computer science or engineering for fall 2027, 12000 EUR per year, ' +
      'no scholarships needed, family income unknown.',
    reply: 'Great, your profile is ready. Shall I show your matching universities?',
    patches: [
      { key: 'diploma_country', value: 'AZ' },
      { key: 'diploma_type', value: 'CIS_11YR_ATTESTAT' },
      { key: 'years_of_schooling', value: 11 },
      { key: 'diploma_status', value: 'IN_PROGRESS' },
      { key: 'expected_diploma_month', value: '2027-06' },
      { key: 'prior_instruction_language', value: 'ru' },
      { key: 'prior_emi_pct', value: 0 },
      { key: 'prior_field_code', value: 'STEM_QRUP_1' },
      { key: 'gpa_normalized_100', value: 88 },
      { key: 'math_grade_100', value: 95 },
      { key: 'target_degree', value: 'BACHELOR' },
      { key: 'target_season', value: '2027-FALL' },
      { key: 'target_fields', value: ['computer science', 'engineering'] },
      { key: 'preferred_countries', value: [] },
      { key: 'instruction_languages', value: ['en'] },
      { key: 'annual_budget_eur', value: 12000 },
      { key: 'open_to_scholarships', value: false },
      { key: 'household_income_under_25k_eur', value: 'UNKNOWN' },
      { key: 'exams', value: [{ type: 'IELTS_ACADEMIC', status: 'OBTAINED', score: 6.5 }] },
    ],
  },
};

export function synthesizeIntakeCassettes(): Cassette[] {
  return Object.values(CHAT_SCENARIOS).map((s) => {
    const material = cassetteMaterialFor(
      {
        route: 'RTE-intake.chat',
        vars: intakeChatVars(s.language, {}),
        untrusted: [{ kind: 'user', url: 'about:applicant-chat', text: s.text }],
      },
      'oa.mini',
    );
    const text = JSON.stringify(IntakeChatResult.parse({ reply: s.reply, slot_patches: s.patches }));
    return {
      key: cassetteKey(material),
      material,
      note: `intake-chat ${s.name}: first turn of a fresh applicant (RTE-intake.chat, oa.mini)`,
      response: { kind: 'GENERATE', text, inputTokens: 1_200, outputTokens: 400 },
    };
  });
}
