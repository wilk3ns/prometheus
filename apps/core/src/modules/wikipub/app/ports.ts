/**
 * What the public Wiki read model needs of the database (ENG-T7 M-0 item 3), as rows with the SERVABLE filter already applied by the adapter (ACTIVE spec, no QUARANTINED node on the path). The
 * adapter reads as `app_core` (SELECT on `wiki.*` through `wiki_reader`); the service shapes the public view, so a wrong query can widen a row but never what a row exposes.
 */
export interface CountryRow {
  readonly iso2: string;
  readonly season: string;
  readonly citations: unknown;
  readonly verifiedAt: Date;
  readonly universitiesCount: number;
  readonly programsCount: number;
}

export interface UniversityRow {
  readonly id: string;
  readonly nameEn: string;
  readonly nameLocal: string | null;
  readonly displayNames: unknown;
  readonly countryIso2: string;
  readonly cityId: string;
  readonly cityName: string | null;
  readonly cityLivingMinEur: number | null;
  readonly cityLivingMaxEur: number | null;
  readonly institutionType: string;
  readonly officialDomain: string;
  readonly citations: unknown;
  readonly verifiedAt: Date;
  readonly programsCount: number;
}

export interface HousingRow {
  readonly ratesSeason: string;
  readonly officialInfoUrl: string;
  readonly monthlyMinEur: number | null;
  readonly monthlyMaxEur: number | null;
  readonly totalPlaces: number | null;
  readonly citations: unknown;
  readonly verifiedAt: Date;
}

export interface ProgramRow {
  readonly id: string;
  readonly universityId: string;
  readonly nameEn: string;
  readonly nameLocal: string | null;
  readonly degreeLevel: string;
  readonly fieldCode: string;
  readonly instructionLanguage: string;
  readonly durationSemesters: number;
  readonly ectsTotal: number | null;
  readonly officialProgramUrl: string;
}

export interface SpecRow {
  readonly programId: string;
  readonly season: string;
  readonly tuitionAnnualEur: number;
  readonly scholarshipWaiverCodes: unknown;
  readonly minEnglishRequirements: unknown;
  readonly requiredEntranceExams: unknown;
  readonly appWindowOpenAt: Date | null;
  readonly appWindowCloseAt: Date;
  readonly qualifiedDocsDeadlineAt: Date | null;
  readonly classesStartDate: string | null;
  readonly officialPortalFeeEurCents: number | null;
  readonly verificationDepth: string;
  readonly citations: unknown;
  readonly verifiedAt: Date;
}

/** One servable program of the sitemap index: its key, its university and when its newest servable spec was verified. */
export interface ProgramIndexRow {
  readonly id: string;
  readonly universityId: string;
  readonly verifiedAt: Date;
}

export interface PublicWikiReader {
  countries(season: string | undefined): Promise<readonly CountryRow[]>;
  /** The id, English name and country of every servable university (the slug catalogue and the page keys). */
  universityCatalogue(): Promise<
    readonly { readonly id: string; readonly name: string; readonly countryIso2: string }[]
  >;
  universities(ids: readonly string[]): Promise<readonly UniversityRow[]>;
  housing(universityId: string): Promise<readonly HousingRow[]>;
  /** The programs of one university that have at least one servable spec. */
  programsOf(universityId: string): Promise<readonly ProgramRow[]>;
  /** The id of every program with at least one servable spec (the slug catalogue). */
  programCatalogue(): Promise<readonly string[]>;
  /** Every program with at least one servable spec, with the newest `verified_at` of its servable specs, ordered by id (the sitemap index). */
  programIndex(): Promise<readonly ProgramIndexRow[]>;
  program(id: string): Promise<ProgramRow | undefined>;
  specsOf(programId: string): Promise<readonly SpecRow[]>;
}
