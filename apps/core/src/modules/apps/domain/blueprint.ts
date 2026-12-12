import type { EquivalencyPolicy } from '@prometheus/contracts';
import { canonicalJson, sha256Hex } from '@prometheus/kernel';
import { DocumentConstraints, strictest, type DocumentConstraints as Constraints } from './constraints.js';

/**
 * The deterministic 4+2 layer merge of WF-02 (ENG-T5 4.1 step 3): zero model calls, zero I/O. Input: the DEEP_VERIFIED
 * wiki nodes of one application (as plain facts read by the infra adapter). Output: a profile-independent
 * {@link BlueprintArtifact} (the same artifact serves every applicant of the same composite key and wiki versions), whose
 * `payload` carries everything the eligibility verdict, the checklist and the portal hand-off need. Nothing here reads a
 * date of birth; the per-applicant parts (minor consents, the verdict) are derived from the artifact and the frozen snapshot.
 */
export const WIKI_LAYERS = [
  'COUNTRY',
  'CITY',
  'ORIGIN_EQUIVALENCY',
  'UNIVERSITY',
  'HOUSING',
  'PROGRAM_SPEC',
] as const;
export type BlueprintLayer = (typeof WIKI_LAYERS)[number];
export type NodeDepth = 'BASELINE' | 'DEEP_VERIFIED' | 'QUARANTINED';

export interface NodeRef {
  readonly layer: BlueprintLayer;
  /** Wiki row id; never a node key; becomes durable only via `toWikiNodeRef` (the app layer mints it: the domain imports nothing durable). */
  readonly nodeId: string;
  /** The composite node key (it encodes citizenship and diploma for some layers): used inside step closures only, never persisted. */
  readonly nodeKey: string;
  readonly version: number;
  readonly depth: NodeDepth;
}

export interface MinorConsentFact {
  readonly code: string;
  readonly authority: string;
  readonly description: string;
  readonly form_url: string | null;
}

export interface BlueprintSources {
  readonly season: string;
  readonly programId: string;
  readonly citizenship: string;
  readonly diplomaOrigin: string;
  readonly diplomaType: string;
  readonly refs: readonly NodeRef[];
  readonly country: { readonly rulesPayload: Readonly<Record<string, unknown>> };
  readonly city: {
    readonly id: string;
    readonly monthlyLivingMinEur: number | null;
    readonly minorConsents: readonly MinorConsentFact[];
  };
  readonly origin: {
    readonly policy: EquivalencyPolicy;
    readonly leadDays: number;
    readonly ruSectorTranslationExempt: boolean;
    readonly paperApostilleAccepted: boolean;
    readonly eApostilleAccepted: boolean;
    readonly minorConsents: readonly MinorConsentFact[];
    readonly legalization: Readonly<Record<string, unknown>>;
  };
  readonly university: {
    readonly id: string;
    readonly portalUrl: string | null;
    readonly sendsEmailNotifications: boolean;
    readonly primaryPortalType: string;
    readonly creditCardAccepted: boolean;
    readonly minorConsents: readonly MinorConsentFact[];
  };
  readonly housing: {
    readonly ratesSeason: string;
    readonly portalUrl: string | null;
    readonly monthlyMinEur: number | null;
    readonly monthlyMaxEur: number | null;
  } | null;
  readonly spec: {
    readonly degreeLevel: string;
    readonly instructionLanguage: string;
    /** `program_season_spec.tuition_annual_eur`: the Wiki's non-EU / CIS annual tuition (int EUR per year). */
    readonly tuitionAnnualEur: number;
    readonly closeAt: string;
    readonly qualifiedDocsDeadlineAt: string | null;
    readonly minGpa100: number | null;
    readonly acceptedPriorFields: { readonly exact: readonly string[]; readonly adjacent: readonly string[] };
    readonly schooling11yrOverride: EquivalencyPolicy | null;
    readonly predictedGradesAccepted: boolean;
    readonly requiredEntranceExams: ReadonlyArray<{
      readonly code: string;
      readonly mandatory: boolean;
      readonly satisfied_by: readonly string[];
      readonly stage: 'PRE_ADMISSION' | 'POST_ADMISSION';
    }>;
    readonly programRequirements: Readonly<Record<string, unknown>>;
  };
}

/**
 * When a document is due. READY_TO_SUBMIT gates ONLY on mandatory SUBMISSION-phase items; later-phase items stay on the checklist
 * (the applicant sees them) but never hold the application back before admission (TC-15 H-3, product decision 2026-12-07).
 */
export type DocumentPhase = 'SUBMISSION' | 'POST_ADMISSION' | 'ON_ARRIVAL';

/** Exact stage key -> phase. An UNKNOWN key is SUBMISSION: it fails closed (the document gates). */
const STAGE_PHASE: Readonly<Record<string, DocumentPhase>> = {
  application_documents: 'SUBMISSION',
  stage_1_entry_application_irk: 'SUBMISSION',
  stage_3_post_qualified_admission_irk: 'POST_ADMISSION',
  stage_4_on_arrival_originals_iso: 'ON_ARRIVAL',
};

export function phaseOf(stage: string, mandatoryStage: unknown): DocumentPhase {
  if (typeof mandatoryStage === 'string' && mandatoryStage.startsWith('POST_APP_')) return 'POST_ADMISSION';
  return STAGE_PHASE[stage] ?? 'SUBMISSION';
}

const MINOR_ONLY = /^age_at_registration\s*<\s*18$/;

/** A `mandatory_if` predicate: only the minor-age one is understood; any other is mandatory (fails closed). */
export function mandatoryFor(
  doc: Pick<BlueprintDocument, 'is_mandatory' | 'mandatory_if'>,
  isMinor: boolean,
): boolean {
  if (!doc.is_mandatory) return false;
  if (typeof doc.mandatory_if === 'string' && MINOR_ONLY.test(doc.mandatory_if.trim())) return isMinor;
  return true;
}

export interface BlueprintDocument {
  readonly requirement_code: string;
  readonly stage: string;
  readonly is_mandatory: boolean;
  readonly phase: DocumentPhase;
  readonly mandatory_if: string | null;
  readonly constraints: Constraints;
}

export interface BlueprintPayload {
  readonly payload_version: 1;
  readonly season: string;
  readonly program_id: string;
  readonly destination_country_iso2: string | null;
  readonly layers: {
    readonly country: Readonly<Record<string, unknown>>;
    readonly city: { readonly id: string; readonly monthly_living_min_eur: number | null };
    readonly origin: {
      readonly equivalency_policy: EquivalencyPolicy;
      readonly national_recognition_lead_days: number;
      readonly ru_sector_translation_exempt: boolean;
      readonly paper_apostille_accepted: boolean;
      readonly e_apostille_accepted: boolean;
      readonly legalization_rules: Readonly<Record<string, unknown>>;
    };
    readonly university: {
      readonly id: string;
      readonly primary_portal_type: string;
      readonly credit_card_accepted: boolean;
    };
    readonly housing: {
      readonly rates_season: string;
      readonly portal_url: string | null;
      readonly monthly_min_eur: number | null;
      readonly monthly_max_eur: number | null;
    } | null;
    readonly program: {
      readonly degree_level: string;
      readonly instruction_language: string;
      /** Absent (`null`) in a blueprint compiled before compiler version 7: WF-02 then reports `FACTS_MISSING`, never guesses. */
      readonly tuition_annual_eur: number | null;
      /** ISO 639-1 languages in which a prior degree needs no translation (`program_requirements_json.accepted_languages_without_translation`). */
      readonly translation_waiver_languages: readonly string[];
      readonly app_window_close_at: string;
      readonly qualified_docs_deadline_at: string | null;
      readonly min_gpa_100: number | null;
      readonly accepted_prior_fields: {
        readonly exact: readonly string[];
        readonly adjacent: readonly string[];
      };
      readonly schooling_11yr_override: EquivalencyPolicy | null;
      readonly predicted_grades_accepted: boolean;
      readonly required_entrance_exams: BlueprintSources['spec']['requiredEntranceExams'];
    };
  };
  /** The university's portal url (`wiki.program_season_spec` has no `portal_url` column: ENG-T5 M5 coalesce reduces to it) and flag, copied onto the application (M5). */
  readonly portal: { readonly portal_url: string | null; readonly sends_email_notifications: boolean };
  readonly documents: readonly BlueprintDocument[];
  readonly minor_consents: ReadonlyArray<
    MinorConsentFact & {
      readonly source: 'ORIGIN' | 'UNIVERSITY' | 'CITY';
      /** When the consent form is due (TC-18 7): NFZ / NAWA guardian forms are presented on arrival, every other one gates submission. */
      readonly phase: DocumentPhase;
    }
  >;
}

/**
 * The compile semantics of `compileBlueprint` (TC-17 M-1). The stored artifact is immutable per (composite key, node-version hash,
 * compiler version): a change to what the compiler emits from the SAME Wiki nodes must bump this constant, or stale artifacts are
 * served. The golden fingerprint test pins the compile output next to this value and fails until both move together.
 */
export const BLUEPRINT_COMPILER_VERSION = 7 as const;

/**
 * Minor-consent forms that are presented IN PERSON on arrival, so they never gate READY_TO_SUBMIT (TC-18 7, product ruling H-3).
 * A consent code not listed here stays a SUBMISSION-phase document: it fails closed (the document gates).
 */
export const MINOR_CONSENT_PHASE: Readonly<Record<string, DocumentPhase>> = {
  NFZ_PARENT_CONSENT: 'ON_ARRIVAL',
  NAWA_SYRENA_GUARDIAN_DECLARATION: 'ON_ARRIVAL',
};

const consentPhaseOf = (code: string): DocumentPhase => MINOR_CONSENT_PHASE[code] ?? 'SUBMISSION';

export interface BlueprintArtifact {
  /** `{season}:{program_id}:{citizenship}:{diploma_origin}:{diploma_type}` */
  readonly compositeKey: string;
  /** `{"<layer>:<node_key>": version}` */
  readonly versionsJson: Readonly<Record<string, number>>;
  /** sha256 of the canonical JSON of {@link versionsJson}. */
  readonly versionsHash: string;
  /** {@link BLUEPRINT_COMPILER_VERSION} at compile time. */
  readonly compilerVersion: number;
  readonly payload: BlueprintPayload;
}

export class BlueprintCompileError extends Error {
  override readonly name = 'BlueprintCompileError';
}

export function compositeKeyOf(
  s: Pick<BlueprintSources, 'season' | 'programId' | 'citizenship' | 'diplomaOrigin' | 'diplomaType'>,
): string {
  return `${s.season}:${s.programId}:${s.citizenship}:${s.diplomaOrigin}:${s.diplomaType}`;
}

export function versionsOf(refs: readonly NodeRef[]): Readonly<Record<string, number>> {
  return Object.fromEntries(refs.map((r) => [`${r.layer}:${r.nodeKey}`, r.version]));
}

export function versionsHashOf(versions: Readonly<Record<string, number>>): string {
  return sha256Hex(canonicalJson(versions));
}

/**
 * `program_requirements_json.accepted_languages_without_translation` (architect ruling 2): the languages a prior degree may be written in
 * without a translation. Untrusted shape: anything but an array of at most 10 two-letter codes is no waiver at all (fails closed).
 */
export function translationWaiverLanguagesOf(
  programRequirements: Readonly<Record<string, unknown>>,
): string[] {
  const raw = programRequirements['accepted_languages_without_translation'];
  if (!Array.isArray(raw) || raw.length > 10) return [];
  const codes = raw.filter((x): x is string => typeof x === 'string' && /^[a-z]{2}$/.test(x));
  return codes.length === raw.length ? [...new Set(codes)].sort() : [];
}

/** The caps every document of a program inherits (`program_requirements_json.upload_caps`), when it states any. */
function baseCaps(requirements: Readonly<Record<string, unknown>>): Constraints {
  const parsed = DocumentConstraints.safeParse(requirements['upload_caps'] ?? {});
  return parsed.success ? parsed.data : {};
}

const REQUIREMENT_CODE = /^[A-Z0-9_]{2,64}$/;

/** Entry-level limits some golden records state directly on a document (`max_mb`, `max_pages`, `format`) instead of under `constraints`. */
function entryLimits(e: Readonly<Record<string, unknown>>): Constraints {
  const format = typeof e['format'] === 'string' ? e['format'].toUpperCase() : undefined;
  const parsed = DocumentConstraints.safeParse({
    ...(typeof e['max_mb'] === 'number' ? { max_mb: e['max_mb'] } : {}),
    ...(typeof e['max_pages'] === 'number' ? { max_pages: e['max_pages'] } : {}),
    ...(format === 'PDF' || format === 'JPEG' || format === 'PNG' ? { formats: [format] } : {}),
  });
  return parsed.success ? parsed.data : {};
}

interface DocumentEntry {
  readonly mandatory: boolean;
  readonly phase: DocumentPhase;
  readonly predicate: string | null;
}

const PHASE_ORDER: readonly DocumentPhase[] = ['SUBMISSION', 'POST_ADMISSION', 'ON_ARRIVAL'];

/**
 * One requirement code from every entry that names it (TC-16 MEDIUM-4): the entries are merged AS A WHOLE, never field by field.
 *  - `is_mandatory`: any entry is mandatory;
 *  - `phase`: the earliest phase among the MANDATORY entries (a recommended entry never pulls a document into an earlier phase); with
 *    no mandatory entry, the earliest phase of any;
 *  - `mandatory_if`: null (unconditionally mandatory) when any mandatory entry is unconditional, or when the mandatory entries carry
 *    different predicates (fail closed); the shared predicate otherwise. An optional entry never contributes a predicate.
 */
function mergeEntries(
  entries: readonly DocumentEntry[],
): Pick<BlueprintDocument, 'is_mandatory' | 'phase' | 'mandatory_if'> {
  const mandatory = entries.filter((e) => e.mandatory);
  const pool = mandatory.length > 0 ? mandatory : entries;
  const phase = pool.reduce<DocumentPhase>(
    (best, e) => (PHASE_ORDER.indexOf(e.phase) < PHASE_ORDER.indexOf(best) ? e.phase : best),
    pool[0]?.phase ?? 'SUBMISSION',
  );
  const predicates = new Set(mandatory.map((e) => e.predicate));
  const only = predicates.size === 1 ? [...predicates][0] : undefined;
  return { is_mandatory: mandatory.length > 0, phase, mandatory_if: only ?? null };
}

/**
 * Documents of the program: every entry with a well-formed `code` of `document_stages.<stage>[]` and of `application_documents[]`
 * (the shape of the PoliMi record, read as the stage `application_documents`). A malformed entry is skipped (it can never become a
 * checklist item the applicant cannot satisfy); a code listed in several stages is one requirement (mandatory if any stage says so,
 * strictest constraints). An entry that says `mandatory: false` or `recommended: true` is not mandatory.
 */
export function extractDocuments(requirements: Readonly<Record<string, unknown>>): BlueprintDocument[] {
  const caps = baseCaps(requirements);
  const byCode = new Map<string, { stage: string; constraints: Constraints; entries: DocumentEntry[] }>();
  const ingest = (stage: string, list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const entry of list as unknown[]) {
      if (typeof entry !== 'object' || entry === null) continue;
      const e = entry as Record<string, unknown>;
      const code = e['code'];
      if (typeof code !== 'string' || !REQUIREMENT_CODE.test(code)) continue;
      const own = DocumentConstraints.safeParse(e['constraints'] ?? {});
      const constraints = strictest(strictest(caps, entryLimits(e)), own.success ? own.data : {});
      const merged: DocumentEntry = {
        mandatory: e['mandatory'] !== false && e['recommended'] !== true,
        phase: phaseOf(stage, e['mandatory_stage']),
        predicate:
          typeof e['mandatory_if'] === 'string' && e['mandatory'] === undefined ? e['mandatory_if'] : null,
      };
      const prev = byCode.get(code);
      if (prev === undefined) byCode.set(code, { stage, constraints, entries: [merged] });
      else {
        prev.constraints = strictest(prev.constraints, constraints);
        prev.entries.push(merged);
      }
    }
  };
  const stages = requirements['document_stages'];
  if (typeof stages === 'object' && stages !== null && !Array.isArray(stages))
    for (const stage of Object.keys(stages).sort()) ingest(stage, (stages as Record<string, unknown>)[stage]);
  ingest('application_documents', requirements['application_documents']);
  return [...byCode.entries()]
    .map(([code, d]) => ({
      requirement_code: code,
      stage: d.stage,
      constraints: d.constraints,
      ...mergeEntries(d.entries),
    }))
    .sort((a, b) => a.requirement_code.localeCompare(b.requirement_code));
}

export function compileBlueprint(sources: BlueprintSources): BlueprintArtifact {
  const notVerified = sources.refs.filter((r) => r.depth !== 'DEEP_VERIFIED');
  if (notVerified.length > 0)
    throw new BlueprintCompileError('refusing to compile from a node that is not DEEP_VERIFIED');
  const { spec, university, origin, city, housing } = sources;
  const versionsJson = versionsOf(sources.refs);
  const consents: BlueprintPayload['minor_consents'] = [
    ...origin.minorConsents.map((c) => ({ ...c, source: 'ORIGIN' as const, phase: consentPhaseOf(c.code) })),
    ...university.minorConsents.map((c) => ({
      ...c,
      source: 'UNIVERSITY' as const,
      phase: consentPhaseOf(c.code),
    })),
    ...city.minorConsents.map((c) => ({ ...c, source: 'CITY' as const, phase: consentPhaseOf(c.code) })),
  ];
  const payload: BlueprintPayload = {
    payload_version: 1,
    season: sources.season,
    program_id: sources.programId,
    destination_country_iso2:
      typeof sources.country.rulesPayload['country_iso2'] === 'string'
        ? sources.country.rulesPayload['country_iso2']
        : null,
    layers: {
      country: sources.country.rulesPayload,
      city: { id: city.id, monthly_living_min_eur: city.monthlyLivingMinEur },
      origin: {
        equivalency_policy: origin.policy,
        national_recognition_lead_days: origin.leadDays,
        ru_sector_translation_exempt: origin.ruSectorTranslationExempt,
        paper_apostille_accepted: origin.paperApostilleAccepted,
        e_apostille_accepted: origin.eApostilleAccepted,
        legalization_rules: origin.legalization,
      },
      university: {
        id: university.id,
        primary_portal_type: university.primaryPortalType,
        credit_card_accepted: university.creditCardAccepted,
      },
      housing:
        housing === null
          ? null
          : {
              rates_season: housing.ratesSeason,
              portal_url: housing.portalUrl,
              monthly_min_eur: housing.monthlyMinEur,
              monthly_max_eur: housing.monthlyMaxEur,
            },
      program: {
        degree_level: spec.degreeLevel,
        instruction_language: spec.instructionLanguage,
        tuition_annual_eur: spec.tuitionAnnualEur,
        translation_waiver_languages: translationWaiverLanguagesOf(spec.programRequirements),
        app_window_close_at: spec.closeAt,
        qualified_docs_deadline_at: spec.qualifiedDocsDeadlineAt,
        min_gpa_100: spec.minGpa100,
        accepted_prior_fields: spec.acceptedPriorFields,
        schooling_11yr_override: spec.schooling11yrOverride,
        predicted_grades_accepted: spec.predictedGradesAccepted,
        required_entrance_exams: spec.requiredEntranceExams,
      },
    },
    portal: {
      portal_url: university.portalUrl,
      sends_email_notifications: university.sendsEmailNotifications,
    },
    documents: extractDocuments(spec.programRequirements),
    minor_consents: consents,
  };
  return {
    compositeKey: compositeKeyOf(sources),
    versionsJson,
    versionsHash: versionsHashOf(versionsJson),
    compilerVersion: BLUEPRINT_COMPILER_VERSION,
    payload,
  };
}

export interface ChecklistDraft {
  readonly requirement_code: string;
  readonly is_mandatory: boolean;
  readonly phase: DocumentPhase;
  readonly constraints: Constraints;
}

/** The per-applicant checklist: the program's documents plus, for a minor, each consent form the layers demand. */
export function checklistFor(payload: BlueprintPayload, isMinor: boolean): ChecklistDraft[] {
  const items = new Map<string, ChecklistDraft>(
    payload.documents.map((d) => [
      d.requirement_code,
      {
        requirement_code: d.requirement_code,
        is_mandatory: mandatoryFor(d, isMinor),
        phase: d.phase,
        constraints: d.constraints,
      },
    ]),
  );
  if (isMinor) {
    for (const c of payload.minor_consents) {
      if (!REQUIREMENT_CODE.test(c.code) || items.has(c.code)) continue;
      items.set(c.code, {
        requirement_code: c.code,
        is_mandatory: true,
        phase: c.phase,
        constraints: {},
      });
    }
  }
  return [...items.values()].sort((a, b) => a.requirement_code.localeCompare(b.requirement_code));
}
