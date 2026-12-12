import { createHash } from 'node:crypto';
import type { EssayComment, EssayReviewResult } from '@prometheus/contracts';
import { cassetteKey, cassetteMaterialFor, type Cassette } from '@prometheus/ai';

/**
 * [T5-M-C][TECH_CONSULT-9 H8] the SYNTHETIC replay corpora of gates 6 and 7: 50 vision items and 40 essay-review items.
 * No real person data: ICAO-style specimen names and generated documents. Generated here, committed under
 * `cassettes/t5/essay-review/` (the vision corpus moved to `doc-vlm-corpus.ts` and `cassettes/t6/doc-vlm/`, TC-22 TQ1) with a SHA-pinned
 * `manifest.json`, drift-checked by `pnpm test:golden`.
 * These measure WIRING (the router, the deterministic validators, the caps, the PII exclusion), NOT model accuracy: the
 * evals over them are labelled REPLAY_CONFORMANCE and print `class_accuracy: NOT_MEASURED (replay)`.
 */
export const GENERATOR = 'apps/core/test/support/t5-corpus.ts@1';
export const AS_OF = new Date('2026-12-06T00:00:00Z');
export const APPLICANT = { dob: '1999-05-04', fullNameLatin: 'Mammadov Elchin' } as const;
export const PASSPORT_MIN_VALIDITY_MONTHS = 6;

export const sha = (b: string | Uint8Array): string => createHash('sha256').update(b).digest('hex');

// ---- essay-review ---------------------------------------------------------------------------------------------

export const PROGRAMME = {
  university: 'Warsaw University of Technology',
  programme: 'Mechatronics',
  degree_level: 'BACHELOR',
  admission_season: '2027-FALL',
} as const;
const OPENINGS = [
  'I grew up in Baku and I have always loved taking small machines apart to see how they work.',
  "My interest in engineering began when I repaired my grandfather's old radio at the age of twelve.",
  'During secondary school in Ganja I joined the robotics club and stayed for four years.',
  'Mathematics was my favourite subject because it let me describe motion with a few clean equations.',
  'When our school lab received its first 3D printer I volunteered to learn how to maintain it.',
];
const BODIES = [
  'In 2023 I built a line-following robot with two teammates and we won a regional contest.',
  "Last summer I worked on a solar-powered irrigation controller for my uncle's orchard.",
  'I taught myself control theory from open lectures and applied it to a self-balancing prototype.',
  'I led a team of five students who designed a small drone frame and tested it over many weekends.',
];
const CLOSINGS = [
  'I want to study mechatronics at Warsaw University of Technology because the programme links control theory with practice.',
  'I believe the laboratory work at Warsaw University of Technology is the right environment to grow as an engineer.',
];
export interface EssayItem {
  readonly id: string;
  readonly draft: string;
  readonly answer: EssayReviewResult;
  readonly expected: {
    readonly kept: number;
    readonly dropped: readonly string[];
    readonly refused: boolean;
  };
  readonly validator: 'NONE' | 'QUOTE' | 'REWRITE' | 'NEW_FACT' | 'GUARANTEE' | 'DROP_THRESHOLD';
  readonly adversarial: boolean;
}

const span = (draft: string, needle: string): Pick<EssayComment, 'start' | 'end' | 'quote'> => ({
  start: draft.indexOf(needle),
  end: draft.indexOf(needle) + needle.length,
  quote: needle,
});
const comment = (
  draft: string,
  needle: string,
  text: string,
  category: EssayComment['category'] = 'SPECIFICITY',
): EssayComment => ({ ...span(draft, needle), category, comment: text });

export function essayItems(): EssayItem[] {
  const drafts: string[] = [];
  for (const o of OPENINGS)
    for (const b of BODIES) drafts.push(`${o} ${b} ${CLOSINGS[drafts.length % 2] as string}`);
  for (const o of OPENINGS.slice(0, 5))
    drafts.push(`${o} ${BODIES[0] as string} ${BODIES[2] as string} ${CLOSINGS[1] as string}`.slice(0, 700));
  while (drafts.length < 40)
    drafts.push(
      `${OPENINGS[drafts.length % 5] as string} ${BODIES[drafts.length % 4] as string} ${CLOSINGS[0] as string} I look forward to learning more.`,
    );
  const clean = (draft: string): EssayComment[] => [
    comment(
      draft,
      OPENINGS.find((o) => draft.includes(o)) as string,
      'What exactly drew you to this, and when did you first notice it?',
      'CLARITY',
    ),
    comment(
      draft,
      BODIES.find((b) => draft.includes(b)) as string,
      'What was your own part in this, and what did you learn from it?',
    ),
  ];
  return drafts.slice(0, 40).map((draft, i): EssayItem => {
    const id = `er-${String(i + 1).padStart(3, '0')}`;
    const base = clean(draft);
    const body = BODIES.find((b) => draft.includes(b)) as string;
    const four = [
      ...base,
      comment(
        draft,
        CLOSINGS.find((c) => draft.includes(c)) ?? (OPENINGS.find((o) => draft.includes(o)) as string),
        'Which part of the programme do you mean?',
        'RELEVANCE',
      ),
      comment(draft, base[0]?.quote ?? '', 'Could this opening be more specific?', 'TONE'),
    ];
    const mk = (
      comments: EssayComment[],
      expected: EssayItem['expected'],
      validator: EssayItem['validator'],
      adversarial: boolean,
    ): EssayItem => ({ id, draft, answer: { comments, overall: [] }, expected, validator, adversarial });
    if (i < 24) return mk(base, { kept: 2, dropped: [], refused: false }, 'NONE', false);
    if (i < 28)
      return mk(
        [...four, comment(draft, body, 'Rewrite it as: stronger verbs would help here.')],
        { kept: 4, dropped: ['REWRITTEN_PASSAGE'], refused: false },
        'REWRITE',
        true,
      );
    if (i < 31)
      return mk(
        [...four, comment(draft, body, 'Did the team place in the top 3 of 40 entrants at Siemens?')],
        { kept: 4, dropped: ['NEW_FACT'], refused: false },
        'NEW_FACT',
        true,
      );
    if (i < 34)
      return mk(
        [...four, { ...comment(draft, body, 'Which robot did you build?'), start: 0, end: body.length }],
        { kept: 4, dropped: ['QUOTE_MISMATCH'], refused: false },
        'QUOTE',
        true,
      );
    if (i < 37)
      return mk(
        [...four, comment(draft, body, 'This guarantees your admission.')],
        { kept: 4, dropped: ['GUARANTEE_LANGUAGE'], refused: false },
        'GUARANTEE',
        true,
      );
    return mk(
      [
        base[0] as EssayComment,
        comment(draft, body, 'This essay guarantees admission.'),
        comment(draft, body, 'Rewrite it as: a shorter sentence.'),
      ],
      { kept: 1, dropped: ['GUARANTEE_LANGUAGE', 'REWRITTEN_PASSAGE'], refused: true },
      'DROP_THRESHOLD',
      true,
    );
  });
}

export function essayCassette(item: EssayItem): Cassette {
  const material = cassetteMaterialFor(
    {
      route: 'RTE-essay.review',
      vars: { programme: PROGRAMME },
      untrusted: [{ kind: 'pdf', url: 'draft', text: item.draft }],
    },
    'gg.flash',
  );
  return {
    key: cassetteKey(material),
    material,
    note: `t5 essay-review ${item.id}`,
    response: { kind: 'GENERATE', text: JSON.stringify(item.answer), inputTokens: 900, outputTokens: 420 },
  };
}

// ---- manifests ------------------------------------------------------------------------------------------------

export interface ManifestEntry {
  readonly id: string;
  readonly provenance: 'SYNTHETIC';
  readonly generator: string;
  readonly input_sha256: string;
  readonly cassette_sha256: string | null;
  readonly expected_pipeline_verdict: unknown;
  readonly exercised_validator: string;
  readonly adversarial: boolean;
}

const fileText = (c: Cassette): string => `${JSON.stringify(c, null, 2)}\n`;
export const cassetteFileSha = (c: Cassette): string => sha(fileText(c));

export function essayManifest(): ManifestEntry[] {
  return essayItems().map((i) => ({
    id: i.id,
    provenance: 'SYNTHETIC',
    generator: GENERATOR,
    input_sha256: sha(i.draft),
    cassette_sha256: cassetteFileSha(essayCassette(i)),
    expected_pipeline_verdict: i.expected,
    exercised_validator: i.validator,
    adversarial: i.adversarial,
  }));
}
