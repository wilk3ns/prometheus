import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WIKI_REJECTIONS_WITHOUT_TICKET } from '@prometheus/contracts';
import { adminSql } from '@prometheus/db/testing';
import {
  ensureOfficialHost,
  openInboxIt,
  OFFICIAL_HOST,
  SEASON,
  seedUniversity,
  uniqueId,
  type InboxIt,
} from './support/inbox-it.js';
import {
  asMigrator,
  enrollAdmin,
  outcomeCount,
  outcomeOf,
  receiptCount,
  stageRequest,
  type StagedAdmin,
} from './support/ops-staging.js';

/**
 * [T6-M-C2b][architect C1 section 5.2, option-B memo section 1 and G8, MC2B-PART2 R1][guardrails: ADR-020 step-up re-verified by the sole Wiki writer]
 * the curator's inbox over REAL rows: a real enrolled key signs, the production definer consumes the challenge, and `wiki_writer` re-verifies and applies.
 * Every refusal is paired with the control that proves the fixture is otherwise accepted.
 */
// each staged request is several superuser round trips through the compose postgres: give the heavy tests room
vi.setConfig({ testTimeout: 300_000 });

describe('[T6-M-C2b] curator inbox over real rows', () => {
  let it$: InboxIt;
  let editor: StagedAdmin;
  let other: StagedAdmin;
  let founder: StagedAdmin;
  const requestIds: string[] = [];
  const universities: string[] = [];

  const editPayload = (university: string, over: Record<string, unknown> = {}) => ({
    kind: 'HUMAN_EDIT',
    layer: 'UNIVERSITY',
    node_key: university,
    season: SEASON,
    expected_version: 1,
    field_path: 'credit_card_accepted',
    value: true,
    source_url: `https://www.${OFFICIAL_HOST}/admissions`,
    verbatim_quote: 'Application fees may be paid by credit card.',
    lock: true,
    reason: 'official page changed',
    ...over,
  });
  const newUniversity = async (cited = true): Promise<string> => {
    const id = uniqueId('it-uni');
    universities.push(id);
    await seedUniversity(it$.layers, id, { cited });
    return id;
  };
  const stage = (...args: Parameters<typeof stageRequest>) => {
    const staged = stageRequest(...args);
    requestIds.push(staged.requestId);
    return staged;
  };
  const fieldOf = (university: string): string =>
    adminSql(
      `SELECT credit_card_accepted || ':' || version || ':' || locked_fields_json::text FROM wiki.university WHERE id = '${university}'`,
    );
  const revisions = (university: string): number =>
    Number(
      adminSql(
        `SELECT count(*) FROM wiki.node_revision WHERE layer = 'UNIVERSITY' AND node_key = '${university}'`,
      ),
    );
  /** What a rejected request may leave behind: nothing but its outcome row. */
  const noWrites = (university: string, requestId: string, before: { field: string; revs: number }) => {
    expect(fieldOf(university)).toBe(before.field);
    expect(revisions(university)).toBe(before.revs);
    expect(receiptCount(requestId)).toBe(0);
    expect(outcomeCount(requestId)).toBe(1);
  };
  /** The ops-api's rejection watch raises one P1 for exactly these outcomes (`t6-mc2b-rejection-watch.it.ts`; the live P1 is proved by smoke:t6 s8). */
  const raisesP1 = (requestId: string): boolean => {
    const [outcome = '', detail = ''] = outcomeOf(requestId).split(':');
    return (
      outcome === 'REJECTED_STEP_UP' &&
      !(WIKI_REJECTIONS_WITHOUT_TICKET as readonly string[]).includes(detail)
    );
  };

  beforeAll(async () => {
    it$ = await openInboxIt();
    ensureOfficialHost();
    editor = await enrollAdmin('WIKI_EDITOR');
    other = await enrollAdmin('WIKI_EDITOR');
    founder = await enrollAdmin('SUPER_ADMIN');
  });
  afterAll(async () => {
    for (const id of requestIds)
      adminSql(
        `DELETE FROM apps.wiki_curator_request WHERE id = '${id}' AND NOT EXISTS (SELECT 1 FROM wiki.curator_request_outcome WHERE request_id = '${id}')`,
      );
    await it$?.close();
  });

  describe('HUMAN_EDIT, the control and the three tamper variants (RBAC IT 12, G8)', () => {
    it('CONTROL: an untampered request is APPLIED once: the node moves one version, the field is locked and cited, one receipt joins the challenge, exactly one outcome row', async () => {
      const uni = await newUniversity();
      const { requestId, challengeSha256 } = stage(editor, editPayload(uni));
      expect(await it$.processor.processOne(requestId)).toBe('APPLIED');
      expect(outcomeOf(requestId)).toBe('APPLIED:-');
      expect(outcomeCount(requestId)).toBe(1);
      expect(fieldOf(uni)).toBe('true:2:["credit_card_accepted"]');
      expect(
        adminSql(
          `SELECT r.action || ':' || r.admin_role || ':' || r.lock_applied || ':' || (r.step_up_challenge_sha256 = '${challengeSha256}') || ':' || (r.node_revision_id = o.node_revision_id) || ':' || (o.receipt_id = r.id)
             FROM wiki.human_edit_receipt r JOIN wiki.curator_request_outcome o ON o.request_id = r.request_id WHERE r.request_id = '${requestId}'`,
        ),
      ).toBe('FIELD_EDIT:WIKI_EDITOR:true:true:true:true');
      expect(
        adminSql(
          `SELECT actor FROM wiki.node_revision WHERE layer = 'UNIVERSITY' AND node_key = '${uni}' AND version = 2`,
        ),
      ).toBe('HUMAN');
      expect(
        adminSql(`SELECT citations_json -> -1 ->> 'verbatim_quote' FROM wiki.university WHERE id = '${uni}'`),
      ).toBe('Application fees may be paid by credit card.');
      // a replay of the very same request is not processed twice
      expect(await it$.processor.processOne(requestId)).toBe('SKIPPED');
      expect(outcomeCount(requestId)).toBe(1);
      expect(receiptCount(requestId)).toBe(1);
    });

    it('[architect flags ruling] a HUMAN_EDIT keeps the verified_at of the node (the time of the field is its citation and its revision, not a re-verification of the node); CONTROL: the version and the citation did move', async () => {
      const uni = await newUniversity();
      adminSql(`UPDATE wiki.university SET verified_at = '2026-01-02T03:04:05Z' WHERE id = '${uni}'`);
      const { requestId } = stage(editor, editPayload(uni));
      expect(await it$.processor.processOne(requestId)).toBe('APPLIED');
      expect(
        adminSql(
          `SELECT to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') FROM wiki.university WHERE id = '${uni}'`,
        ),
      ).toBe('2026-01-02T03:04:05');
      expect(fieldOf(uni)).toBe('true:2:["credit_card_accepted"]');
      expect(
        adminSql(
          `SELECT citations_json -> -1 ->> 'retrieved_at' > '2026-06' FROM wiki.university WHERE id = '${uni}'`,
        ),
      ).toBe('t');
    });

    it('(i) payload_json changed after signing: PAYLOAD_HASH_MISMATCH, REJECTED_STEP_UP (a P1), one outcome row, zero writes; the untampered control above is accepted', async () => {
      const uni = await newUniversity();
      const { requestId } = stage(editor, editPayload(uni));
      const before = { field: fieldOf(uni), revs: revisions(uni) };
      asMigrator(
        `UPDATE apps.wiki_curator_request SET payload_json = jsonb_set(payload_json, '{value}', 'false') WHERE id = '${requestId}'`,
      );
      expect(await it$.processor.processOne(requestId)).toBe('REJECTED_STEP_UP');
      expect(outcomeOf(requestId)).toBe('REJECTED_STEP_UP:PAYLOAD_HASH_MISMATCH');
      expect(raisesP1(requestId)).toBe(true);
      noWrites(uni, requestId, before);
    });

    it('(ii) payload_json changed AND payload_sha256 recomputed to match: the challenge the admin signed covers the OLD hash, so CHALLENGE_MISMATCH, REJECTED_STEP_UP (a P1), zero writes', async () => {
      const uni = await newUniversity();
      const staged = stage(editor, editPayload(uni));
      const before = { field: fieldOf(uni), revs: revisions(uni) };
      const tampered = { ...staged.payload, value: false };
      const { payloadSha256 } = await import('@prometheus/kernel');
      asMigrator(
        `UPDATE apps.wiki_curator_request SET payload_json = '${JSON.stringify(tampered)}'::jsonb, payload_sha256 = '${payloadSha256(tampered)}' WHERE id = '${staged.requestId}'`,
      );
      expect(await it$.processor.processOne(staged.requestId)).toBe('REJECTED_STEP_UP');
      expect(outcomeOf(staged.requestId)).toBe('REJECTED_STEP_UP:CHALLENGE_MISMATCH');
      expect(raisesP1(staged.requestId)).toBe(true);
      noWrites(uni, staged.requestId, before);
    });

    it('(iii) the row id is not the request_id the admin signed (the ops-api re-homed a valid proof): REQUEST_ID_MISMATCH, REJECTED_STEP_UP (a P1), zero writes', async () => {
      const uni = await newUniversity();
      const staged = stage(editor, editPayload(uni));
      const before = { field: fieldOf(uni), revs: revisions(uni) };
      const rehomed = randomUUID();
      requestIds.push(rehomed);
      asMigrator(
        `UPDATE apps.wiki_curator_request SET id = '${rehomed}', dedupe_key = 'backoffice:${rehomed}' WHERE id = '${staged.requestId}'`,
      );
      expect(await it$.processor.processOne(rehomed)).toBe('REJECTED_STEP_UP');
      expect(outcomeOf(rehomed)).toBe('REJECTED_STEP_UP:REQUEST_ID_MISMATCH');
      expect(raisesP1(rehomed)).toBe(true);
      noWrites(uni, rehomed, before);
    });

    it('the stored assertion differs from the one the request carries (the ops-api presents a proof the database never recorded): ASSERTION_ROW_MISMATCH, a P1, zero writes', async () => {
      const uni = await newUniversity();
      const staged = stage(editor, editPayload(uni));
      const before = { field: fieldOf(uni), revs: revisions(uni) };
      asMigrator(
        `UPDATE apps.wiki_curator_request SET step_up_assertion_json = jsonb_set(step_up_assertion_json, '{response,signature}', to_jsonb('AAAAAAAAAAAAAAAA'::text)) WHERE id = '${staged.requestId}'`,
      );
      expect(await it$.processor.processOne(staged.requestId)).toBe('REJECTED_STEP_UP');
      expect(outcomeOf(staged.requestId)).toBe('REJECTED_STEP_UP:ASSERTION_ROW_MISMATCH');
      expect(raisesP1(staged.requestId)).toBe(true);
      noWrites(uni, staged.requestId, before);
    });

    it('RBAC IT 11b / IT 12 control: JSONB real-row hash round trip (hash agreement on real rows): az/ru text with quotes and backslashes and nested numbers survive storage and re-hash to the signed hash', async () => {
      const uni = await newUniversity();
      const value = {
        az: 'Müraciət "haqqı" \\ kartla',
        ru: 'Оплата картой — 1.50 €',
        n: [0.1, 1e21, 12345678901234, -0.000001],
        deep: { a: { b: null } },
      };
      const { requestId } = stage(
        editor,
        editPayload(uni, {
          field_path: 'general_rules_json',
          value,
          reason: 'cited "quote" \\ az/ru: Əlavə şərtlər',
        }),
      );
      expect(await it$.processor.processOne(requestId)).toBe('APPLIED');
      expect(adminSql(`SELECT general_rules_json -> 'ru' FROM wiki.university WHERE id = '${uni}'`)).toBe(
        '"Оплата картой — 1.50 €"',
      );
    });
  });

  describe('who may act (REJECTED_ROLE) and the challenge binding (L-2)', () => {
    it.each(['https://a:b/x', 'https://host:99999/x', 'https://exa%mple.pl/x'])(
      '[review C1 M-2] a citation URL the URL parser refuses (%s) ends the request as REJECTED_INVALID / PAYLOAD_SCHEMA with ONE outcome row and no writes (it never throws, so it cannot poison the inbox); CONTROL: a parseable URL is applied',
      async (badUrl) => {
        const uni = await newUniversity();
        const bad = stage(editor, editPayload(uni, { source_url: badUrl }));
        const before = { field: fieldOf(uni), revs: revisions(uni) };
        expect(await it$.processor.processOne(bad.requestId)).toBe('REJECTED_INVALID');
        expect(outcomeOf(bad.requestId)).toBe('REJECTED_INVALID:PAYLOAD_SCHEMA');
        expect(raisesP1(bad.requestId)).toBe(false);
        noWrites(uni, bad.requestId, before);
        const control = stage(editor, editPayload(uni));
        expect(await it$.processor.processOne(control.requestId)).toBe('APPLIED');
      },
    );

    it('[review C1 L-4] a row that was both tampered with and re-pointed to a suspended admin raises its P1 (PAYLOAD_HASH_MISMATCH), it is not hidden behind REJECTED_ROLE; CONTROL: the same suspended admin on an untampered row is REJECTED_ROLE without a ticket', async () => {
      const quiet = await enrollAdmin('WIKI_EDITOR');
      const uni = await newUniversity();
      const plain = stage(quiet, editPayload(uni));
      const tampered = stage(quiet, editPayload(uni));
      asMigrator(`UPDATE ops.admin_user SET status = 'SUSPENDED' WHERE id = '${quiet.id}'`);
      asMigrator(
        `UPDATE apps.wiki_curator_request SET payload_json = jsonb_set(payload_json, '{value}', 'false') WHERE id = '${tampered.requestId}'`,
      );
      expect(await it$.processor.processOne(plain.requestId)).toBe('REJECTED_ROLE');
      expect(outcomeOf(plain.requestId)).toBe('REJECTED_ROLE:ADMIN_NOT_ACTIVE');
      expect(raisesP1(plain.requestId)).toBe(false);
      expect(await it$.processor.processOne(tampered.requestId)).toBe('REJECTED_STEP_UP');
      expect(outcomeOf(tampered.requestId)).toBe('REJECTED_STEP_UP:PAYLOAD_HASH_MISMATCH');
      expect(raisesP1(tampered.requestId)).toBe(true);
    });

    it('a role the founder removed after the request was queued is REJECTED_ROLE (RBAC IT 12): the LIVE table decides, no ticket, zero writes; CONTROL: the restored table applies it', async () => {
      const uni = await newUniversity();
      const { requestId } = stage(editor, editPayload(uni));
      const before = { field: fieldOf(uni), revs: revisions(uni) };
      asMigrator(
        `UPDATE ops.role_permission SET roles = array_remove(roles, 'WIKI_EDITOR'), version = version + 1, updated_by_admin_id = '${founder.id}' WHERE capability = 'WIKI_HUMAN_EDIT'`,
      );
      try {
        expect(await it$.processor.processOne(requestId)).toBe('REJECTED_ROLE');
        expect(outcomeOf(requestId)).toBe('REJECTED_ROLE:CAPABILITY_NOT_GRANTED');
        expect(raisesP1(requestId)).toBe(false);
        noWrites(uni, requestId, before);
      } finally {
        asMigrator(
          `UPDATE ops.role_permission SET roles = default_roles, version = version + 1, updated_by_admin_id = '${founder.id}' WHERE capability = 'WIKI_HUMAN_EDIT'`,
        );
      }
      const control = stage(editor, editPayload(uni));
      expect(await it$.processor.processOne(control.requestId)).toBe('APPLIED');
    });

    it('the allow-list is SUPER_ADMIN only, hard-coded in the curator: a request whose signer is no longer a SUPER_ADMIN is REJECTED_ROLE, nothing is written; CONTROL: the SUPER_ADMIN applies it', async () => {
      const host = `${uniqueId('it-allow')}.edu.pl`;
      const payload = {
        kind: 'ALLOWLIST_UPSERT',
        host,
        country_iso2: 'PL',
        org_kind: 'UNIVERSITY',
        allow_subdomains: true,
        default_fetch_mode: 'HTTP_FIRST',
        active: true,
        reason: 'a new official domain',
      };
      const demoted = await enrollAdmin('SUPER_ADMIN');
      const denied = stage(demoted, payload);
      asMigrator(`UPDATE ops.admin_user SET role = 'WIKI_EDITOR' WHERE id = '${demoted.id}'`);
      expect(await it$.processor.processOne(denied.requestId)).toBe('REJECTED_ROLE');
      expect(outcomeOf(denied.requestId)).toBe('REJECTED_ROLE:ALLOWLIST_IS_SUPER_ADMIN_ONLY');
      expect(adminSql(`SELECT count(*) FROM wiki.official_domain_allowlist WHERE host = '${host}'`)).toBe(
        '0',
      );
      const ok = stage(founder, payload);
      expect(await it$.processor.processOne(ok.requestId)).toBe('APPLIED');
      expect(adminSql(`SELECT count(*) FROM wiki.official_domain_allowlist WHERE host = '${host}'`)).toBe(
        '1',
      );
      adminSql(`DELETE FROM wiki.official_domain_allowlist WHERE host = '${host}'`);
    });

    it('[L-2] a challenge consumed by ANOTHER admin does not authorise the request: CHALLENGE_MISMATCH, a P1, zero writes; CONTROL: the same admin signing applies', async () => {
      const uni = await newUniversity();
      const wrongAdmin = stage(editor, editPayload(uni), { consumedBy: other });
      const before = { field: fieldOf(uni), revs: revisions(uni) };
      expect(await it$.processor.processOne(wrongAdmin.requestId)).toBe('REJECTED_STEP_UP');
      expect(outcomeOf(wrongAdmin.requestId)).toBe('REJECTED_STEP_UP:CHALLENGE_MISMATCH');
      expect(raisesP1(wrongAdmin.requestId)).toBe(true);
      noWrites(uni, wrongAdmin.requestId, before);
      const control = stage(editor, editPayload(uni));
      expect(await it$.processor.processOne(control.requestId)).toBe('APPLIED');
    });

    it('[L-2] a challenge issued for ANOTHER action does not authorise the request: CHALLENGE_MISMATCH, a P1, zero writes', async () => {
      const uni = await newUniversity();
      const wrongAction = stage(editor, editPayload(uni), { challengeAction: 'WIKI_UNQUARANTINE' });
      const before = { field: fieldOf(uni), revs: revisions(uni) };
      expect(await it$.processor.processOne(wrongAction.requestId)).toBe('REJECTED_STEP_UP');
      expect(outcomeOf(wrongAction.requestId)).toBe('REJECTED_STEP_UP:CHALLENGE_MISMATCH');
      expect(raisesP1(wrongAction.requestId)).toBe(true);
      noWrites(uni, wrongAction.requestId, before);
    });

    it('a request that waited more than 24 hours is REJECTED_STEP_UP INBOX_EXPIRED with NO ticket (nothing was tampered with); CONTROL: a fresh one applies', async () => {
      const uni = await newUniversity();
      const stale = stage(editor, editPayload(uni), { ageHours: 25 });
      const before = { field: fieldOf(uni), revs: revisions(uni) };
      expect(await it$.processor.processOne(stale.requestId)).toBe('REJECTED_STEP_UP');
      expect(outcomeOf(stale.requestId)).toBe('REJECTED_STEP_UP:INBOX_EXPIRED');
      expect(raisesP1(stale.requestId)).toBe(false);
      noWrites(uni, stale.requestId, before);
      const fresh = stage(editor, editPayload(uni));
      expect(await it$.processor.processOne(fresh.requestId)).toBe('APPLIED');
    });
  });

  describe('applying: stale versions, citations, NOOP_ALREADY', () => {
    it('REJECTED_STALE_VERSION when the node moved on; CONTROL: the current version applies', async () => {
      const uni = await newUniversity();
      const stale = stage(editor, editPayload(uni, { expected_version: 7 }));
      const before = { field: fieldOf(uni), revs: revisions(uni) };
      expect(await it$.processor.processOne(stale.requestId)).toBe('REJECTED_STALE_VERSION');
      noWrites(uni, stale.requestId, before);
      expect(raisesP1(stale.requestId)).toBe(false);
      const ok = stage(editor, editPayload(uni));
      expect(await it$.processor.processOne(ok.requestId)).toBe('APPLIED');
    });

    it('the citation gate: a source outside the official allow-list is REJECTED_INVALID SOURCE_NOT_ALLOWLISTED with zero writes; an identity path and an unknown path are refused too', async () => {
      const uni = await newUniversity();
      const before = { field: fieldOf(uni), revs: revisions(uni) };
      for (const [over, code] of [
        [{ source_url: 'https://evil.example/phish' }, 'SOURCE_NOT_ALLOWLISTED'],
        [{ field_path: 'country_iso2', value: 'DE' }, 'IDENTITY_PATH'],
        [{ field_path: 'no_such_field' }, 'FIELD_PATH_UNKNOWN'],
        [{ field_path: 'sends_email_notifications', value: 'not-a-boolean' }, 'VALUE_SCHEMA'],
      ] as const) {
        const bad = stage(editor, editPayload(uni, over));
        expect(await it$.processor.processOne(bad.requestId)).toBe('REJECTED_INVALID');
        expect(outcomeOf(bad.requestId)).toBe(`REJECTED_INVALID:${code}`);
        noWrites(uni, bad.requestId, before);
        expect(raisesP1(bad.requestId)).toBe(false);
      }
    });

    it('a second edit that changes nothing and is already locked is NOOP_ALREADY: one outcome row, no receipt, no revision', async () => {
      const uni = await newUniversity();
      const first = stage(editor, editPayload(uni));
      expect(await it$.processor.processOne(first.requestId)).toBe('APPLIED');
      const before = { field: fieldOf(uni), revs: revisions(uni) };
      const again = stage(editor, editPayload(uni, { expected_version: 2 }));
      expect(await it$.processor.processOne(again.requestId)).toBe('NOOP_ALREADY');
      noWrites(uni, again.requestId, before);
    });
  });
});
