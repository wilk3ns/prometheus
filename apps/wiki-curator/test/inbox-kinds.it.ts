import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import {
  MANUAL_CRAWL_COOLDOWN_MS,
  MANUAL_CRAWL_TRIGGERS_PER_UTC_DAY,
} from '../src/inbox/apply/crawler-controls.js';
import type { InboxStore, InboxTx } from '../src/inbox/ports.js';
import {
  ensureOfficialHost,
  OFFICIAL_HOST,
  openInboxIt,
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
  stageBreakerQuarantine,
  stageRequest,
  type StagedAdmin,
} from './support/ops-staging.js';

/**
 * [T6-M-C2b][architect C1 section 5.2, option-B memo sections 3.2 and 4][guardrails: ADR-020 single writer, G8 crawler controls] the other eight request
 * kinds over real rows: release and manual or breaker quarantine, schema and display-name decisions, and the four crawler controls with the host policy and the
 * seed-URL policy re-run in the curator. Every refusal has the control that proves the fixture is otherwise accepted.
 */
// each staged request is several superuser round trips through the compose postgres: give the heavy tests room
vi.setConfig({ testTimeout: 400_000 });

describe('[T6-M-C2b] curator inbox: every request kind', () => {
  let it$: InboxIt;
  let editor: StagedAdmin;
  let founder: StagedAdmin;
  let manager: StagedAdmin;
  const hosts: string[] = [];
  const targets: string[] = [];
  const stage = (...args: Parameters<typeof stageRequest>) => stageRequest(...args);
  const run = async (id: string) => it$.processor.processOne(id);
  const depthOf = (id: string): string =>
    adminSql(`SELECT verification_depth || ':' || version FROM wiki.university WHERE id = '${id}'`);

  beforeAll(async () => {
    it$ = await openInboxIt();
    ensureOfficialHost();
    editor = await enrollAdmin('WIKI_EDITOR');
    founder = await enrollAdmin('SUPER_ADMIN');
    manager = await enrollAdmin('OPS_MANAGER');
  });
  afterAll(async () => {
    for (const t of targets)
      adminSql(
        `DELETE FROM wiki.crawl_run WHERE target_key = '${t}'; DELETE FROM wiki.crawl_target WHERE target_key = '${t}'`,
      );
    for (const h of hosts) adminSql(`DELETE FROM wiki.official_domain_allowlist WHERE host = '${h}'`);
    await it$?.close();
  });

  describe('UNQUARANTINE, QUARANTINE_URGENT (manual and the CB-04 breaker)', () => {
    const quarantine = (id: string) =>
      it$.layers.quarantineNode({
        layer: 'UNIVERSITY',
        nodeKey: id,
        expectedVersion: 1,
        actor: 'AI_CURATOR',
        reason: 'it fixture',
        reasonCode: 'OTHER',
        evidence: {},
      });
    const releasePayload = (id: string, version: number) => ({
      kind: 'UNQUARANTINE',
      layer: 'UNIVERSITY',
      node_key: id,
      season: SEASON,
      expected_version: version,
      reason: 'reviewed by hand',
    });

    it('releases a quarantined node to BASELINE with a receipt; CONTROL beside it: a node whose required paths are uncited is REJECTED_INVALID REQUIRED_PATH_UNCITED and stays quarantined', async () => {
      const cited = uniqueId('it-rel');
      await seedUniversity(it$.layers, cited);
      await quarantine(cited);
      const ok = stage(editor, releasePayload(cited, 2));
      expect(await run(ok.requestId)).toBe('APPLIED');
      expect(depthOf(cited)).toBe('BASELINE:3');
      expect(receiptCount(ok.requestId)).toBe(1);
      const uncited = uniqueId('it-rel');
      await seedUniversity(it$.layers, uncited, { cited: false });
      await quarantine(uncited);
      const bad = stage(editor, releasePayload(uncited, 2));
      expect(await run(bad.requestId)).toBe('REJECTED_INVALID');
      expect(outcomeOf(bad.requestId)).toBe('REJECTED_INVALID:REQUIRED_PATH_UNCITED');
      expect(depthOf(uncited)).toBe('QUARANTINED:2');
      expect(receiptCount(bad.requestId)).toBe(0);
    });

    it('a release of a node nobody quarantined is NOOP_ALREADY (the desired state holds), a stale version is REJECTED_STALE_VERSION', async () => {
      const id = uniqueId('it-rel');
      await seedUniversity(it$.layers, id);
      const noop = stage(editor, releasePayload(id, 1));
      expect(await run(noop.requestId)).toBe('NOOP_ALREADY');
      expect(outcomeCount(noop.requestId)).toBe(1);
      expect(receiptCount(noop.requestId)).toBe(0);
      await quarantine(id);
      const stale = stage(editor, releasePayload(id, 1));
      expect(await run(stale.requestId)).toBe('REJECTED_STALE_VERSION');
      expect(depthOf(id)).toBe('QUARANTINED:2');
    });

    it('a founder quarantines a node (MANUAL_QUARANTINE receipt); a second request is NOOP_ALREADY; the CB-04 breaker request needs no proof, leaves a revision with CB04_REFUND_SIGNAL and NO receipt', async () => {
      const manual = uniqueId('it-q');
      await seedUniversity(it$.layers, manual);
      const first = stage(founder, {
        kind: 'QUARANTINE_URGENT',
        layer: 'UNIVERSITY',
        node_key: manual,
        season: SEASON,
        reason: 'wrong fee on the page',
      });
      expect(await run(first.requestId)).toBe('APPLIED');
      expect(depthOf(manual)).toBe('QUARANTINED:2');
      expect(
        adminSql(`SELECT action FROM wiki.human_edit_receipt WHERE request_id = '${first.requestId}'`),
      ).toBe('MANUAL_QUARANTINE');
      const again = stage(founder, {
        kind: 'QUARANTINE_URGENT',
        layer: 'UNIVERSITY',
        node_key: manual,
        season: SEASON,
        reason: 'again',
      });
      expect(await run(again.requestId)).toBe('NOOP_ALREADY');
      const breaker = uniqueId('it-cb');
      await seedUniversity(it$.layers, breaker);
      const id = stageBreakerQuarantine({
        layer: 'UNIVERSITY',
        node_key: breaker,
        season: SEASON,
        reason: 'CB-04 refund signal',
      });
      expect(await run(id)).toBe('APPLIED');
      expect(depthOf(breaker)).toBe('QUARANTINED:2');
      expect(receiptCount(id)).toBe(0);
      expect(
        adminSql(
          `SELECT quarantine_reason_code FROM wiki.node_revision WHERE layer = 'UNIVERSITY' AND node_key = '${breaker}' AND version = 2`,
        ),
      ).toBe('CB04_REFUND_SIGNAL');
      expect(
        it$.logs.some((l) => l['event'] === 'WIKI_QUARANTINE_BLAST_RADIUS' && l['node_id'] === breaker),
      ).toBe(true);
    });

    it('the urgent quarantines come first in the inbox order, then the oldest', async () => {
      const a = uniqueId('it-ord');
      const b = uniqueId('it-ord');
      await seedUniversity(it$.layers, a);
      await seedUniversity(it$.layers, b);
      const normal = stage(editor, {
        kind: 'UNQUARANTINE',
        layer: 'UNIVERSITY',
        node_key: a,
        season: SEASON,
        expected_version: 1,
        reason: 'older, not urgent',
      });
      const urgent = stage(founder, {
        kind: 'QUARANTINE_URGENT',
        layer: 'UNIVERSITY',
        node_key: b,
        season: SEASON,
        reason: 'newer but urgent',
      });
      const order = await it$.store.pendingIds(500);
      expect(order.indexOf(urgent.requestId)).toBeGreaterThanOrEqual(0);
      expect(order.indexOf(urgent.requestId)).toBeLessThan(order.indexOf(normal.requestId));
      await run(urgent.requestId);
      await run(normal.requestId);
    });
  });

  describe('SCHEMA_DECISION and DISPLAY_NAMES_EDIT', () => {
    const candidate = (): string => {
      const id = randomUUID();
      adminSql(
        `INSERT INTO wiki.schema_candidate (id, layer, field_path, proposed_type, evidence_json) VALUES ('${id}', 'UNIVERSITY', 'it_new_field', 'STRING', '[{"url":"https://${OFFICIAL_HOST}/x"}]'::jsonb)`,
      );
      return id;
    };
    it('decides a PROPOSED candidate once (the decision row names the request and the admin); the same decision again is NOOP_ALREADY, the opposite one REJECTED_INVALID CANDIDATE_NOT_PROPOSED; an unknown id is refused', async () => {
      const id = candidate();
      const payload = (decision: string) => ({
        kind: 'SCHEMA_DECISION',
        candidate_id: id,
        decision,
        reason: 'worth tracking',
      });
      const first = stage(editor, payload('ACCEPTED'));
      expect(await run(first.requestId)).toBe('APPLIED');
      expect(
        adminSql(
          `SELECT status || ':' || (decision_request_id = '${first.requestId}') FROM wiki.schema_candidate WHERE id = '${id}'`,
        ),
      ).toBe('ACCEPTED:true');
      expect(await run(stage(editor, payload('ACCEPTED')).requestId)).toBe('NOOP_ALREADY');
      const opposite = stage(editor, payload('REJECTED'));
      expect(await run(opposite.requestId)).toBe('REJECTED_INVALID');
      expect(outcomeOf(opposite.requestId)).toBe('REJECTED_INVALID:CANDIDATE_NOT_PROPOSED');
      const unknown = stage(editor, {
        kind: 'SCHEMA_DECISION',
        candidate_id: randomUUID(),
        decision: 'ACCEPTED',
        reason: 'no such candidate',
      });
      expect(await run(unknown.requestId)).toBe('REJECTED_INVALID');
      expect(outcomeOf(unknown.requestId)).toBe('REJECTED_INVALID:CANDIDATE_UNKNOWN');
    });

    it('sets the three display names in one versioned write with its own revision; the same names again are NOOP_ALREADY; a stale version is refused', async () => {
      const id = uniqueId('it-dn');
      await seedUniversity(it$.layers, id);
      const payload = (version: number, en: string) => ({
        kind: 'DISPLAY_NAMES_EDIT',
        layer: 'UNIVERSITY',
        node_key: id,
        expected_version: version,
        display_names: { az: 'Varşava Texniki', ru: 'Варшавский технический', en },
        reason: 'brand names',
      });
      // a display-names edit never touches what the university IS: id, names, country, city, domain and type are byte-identical after it
      const identity = (): string =>
        adminSql(
          `SELECT md5(concat_ws('|', id, name_en, name_local, country_iso2, city_id, official_domain, institution_type, official_email_domains_json::text)) FROM wiki.university WHERE id = '${id}'`,
        );
      const identityBefore = identity();
      const ok = stage(editor, payload(1, 'Warsaw Tech'));
      expect(await run(ok.requestId)).toBe('APPLIED');
      expect(identity()).toBe(identityBefore);
      expect(
        adminSql(
          `SELECT display_names_json ->> 'ru' || ':' || version FROM wiki.university WHERE id = '${id}'`,
        ),
      ).toBe('Варшавский технический:2');
      expect(
        adminSql(
          `SELECT actor FROM wiki.node_revision WHERE layer = 'UNIVERSITY' AND node_key = '${id}' AND version = 2`,
        ),
      ).toBe('HUMAN');
      expect(await run(stage(editor, payload(2, 'Warsaw Tech')).requestId)).toBe('NOOP_ALREADY');
      expect(await run(stage(editor, payload(1, 'Another')).requestId)).toBe('REJECTED_STALE_VERSION');
    });
  });

  describe('the crawler controls (option B): the policy runs again in the curator', () => {
    const allowPayload = (host: string, over: Record<string, unknown> = {}) => ({
      kind: 'ALLOWLIST_UPSERT',
      host,
      country_iso2: 'PL',
      org_kind: 'UNIVERSITY',
      allow_subdomains: true,
      default_fetch_mode: 'HTTP_FIRST',
      active: true,
      reason: 'official domain',
      ...over,
    });
    const allowRow = (host: string): string =>
      adminSql(
        `SELECT count(*) || ':' || coalesce(max(active::text), '-') FROM wiki.official_domain_allowlist WHERE host = '${host}'`,
      );

    it('every host the policy refuses is REJECTED_INVALID with its code and writes NOTHING (shared hosting, a bare public suffix, our own domain, an IP literal, a reserved name); CONTROL: a registrable official host is accepted', async () => {
      for (const [host, code] of [
        ['someone.github.io', 'HOST_SHARED_HOSTING'],
        ['edu.pl', 'HOST_PUBLIC_SUFFIX'],
        ['www.it.example.eu', 'HOST_OWN_DOMAIN'],
        ['10.0.0.8', 'HOST_IP_LITERAL'],
        ['campus.internal', 'HOST_RESERVED_NAME'],
        ['someone.edu.pl.', 'HOST_NOT_NORMALISED'], // [review C1 L-2] a trailing dot is a second spelling of the same name
      ] as const) {
        const bad = stage(founder, allowPayload(host));
        expect(await run(bad.requestId)).toBe('REJECTED_INVALID');
        expect(outcomeOf(bad.requestId)).toBe(`REJECTED_INVALID:${code}`);
        expect(allowRow(host)).toBe('0:-');
        expect(receiptCount(bad.requestId)).toBe(0);
      }
      const host = `${uniqueId('it-ok')}.edu.pl`;
      hosts.push(host);
      const ok = stage(founder, allowPayload(host));
      expect(await run(ok.requestId)).toBe('APPLIED');
      expect(allowRow(host)).toBe('1:true');
      expect(await run(stage(founder, allowPayload(host)).requestId)).toBe('NOOP_ALREADY');
      const off = stage(founder, allowPayload(host, { active: false }));
      expect(await run(off.requestId)).toBe('APPLIED');
      expect(allowRow(host)).toBe('1:false');
    });

    it('[review C1 M-3] a host that is already listed can always be switched OFF, even when the host policy has since come to refuse it; CONTROL: switching it ON again, or listing a new host of that kind, is still refused', async () => {
      const listed = `${uniqueId('it-psl')}.github.io`; // on the list from before the Public Suffix List marked it shared hosting
      hosts.push(listed);
      adminSql(
        `INSERT INTO wiki.official_domain_allowlist (host, country_iso2, org_kind, allow_subdomains, default_fetch_mode)
           VALUES ('${listed}', 'PL', 'UNIVERSITY', true, 'HTTP_FIRST')`,
      );
      const on = stage(founder, allowPayload(listed));
      expect(await run(on.requestId)).toBe('REJECTED_INVALID');
      expect(outcomeOf(on.requestId)).toBe('REJECTED_INVALID:HOST_SHARED_HOSTING');
      const fresh = `${uniqueId('it-psl')}.github.io`;
      hosts.push(fresh);
      const addInactive = stage(founder, allowPayload(fresh, { active: false }));
      expect(await run(addInactive.requestId)).toBe('REJECTED_INVALID');
      expect(allowRow(fresh)).toBe('0:-');
      const off = stage(founder, allowPayload(listed, { active: false }));
      expect(await run(off.requestId)).toBe('APPLIED');
      expect(allowRow(listed)).toBe('1:false');
    });

    const targetPayload = (key: string, seeds: string[], over: Record<string, unknown> = {}) => ({
      kind: 'CRAWL_TARGET_UPSERT',
      target_key: key,
      country_iso2: 'PL',
      layer_hint: 'UNIVERSITY',
      seed_urls: seeds,
      max_depth: 1,
      max_pages: 10,
      active: true,
      reason: 'seed an official site',
      ...over,
    });
    const targetRow = (key: string): string =>
      adminSql(`SELECT count(*) FROM wiki.crawl_target WHERE target_key = '${key}'`);

    it('a seed URL is REJECTED_INVALID unless https on an ACTIVE allow-listed host (not listed, http, port, fragment, deactivated host) and JS_CATALOG caps depth and pages; CONTROL: the compliant target is created, then NOOP_ALREADY unchanged', async () => {
      const host = `${uniqueId('it-seed')}.edu.pl`;
      hosts.push(host);
      expect(await run(stage(founder, allowPayload(host)).requestId)).toBe('APPLIED');
      const jsHost = `${uniqueId('it-js')}.edu.pl`;
      hosts.push(jsHost);
      expect(
        await run(stage(founder, allowPayload(jsHost, { default_fetch_mode: 'JS_CATALOG' })).requestId),
      ).toBe('APPLIED');
      const key = `it:${uniqueId('t').toLowerCase()}:2027-fall`;
      targets.push(key);
      const refusals: Array<[string[], Record<string, unknown>, string]> = [
        [['https://www.unlisted-it.edu.pl/a'], {}, 'SEED_HOST_NOT_ALLOWLISTED'],
        [[`http://${host}/a`], {}, 'SEED_URL_SCHEME'],
        [[`https://${host}:8443/a`], {}, 'SEED_URL_PORT'],
        [[`https://${host}/a#frag`], {}, 'SEED_URL_FRAGMENT'],
        [[`https://${jsHost}/catalog`], { max_depth: 3 }, 'JS_CATALOG_CEILING'],
        [[`https://${jsHost}/catalog`], { max_pages: 40 }, 'JS_CATALOG_CEILING'],
      ];
      for (const [seeds, over, code] of refusals) {
        const bad = stage(editor, targetPayload(key, seeds, over));
        expect(await run(bad.requestId)).toBe('REJECTED_INVALID');
        expect(outcomeOf(bad.requestId)).toBe(`REJECTED_INVALID:${code}`);
        expect(targetRow(key)).toBe('0');
      }
      const ok = stage(
        editor,
        targetPayload(key, [`https://${host}/a`, `https://www.${host}/b`], {
          bound_layer: 'UNIVERSITY',
          bound_node_key: 'it-uni',
          season: SEASON,
        }),
      );
      expect(await run(ok.requestId)).toBe('APPLIED');
      expect(targetRow(key)).toBe('1');
      expect(
        adminSql(
          `SELECT bound_layer || ':' || bound_node_key || ':' || season FROM wiki.crawl_target WHERE target_key = '${key}'`,
        ),
      ).toBe(`UNIVERSITY:it-uni:${SEASON}`);
      const same = stage(
        editor,
        targetPayload(key, [`https://${host}/a`, `https://www.${host}/b`], {
          bound_layer: 'UNIVERSITY',
          bound_node_key: 'it-uni',
          season: SEASON,
        }),
      );
      expect(await run(same.requestId)).toBe('NOOP_ALREADY');
      // a host the founder deactivated denies even its seeds (and everything under it)
      expect(await run(stage(founder, allowPayload(host, { active: false })).requestId)).toBe('APPLIED');
      const denied = stage(editor, targetPayload(key, [`https://${host}/c`]));
      expect(await run(denied.requestId)).toBe('REJECTED_INVALID');
      expect(outcomeOf(denied.requestId)).toBe('REJECTED_INVALID:SEED_HOST_NOT_ALLOWLISTED');
    });

    const withTarget = async (): Promise<{ key: string; host: string }> => {
      const host = `${uniqueId('it-run')}.edu.pl`;
      hosts.push(host);
      expect(await run(stage(founder, allowPayload(host)).requestId)).toBe('APPLIED');
      const key = `it:${uniqueId('r').toLowerCase()}:2027-fall`;
      targets.push(key);
      expect(await run(stage(editor, targetPayload(key, [`https://${host}/`])).requestId)).toBe('APPLIED');
      return { key, host };
    };
    const trigger = (key: string, mode = 'CRAWL_ONLY') => ({
      kind: 'CRAWL_RUN_TRIGGER',
      target_key: key,
      mode,
      reason: 'refresh the pages',
    });
    const runs = (key: string): string =>
      adminSql(
        `SELECT count(*) || ':' || coalesce(string_agg(status, ',' ORDER BY status), '-') FROM wiki.crawl_run WHERE target_key = '${key}'`,
      );

    it('a trigger queues exactly one run (request_id, requester, QUEUED); a second trigger while it is active is NOOP_ALREADY (single flight); an unknown or inactive target is REJECTED_INVALID TARGET_UNKNOWN', async () => {
      const { key } = await withTarget();
      const first = stage(manager, trigger(key));
      expect(await run(first.requestId)).toBe('APPLIED');
      expect(runs(key)).toBe('1:QUEUED');
      expect(
        adminSql(
          `SELECT (request_id = '${first.requestId}') || ':' || (requested_by_admin_id = '${manager.id}') || ':' || run_kind || ':' || mode FROM wiki.crawl_run WHERE target_key = '${key}'`,
        ),
      ).toBe('true:true:CRAWL_TARGET:CRAWL_ONLY');
      const second = stage(manager, trigger(key));
      expect(await run(second.requestId)).toBe('NOOP_ALREADY');
      expect(runs(key)).toBe('1:QUEUED');
      // [review C1 L-3] only a run of the SAME mode is "the run this request asked for": another mode is refused, not reported as already done
      const otherMode = stage(manager, trigger(key, 'BASELINE_EXTRACT'));
      expect(await run(otherMode.requestId)).toBe('REJECTED_INVALID');
      expect(outcomeOf(otherMode.requestId)).toBe('REJECTED_INVALID:RUN_ACTIVE');
      expect(runs(key)).toBe('1:QUEUED');
      const unknown = stage(manager, trigger('it:does-not-exist:2027-fall'));
      expect(await run(unknown.requestId)).toBe('REJECTED_INVALID');
      expect(outcomeOf(unknown.requestId)).toBe('REJECTED_INVALID:TARGET_UNKNOWN');
      // the definer never consumes a trigger challenge for a WIKI_EDITOR; a signer demoted AFTER the request was queued is the curator's case
      const demoted = await enrollAdmin('OPS_MANAGER');
      const denied = stage(demoted, trigger(key));
      asMigrator(`UPDATE ops.admin_user SET role = 'WIKI_EDITOR' WHERE id = '${demoted.id}'`);
      expect(await run(denied.requestId)).toBe('REJECTED_ROLE');
      expect(outcomeOf(denied.requestId)).toBe('REJECTED_ROLE:CAPABILITY_NOT_GRANTED');
    });

    it('the 15-minute cooldown: a target that started a run 14 minutes ago is REJECTED_INVALID COOLDOWN_ACTIVE; CONTROL: 16 minutes ago the trigger is accepted', async () => {
      const { key } = await withTarget();
      const seed = (minutes: number): string =>
        adminSql(
          `DELETE FROM wiki.crawl_run WHERE target_key = '${key}'; INSERT INTO wiki.crawl_run (id, run_kind, mode, target_key, status, started_at, finished_at) VALUES ('${randomUUID()}', 'CRAWL_TARGET', 'CRAWL_ONLY', '${key}', 'SUCCEEDED', now() - interval '${minutes} minutes', now() - interval '${minutes - 1} minutes')`,
        );
      expect(MANUAL_CRAWL_COOLDOWN_MS).toBe(15 * 60 * 1000);
      seed(14);
      const cooling = stage(manager, trigger(key));
      expect(await run(cooling.requestId)).toBe('REJECTED_INVALID');
      expect(outcomeOf(cooling.requestId)).toBe('REJECTED_INVALID:COOLDOWN_ACTIVE');
      expect(runs(key)).toBe('1:SUCCEEDED');
      seed(16);
      expect(await run(stage(manager, trigger(key)).requestId)).toBe('APPLIED');
      expect(runs(key)).toBe('2:QUEUED,SUCCEEDED');
    });

    it('25 manual triggers per UTC day: the 26th is REJECTED_INVALID DAILY_TRIGGER_CAP; CONTROL: with 24 earlier triggers today the 25th is accepted', async () => {
      const { key } = await withTarget();
      expect(MANUAL_CRAWL_TRIGGERS_PER_UTC_DAY).toBe(25);
      const day = (n: number): string =>
        adminSql(`DELETE FROM wiki.crawl_run WHERE target_key = 'it:cap-filler' AND requested_by_admin_id IS NOT NULL;
          INSERT INTO wiki.crawl_run (id, run_kind, mode, target_key, status, requested_by_admin_id, created_at)
          SELECT gen_random_uuid(), 'CRAWL_TARGET', 'CRAWL_ONLY', 'it:cap-filler', 'SUCCEEDED', '${manager.id}', date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' FROM generate_series(1, ${n})`);
      targets.push('it:cap-filler');
      const todayBefore = Number(
        adminSql(
          `SELECT count(*) FROM wiki.crawl_run WHERE run_kind = 'CRAWL_TARGET' AND requested_by_admin_id IS NOT NULL AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AND target_key <> 'it:cap-filler'`,
        ),
      );
      day(MANUAL_CRAWL_TRIGGERS_PER_UTC_DAY - 1 - todayBefore);
      expect(await run(stage(manager, trigger(key)).requestId)).toBe('APPLIED');
      adminSql(
        `UPDATE wiki.crawl_run SET status = 'SUCCEEDED' WHERE target_key = '${key}' AND status IN ('QUEUED', 'RUNNING')`,
      );
      const key2 = (await withTarget()).key;
      const capped = stage(manager, trigger(key2));
      expect(await run(capped.requestId)).toBe('REJECTED_INVALID');
      expect(outcomeOf(capped.requestId)).toBe('REJECTED_INVALID:DAILY_TRIGGER_CAP');
      expect(runs(key2)).toBe('0:-');
    });

    it('a seasonal build queues one SEASONAL_BASELINE run per (season, country); the same build again is NOOP_ALREADY (the single-flight index); another season is accepted', async () => {
      const season = `20${30 + Math.floor(Math.random() * 60)}-FALL`;
      const payload = (s: string) => ({
        kind: 'SEASONAL_BUILD_TRIGGER',
        season: s,
        country_iso2: 'PL',
        reason: 'next intake',
      });
      const first = stage(manager, payload(season));
      expect(await run(first.requestId)).toBe('APPLIED');
      expect(
        adminSql(
          `SELECT run_kind || ':' || mode || ':' || status || ':' || season || ':' || country_iso2 FROM wiki.crawl_run WHERE request_id = '${first.requestId}'`,
        ),
      ).toBe(`SEASONAL_BUILD:SEASONAL_BASELINE:QUEUED:${season}:PL`);
      const again = stage(manager, payload(season));
      expect(await run(again.requestId)).toBe('NOOP_ALREADY');
      expect(
        adminSql(
          `SELECT count(*) FROM wiki.crawl_run WHERE run_kind = 'SEASONAL_BUILD' AND season = '${season}'`,
        ),
      ).toBe('1');
      adminSql(`DELETE FROM wiki.crawl_run WHERE season = '${season}'`);
    });
  });

  describe('concurrency: one outcome per request, however many curators race', () => {
    it('[RBAC IT 12b: curator replica race] two replicas racing one request: the advisory lock lets exactly ONE apply it (the other SKIPS); one receipt, one revision, one outcome', async () => {
      const id = uniqueId('it-race');
      await seedUniversity(it$.layers, id);
      const staged = stage(editor, {
        kind: 'HUMAN_EDIT',
        layer: 'UNIVERSITY',
        node_key: id,
        season: SEASON,
        expected_version: 1,
        field_path: 'credit_card_accepted',
        value: true,
        source_url: `https://www.${OFFICIAL_HOST}/x`,
        verbatim_quote: 'paid by card',
        lock: true,
        reason: 'race',
      });
      const results = await Promise.all(
        Array.from({ length: 6 }, () => it$.processor.processOne(staged.requestId)),
      );
      expect(results.filter((r) => r === 'APPLIED')).toHaveLength(1);
      expect(results.filter((r) => r === 'SKIPPED')).toHaveLength(5);
      expect(outcomeCount(staged.requestId)).toBe(1);
      expect(receiptCount(staged.requestId)).toBe(1);
      expect(depthOf(id)).toBe('BASELINE:2');
    });

    it('[RBAC IT 12b: curator replica race] CONTROL (the lock removed): racing replicas that all believe they hold the lock still end with ONE outcome and ONE write, because the outcome primary key rolls every loser back, writes included', async () => {
      const id = uniqueId('it-race');
      await seedUniversity(it$.layers, id);
      const staged = stage(editor, {
        kind: 'HUMAN_EDIT',
        layer: 'UNIVERSITY',
        node_key: id,
        season: SEASON,
        expected_version: 1,
        field_path: 'credit_card_accepted',
        value: true,
        source_url: `https://www.${OFFICIAL_HOST}/x`,
        verbatim_quote: 'paid by card',
        lock: true,
        reason: 'race',
      });
      const lockless: InboxStore = {
        transaction: <T>(work: (tx: InboxTx) => Promise<T>) =>
          it$.store.transaction((tx) =>
            work(
              new Proxy(tx, {
                get: (t, p) => (p === 'tryLock' ? () => Promise.resolve(true) : (t as never)[p as never]),
              }),
            ),
          ),
        pendingIds: (n: number) => it$.store.pendingIds(n),
      };
      const racing = it$.processorOver(lockless);
      const settled = await Promise.allSettled(
        Array.from({ length: 4 }, () => racing.processOne(staged.requestId)),
      );
      expect(
        settled.filter((s) => s.status === 'fulfilled' && s.value === 'APPLIED').length,
      ).toBeGreaterThanOrEqual(1);
      expect(outcomeCount(staged.requestId)).toBe(1);
      expect(receiptCount(staged.requestId)).toBe(1);
      expect(depthOf(id)).toBe('BASELINE:2');
    });
  });
});
