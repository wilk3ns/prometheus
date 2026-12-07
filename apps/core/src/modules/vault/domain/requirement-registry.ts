import type { DocClass } from '@prometheus/contracts';

/**
 * The requirement registry (ENG-T6 TECH_CONSULT-18 3.1, content ratified H-2): pure data that says how the vault HANDLES the document
 * of every known Wiki requirement code. It replaces token heuristics: an unknown code is never guessed, it is UNCLASSIFIED (withheld
 * from every model, a P1 for engineering), and the identity tokens of the old heuristic no longer decide anything.
 *
 * Changing a row is a governance PR (a downgrade from HUMAN_ONLY / HEALTH_ART9 needs Legal sign-off) that bumps
 * {@link REQUIREMENT_REGISTRY_VERSION}; the frozen snapshot test moves with it. `expected` classes never enter the VLM prompt (the
 * model stays blind): they are compared in the deterministic judge stage after the model answered.
 */
export const REQUIREMENT_REGISTRY_VERSION = 1;

export type RegistryHandling =
  | { readonly kind: 'PASSPORT' }
  | { readonly kind: 'TEXT' }
  | { readonly kind: 'PORTRAIT_PHOTO' }
  | { readonly kind: 'GENERAL_VLM'; readonly expected: readonly DocClass[] }
  | { readonly kind: 'HUMAN_ONLY' }
  | { readonly kind: 'HEALTH_ART9' }
  | { readonly kind: 'UNCLASSIFIED'; readonly healthLike: boolean };

const PASSPORT: RegistryHandling = { kind: 'PASSPORT' };
const TEXT: RegistryHandling = { kind: 'TEXT' };
const PHOTO: RegistryHandling = { kind: 'PORTRAIT_PHOTO' };
const HUMAN: RegistryHandling = { kind: 'HUMAN_ONLY' };
const HEALTH: RegistryHandling = { kind: 'HEALTH_ART9' };
const vlm = (...expected: DocClass[]): RegistryHandling => ({ kind: 'GENERAL_VLM', expected });

/** One row per known code. The ONLY file that changes when a registry row does. */
const ROWS = {
  PASSPORT: PASSPORT,
  PASSPORT_BIO: PASSPORT,
  PASSPORT_PHOTO: PHOTO,
  PHOTO: PHOTO,
  STUDENT_PHOTO: PHOTO,
  CV_RESUME: TEXT,
  MOTIVATION_LETTER: TEXT,
  SOP: TEXT,
  HIGH_SCHOOL_CERT_FINAL: vlm('DIPLOMA', 'CERTIFICATE', 'TRANSCRIPT'),
  TRANSCRIPT_OF_RECORDS: vlm('TRANSCRIPT', 'DIPLOMA', 'CERTIFICATE'),
  HAGUE_APOSTILLE_ON_ATTESTAT: vlm('CERTIFICATE', 'DIPLOMA'),
  ELIGIBILITY_STATEMENT: vlm('LETTER', 'CERTIFICATE'),
  NAWA_RECOGNITION_STATEMENT: vlm('CERTIFICATE', 'LETTER'),
  ONLINE_ENTRANCE_INTERVIEW_PASS: vlm('LETTER', 'CERTIFICATE', 'OTHER'),
  APP_FEE_PROOF_85_PLN: vlm('OTHER', 'LETTER'),
  TUITION_WIRE_RECEIPT: vlm('OTHER', 'LETTER'),
  BACHELOR_DIPLOMA_OR_ENROLLMENT: vlm('DIPLOMA', 'CERTIFICATE', 'LETTER'),
  BACHELOR_TRANSCRIPT: vlm('TRANSCRIPT', 'CERTIFICATE'),
  OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT: vlm('TRANSCRIPT', 'DIPLOMA', 'CERTIFICATE'),
  CGPA_STATEMENT: vlm('CERTIFICATE', 'LETTER', 'TRANSCRIPT'),
  COURSE_DESCRIPTIONS_SYLLABUS: vlm('OTHER', 'TRANSCRIPT', 'LETTER', 'CERTIFICATE'),
  RECOMMENDATION_LETTER: vlm('LETTER'),
  GRE_GENERAL: vlm('CERTIFICATE', 'OTHER'),
  // language certificates carry the holder's portrait (IELTS TRF): a person looks at them
  ENGLISH_B2_CERTIFICATE: HUMAN,
  ENGLISH_CERT_OR_EMI_LETTER: HUMAN,
  ALL_ORIGINAL_DOCS_AND_VISA: HUMAN,
  MINOR_PARENTAL_CONSENT_WUT: HUMAN,
  NFZ_PARENT_CONSENT: HUMAN,
  NAWA_SYRENA_GUARDIAN_DECLARATION: HUMAN,
  OCCUPATIONAL_MEDICAL_EXAM: HEALTH,
  MEDICAL_CERTIFICATE: HEALTH,
  VACCINATION_RECORD: HEALTH,
  DISABILITY_CERT: HEALTH,
} as const satisfies Readonly<Record<string, RegistryHandling>>;

function deepFreeze<T extends object>(value: T): T {
  for (const child of Object.values(value))
    if (typeof child === 'object' && child !== null) deepFreeze(child);
  return Object.freeze(value);
}

/**
 * The registry, deep-frozen (map, rows and the `expected` arrays): no caller, test or environment can add or change a row at runtime.
 * `ZZ_`-prefixed codes are reserved for tests of the UNKNOWN-code path and must never be registered.
 */
export const REQUIREMENT_REGISTRY: Readonly<typeof ROWS> = deepFreeze(ROWS);

/** A requirement code the registry knows: the type of every code a test corpus may declare. */
export type RegisteredRequirementCode = keyof typeof ROWS;

/** The only tokens that make an UNKNOWN code health-like (they are treated as HEALTH_ART9 for the upload gate). */
const HEALTH_TOKENS: readonly string[] = Object.freeze([
  'MEDICAL',
  'HEALTH',
  'VACCINATION',
  'VACCINE',
  'HIV',
  'TB',
  'TUBERCULOSIS',
  'DISABILITY',
]);

const isHealthToken = (token: string): boolean => HEALTH_TOKENS.includes(token);

/** Registry lookup; a miss is UNCLASSIFIED (never a guess), `healthLike` from the health tokens only. */
export function registryHandlingOf(requirementCode: string): RegistryHandling {
  const known: RegistryHandling | undefined = Object.hasOwn(REQUIREMENT_REGISTRY, requirementCode)
    ? REQUIREMENT_REGISTRY[requirementCode as RegisteredRequirementCode]
    : undefined;
  if (known !== undefined) return known;
  return { kind: 'UNCLASSIFIED', healthLike: requirementCode.split('_').some(isHealthToken) };
}
