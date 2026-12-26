import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminCleanupTx, adminSql } from '@prometheus/db/testing';
import type { AdminRole } from '@prometheus/contracts';
import { openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { itEmailHmac } from './support/ops-api-it.js';

/**
 * [T7 M-0.2b][ENG-T7 M-C back-office reads][guardrails: docs/08 section 4 default PII masking, zero-PII audit, G8 RBAC rows (APPLICANT_360_READ, REFUND_LEDGER_READ, TELEMETRY_READ, WIKI_STUDIO_READ)] the directory reads the
 * web-ops cockpit asked for: the masked applicant list, the flags, the ops-minted promo codes, the settlement obligations and the Wiki node search and read, over the REAL database as `ops_api_server`.
 */
describe('[T7-M-0.2b] back-office directory reads', () => {
  let h: RouteHarness;
  const tag = `it7b${randomUUID().slice(0, 6)}`;
  const base = '/api/v1/admin';
  const q = (text: string): string => adminSql(text);
  const auditRows = (action: string): string =>
    q(
      `SELECT coalesce(string_agg(coalesce(before_json::text, '') || coalesce(after_json::text, '') || reason || target_id, ' '), '') FROM ops.admin_audit_log WHERE action = '${action}'`,
    );
  const students: string[] = [];

  const student = (name: string, email: string, status = 'PROFILE_INCOMPLETE'): string => {
    const id = randomUUID();
    students.push(id);
    q(
      `INSERT INTO identity.applicant (id, personal_email, full_name_latin, status, profile_completed_at, dob, citizenship_country, residence_country, email_canonical_hmac, identity_anchor_hmac)
         VALUES ('${id}', '${email}', '${name}', '${status}', ${status === 'PROFILE_INCOMPLETE' ? 'NULL, NULL, NULL, NULL' : "now(), '2000-01-01', 'AZ', 'AZ'"}, '${itEmailHmac(email)}', '${id.replaceAll('-', '')}${'d'.repeat(32)}')`,
    );
    return id;
  };

  beforeAll(async () => {
    h = await openRouteHarness();
  });
  afterAll(async () => {
    q(`DELETE FROM commerce.settlement_obligation WHERE dedupe_key LIKE '${tag}%'`);
    adminCleanupTx([
      `DELETE FROM wiki.node_revision WHERE node_key LIKE '${tag}%'`,
      `DELETE FROM commerce.promo_code WHERE code LIKE 'IT7B${tag.slice(4).toUpperCase()}%'`,
      ...students.map((id) => `DELETE FROM identity.applicant WHERE id = '${id}'`),
    ]);
    await h?.close();
  });

  /** R7 H-2: the search term travels in a POST body (a URL is logged); the GET list takes none. */
  const find = (role: AdminRole, query: string, extra: Record<string, unknown> = {}) =>
    h.post(role, `${base}/applicants/search`, { q: query, ...extra });

  describe('GET /applicants and POST /applicants/search', () => {
    it('lists MASKED identities, finds them by id, by the EXACT e-mail and by a name PREFIX, filters by status, pages by keyset; the audit row holds the query KIND, the count and a keyed digest, never the text', async () => {
      const a = student(`${tag} Elvin`, `elvin.${tag}@example.test`);
      const b = student(`${tag} Leyla`, `leyla.${tag}@example.test`, 'ACTIVE_APPLICANT');
      const c = student(`${tag} Murad`, `murad.${tag}@example.test`);
      const byId = await find('STUDENT_SUPPORT', a);
      expect(byId.status, JSON.stringify(byId.body)).toBe(200);
      const [one] = byId.body['applicants'] as Record<string, unknown>[];
      expect(one).toMatchObject({
        applicant_id: a,
        status: 'PROFILE_INCOMPLETE',
        applications_count: 0,
        profile_completed: false,
      });
      expect(String(one?.['name'])).toMatch(/^[a-z]\*+ E\*+$/);
      expect(String(one?.['email'])).toMatch(/^e\*\*\*@e\*+\.test$/);
      expect(JSON.stringify(byId.body)).not.toContain(`elvin.${tag}`);
      expect(JSON.stringify(byId.body)).not.toContain('Elvin');
      // the exact address finds exactly its owner (case and surrounding blanks are not part of the address)
      const byMail = await find('STUDENT_SUPPORT', ` ELVIN.${tag}@Example.test `);
      expect((byMail.body['applicants'] as { applicant_id: string }[]).map((x) => x.applicant_id)).toEqual([
        a,
      ]);
      const byText = await find('OPS_MANAGER', tag, { limit: 2 });
      const page1 = byText.body['applicants'] as { applicant_id: string }[];
      expect(page1).toHaveLength(2);
      expect(typeof byText.body['next_cursor']).toBe('string');
      const page2 = await find('OPS_MANAGER', tag, { limit: 2, cursor: String(byText.body['next_cursor']) });
      const ids = [...page1, ...(page2.body['applicants'] as { applicant_id: string }[])].map(
        (x) => x.applicant_id,
      );
      expect(new Set(ids)).toEqual(new Set([a, b, c]));
      expect(page2.body['next_cursor']).toBeNull();
      const active = await find('OPS_MANAGER', tag, { status: 'ACTIVE_APPLICANT' });
      expect((active.body['applicants'] as { applicant_id: string }[]).map((x) => x.applicant_id)).toEqual([
        b,
      ]);
      // a LIKE metacharacter is a character, not a wildcard
      expect(((await find('OPS_MANAGER', `${tag}%%%`)).body['applicants'] as unknown[]).length).toBe(0);
      const audit = auditRows('APPLICANT_DIRECTORY_SEARCHED');
      for (const kind of ['ID', 'EMAIL', 'NAME_PREFIX']) expect(audit).toContain(`"query_kind": "${kind}"`);
      expect(audit).toMatch(/"query_sha256": "[0-9a-f]{64}"/);
      expect(audit).not.toContain(tag);
      expect(audit).not.toContain('example.test');
      expect(audit).not.toContain('Elvin');
    });

    it('[R1 MEDIUM] the letter-by-letter oracle is gone: a fragment from the MIDDLE of a name or an address finds nothing, a partial address finds nothing, a prefix under 3 characters is 400; the old substring reading is the control', async () => {
      const mid = `zq${randomUUID().slice(0, 6)}`;
      const owner = student(`Prefix${mid} Rzayev`, `local.${mid}@example.test`);
      const get = (query: string) => find('OPS_MANAGER', query);
      const idsOf = (res: { body: Record<string, unknown> }) =>
        (res.body['applicants'] as { applicant_id: string }[]).map((x) => x.applicant_id);
      // a fragment of the middle of the name / the address: nothing (the infix `%q%` of the old reader found the owner for each of these)
      expect(idsOf(await get(mid))).toEqual([]);
      expect(idsOf(await get(`local.${mid}`))).toEqual([]);
      expect(idsOf(await get(`local.${mid}@example`))).toEqual([]);
      expect(idsOf(await get(`@example.test`))).toEqual([]);
      // CONTROLS: the whole name's beginning and the whole address still find the owner
      expect(idsOf(await get(`Prefix${mid}`))).toEqual([owner]);
      expect(idsOf(await get(`local.${mid}@example.test`))).toEqual([owner]);
      expect((await get('Pr')).status).toBe(400);
      // the text of every probe stays out of the audit row
      expect(auditRows('APPLICANT_DIRECTORY_SEARCHED')).not.toContain(mid);
    });

    it('[R1 MEDIUM] a search page is capped at 25 rows whatever limit asks for; an id or the empty list keep their own page size', async () => {
      const stem = `cap${randomUUID().slice(0, 6)}`;
      for (let i = 0; i < 27; i += 1) student(`${stem} N${i}`, `n${i}.${stem}@example.test`);
      const res = await find('OPS_MANAGER', stem, { limit: 100 });
      expect((res.body['applicants'] as unknown[]).length).toBe(25);
      expect(typeof res.body['next_cursor']).toBe('string');
    });

    it('CONTROLS: a short query, an unknown parameter, a forged cursor and an over-large page are 400; FINANCE_ANALYST and WIKI_EDITOR are 403; no session is 401', async () => {
      for (const bad of [
        { q: 'ab' },
        { q: 'abc', surprise: 1 },
        { q: 'abc', cursor: 'not-a-cursor-at-all' },
        { q: 'abc', limit: 500 },
        { q: 'abc', status: 'lower' },
      ])
        expect(
          (await h.post('OPS_MANAGER', `${base}/applicants/search`, bad)).status,
          JSON.stringify(bad),
        ).toBe(400);
      // R7 H-2 control: the GET list accepts NO search term (a name or e-mail in a URL is logged), an unknown parameter is 400
      expect((await h.get('OPS_MANAGER', `${base}/applicants?q=abcdef`)).status).toBe(400);
      expect((await h.get('OPS_MANAGER', `${base}/applicants?limit=500`)).status).toBe(400);
      expect((await h.get('OPS_MANAGER', `${base}/applicants?status=lower`)).status).toBe(400);
      expect((await h.get('OPS_MANAGER', `${base}/applicants?limit=2`)).status).toBe(200);
      expect((await h.post('STUDENT_SUPPORT', `${base}/applicants/search`, { q: 'abcdef' })).status).toBe(
        200,
      );
      expect(
        (await h.it$.request('POST', `${base}/applicants/search`, { body: { q: 'abcdef' } })).status,
      ).toBe(401);
      for (const role of ['FINANCE_ANALYST', 'WIKI_EDITOR'] as const) {
        expect((await h.get(role, `${base}/applicants`)).status, role).toBe(403);
        expect((await h.post(role, `${base}/applicants/search`, { q: 'abcdef' })).status, role).toBe(403);
      }
      expect((await h.it$.request('GET', `${base}/applicants`)).status).toBe(401);
    });
  });

  describe('GET /flags', () => {
    it('lists every flag with the step-up action that changes it; the Wiki editor sees only the crawler pause, Student Support none', async () => {
      const full = await h.get('SUPER_ADMIN', `${base}/flags`);
      expect(full.status).toBe(200);
      const flags = full.body['flags'] as {
        flag_key: string;
        step_up_action: string;
        enabled: boolean;
        source: string;
      }[];
      expect(flags.map((f) => f.flag_key)).toContain('whatsapp_enabled');
      expect(flags.find((f) => f.flag_key === 'crawler.paused')?.step_up_action).toBe('CRAWLER_PAUSE_SET');
      expect(flags.find((f) => f.flag_key === 'scale_pause')?.step_up_action).toBe('FLAG_SET');
      expect(flags.every((f) => typeof f.enabled === 'boolean' && typeof f.source === 'string')).toBe(true);
      expect(
        ((await h.get('WIKI_EDITOR', `${base}/flags`)).body['flags'] as { flag_key: string }[]).map(
          (f) => f.flag_key,
        ),
      ).toEqual(['crawler.paused']);
      expect((await h.get('STUDENT_SUPPORT', `${base}/flags`)).body['flags']).toEqual([]);
      expect((await h.get('FINANCE_ANALYST', `${base}/flags`)).status).toBe(200);
    });
  });

  describe('GET /promos', () => {
    it("lists the ops-minted partner and ambassador codes with their paid uses, never a student's own PRM- code", async () => {
      const code = `IT7B${tag.slice(4).toUpperCase()}1`;
      // the way a code comes to exist: the founder-gated, signed mint (the list reads what the mint wrote)
      const minted = await h.signed('OPS_MANAGER', 'POST', `${base}/promos`, 'PROMO_MINT', {
        code,
        kind: 'IELTS_PARTNER',
        beneficiary_ref: `it-partner-${tag}`,
        partner_bounty_cents: 1500,
        reason: 'it fixture partner for the directory list',
      });
      expect(minted.status, JSON.stringify(minted.body)).toBe(201);
      const owner = student(`Owner ${tag}`, `owner.${tag}@example.test`);
      q(
        `INSERT INTO commerce.promo_code (code, kind, owner_applicant_id) VALUES ('PRM-${tag
          .slice(4, 10)
          .toUpperCase()
          .replace(/[01IO]/g, '2')}22', 'PEER_REFERRAL', '${owner}')`,
      );
      const res = await h.get('FINANCE_ANALYST', `${base}/promos?limit=200`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const promos = res.body['promos'] as {
        code: string;
        kind: string;
        partner_bounty_cents: number | null;
        paid_uses: number;
        beneficiary_ref: string;
      }[];
      expect(promos.find((p) => p.code === code)).toMatchObject({
        kind: 'IELTS_PARTNER',
        partner_bounty_cents: 1500,
        paid_uses: 0,
        beneficiary_ref: `it-partner-${tag}`,
      });
      expect(promos.some((p) => p.kind === 'PEER_REFERRAL')).toBe(false);
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR'] as const)
        expect((await h.get(role, `${base}/promos`)).status, role).toBe(403);
      expect((await h.get('OPS_MANAGER', `${base}/promos?limit=0`)).status).toBe(400);
    });
  });

  describe('GET /orders [C-12]', () => {
    it('finds an order by id, by reference, by applicant and by status, with its items; one selector only; the PII columns are never on the wire; Student Support is 403; the audit row holds the kind and the count', async () => {
      const a = student(`${tag} Order`, `order.${tag}@example.test`);
      const id = randomUUID();
      q(
        `INSERT INTO commerce."order" (id, order_ref, applicant_id, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction,
            az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, payer_email, guardian_name, guardian_email)
         VALUES ('${id}', 'PRM-C12-' || upper(substr(md5('${id}'), 1, 8)), '${a}', 'S2027', 'OPTION_C_VAT_INCLUSIVE', '{}'::jsonb, repeat('b', 64), 'PENDING_PAYMENT', 'AZ',
                 'POST_STS_INCLUSIVE', 9900, 9900, 9900, now() + interval '1 hour', 'payer.${tag}@example.test', 'Guardian ${tag}', 'guardian.${tag}@example.test')`,
      );
      const ref = q(`SELECT order_ref FROM commerce."order" WHERE id = '${id}'`);
      const byId = await h.get('FINANCE_ANALYST', `${base}/orders?id=${id}`);
      expect(byId.status, JSON.stringify(byId.body)).toBe(200);
      const [one] = byId.body['orders'] as Record<string, unknown>[];
      expect(one).toMatchObject({
        id,
        order_ref: ref,
        applicant_id: a,
        status: 'PENDING_PAYMENT',
        gross_eur_cents: 9900,
        has_payment_intent: false,
        items: [],
      });
      expect(JSON.stringify(byId.body)).not.toContain(tag); // no payer e-mail, no guardian name or e-mail
      for (const url of [`ref=${ref}`, `applicant_id=${a}`, 'status=PENDING_PAYMENT&limit=100']) {
        const r = await h.get('OPS_MANAGER', `${base}/orders?${url}`);
        expect(r.status, url).toBe(200);
        expect((r.body['orders'] as { id: string }[]).map((o) => o.id)).toContain(id);
      }
      // controls: no selector, two selectors, a malformed id and the wrong role are refused
      expect((await h.get('FINANCE_ANALYST', `${base}/orders`)).status).toBe(400);
      expect((await h.get('FINANCE_ANALYST', `${base}/orders?id=${id}&ref=${ref}`)).status).toBe(400);
      expect((await h.get('FINANCE_ANALYST', `${base}/orders?id=nope`)).status).toBe(400);
      expect((await h.get('STUDENT_SUPPORT', `${base}/orders?id=${id}`)).status).toBe(403);
      expect((await h.get('FINANCE_ANALYST', `${base}/orders?id=${randomUUID()}`)).body['orders']).toEqual(
        [],
      );
      expect(auditRows('ORDERS_LIST')).not.toContain(tag);
      q(`DELETE FROM commerce."order" WHERE id = '${id}'`);
    });
  });

  describe('GET /settlement-obligations', () => {
    it('lists what waits for a human by default (oldest first) and everything on request; counts and codes only', async () => {
      const waiting = randomUUID();
      const done = randomUUID();
      q(
        `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, reason_code, status, consecutive_failures, created_at)
           VALUES ('${waiting}', '${tag}-w', 'SEND_RECEIPT', 'IT7B', 'MANUAL_PAYOUT_REQUIRED', 6, now() - interval '3 days'),
                  ('${done}', '${tag}-d', 'SEND_RECEIPT', 'IT7B', 'SUCCEEDED', 0, now())`,
      );
      const open = await h.get('FINANCE_ANALYST', `${base}/settlement-obligations?limit=200`);
      expect(open.status, JSON.stringify(open.body)).toBe(200);
      expect(open.body['scope']).toBe('NEEDS_HUMAN');
      const ids = (open.body['obligations'] as { id: string }[]).map((o) => o.id);
      expect(ids).toContain(waiting);
      expect(ids).not.toContain(done);
      const all = await h.get('FINANCE_ANALYST', `${base}/settlement-obligations?scope=ALL&limit=200`);
      // ALL is newest first on a database the other files share: the settled row (created now) is on the first page, the three-day-old waiting row may not be
      expect((all.body['obligations'] as { id: string }[]).map((o) => o.id)).toContain(done);
      expect(all.body['scope']).toBe('ALL');
      const row = (open.body['obligations'] as Record<string, unknown>[]).find((o) => o['id'] === waiting);
      expect(Object.keys(row ?? {}).sort()).toEqual([
        'amount_eur_cents',
        'attempts',
        'consecutive_failures',
        'created_at',
        'dispute_status',
        'id',
        'kind',
        'last_error',
        'ops_resolution',
        'order_id',
        'reason_code',
        'status',
        'updated_at',
      ]);
      expect([row?.['attempts'], row?.['consecutive_failures']]).toEqual([0, 6]);
      expect((await h.get('STUDENT_SUPPORT', `${base}/settlement-obligations`)).status).toBe(403);
      expect((await h.get('OPS_MANAGER', `${base}/settlement-obligations?scope=NONE`)).status).toBe(400);
    });
  });

  describe('GET /wiki/nodes and /wiki/nodes/:layer/:nodeKey', () => {
    const rev = (
      key: string,
      version: number,
      after: unknown,
      before: unknown,
      reason: string | null,
      actor = 'AI_CURATOR',
    ): string =>
      `INSERT INTO wiki.node_revision (id, layer, node_key, version, actor, before_json, after_json, reason, quarantine_reason_code)
         VALUES ('${randomUUID()}', 'UNIVERSITY', '${key}', ${version}, '${actor}', ${before === null ? 'NULL' : `'${JSON.stringify(before)}'::jsonb`}, '${JSON.stringify(after)}'::jsonb, 'it fixture', ${reason === null ? 'NULL' : `'${reason}'`})`;

    it('searches the nodes by layer and key fragment (latest revision each, keyset paged) and reads one node with its fields, quarantine evidence, pins and history', async () => {
      adminCleanupTx([
        rev(`${tag}-a`, 1, { name: 'A v1', verification_depth: 'BASELINE' }, null, null),
        rev(
          `${tag}-a`,
          2,
          { name: 'A v2', verification_depth: 'DEEP_VERIFIED' },
          { name: 'A v1' },
          null,
          'HUMAN',
        ),
        rev(
          `${tag}-b`,
          4,
          { verification_depth: 'QUARANTINED', evidence: { why: 'x' } },
          { name: 'B fields' },
          'VERIFIER_DISCREPANCY',
        ),
        rev(`${tag}-c`, 1, { name: 'C', verification_depth: 'BASELINE' }, null, null),
      ]);
      const list = await h.get('WIKI_EDITOR', `${base}/wiki/nodes?layer=UNIVERSITY&q=${tag}&limit=2`);
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      const first = list.body['nodes'] as { node_key: string; version: number; verification_depth: string }[];
      expect(first.map((n) => `${n.node_key}:${n.version}:${n.verification_depth}`)).toEqual([
        `${tag}-a:2:DEEP_VERIFIED`,
        `${tag}-b:4:QUARANTINED`,
      ]);
      const next = await h.get(
        'WIKI_EDITOR',
        `${base}/wiki/nodes?layer=UNIVERSITY&q=${tag}&limit=2&cursor=${String(list.body['next_cursor'])}`,
      );
      expect((next.body['nodes'] as { node_key: string }[]).map((n) => n.node_key)).toEqual([`${tag}-c`]);
      expect(next.body['next_cursor']).toBeNull();
      const a = await h.get('WIKI_EDITOR', `${base}/wiki/nodes/UNIVERSITY/${tag}-a`);
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      expect(a.body).toMatchObject({
        layer: 'UNIVERSITY',
        node_key: `${tag}-a`,
        version: 2,
        actor: 'HUMAN',
        quarantine_reason_code: null,
        quarantine_evidence: null,
        locked_field_paths: [],
      });
      expect(a.body['fields']).toEqual({ name: 'A v2', verification_depth: 'DEEP_VERIFIED' });
      expect((a.body['history'] as { version: number }[]).map((x) => x.version)).toEqual([2, 1]);
      // a quarantined node: the fields it quarantined are the node's, the evidence is separate
      const b = await h.get('OPS_MANAGER', `${base}/wiki/nodes/UNIVERSITY/${tag}-b`);
      expect(b.body).toMatchObject({
        version: 4,
        quarantine_reason_code: 'VERIFIER_DISCREPANCY',
        fields: { name: 'B fields' },
        quarantine_evidence: { why: 'x' },
      });
      expect((await h.get('WIKI_EDITOR', `${base}/wiki/nodes/UNIVERSITY/${tag}-nope`)).status).toBe(404);
      expect((await h.get('WIKI_EDITOR', `${base}/wiki/nodes/NOT_A_LAYER/${tag}-a`)).status).toBe(404);
    });

    it('CONTROLS: a LIKE metacharacter is literal; a bad layer, an unknown parameter and a forged cursor are 400; Student Support and Finance are 403', async () => {
      expect(
        ((await h.get('WIKI_EDITOR', `${base}/wiki/nodes?q=${tag}%25%25`)).body['nodes'] as unknown[]).length,
      ).toBe(0);
      for (const bad of ['layer=NOPE', 'q=a', 'cursor=zzzzzzzzzzzz', 'surprise=1'])
        expect((await h.get('WIKI_EDITOR', `${base}/wiki/nodes?${bad}`)).status, bad).toBe(400);
      for (const role of ['STUDENT_SUPPORT', 'FINANCE_ANALYST'] as const) {
        expect((await h.get(role, `${base}/wiki/nodes`)).status, role).toBe(403);
        expect((await h.get(role, `${base}/wiki/nodes/UNIVERSITY/${tag}-a`)).status, role).toBe(403);
      }
    });
  });
});
