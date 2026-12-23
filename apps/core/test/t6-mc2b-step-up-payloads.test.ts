import { describe, expect, it } from 'vitest';
import {
  FLAG_ACTION_BY_KEY,
  FlagKey,
  STEP_UP_ACTIONS,
  WIKI_ACTION_KIND,
  type StepUpActionName,
} from '@prometheus/contracts';
import { payloadSha256 } from '@prometheus/kernel';

/**
 * [T6 M-C2b commit 1][architect option-B memo section 1, C1 sections 5.2 and 5.7, C2a-10 / C2a-11][guardrails: ADR-020 full-payload step-up, G8] every step-up
 * action signs its FULL payload: the strict schema accepts the fixture unchanged (so the hash taken over `parsed.data` equals the hash of what was signed), and
 * refuses an unknown key, a null for an optional key, U+0000 and the old `{ request_id, reason }` placeholder.
 */
const UUID = '0c7f2c9e-7e0e-4a38-9a3b-1b6b2a3c4d5e';
const UUID2 = '5f1d0f1e-3b7d-4c52-8f5c-2a0d1c9b7e11';
const REASON = 'source page updated, checked by hand';
const node = { layer: 'UNIVERSITY', node_key: 'pw-edu-pl', season: '2027-FALL' } as const;

const FIXTURES: Readonly<Record<StepUpActionName, Record<string, unknown>>> = {
  HUMAN_TAKEOVER: { applicant_id: UUID, active: true, reason_code: 'STUDENT_REQUEST', reason: REASON },
  REFUND_APPROVE: { request_id: UUID, group_key: 'order:abc', amount_eur_cents: 5000 },
  PROFILE_CORRECTION: {
    applicant_id: UUID,
    dob: '2005-02-03',
    citizenship_country: 'AZ',
    residence_country: 'AZ',
    minor_notice_ack_at: null,
    minor_notice_copy_sha256: null,
    reason: REASON,
  },
  ORDER_PII_REDACT: { order_id: UUID, reason: 'redact on request of the student' },
  OPS_MAIL_RESEND: { source_obligation_id: UUID, template: 'manual' },
  SETTLEMENT_RESOLVE: {
    obligation_id: UUID,
    action: 'CLAIM',
    resolution: null,
    external_ref: null,
    note_code: 'CLAIM_FOR_WIRE_EXECUTION',
    ticket_ref: null,
    payee_verified_same_as_payer: false,
  },
  PRICE_SET_APPROVE: {
    id: UUID,
    t1_eur_cents: 4900,
    t2_eur_cents: 7200,
    t3_eur_cents: 9500,
    effective_from: '2027-01-01T00:00:00.000Z',
  },
  PRICE_SET_CANCEL: { id: UUID },
  CAMPAIGN_REJECT: { id: UUID },
  CAMPAIGN_APPROVE: {
    id: UUID,
    code: 'SPRING_SALE',
    percent: 20,
    starts_at: '2027-03-01T00:00:00.000Z',
    ends_at: null,
    seat_cap: 50,
  },
  CAMPAIGN_CANCEL: { id: UUID },
  CAMPAIGN_END: { id: UUID },
  DOC_OVERRIDE: { document_id: UUID, decision: 'APPROVE', reason: REASON },
  FEEDBACK_COMMENT_REDACT: { event_id: UUID, reason: REASON },
  MANUAL_REFUND_REQUEST: {
    request_id: UUID,
    order_id: UUID2,
    amount_eur_cents: 5000,
    reason_code: 'TECH_FAILURE_VOICE_OR_VAULT',
  },
  SIBLING_CARD_OVERRIDE: { order_id: UUID, reason: 'checked with both families by phone, siblings' },
  PROMO_MINT: {
    code: 'IELTS-BAKU-2027',
    kind: 'IELTS_PARTNER',
    beneficiary_ref: 'partner-baku-01',
    partner_bounty_cents: 1500,
    reason: REASON,
  },
  WIKI_HUMAN_EDIT: {
    request_id: UUID,
    kind: 'HUMAN_EDIT',
    ...node,
    expected_version: 3,
    field_path: 'tuition.eur_per_year',
    value: { amount_cents: 350000, note: 'per year' },
    source_url: 'https://pw.edu.pl/fees',
    verbatim_quote: 'The tuition is 3500 EUR per year.',
    lock: true,
    reason: REASON,
  },
  WIKI_UNQUARANTINE: { request_id: UUID, kind: 'UNQUARANTINE', ...node, expected_version: 2, reason: REASON },
  WIKI_SCHEMA_DECISION: {
    request_id: UUID,
    kind: 'SCHEMA_DECISION',
    candidate_id: UUID2,
    decision: 'ACCEPTED',
    reason: REASON,
  },
  WIKI_DISPLAY_NAMES_EDIT: {
    request_id: UUID,
    kind: 'DISPLAY_NAMES_EDIT',
    layer: 'UNIVERSITY',
    node_key: 'pw-edu-pl',
    expected_version: 4,
    display_names: { az: 'Varşava Politexnik', ru: 'Варшавский политех', en: 'Warsaw Polytechnic' },
    reason: REASON,
  },
  WIKI_MANUAL_QUARANTINE: { request_id: UUID, kind: 'QUARANTINE_URGENT', ...node, reason: REASON },
  WIKI_ALLOWLIST_UPSERT: {
    request_id: UUID,
    kind: 'ALLOWLIST_UPSERT',
    host: 'pw.edu.pl',
    country_iso2: 'PL',
    org_kind: 'UNIVERSITY',
    allow_subdomains: true,
    default_fetch_mode: 'HTTP_FIRST',
    active: true,
    notes: 'main site',
    reason: REASON,
  },
  WIKI_CRAWL_TARGET_UPSERT: {
    request_id: UUID,
    kind: 'CRAWL_TARGET_UPSERT',
    target_key: 'pw-edu-pl:admissions:2027-fall',
    country_iso2: 'PL',
    layer_hint: 'UNIVERSITY',
    seed_urls: ['https://pw.edu.pl/admissions'],
    max_depth: 2,
    max_pages: 25,
    active: true,
    bound_layer: 'UNIVERSITY',
    bound_node_key: 'pw-edu-pl',
    season: '2027-FALL',
    reason: REASON,
  },
  WIKI_CRAWL_TRIGGER: {
    request_id: UUID,
    kind: 'CRAWL_RUN_TRIGGER',
    target_key: 'pw-edu-pl:admissions:2027-fall',
    mode: 'CRAWL_ONLY',
    reason: REASON,
  },
  WIKI_SEASONAL_BUILD: {
    request_id: UUID,
    kind: 'SEASONAL_BUILD_TRIGGER',
    season: '2027-FALL',
    country_iso2: 'PL',
    reason: REASON,
  },
  ROLE_PERMISSION_SET: {
    capability: 'OBS_FINANCE_READ',
    roles: ['OPS_MANAGER', 'SUPER_ADMIN', 'WIKI_EDITOR'],
    expected_version: 1,
    reason: REASON,
  },
  ROLE_PERMISSIONS_RESET: { expected_epoch: 0, reason: REASON },
  FLAG_SET: { flag_key: 'cold_utm_chat_first', enabled: true, reason: REASON },
  CRAWLER_PAUSE_SET: { flag_key: 'crawler.paused', enabled: true, reason: REASON },
  BREAKER_CLEAR: { breaker_id: 'CB-06', reason: REASON },
  BREAK_GLASS_APPLICANT_PII: {
    applicant_id: UUID,
    reason: 'student asked to correct the spelling of the name',
  },
  BREAK_GLASS_DOCUMENT: { document_id: UUID, reason: 'student asked to correct the spelling of the name' },
};

const names = Object.keys(STEP_UP_ACTIONS) as StepUpActionName[];

describe('[T6-M-C2b][C2a-10][C2a-11] every step-up payload is strict and hash-stable', () => {
  it('has a fixture for every action of the catalogue and for nothing else', () => {
    expect(Object.keys(FIXTURES).sort()).toEqual([...names].sort());
  });

  it.each(names)(
    '%s: parse(fixture) deep-equals the fixture, so the hash of parsed.data is the hash of the signature',
    (name) => {
      const parsed = STEP_UP_ACTIONS[name].payload.safeParse(FIXTURES[name]);
      expect(parsed.success).toBe(true);
      if (!parsed.success) return;
      expect(parsed.data).toEqual(FIXTURES[name]);
      expect(payloadSha256(parsed.data)).toBe(payloadSha256(FIXTURES[name]));
    },
  );

  it.each(names)('%s: an unknown key is refused', (name) => {
    expect(STEP_UP_ACTIONS[name].payload.safeParse({ ...FIXTURES[name], smuggled: 1 }).success).toBe(false);
  });

  it.each(names)('%s: a missing required key is refused', (name) => {
    const fixture = FIXTURES[name];
    for (const key of Object.keys(fixture)) {
      const { [key]: _removed, ...rest } = fixture;
      const accepted = STEP_UP_ACTIONS[name].payload.safeParse(rest).success;
      // a key that is optional in the schema (season, notes, bound_*, country_iso2 of the seasonal build, the bounty of a promo) may be omitted; the others may not
      if (
        ![
          'season',
          'notes',
          'bound_layer',
          'bound_node_key',
          'country_iso2',
          'partner_bounty_cents',
        ].includes(key)
      )
        expect(accepted, `${name} without ${key}`).toBe(false);
    }
  });

  it('CONTROL: the old { request_id, reason } placeholder is refused by every Wiki action (the payload must carry the mutation)', () => {
    for (const name of names.filter((n) => n.startsWith('WIKI_')))
      expect(
        STEP_UP_ACTIONS[name].payload.safeParse({ request_id: UUID, reason: REASON }).success,
        name,
      ).toBe(false);
  });

  it('an optional key is omitted, never null (JCS would hash the null): the promo bounty too', () => {
    expect(
      STEP_UP_ACTIONS.PROMO_MINT.payload.safeParse({ ...FIXTURES.PROMO_MINT, partner_bounty_cents: null })
        .success,
    ).toBe(false);
    expect(
      STEP_UP_ACTIONS.WIKI_UNQUARANTINE.payload.safeParse({ ...FIXTURES.WIKI_UNQUARANTINE, season: null })
        .success,
    ).toBe(false);
    expect(
      STEP_UP_ACTIONS.WIKI_ALLOWLIST_UPSERT.payload.safeParse({
        ...FIXTURES.WIKI_ALLOWLIST_UPSERT,
        notes: null,
      }).success,
    ).toBe(false);
  });

  it('a string with U+0000 is refused (the row cannot store it, the hash would diverge)', () => {
    expect(
      STEP_UP_ACTIONS.WIKI_HUMAN_EDIT.payload.safeParse({
        ...FIXTURES.WIKI_HUMAN_EDIT,
        verbatim_quote: 'a\u0000b',
      }).success,
    ).toBe(false);
    expect(
      STEP_UP_ACTIONS.WIKI_SCHEMA_DECISION.payload.safeParse({
        ...FIXTURES.WIKI_SCHEMA_DECISION,
        reason: 'a\u0000bc',
      }).success,
    ).toBe(false);
  });

  it('a Wiki value above 16 KB and a source_url that is not https are refused', () => {
    expect(
      STEP_UP_ACTIONS.WIKI_HUMAN_EDIT.payload.safeParse({
        ...FIXTURES.WIKI_HUMAN_EDIT,
        value: 'x'.repeat(17_000),
      }).success,
    ).toBe(false);
    expect(
      STEP_UP_ACTIONS.WIKI_HUMAN_EDIT.payload.safeParse({
        ...FIXTURES.WIKI_HUMAN_EDIT,
        source_url: 'http://pw.edu.pl/fees',
      }).success,
    ).toBe(false);
  });

  it('a crawl target binds a node together or not at all, and takes 1..20 seeds, depth <= 3 and pages <= 50', () => {
    const base = FIXTURES.WIKI_CRAWL_TARGET_UPSERT;
    const parse = (extra: Record<string, unknown>): boolean =>
      STEP_UP_ACTIONS.WIKI_CRAWL_TARGET_UPSERT.payload.safeParse({ ...base, ...extra }).success;
    expect(parse({ bound_layer: undefined })).toBe(false);
    expect(parse({ seed_urls: [] })).toBe(false);
    expect(parse({ seed_urls: Array.from({ length: 21 }, (_, i) => `https://pw.edu.pl/${i}`) })).toBe(false);
    expect(parse({ max_depth: 4 })).toBe(false);
    expect(parse({ max_pages: 51 })).toBe(false);
  });

  it('the Wiki request kinds name every WIKI_ action once', () => {
    const wiki = names.filter((n) => n.startsWith('WIKI_'));
    expect(Object.keys(WIKI_ACTION_KIND).sort()).toEqual([...wiki].sort());
    expect(new Set(Object.values(WIKI_ACTION_KIND)).size).toBe(wiki.length);
    for (const name of wiki)
      expect(FIXTURES[name]['kind'], name).toBe(WIKI_ACTION_KIND[name as keyof typeof WIKI_ACTION_KIND]);
  });

  it('[exactly one action per flag] FLAG_SET refuses crawler.paused and CRAWLER_PAUSE_SET takes nothing else', () => {
    expect(Object.keys(FLAG_ACTION_BY_KEY)).toEqual(['crawler.paused']);
    expect(
      STEP_UP_ACTIONS.FLAG_SET.payload.safeParse({ ...FIXTURES.FLAG_SET, flag_key: 'crawler.paused' })
        .success,
    ).toBe(false);
    expect(
      STEP_UP_ACTIONS.CRAWLER_PAUSE_SET.payload.safeParse({
        ...FIXTURES.CRAWLER_PAUSE_SET,
        flag_key: 'scale_pause',
      }).success,
    ).toBe(false);
  });

  it.each([
    ['crawler.paused', true],
    ['cold_utm_chat_first', true],
    ['a_b.c_d', true],
    ['crawler..paused', false],
    ['crawler.', false],
    ['.paused', false],
    ['a.b.c', false],
    ['Crawler.paused', false],
    ['crawler.Paused', false],
    ['ab', false],
    ['a'.repeat(65), false],
  ])('FlagKey %s -> %s', (key, ok) => {
    expect(FlagKey.safeParse(key).success).toBe(ok);
  });

  it('a role set must be sorted, unique and hold SUPER_ADMIN (L4)', () => {
    const parse = (roles: unknown): boolean =>
      STEP_UP_ACTIONS.ROLE_PERMISSION_SET.payload.safeParse({ ...FIXTURES.ROLE_PERMISSION_SET, roles })
        .success;
    expect(parse(['SUPER_ADMIN'])).toBe(true);
    expect(parse(['OPS_MANAGER'])).toBe(false);
    expect(parse(['SUPER_ADMIN', 'OPS_MANAGER'])).toBe(false);
    expect(parse(['OPS_MANAGER', 'OPS_MANAGER', 'SUPER_ADMIN'])).toBe(false);
  });
});
