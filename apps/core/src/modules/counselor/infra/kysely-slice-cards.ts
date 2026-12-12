import { canonicalAmount } from '@prometheus/claim-validator';
import { SliceCard } from '@prometheus/contracts';
import { runTx, type Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { SliceCardPort } from '../app/ports.js';
import { MAX_CARDS_PER_TURN, type CardKind, type CardRef } from '../domain/cards.js';
import { officialDate } from '../domain/official-time.js';
import type { CardFacts, CardView } from '../domain/turn-input.js';

interface NodeRow {
  readonly key: string;
  readonly card: unknown;
  readonly amounts: ReadonlyArray<number | string | null>;
  /** Instants (`timestamptz`): their date is the one of the university's country. */
  readonly instants: ReadonlyArray<Date | null>;
  /** Calendar dates (`date` columns, selected `::text`): taken as written, no zone applies. */
  readonly days: ReadonlyArray<string | null>;
  readonly country: string | null;
}

const NO_FACTS: CardFacts = { amounts: [], dates: [] };

const amountOf = (n: number | string | null): string[] => {
  if (n === null) return [];
  const canonical = canonicalAmount(String(n));
  return canonical === undefined ? [] : [canonical];
};
const dayOf = (d: string | null): string[] => (d !== null && /^\d{4}-\d{2}-\d{2}$/.test(d) ? [d] : []);

function factsOf(row: NodeRow): CardFacts {
  return {
    amounts: [...new Set(row.amounts.flatMap(amountOf))],
    dates: [
      ...new Set([
        ...row.instants.flatMap((i) => officialDate(i, row.country) ?? []),
        ...row.days.flatMap(dayOf),
      ]),
    ],
  };
}

/**
 * `get_wiki_slice_cards` (TC-19 F-29): core NEVER compiles a card and never reads Valkey. It reads the curator-authored, Postgres-authoritative
 * `agent_slice_card_json` of at most 5 nodes by primary key, inside `SET LOCAL ROLE wiki_reader` (a role that cannot see `identity.*`), keeping only
 * nodes that are not QUARANTINED (and, for a programme spec, ACTIVE). Quarantine NULLs the column already. Each card is re-parsed with the
 * `SliceCard` schema; a card that does not parse is dropped, never repaired.
 *
 * Next to each card it reads the TYPED columns the card was compiled from (tuition, portal fee, application window, classes start, living and
 * housing ranges): they, and not numbers scanned out of the card text, are the facts the claim validator lets a reply state.
 */
export class KyselySliceCards implements SliceCardPort {
  constructor(
    private readonly db: Database,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async read(refs: readonly CardRef[]): Promise<readonly CardView[]> {
    const wanted = refs.slice(0, MAX_CARDS_PER_TURN);
    if (wanted.length === 0) return [];
    const keysOf = (kind: CardKind): string[] => wanted.filter((r) => r.kind === kind).map((r) => r.key);
    const found = await runTx(this.db, 'DEFAULT', async (trx) => {
      await sql`SET LOCAL ROLE wiki_reader`.execute(trx);
      const out = new Map<string, NodeRow>();
      const put = (kind: CardKind, rows: readonly NodeRow[]): void => {
        for (const r of rows) out.set(`${kind}:${r.key}`, r);
      };
      const docs = keysOf('docs');
      if (docs.length > 0)
        put(
          'docs',
          (
            await sql<NodeRow>`
              SELECT id::text AS key, agent_slice_card_json AS card,
                     ARRAY[tuition_annual_eur, official_portal_fee_eur_cents / 100.0] AS amounts,
                     ARRAY[app_window_open_at, app_window_close_at, qualified_docs_deadline_at] AS instants,
                     ARRAY[classes_start_date::text] AS days,
                     (SELECT u.country_iso2::text FROM wiki.program p JOIN wiki.university u ON u.id = p.university_id
                       WHERE p.id = s.program_id) AS country
                FROM wiki.program_season_spec s
               WHERE s.id = ANY(${docs}::uuid[]) AND s.wiki_status = 'ACTIVE' AND s.verification_depth <> 'QUARANTINED'`.execute(
              trx,
            )
          ).rows,
        );
      const universities = keysOf('tuition_aid');
      if (universities.length > 0)
        put(
          'tuition_aid',
          (
            await sql<NodeRow>`
              SELECT u.id AS key, u.agent_slice_card_json AS card,
                     coalesce((SELECT array_agg(s.tuition_annual_eur) FROM wiki.program_season_spec s
                                 JOIN wiki.program p ON p.id = s.program_id
                                WHERE p.university_id = u.id AND s.wiki_status = 'ACTIVE' AND s.verification_depth <> 'QUARANTINED'),
                              ARRAY[]::integer[]) AS amounts,
                     ARRAY[]::timestamptz[] AS instants, ARRAY[]::text[] AS days, u.country_iso2::text AS country
                FROM wiki.university u
               WHERE u.id = ANY(${universities}::text[]) AND u.verification_depth <> 'QUARANTINED'`.execute(
              trx,
            )
          ).rows,
        );
      const cities = keysOf('city');
      if (cities.length > 0)
        put(
          'city',
          (
            await sql<NodeRow>`
              SELECT id AS key, agent_slice_card_json AS card,
                     ARRAY[monthly_living_min_eur, monthly_living_max_eur] AS amounts,
                     ARRAY[]::timestamptz[] AS instants, ARRAY[]::text[] AS days, NULL::text AS country
                FROM wiki.city_profile
               WHERE id = ANY(${cities}::text[]) AND verification_depth <> 'QUARANTINED'`.execute(trx)
          ).rows,
        );
      const dorms = keysOf('dorms');
      if (dorms.length > 0)
        put(
          'dorms',
          (
            await sql<NodeRow>`
              SELECT DISTINCT ON (university_id) university_id AS key, agent_slice_card_json AS card,
                     ARRAY[monthly_min_eur, monthly_max_eur] AS amounts,
                     ARRAY[]::timestamptz[] AS instants, ARRAY[]::text[] AS days, NULL::text AS country
                FROM wiki.university_housing
               WHERE university_id = ANY(${dorms}::text[]) AND verification_depth <> 'QUARANTINED'
               ORDER BY university_id, rates_season DESC`.execute(trx)
          ).rows,
        );
      return out;
    });
    const views: CardView[] = [];
    for (const ref of wanted) {
      const row = found.get(`${ref.kind}:${ref.key}`);
      if (row === undefined || row.card === null || row.card === undefined) continue;
      const parsed = SliceCard.safeParse(row.card);
      if (!parsed.success) {
        this.log({ event: 'COUNSELOR_SLICE_CARD_INVALID', severity: 'P2', kind: ref.kind });
        continue;
      }
      views.push({
        kind: parsed.data.kind,
        nodeId: parsed.data.node_id,
        version: parsed.data.version,
        text: parsed.data.text,
        facts: row === undefined ? NO_FACTS : factsOf(row),
      });
    }
    return views;
  }
}
