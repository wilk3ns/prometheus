import { randomUUID } from 'node:crypto';
import { adminSql } from '@prometheus/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TRANSLATION_WAIVER_REASON } from '../src/modules/apps/domain/translation-waiver.js';
import {
  PRIOR_DEGREE_DIPLOMA_CODES,
  TRANSLATION_OF_PRIOR_DEGREE_CODES,
} from '../src/modules/requirements/index.js';
import { openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { M3Fixtures } from './support/m3-fixtures.js';

/**
 * [ENG-T8][ARCHITECT-OPS-WRITE-SURFACE-0044 items 2 and 3] The effects of a document override that no other ops suite reaches, over the real route as `ops_api_server`: the fences of 0044 refuse none of them.
 */
describe('[ENG-T8][0044] what a document override writes beside the item it validates', () => {
  let h: RouteHarness;
  let clock: string;
  const fx = new M3Fixtures();
  const q = (text: string): string => adminSql(text);
  const [TRANSLATION = ''] = TRANSLATION_OF_PRIOR_DEGREE_CODES;
  const [DIPLOMA = ''] = PRIOR_DEGREE_DIPLOMA_CODES;
  const asOwner = (statement: string): string => q(`SET session_replication_role = replica; ${statement}`);

  const decide = async (document: string, decision: 'APPROVE' | 'REJECT' = 'APPROVE'): Promise<void> => {
    const res = await h.signed(
      'OPS_MANAGER',
      'POST',
      `/api/v1/admin/documents/${document}/override`,
      'DOC_OVERRIDE',
      { document_id: document, decision, reason: 'the glance shows a clean document' },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  const item = (id: string): string =>
    q(
      `SELECT concat_ws('|', status, coalesce(waiver_reason, '-'), coalesce(linked_document_id::text, '-')) FROM apps.checklist_item WHERE id = '${id}'`,
    );
  const statusOf = (application: string): string =>
    q(`SELECT status FROM apps.application WHERE id = '${application}'`);

  beforeAll(async () => {
    clock = fileClock();
    h = await openRouteHarness();
  });
  afterAll(async () => {
    retireStateSince(clock);
    await h?.close();
  });

  /** A student taught in English, a programme that accepts it, and a parked diploma that was taught in `diplomaLanguage`. */
  const translation = (diplomaLanguage: string) => {
    const s = fx.student();
    const app = fx.application(s.id);
    const blueprint = randomUUID();
    asOwner(
      `INSERT INTO apps.compiled_blueprint (id, composite_key, program_season_spec_id, origin_equivalency_rule_id, wiki_versions_json, wiki_versions_hash, payload_json, compiler_version)
         VALUES ('${blueprint}', 'it-${blueprint}', '${randomUUID()}', '${randomUUID()}', '{}', repeat('a', 64), '{"layers":{"program":{"translation_waiver_languages":["en"]}}}', 7);
       UPDATE apps.application SET compiled_blueprint_id = '${blueprint}', matched_profile_snapshot_json = '{"prior_instruction_language":"en"}' WHERE id = '${app.id}'`,
    );
    const slot = fx.slotGroup(s.id, DIPLOMA);
    const diploma = fx.document(s.id, slot, { type: DIPLOMA });
    asOwner(
      `UPDATE vault.document SET report_json = '{"reason_codes":[],"pages":2,"doc_class":"DIPLOMA","instruction_language":"${diplomaLanguage}"}' WHERE id = '${diploma}'`,
    );
    const own = fx.checklistItem(app.id, slot, { code: DIPLOMA });
    const waivable = fx.checklistItem(app.id, fx.slotGroup(s.id, TRANSLATION), { code: TRANSLATION });
    return { app, diploma, own, waivable };
  };

  it('an approved diploma waives the translation of the degree, and the application is ready', async () => {
    const { app, diploma, own, waivable } = translation('en');
    await decide(diploma);
    expect(item(own)).toBe(`VALIDATED|-|${diploma}`);
    expect(item(waivable)).toBe(`WAIVED|${TRANSLATION_WAIVER_REASON}|-`);
    expect(statusOf(app.id)).toBe('READY_TO_SUBMIT');
  });

  it('an approved diploma in another language takes that waiver back, and a ready application collects again', async () => {
    const { app, diploma, waivable } = translation('ru');
    asOwner(
      `UPDATE apps.checklist_item SET status = 'WAIVED', waiver_reason = '${TRANSLATION_WAIVER_REASON}', waived_at = now() WHERE id = '${waivable}';
       UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = '${app.id}'`,
    );
    await decide(diploma);
    expect(item(waivable)).toBe('MISSING|-|-');
    expect(statusOf(app.id)).toBe('COLLECTING_DOCS');
  });

  it('an approved document that does not fit its slot is linked as NEEDS_REVISION', async () => {
    const s = fx.student();
    const app = fx.application(s.id);
    const slot = fx.slotGroup(s.id, 'TRANSCRIPT_OF_RECORDS');
    asOwner(
      `UPDATE apps.slot_group SET strictest_constraints_json = '{"formats":["JPEG"]}' WHERE id = '${slot}'`,
    );
    const document = fx.document(s.id, slot);
    const needs = fx.checklistItem(app.id, slot);
    await decide(document);
    expect(item(needs)).toBe(`NEEDS_REVISION|-|${document}`);
    expect(statusOf(app.id)).toBe('COLLECTING_DOCS');
  });

  it('an approved replacement verifies the open correction request of a submitted application and leaves its item alone; a rejected one writes neither', async () => {
    const s = fx.student();
    const app = fx.application(s.id, { status: 'SUBMITTED', swapLocked: true });
    const slot = fx.slotGroup(s.id, 'TRANSCRIPT_OF_RECORDS');
    const original = fx.document(s.id, slot, { status: 'VALIDATED' });
    const submitted = fx.checklistItem(app.id, slot, { status: 'VALIDATED' });
    const request = randomUUID();
    asOwner(
      `UPDATE apps.checklist_item SET linked_document_id = '${original}' WHERE id = '${submitted}';
       INSERT INTO apps.document_correction_request (id, checklist_item_id, source, flag_code, created_at, expires_at)
         VALUES ('${request}', '${submitted}', 'STUDENT', 'ILLEGIBLE', now() - interval '1 hour', now() + interval '1 day')`,
    );
    const answer = (): string =>
      q(
        `SELECT concat_ws('|', status, coalesce(replacement_document_id::text, '-')) FROM apps.document_correction_request WHERE id = '${request}'`,
      );
    await decide(fx.document(s.id, slot), 'REJECT');
    expect(answer()).toBe('OPEN|-');
    const replacement = fx.document(s.id, slot);
    await decide(replacement);
    expect(answer()).toBe(`VERIFIED|${replacement}`);
    expect(item(submitted)).toBe(`VALIDATED|-|${original}`);
  });
});
