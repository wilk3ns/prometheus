import { AcceptedPriorFields, EntranceRequirement, EquivalencyPolicy } from '@prometheus/contracts';
import { z } from 'zod';
import { DocumentConstraints } from './constraints.js';
import { BLUEPRINT_COMPILER_VERSION, type BlueprintPayload } from './blueprint.js';

/**
 * Runtime shape of {@link BlueprintPayload} for data that crosses a trust boundary back into the workflow (the Valkey
 * cache, ENG-T5 4.1 step 3: a cache is never authoritative, so what it returns is validated like any other input).
 * `payload_version` is part of the shape: a payload written by a different compiler version parses as a miss.
 */
const Json = z.record(z.string(), z.unknown());
const Nullable = <T extends z.ZodType>(t: T) => t.nullable();

const MinorConsentFact = z.object({
  code: z.string(),
  authority: z.string(),
  description: z.string(),
  form_url: z.string().nullable(),
});

export const BlueprintPayloadSchema: z.ZodType<BlueprintPayload> = z.object({
  payload_version: z.literal(1),
  season: z.string(),
  program_id: z.string(),
  destination_country_iso2: z.string().nullable(),
  layers: z.object({
    country: Json,
    city: z.object({ id: z.string(), monthly_living_min_eur: Nullable(z.number()) }),
    origin: z.object({
      equivalency_policy: EquivalencyPolicy,
      national_recognition_lead_days: z.number(),
      ru_sector_translation_exempt: z.boolean(),
      paper_apostille_accepted: z.boolean(),
      e_apostille_accepted: z.boolean(),
      legalization_rules: Json,
    }),
    university: z.object({
      id: z.string(),
      primary_portal_type: z.string(),
      credit_card_accepted: z.boolean(),
    }),
    housing: z
      .object({
        rates_season: z.string(),
        portal_url: z.string().nullable(),
        monthly_min_eur: Nullable(z.number()),
        monthly_max_eur: Nullable(z.number()),
      })
      .nullable(),
    program: z.object({
      degree_level: z.string(),
      instruction_language: z.string(),
      tuition_annual_eur: z.number().int().nullable().default(null),
      translation_waiver_languages: z
        .array(z.string().regex(/^[a-z]{2}$/))
        .max(10)
        .default([]),
      app_window_close_at: z.string(),
      qualified_docs_deadline_at: z.string().nullable(),
      min_gpa_100: Nullable(z.number()),
      accepted_prior_fields: AcceptedPriorFields,
      schooling_11yr_override: EquivalencyPolicy.nullable(),
      predicted_grades_accepted: z.boolean(),
      required_entrance_exams: z.array(EntranceRequirement),
    }),
  }),
  portal: z.object({ portal_url: z.string().nullable(), sends_email_notifications: z.boolean() }),
  documents: z.array(
    z.object({
      requirement_code: z.string(),
      stage: z.string(),
      is_mandatory: z.boolean(),
      /** When the document is due (TC-15 H-3). Absent in blueprints compiled before the rule: they were all due at submission. */
      phase: z.enum(['SUBMISSION', 'POST_ADMISSION', 'ON_ARRIVAL']).default('SUBMISSION'),
      /** The Wiki's conditional-mandatory predicate, verbatim (`mandatory_if`); null = unconditional. */
      mandatory_if: z.string().nullable().default(null),
      constraints: DocumentConstraints,
    }),
  ),
  minor_consents: z.array(
    MinorConsentFact.extend({
      source: z.enum(['ORIGIN', 'UNIVERSITY', 'CITY']),
      phase: z.enum(['SUBMISSION', 'POST_ADMISSION', 'ON_ARRIVAL']).default('SUBMISSION'),
    }),
  ),
});

/**
 * What the Valkey cache holds per composite key and node-version set: the compiled payload and nothing else. Row ids (the spec, the origin rule)
 * are NEVER cached: they name rows of the database that wrote the entry, and a restored or re-seeded database would fail the foreign key at persist.
 */
export const CachedBlueprintSchema = z.object({
  cache_version: z.literal(BLUEPRINT_COMPILER_VERSION),
  payload: BlueprintPayloadSchema,
});
export type CachedBlueprint = z.infer<typeof CachedBlueprintSchema>;
