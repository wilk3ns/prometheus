import { randomUUID } from 'node:crypto';
import type { Database } from '../src/index.js';

export interface OriginRuleSeed {
  readonly destination_country_iso2: 'IT' | 'DE' | 'PL' | 'HU' | 'TR';
  readonly citizenship_country: string;
  readonly diploma_origin_country: string;
  readonly diploma_type: string;
  readonly admission_season: string;
  readonly equivalency_policy:
    | 'DIRECT'
    | 'DIRECT_WITH_NATIONAL_STATEMENT'
    | 'FOUNDATION_REQUIRED'
    | 'ONE_YEAR_UNI_REQUIRED'
    | 'NOT_ELIGIBLE';
  readonly national_recognition_lead_days: number;
  readonly ru_sector_translation_exempt?: boolean;
}

/**
 * Seeds a `wiki.origin_equivalency_rule` for an integration test without ever colliding on its natural key
 * (`destination, citizenship, origin, diploma type, season`; `23505` otherwise, whichever test file got there first).
 * `INSERT .. ON CONFLICT DO NOTHING`, then the row is re-read and its policy and lead days are asserted equal to the
 * wanted ones: a test that needs a rule gets exactly that rule, or fails loudly instead of running on someone else's.
 */
export async function ensureOriginRule(writer: Database, rule: OriginRuleSeed): Promise<void> {
  await writer
    .insertInto('wiki.origin_equivalency_rule')
    .values({
      id: randomUUID(),
      ...rule,
      ru_sector_translation_exempt: rule.ru_sector_translation_exempt ?? false,
      legalization_rules_json: '{}',
      verification_depth: 'BASELINE',
    })
    .onConflict((oc) =>
      oc
        .columns([
          'destination_country_iso2',
          'citizenship_country',
          'diploma_origin_country',
          'diploma_type',
          'admission_season',
        ])
        .doNothing(),
    )
    .execute();
  const row = await writer
    .selectFrom('wiki.origin_equivalency_rule')
    .select(['equivalency_policy', 'national_recognition_lead_days'])
    .where('destination_country_iso2', '=', rule.destination_country_iso2)
    .where('citizenship_country', '=', rule.citizenship_country)
    .where('diploma_origin_country', '=', rule.diploma_origin_country)
    .where('diploma_type', '=', rule.diploma_type)
    .where('admission_season', '=', rule.admission_season)
    .executeTakeFirstOrThrow();
  if (
    row.equivalency_policy !== rule.equivalency_policy ||
    row.national_recognition_lead_days !== rule.national_recognition_lead_days
  ) {
    throw new Error(
      `origin rule ${rule.destination_country_iso2}/${rule.citizenship_country}/${rule.diploma_type}/${rule.admission_season} ` +
        `exists as ${row.equivalency_policy}/${row.national_recognition_lead_days}d, the test needs ` +
        `${rule.equivalency_policy}/${rule.national_recognition_lead_days}d`,
    );
  }
}
