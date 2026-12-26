import {
  AcceptedPriorFields,
  EntranceRequirement,
  EquivalencyPolicy,
  MinorConsent,
} from '@prometheus/contracts';
import { runTx, type DB, type Database } from '@prometheus/db';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type {
  ApplicationFacts,
  BlueprintWikiPort,
  DurableNodeRef,
  ResolvedRefs,
} from '../app/blueprint-ports.js';
import type { BlueprintLayer, BlueprintSources, NodeDepth, NodeRef } from '../domain/blueprint.js';

/**
 * `BlueprintWikiPort` over `app_core` (SELECT on `wiki.*`, INSERT on the core-owned `apps.wiki_verify_request` inbox).
 * The core never writes the wiki: a BASELINE node is only ever REQUESTED here; the curator (the `verify` loop of `serve-requests`)
 * reads the inbox and is the single writer (ENG-T5 ADR-S-T5-01).
 *
 * Node keys follow the curator's layer descriptors: COUNTRY `{iso2}:{season}`, CITY `{city_id}`, ORIGIN_EQUIVALENCY
 * `{dest}:{citizenship}:{diploma_country}:{diploma_type}:{season}` (`'**'` citizenship only for IB / A_LEVEL), UNIVERSITY
 * `{id}`, HOUSING `{university_id}:{rates_season}` (the newest rates season; optional), PROGRAM_SPEC `{program_id}:{season}`.
 */
const UNIVERSAL_DIPLOMAS: ReadonlySet<string> = new Set(['IB', 'A_LEVEL']);
const depth = (value: string): NodeDepth => {
  if (value === 'BASELINE' || value === 'DEEP_VERIFIED' || value === 'QUARANTINED') return value;
  throw new RangeError(`unknown verification_depth ${value}`);
};

const Consents = z.array(MinorConsent);
const Exams = z.array(EntranceRequirement);

export class KyselyBlueprintWiki implements BlueprintWikiPort {
  constructor(private readonly db: Database) {}

  async resolveRefs(facts: ApplicationFacts): Promise<ResolvedRefs> {
    const light = await this.refsOf(this.db, facts);
    return { refs: light.refs, missing: light.missing };
  }

  async loadSources(
    facts: ApplicationFacts,
    refs: readonly NodeRef[],
  ): ReturnType<BlueprintWikiPort['loadSources']> {
    const read = await this.read(facts);
    const same =
      read.missing.length === 0 &&
      read.refs.length === refs.length &&
      refs.every((r) =>
        read.refs.some(
          (x) =>
            x.layer === r.layer && x.nodeKey === r.nodeKey && x.version === r.version && x.depth === r.depth,
        ),
      );
    if (!same || read.sources === undefined) return 'CHANGED';
    return read.sources;
  }

  async requestVerify(facts: ApplicationFacts, refs: readonly DurableNodeRef[]): Promise<void> {
    if (refs.length === 0) return;
    // the node KEY (it encodes citizenship and diploma for some layers) is re-derived here, inside the step, from the node id
    const wanted = new Set(refs.map((r) => `${r.layer}:${r.nodeId}:${r.version}`));
    const current = (await this.refsOf(this.db, facts)).refs.filter((r) =>
      wanted.has(`${r.layer}:${r.nodeId}:${r.version}`),
    );
    if (current.length === 0) return;
    await this.db
      .insertInto('apps.wiki_verify_request')
      .values(
        current.map((r) => ({
          layer: r.layer,
          node_key: r.nodeKey,
          season: facts.admissionSeason,
          expected_version: r.version,
        })),
      )
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  /** The node refs only (ids, versions, depths): what every 15 s poll of a waiting WF-02 reads. */
  private async refsOf(
    q: Kysely<DB>,
    facts: ApplicationFacts,
  ): Promise<{
    refs: NodeRef[];
    missing: BlueprintLayer[];
    keys?: {
      specId: string;
      universityId: string;
      cityId: string;
      countryKey: string;
      originId: string;
      housingId: string | null;
    };
  }> {
    const snapshot = facts.snapshot;
    if (snapshot === null)
      throw new RangeError('a blueprint is never read for an application without a snapshot');
    const season = facts.admissionSeason;
    const refs: NodeRef[] = [];
    const missing: BlueprintLayer[] = [];
    const spec = await q
      .selectFrom('wiki.program_season_spec')
      .select(['id', 'program_id', 'admission_season', 'version', 'verification_depth'])
      .where('id', '=', facts.specId)
      .executeTakeFirst();
    const program = await q
      .selectFrom('wiki.program')
      .select('university_id')
      .where('id', '=', facts.programId)
      .executeTakeFirst();
    if (spec === undefined || program === undefined) return { refs, missing: ['PROGRAM_SPEC'] };
    refs.push({
      layer: 'PROGRAM_SPEC',
      nodeId: spec.id,
      nodeKey: `${spec.program_id}:${spec.admission_season}`,
      version: spec.version,
      depth: depth(spec.verification_depth),
    });
    const uni = await q
      .selectFrom('wiki.university')
      .select(['id', 'city_id', 'country_iso2', 'version', 'verification_depth'])
      .where('id', '=', program.university_id)
      .executeTakeFirst();
    if (uni === undefined) return { refs, missing: ['UNIVERSITY'] };
    refs.push({
      layer: 'UNIVERSITY',
      nodeId: uni.id,
      nodeKey: uni.id,
      version: uni.version,
      depth: depth(uni.verification_depth),
    });
    // the four layers hang off the university only: read them side by side (a poll is a latency, not a load, question)
    const [city, country, origin, housing] = await Promise.all([
      q
        .selectFrom('wiki.city_profile')
        .select(['id', 'version', 'verification_depth'])
        .where('id', '=', uni.city_id)
        .executeTakeFirst(),
      q
        .selectFrom('wiki.destination_country_rule')
        .select(['id', 'country_iso2', 'admission_season', 'version', 'verification_depth'])
        .where('country_iso2', '=', uni.country_iso2)
        .where('admission_season', '=', season)
        .executeTakeFirst(),
      this.findOrigin(q, uni.country_iso2, season, snapshot),
      q
        .selectFrom('wiki.university_housing')
        .select(['id', 'university_id', 'rates_season', 'version', 'verification_depth'])
        .where('university_id', '=', uni.id)
        .orderBy('rates_season', 'desc')
        .limit(1)
        .executeTakeFirst(),
    ]);
    if (city === undefined) missing.push('CITY');
    else
      refs.push({
        layer: 'CITY',
        nodeId: city.id,
        nodeKey: city.id,
        version: city.version,
        depth: depth(city.verification_depth),
      });
    if (country === undefined) missing.push('COUNTRY');
    else
      refs.push({
        layer: 'COUNTRY',
        nodeId: country.id,
        nodeKey: `${country.country_iso2}:${country.admission_season}`,
        version: country.version,
        depth: depth(country.verification_depth),
      });
    if (origin === undefined) missing.push('ORIGIN_EQUIVALENCY');
    else
      refs.push({
        layer: 'ORIGIN_EQUIVALENCY',
        nodeId: origin.id,
        nodeKey: [
          origin.destination_country_iso2,
          origin.citizenship_country,
          origin.diploma_origin_country,
          origin.diploma_type,
          origin.admission_season,
        ].join(':'),
        version: origin.version,
        depth: depth(origin.verification_depth),
      });
    if (housing !== undefined)
      refs.push({
        layer: 'HOUSING',
        nodeId: housing.id,
        nodeKey: `${housing.university_id}:${housing.rates_season}`,
        version: housing.version,
        depth: depth(housing.verification_depth),
      });
    if (missing.length > 0 || country === undefined || city === undefined || origin === undefined)
      return { refs, missing };
    return {
      refs,
      missing,
      keys: {
        specId: spec.id,
        universityId: uni.id,
        cityId: city.id,
        countryKey: country.id,
        originId: origin.id,
        housingId: housing?.id ?? null,
      },
    };
  }

  /**
   * The node refs AND the full node facts of a compile (the heavy columns) from ONE snapshot: a REPEATABLE READ transaction, so a
   * node the curator promotes or demotes while this runs can never put a v3 BASELINE row's content under a v2 DEEP ref
   * (TECH_CONSULT-12 / reviewer M-1). The caller still compares the refs with the ones it polled (`CHANGED`).
   */
  private read(facts: ApplicationFacts): ReturnType<KyselyBlueprintWiki['readIn']> {
    return runTx(this.db, 'DEFAULT', (trx) => this.readIn(trx, facts), {
      isolation: 'repeatable read',
      label: 'blueprint-wiki-read',
    });
  }

  private async readIn(
    q: Kysely<DB>,
    facts: ApplicationFacts,
  ): Promise<{
    refs: NodeRef[];
    missing: BlueprintLayer[];
    sources?: { sources: BlueprintSources; specId: string; originRuleId: string };
  }> {
    const snapshot = facts.snapshot;
    if (snapshot === null)
      throw new RangeError('a blueprint is never read for an application without a snapshot');
    const light = await this.refsOf(q, facts);
    const { refs, missing, keys } = light;
    if (keys === undefined) return { refs, missing };
    const season = facts.admissionSeason;
    const spec = await q
      .selectFrom('wiki.program_season_spec')
      .selectAll()
      .where('id', '=', keys.specId)
      .executeTakeFirstOrThrow();
    const program = await q
      .selectFrom('wiki.program')
      .select(['degree_level', 'instruction_language'])
      .where('id', '=', facts.programId)
      .executeTakeFirstOrThrow();
    const uni = await q
      .selectFrom('wiki.university')
      .selectAll()
      .where('id', '=', keys.universityId)
      .executeTakeFirstOrThrow();
    const city = await q
      .selectFrom('wiki.city_profile')
      .selectAll()
      .where('id', '=', keys.cityId)
      .executeTakeFirstOrThrow();
    const country = await q
      .selectFrom('wiki.destination_country_rule')
      .selectAll()
      .where('id', '=', keys.countryKey)
      .executeTakeFirstOrThrow();
    const origin = await q
      .selectFrom('wiki.origin_equivalency_rule')
      .selectAll()
      .where('id', '=', keys.originId)
      .executeTakeFirstOrThrow();
    const housing =
      keys.housingId === null
        ? undefined
        : await q
            .selectFrom('wiki.university_housing')
            .selectAll()
            .where('id', '=', keys.housingId)
            .executeTakeFirstOrThrow();
    const sources: BlueprintSources = {
      season,
      programId: facts.programId,
      citizenship: snapshot.citizenship_country,
      diplomaOrigin: snapshot.diploma_country,
      diplomaType: snapshot.diploma_type,
      refs,
      country: { rulesPayload: asObject(country.rules_payload_json) },
      city: {
        id: city.id,
        monthlyLivingMinEur: city.monthly_living_min_eur,
        minorConsents: Consents.parse(city.minor_consents_json),
      },
      origin: {
        policy: EquivalencyPolicy.parse(origin.equivalency_policy),
        leadDays: origin.national_recognition_lead_days,
        ruSectorTranslationExempt: origin.ru_sector_translation_exempt,
        paperApostilleAccepted: origin.paper_apostille_accepted,
        eApostilleAccepted: origin.e_apostille_accepted,
        minorConsents: Consents.parse(origin.minor_consents_json),
        legalization: asObject(origin.legalization_rules_json),
      },
      university: {
        id: uni.id,
        portalUrl: uni.portal_url,
        sendsEmailNotifications: uni.sends_email_notifications,
        primaryPortalType: uni.primary_portal_type,
        creditCardAccepted: uni.credit_card_accepted,
        minorConsents: Consents.parse(uni.minor_consents_json),
      },
      housing:
        housing === undefined
          ? null
          : {
              ratesSeason: housing.rates_season,
              portalUrl: housing.portal_url,
              monthlyMinEur: housing.monthly_min_eur,
              monthlyMaxEur: housing.monthly_max_eur,
            },
      spec: {
        degreeLevel: program.degree_level,
        instructionLanguage: program.instruction_language,
        tuitionAnnualEur: spec.tuition_annual_eur,
        closeAt: new Date(spec.app_window_close_at).toISOString(),
        qualifiedDocsDeadlineAt:
          spec.qualified_docs_deadline_at === null
            ? null
            : new Date(spec.qualified_docs_deadline_at).toISOString(),
        minGpa100: spec.min_gpa_100 === null ? null : Number(spec.min_gpa_100),
        acceptedPriorFields: AcceptedPriorFields.parse(spec.accepted_prior_fields_json),
        schooling11yrOverride:
          spec.schooling_11yr_override === null
            ? null
            : EquivalencyPolicy.parse(spec.schooling_11yr_override),
        predictedGradesAccepted: spec.predicted_grades_accepted,
        requiredEntranceExams: Exams.parse(spec.required_entrance_exams_json),
        programRequirements: asObject(spec.program_requirements_json),
      },
    };
    return { refs, missing, sources: { sources, specId: spec.id, originRuleId: origin.id } };
  }

  private async findOrigin(
    q0: Kysely<DB>,
    destination: string,
    season: string,
    s: { citizenship_country: string; diploma_country: string; diploma_type: string },
  ) {
    const q = (citizenship: string) =>
      q0
        .selectFrom('wiki.origin_equivalency_rule')
        .select([
          'id',
          'destination_country_iso2',
          'citizenship_country',
          'diploma_origin_country',
          'diploma_type',
          'admission_season',
          'version',
          'verification_depth',
        ])
        .where('destination_country_iso2', '=', destination)
        .where('citizenship_country', '=', citizenship)
        .where('diploma_origin_country', '=', s.diploma_country)
        .where('diploma_type', '=', s.diploma_type)
        .where('admission_season', '=', season)
        .executeTakeFirst();
    const exact = await q(s.citizenship_country);
    if (exact !== undefined || !UNIVERSAL_DIPLOMAS.has(s.diploma_type)) return exact;
    return q('**'); // only the citizenship may be universal (ENG-T2 5.2 / LOW-2)
  }
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
