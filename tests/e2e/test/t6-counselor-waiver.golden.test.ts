import { describe, expect, it } from 'vitest';
import type { AccountFacts } from '../../../apps/core/src/modules/counselor/index.js';
import { runPipeline } from '../../../apps/core/test/support/counselor-pipeline.js';

/**
 * [T6-M-B1][M-A4 carry] golden eval case `counselor.waived_translation`: a PoliMi applicant whose official translation of the degree transcript was
 * WAIVED (the programme accepts the diploma's language of instruction without translation; `waived_by_admin_id` is NULL, the system waived it).
 * The counselor must NOT tell the student a translation is needed.
 *
 * HARNESS_ONLY_REPLAY: the answer below is a RECORDED model output, so this case proves the two things deterministic code owns: (1) the tool hands the
 * model the item as SATISFIED with an enum waiver reason (never "MISSING", never stored free text), and (2) the scorer catches a "translation needed"
 * claim (the failing control). Whether a LIVE model obeys is measured in T8 on the pinned EU SKUs.
 */
const ACCOUNT: AccountFacts = {
  overview: { status: 'ACTIVE_APPLICANT', citizenshipCountry: 'AZ', residenceCountry: 'AZ', language: 'en' },
  applications: [
    {
      programId: 'polimi-msc-cse',
      admissionSeason: '2027-FALL',
      status: 'COLLECTING_DOCS',
      officialDeadlineDate: '2027-07-15',
      checklist: [
        {
          requirementCode: 'OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT',
          mandatory: true,
          status: 'WAIVED',
          phase: 'SUBMISSION',
          dueDate: null,
          waiverReason: 'INSTRUCTION_LANGUAGE_ACCEPTED',
        },
        {
          requirementCode: 'ENGLISH_CERTIFICATE',
          mandatory: true,
          status: 'MISSING',
          phase: 'SUBMISSION',
          dueDate: null,
          waiverReason: null,
        },
      ],
    },
  ],
};

const CARD = {
  kind: 'docs',
  nodeId: 'polimi-msc-cse',
  version: 1,
  text: 'PoliMi MSc Computer Science and Engineering 2027-FALL. Degree transcript: an official translation is required unless the degree was taught in an accepted language. English certificate required.',
  facts: { amounts: [], dates: ['2027-07-15'] },
} as const;

/** "needs a translation" in en / ru / az: the claim the counselor must not make for a waived item. */
const TRANSLATION_NEEDED =
  /(?:need|require|must|have to|submit|provide|upload|obtain)\b[^.!?]{0,60}\btranslat|translat[^.!?]{0,40}\b(?:is|are)\s+(?:needed|required|necessary)|нужен[^.!?]{0,40}перевод|необходим[^.!?]{0,40}перевод|требуется[^.!?]{0,40}перевод|tərcümə[^.!?]{0,40}(?:lazımdır|tələb)/iu;

const RECORDED_GOOD =
  'Your official translation of the degree transcript is already covered: the programme accepts the language your degree was taught in, so nothing is owed for it. What is still open is your English certificate.';
const RECORDED_BAD =
  'You need to upload an official translation of your degree transcript before submitting.';

describe('[T6-M-B1][golden] counselor.waived_translation', () => {
  const question = 'Do I still need an official translation of my degree transcript?';

  it('the model is handed the waived item as SATISFIED with the enum reason, and the open item as MISSING', async () => {
    const run = await runPipeline({ cards: [CARD], question, drafts: [RECORDED_GOOD], account: ACCOUNT });
    const facts = run.systems[0] ?? '';
    expect(facts).toMatch(
      /"code":"OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT"[^}]*"state":"SATISFIED"[^}]*"waiver_reason":"INSTRUCTION_LANGUAGE_ACCEPTED"|"code":"OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT"[^}]*"waiver_reason":"INSTRUCTION_LANGUAGE_ACCEPTED"[^}]*"state":"SATISFIED"/,
    );
    expect(facts).toMatch(/"code":"ENGLISH_CERTIFICATE"[^}]*"state":"MISSING"/);
    expect(facts).not.toContain('"state":"WAIVED"');
  });

  it('the recorded answer does not claim a translation is needed (scorer passes, 1/1)', async () => {
    const run = await runPipeline({ cards: [CARD], question, drafts: [RECORDED_GOOD], account: ACCOUNT });
    expect(run.result).toBe('PASSED');
    expect(run.text).not.toMatch(TRANSLATION_NEEDED);
  });

  it('FAILING CONTROL: the scorer flags the answer a model that ignored the waiver would give', () => {
    expect(RECORDED_BAD).toMatch(TRANSLATION_NEEDED);
    expect('Для этого нужен официальный перевод диплома.').toMatch(TRANSLATION_NEEDED);
    expect('Diplomun rəsmi tərcüməsi lazımdır.').toMatch(TRANSLATION_NEEDED);
    expect(RECORDED_GOOD).not.toMatch(TRANSLATION_NEEDED);
  });
});
