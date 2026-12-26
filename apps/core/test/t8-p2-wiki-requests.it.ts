import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { restoreRolePermissions } from './support/step-up-it.js';

/**
 * [ENG-T8 P2, reviewer P2 M-5][guardrails: least privilege of the ops-api login (docs/06 G7); ADR-020 the ops-api files a REQUEST, the curator is the only Wiki writer] the six Wiki Studio
 * mutation routes that were only ever driven to a refusal now answer 202 as the real ops_api_server login. Each stores the signed payload as a curator request and writes nothing of the Wiki.
 */
describe('[ENG-T8 P2] the Wiki Studio request routes answer 202 as the real ops-api login', () => {
  let h: RouteHarness;
  let clock: string;
  const ids: string[] = [];
  const targetKeys: string[] = [];
  const base = '/api/v1/admin';
  const reason = 'founder decision, checked against the docs';
  const q = (text: string): string => adminSql(text);
  const req = (kind: string, extra: Record<string, unknown>): Record<string, unknown> => {
    const id = randomUUID();
    ids.push(id);
    return { request_id: id, kind, reason, ...extra };
  };
  const stored = (id: string): string =>
    q(`SELECT kind || '|' || source FROM apps.wiki_curator_request WHERE id = '${id}'`);

  beforeAll(async () => {
    clock = fileClock();
    h = await openRouteHarness();
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
  });
  afterAll(async () => {
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    for (const id of ids) q(`DELETE FROM apps.wiki_curator_request WHERE id = '${id}'`);
    for (const t of targetKeys) q(`DELETE FROM wiki.crawl_target WHERE target_key = '${t}'`);
    retireStateSince(clock);
    await h?.close();
  });

  const expectQueued = async (
    method: 'POST' | 'PATCH',
    path: string,
    action: string,
    payload: Record<string, unknown>,
    kind: string,
  ): Promise<void> => {
    const res = await h.signed('SUPER_ADMIN', method, path, action, payload);
    expect(res.status, `${action}: ${JSON.stringify(res.body)}`).toBe(202);
    expect(stored(String(payload['request_id']))).toBe(`${kind}|BACKOFFICE`);
  };

  it('a node edit, a manual quarantine, its release, a schema decision, a display-names edit and a crawl trigger are each filed as a curator request (202)', async () => {
    const key = `it-t8p2-${randomUUID().slice(0, 8)}`;
    await expectQueued(
      'POST',
      `${base}/wiki/nodes/UNIVERSITY/${key}/edits`,
      'WIKI_HUMAN_EDIT',
      req('HUMAN_EDIT', {
        layer: 'UNIVERSITY',
        node_key: key,
        expected_version: 1,
        field_path: 'tuition.amount',
        value: 1200,
        source_url: 'https://it-t8p2.example.edu/tuition',
        verbatim_quote: 'Tuition is 1200 EUR per year',
        lock: true,
      }),
      'HUMAN_EDIT',
    );
    await expectQueued(
      'POST',
      `${base}/wiki/quarantines/UNIVERSITY/${key}`,
      'WIKI_MANUAL_QUARANTINE',
      req('QUARANTINE_URGENT', { layer: 'UNIVERSITY', node_key: key }),
      'QUARANTINE_URGENT',
    );
    await expectQueued(
      'POST',
      `${base}/wiki/quarantines/UNIVERSITY/${key}/release`,
      'WIKI_UNQUARANTINE',
      req('UNQUARANTINE', { layer: 'UNIVERSITY', node_key: key, expected_version: 1 }),
      'UNQUARANTINE',
    );
    const candidate = randomUUID();
    await expectQueued(
      'POST',
      `${base}/wiki/schema-proposals/${candidate}/decision`,
      'WIKI_SCHEMA_DECISION',
      req('SCHEMA_DECISION', { candidate_id: candidate, decision: 'REJECTED' }),
      'SCHEMA_DECISION',
    );
    await expectQueued(
      'PATCH',
      `${base}/universities/${key}/display-names`,
      'WIKI_DISPLAY_NAMES_EDIT',
      req('DISPLAY_NAMES_EDIT', {
        layer: 'UNIVERSITY',
        node_key: key,
        expected_version: 1,
        display_names: { az: 'Universitet', ru: 'Universitet', en: 'University' },
      }),
      'DISPLAY_NAMES_EDIT',
    );
    // a crawl trigger needs a known active target
    const target = `it:t8p2:${randomUUID().slice(0, 8)}`;
    targetKeys.push(target);
    q(
      `INSERT INTO wiki.crawl_target (id, target_key, country_iso2, layer_hint, seed_urls_json) VALUES ('${randomUUID()}', '${target}', 'PL', 'UNIVERSITY', '["https://it-t8p2.example.edu/"]'::jsonb)`,
    );
    await expectQueued(
      'POST',
      `${base}/wiki/crawl-runs`,
      'WIKI_CRAWL_TRIGGER',
      req('CRAWL_RUN_TRIGGER', { target_key: target, mode: 'CRAWL_ONLY' }),
      'CRAWL_RUN_TRIGGER',
    );
    // the request files, it never writes the Wiki itself
    expect(q(`SELECT count(*) FROM wiki.node_revision WHERE node_key = '${key}'`)).toBe('0');
  });
});
