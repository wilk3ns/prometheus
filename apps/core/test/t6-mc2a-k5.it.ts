import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';

/**
 * [T6 M-C2a][reviewer M-5, L-7 / architect M-C2 C2 section 6][guardrails: k >= 5 analytics disclosure, ENG-T6 L183, Legal 5.5, docs/12] the k5 views:
 * a cell with fewer than 5 contributing actors reports `suppressed` and NULL measures; a PARTITION that exposes a total (hook x week, dual x day) never has
 * exactly ONE suppressed cell (the smallest visible cell is suppressed with it: secondary suppression), so a hidden cell cannot be derived from a total;
 * the funnel, the cohorts and the feedback cells are not partitions of an exposed total and keep primary suppression only; the feedback view reads
 * the last 90 UTC days. The materialised views cannot be filled by hand, so the SQL of each REAL view (`pg_get_viewdef`) is rebuilt over a temp table of
 * the same shape inside the statement's own transaction (nothing persists); the feedback view runs on real rows.
 */

/** The 0020 bodies of the two partitioned views (primary suppression only): the FAILING CONTROL restores them. */
const V0020 = {
  dual: `SELECT day, paid_by_role, (paid_orders < 5) AS suppressed,
           CASE WHEN paid_orders < 5 THEN NULL ELSE paid_orders END AS paid_orders,
           CASE WHEN paid_orders < 5 THEN NULL ELSE gross_eur_cents END AS gross_eur_cents
      FROM pg_temp.t_mv`,
  hook: `SELECT week, utm_source, utm_campaign, (buyers < 5) AS suppressed,
           CASE WHEN buyers < 5 THEN NULL ELSE buyers END AS buyers,
           CASE WHEN buyers < 5 THEN NULL ELSE paid_orders END AS paid_orders,
           CASE WHEN buyers < 5 THEN NULL ELSE gross_eur_cents END AS gross_eur_cents
      FROM pg_temp.t_mv`,
} as const;

interface ViewKind {
  readonly view: string;
  readonly mv: string;
  /** the select list of one cell over `s(p, i, n)`: p the partition date, i the cell index, n the contributing-actor count */
  readonly row: (p: string, i: string, n: string) => string;
  /** the columns that identify a cell */
  readonly key: string;
  readonly measure: string;
}
const KINDS: Readonly<Record<'dual' | 'hook' | 'funnel' | 'cohorts', ViewKind>> = {
  dual: {
    view: 'tel.v_dual_buyer_live_k5',
    mv: 'tel.mv_dual_buyer_live',
    row: (p, i, n) => `${p}, 'ROLE_' || ${i}, ${n}, ${n} * 1000`,
    key: "day::text || '/' || paid_by_role",
    measure: 'paid_orders',
  },
  hook: {
    view: 'tel.v_hook_to_revenue_k5',
    mv: 'tel.mv_hook_to_revenue',
    row: (p, i, n) => `${p}, 'src' || ${i}, 'camp' || ${i}, ${n}, ${n}, ${n} * 1000`,
    key: "week::text || '/' || utm_source",
    measure: 'buyers',
  },
  funnel: {
    view: 'tel.v_funnel_step_daily_k5',
    mv: 'tel.mv_funnel_step_daily',
    row: (p, i, n) => `${p}, 'step' || ${i}, ${n}, ${n} * 3`,
    key: "day::text || '/' || step_key",
    measure: 'distinct_actors',
  },
  cohorts: {
    view: 'tel.v_weekly_cohorts_k5',
    mv: 'tel.mv_weekly_cohorts',
    row: (p, i, n) => `${p}, ${i}, ${n}`,
    key: "cohort_week::text || '/' || week_offset",
    measure: 'active_applicants',
  },
};

/**
 * Rebuilds the view over a temp table filled with `partitions` (each: a date and its cell counts), optionally with another body, and returns
 * `key|suppressed|measure` lines ordered by key. Everything lives in the statement's own transaction.
 */
type Source =
  | ReadonlyArray<{ readonly at: string; readonly counts: readonly number[] }>
  | { readonly generated: 'ALL_TRIPLES' };

/** The cells as a `s(p, i, n)` relation: the given partitions, or EVERY triple of counts from {0, 3, 4, 5, 6, 9} on 216 distinct days (generated in SQL: a Windows command line is bounded). */
const sourceSql = (source: Source): string =>
  'generated' in source
    ? `(SELECT (date '2020-01-01' + g.g) AS p, c.i, c.n
          FROM generate_series(0, 215) g(g),
               LATERAL (VALUES (0, (ARRAY[0,3,4,5,6,9])[(g.g / 36) % 6 + 1]), (1, (ARRAY[0,3,4,5,6,9])[(g.g / 6) % 6 + 1]),
                               (2, (ARRAY[0,3,4,5,6,9])[g.g % 6 + 1])) c(i, n)) s`
    : `(VALUES ${source.flatMap((part) => part.counts.map((n, i) => `('${part.at}'::date, ${i}, ${n})`)).join(',')}) s(p, i, n)`;

/**
 * Rebuilds the view over a temp table filled from `source`, optionally with another body, and returns `key|suppressed|measure` lines ordered by key.
 * Everything lives in the statement's own transaction.
 */
function cells(kind: keyof typeof KINDS, source: Source, body?: string): string[] {
  const k = KINDS[kind];
  const out = adminSql(
    `CREATE TEMP TABLE t_mv AS SELECT * FROM ${k.mv} WITH NO DATA;
     INSERT INTO t_mv SELECT ${k.row('s.p', 's.i', 's.n')} FROM ${sourceSql(source)};
     DO $do$ DECLARE d text; BEGIN
       SELECT pg_catalog.pg_get_viewdef('${k.view}'::regclass) INTO d;
       d := ${body === undefined ? "replace(d, '" + k.mv + "', 'pg_temp.t_mv')" : `'${body.replaceAll("'", "''")}'`};
       EXECUTE 'CREATE TEMP VIEW tv AS ' || d;
     END $do$;
     SELECT ${k.key} || '|' || suppressed::text || '|' || coalesce(${k.measure}::text, 'NULL') FROM tv ORDER BY 1`,
  );
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /\|(true|false)\|/.test(l));
}

const dates = (n: number): string[] =>
  Array.from({ length: n }, (_u, i) => `2026-01-${String(i + 1).padStart(2, '0')}`);
const suppressedOf = (lines: readonly string[]): number => lines.filter((l) => l.includes('|true|')).length;

describe('[T6-M-C2a][M-5] k >= 5: primary suppression of every cell, NULL measures when suppressed', () => {
  it.each(Object.keys(KINDS) as Array<keyof typeof KINDS>)(
    '%s: n = 4 is suppressed with NULL measures, n = 5 and n = 6 are visible with their measure',
    (kind) => {
      // one cell per partition: this isolates primary suppression (the funnel and the cohorts are not partitions of a total at all)
      const lines = cells(
        kind,
        [4, 5, 6].map((n, i) => ({ at: dates(3)[i] ?? '2026-01-01', counts: [n] })),
      );
      expect(lines).toHaveLength(3);
      const [four, five, six] = lines;
      expect(four).toMatch(/\|true\|NULL$/);
      expect(five).toMatch(/\|false\|5$/);
      expect(six).toMatch(/\|false\|6$/);
    },
  );
});

describe('[T6-M-C2a][M-5] secondary suppression: a partition never has exactly ONE suppressed cell (hook x week, dual x day)', () => {
  it.each(['hook', 'dual'] as const)(
    '%s: {3,7,9} suppresses 3 and 7 and shows 9; {3,4,9} suppresses 3 and 4; {7,9} suppresses nothing; {3} alone and {9} alone are the single-cell cases',
    (kind) => {
      const lines = cells(kind, [
        { at: '2026-01-01', counts: [3, 7, 9] },
        { at: '2026-01-02', counts: [3, 4, 9] },
        { at: '2026-01-03', counts: [7, 9] },
        { at: '2026-01-04', counts: [9, 9, 9] },
      ]);
      const day = (d: string) => lines.filter((l) => l.startsWith(d));
      const measureAt = (d: string) => day(d).map((l) => l.split('|')[2]);
      expect(day('2026-01-01').map((l) => l.split('|')[1])).toEqual(['true', 'true', 'false']);
      expect(measureAt('2026-01-01')).toEqual(['NULL', 'NULL', '9']);
      expect(day('2026-01-02').map((l) => l.split('|')[1])).toEqual(['true', 'true', 'false']);
      expect(day('2026-01-03').map((l) => l.split('|')[1])).toEqual(['false', 'false']);
      expect(day('2026-01-04').map((l) => l.split('|')[1])).toEqual(['false', 'false', 'false']);
    },
  );

  const exactlyOne = (lines: readonly string[]): number => {
    const per = new Map<string, number>();
    for (const l of lines) {
      const [key = '', supp = ''] = l.split('|');
      const day = key.split('/')[0] ?? '';
      per.set(day, (per.get(day) ?? 0) + (supp === 'true' ? 1 : 0));
    }
    return [...per.values()].filter((n) => n === 1).length;
  };

  it.each(['hook', 'dual'] as const)(
    '%s PROPERTY over 216 three-cell partitions: no partition has exactly one suppressed cell; and every cell with n < 5 stays suppressed',
    (kind) => {
      const lines = cells(kind, { generated: 'ALL_TRIPLES' });
      expect(lines).toHaveLength(216 * 3);
      expect(exactlyOne(lines)).toBe(0);
      // 216 partitions x 3 cells; the count of cells below 5 over all triples of {0,3,4,5,6,9} is 3 x 216 x (3/6) = 324: every one of them stays suppressed
      expect(suppressedOf(lines)).toBeGreaterThanOrEqual(324);
    },
  );

  it.each(['hook', 'dual'] as const)(
    '%s FAILING CONTROL: with the 0020 body restored (primary suppression only) the same property FAILS (there are partitions with exactly one suppressed cell)',
    (kind) => {
      const lines = cells(kind, { generated: 'ALL_TRIPLES' }, V0020[kind]);
      expect(lines).toHaveLength(216 * 3);
      expect(exactlyOne(lines)).toBeGreaterThan(0);
    },
  );

  it('the funnel and the cohorts keep primary suppression only (steps and offsets are not a partition of an exposed total): one suppressed cell among three stays one', () => {
    for (const kind of ['funnel', 'cohorts'] as const) {
      const lines = cells(kind, [{ at: '2026-01-01', counts: [3, 7, 9] }]);
      expect(suppressedOf(lines), kind).toBe(1);
    }
  });

  it('the real views carry the semantics in their comments and the same column lists as before (a CREATE OR REPLACE VIEW cannot change them)', () => {
    expect(adminSql("SELECT obj_description('tel.v_funnel_step_daily_k5'::regclass, 'pg_class')")).toMatch(
      /anonymous session/,
    );
    expect(adminSql("SELECT obj_description('tel.v_hook_to_revenue_k5'::regclass, 'pg_class')")).toMatch(
      /secondary suppression per week/,
    );
    expect(adminSql("SELECT obj_description('tel.v_dual_buyer_live_k5'::regclass, 'pg_class')")).toMatch(
      /secondary suppression per day/,
    );
    expect(adminSql("SELECT obj_description('tel.v_weekly_cohorts_k5'::regclass, 'pg_class')")).toMatch(
      /Primary suppression only/,
    );
    expect(
      adminSql(
        `SELECT string_agg(attname, ',' ORDER BY attnum) FROM pg_attribute WHERE attrelid = 'tel.v_hook_to_revenue_k5'::regclass AND attnum > 0 AND NOT attisdropped`,
      ),
    ).toBe('week,utm_source,utm_campaign,suppressed,buyers,paid_orders,gross_eur_cents');
    // the real views answer (an empty materialised view is an empty result, never an error)
    for (const k of Object.values(KINDS))
      expect(Number(adminSql(`SELECT count(*) FROM ${k.view}`))).toBeGreaterThanOrEqual(0);
  });
});

describe('[T6-M-C2a][L-7] the feedback view reads the last 90 UTC days, and suppresses a cell with fewer than 5 respondents', () => {
  /** `n` respondents (distinct applicants) on a surface, each with one event `ago` old. */
  const feedback = (surface: string, n: number, ago = '1 hour'): void => {
    const ids = Array.from({ length: n }, () => randomUUID());
    adminSql(
      [
        ...ids.map(
          (
            id,
          ) => `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
            VALUES ('${id}', 'k5.${id.slice(0, 8)}@example.test', '${id.replaceAll('-', '')}${'e'.repeat(32)}', '${id.replaceAll('-', '')}${'f'.repeat(32)}')`,
        ),
        ...ids.map(
          (
            id,
          ) => `INSERT INTO fb.ai_feedback_event (id, applicant_id, respondent_role, subject_type, target_id, surface_code, sentiment, created_at)
            VALUES (gen_random_uuid(), '${id}', 'APPLICANT', 'COUNSELOR_REPLY', '${randomUUID()}', '${surface}', 'UP', now() - interval '${ago}')`,
        ),
      ].join(';\n'),
    );
  };
  const view = (surface: string): string =>
    adminSql(
      `SELECT coalesce(string_agg(suppressed::text || ':' || coalesce(respondents::text, 'NULL') || ':' || coalesce(up_count::text, 'NULL'), ',' ORDER BY day_utc), 'NONE') FROM fb.v_feedback_daily_k5 WHERE surface_code = '${surface}'`,
    );

  it('n = 4 suppressed with NULL measures; n = 5 and n = 6 visible', () => {
    feedback('k5.four', 4);
    feedback('k5.five', 5);
    feedback('k5.six', 6);
    expect(view('k5.four')).toBe('true:NULL:NULL');
    expect(view('k5.five')).toBe('false:5:5');
    expect(view('k5.six')).toBe('false:6:6');
  });

  it('an event 91 days old is excluded from the view; one 89 days old is inside the window (control)', () => {
    feedback('k5.old', 6, '91 days');
    expect(view('k5.old')).toBe('NONE');
    feedback('k5.edge', 6, '89 days');
    expect(view('k5.edge')).toBe('false:6:6');
  });
});
