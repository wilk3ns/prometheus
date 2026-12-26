import { randomUUID } from 'node:crypto';
import { adminSql, withSuperuserSessions } from '@prometheus/db/testing';
import { sha256Hex } from '@prometheus/kernel';
import { describe, expect, it } from 'vitest';
import { opsWriteSurface, readInventory } from '../../../scripts/db-ops-write-surface.mjs';
import { LINKABLE_STATUSES } from '../src/modules/apps/domain/linkability.js';
import {
  PRE_SUBMISSION_STATUSES,
  TRANSLATION_WAIVER_REASON,
} from '../src/modules/apps/domain/translation-waiver.js';
import { RE_RESOLVE_STUCK_AFTER_MS } from '../src/modules/apps/infra/admin/re-resolve.js';
import { TRANSLATION_OF_PRIOR_DEGREE_CODES } from '../src/modules/requirements/index.js';
import { adminRow, consumedStepUp, insertInto, lit, type Cell } from './support/ops-fence-rows.js';
import { as, functionBefore } from './support/session-as.js';

/**
 * [ENG-T8][ARCHITECT-OPS-WRITE-SURFACE-0044][migration 0044] What the ops-api's login may write by hand is what its routes write. Every refusal stands beside the same statement with the evidence present
 * (accepted), the same statement of `app_core` (never judged) and the same statement without the fence (the FAILING CONTROL: accepted). The honest rows over the real routes are the ops suites
 * (`t6-mc*`, `t7-m02*`, `t8-*`), which run as the same login.
 */
const ADMIN = randomUUID();
const STUDENT = randomUUID();
const APP = randomUUID();
const ORDER = randomUUID();
const GROUP = randomUUID();
const ITEM = randomUUID();
const DOC = randomUUID();
const AGO = `now() - interval '1 second'`;
const WRITTEN = 'WRITTEN';
/** The BEFORE triggers let it pass: a foreign key of these bare rows is what it may then meet, never a 42501. */
const PAST = /^(WRITTEN$|23503 )/;
const all = (...rows: readonly string[]): string => rows.join(';');

/** `SET` values are SQL: `now()` and a quoted literal are different things. */
const update = (table: string, id: string, set: Readonly<Record<string, string>>): string =>
  `UPDATE ${table} SET ${Object.entries(set)
    .map(([k, v]) => `${k} = ${v}`)
    .join(', ')} WHERE id = '${id}' RETURNING '${WRITTEN}' AS v`;
const rowOf = (table: string, row: Readonly<Record<string, string>>): string =>
  `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;

const applicationRow = (over: Readonly<Record<string, string>> = {}): string =>
  rowOf('apps.application', {
    id: `'${APP}'`,
    applicant_id: `'${STUDENT}'`,
    order_id: `'${ORDER}'`,
    order_item_id: `'${ORDER}'`,
    program_id: `'it'`,
    program_season_spec_id: `'${APP}'`,
    admission_season: `'S2031'`,
    status: `'COLLECTING_DOCS'`,
    updated_at: `now() - interval '1 day'`,
    created_at: `now() - interval '2 days'`,
    ...over,
  });
const itemRow = (over: Readonly<Record<string, string>> = {}): string =>
  rowOf('apps.checklist_item', {
    id: `'${ITEM}'`,
    application_id: `'${APP}'`,
    slot_group_id: `'${GROUP}'`,
    requirement_code: `'TRANSCRIPT_OF_RECORDS'`,
    status: `'MISSING'`,
    ...over,
  });
const OPEN_ITEM = itemRow();
const CLOSED_ITEM = itemRow({ status: `'VALIDATED'`, linked_document_id: `'${DOC}'` });

interface Case {
  readonly rows: string;
  readonly statement: string;
}
/** Runs the honest cases (accepted) and the forged ones (`code`, and accepted by a login that is not the ops-api's and by the login without the fence). */
async function judged(
  code: string,
  control: string,
  honest: Readonly<Record<string, Case>>,
  forged: Readonly<Record<string, Case>>,
  outsider = 'app_core',
): Promise<void> {
  await withSuperuserSessions(1, async ([s]) => {
    if (s === undefined) throw new Error('no session');
    for (const [what, c] of Object.entries(honest))
      expect(await as(s, 'ops_api_server', c.statement, { rows: c.rows }), what).toMatch(PAST);
    for (const [what, c] of Object.entries(forged)) {
      expect(await as(s, 'ops_api_server', c.statement, { rows: c.rows }), what).toBe(`42501 ${code}`);
      expect(await as(s, 'ops_api_server', c.statement, { rows: c.rows, setup: control }), what).toMatch(
        PAST,
      );
      expect(await as(s, outsider, c.statement, { rows: c.rows }), what).toMatch(PAST);
    }
  });
}

describe('[ENG-T8][0044-1] trg_application_ops_guard: the transitions of the four routes', () => {
  const REFUSED = 'APPLICATION_TRANSITION_FORBIDDEN';
  const CONTROL = 'DROP TRIGGER trg_application_ops_guard ON apps.application';
  const set = (values: Readonly<Record<string, string>>): string =>
    update('apps.application', APP, { updated_at: 'now()', ...values });
  const SUBMIT = { status: `'SUBMITTED'`, submitted_at: 'now()', external_application_ref: `'REF-1'` };
  const packed = (status = 'COLLECTING_DOCS', over: Readonly<Record<string, string>> = {}): string =>
    applicationRow({ status: `'${status}'`, swap_locked_at: AGO, ...over });

  it('test 1: SUBMITTED needs the pack of the student and a closed checklist, and the hand-over is not the login’s to write', async () => {
    const submit = (over: Readonly<Record<string, string>> = {}): string => set({ ...SUBMIT, ...over });
    await judged(
      REFUSED,
      CONTROL,
      {
        'the pack generated, the checklist closed': { rows: all(packed(), CLOSED_ITEM), statement: submit() },
        'from READY_TO_SUBMIT': { rows: all(packed('READY_TO_SUBMIT'), CLOSED_ITEM), statement: submit() },
        'an open item that is optional': {
          rows: all(packed(), itemRow({ is_mandatory: 'false' })),
          statement: submit(),
        },
        'an open item due after admission': {
          rows: all(packed(), itemRow({ phase: `'POST_ADMISSION'` })),
          statement: submit(),
        },
      },
      {
        'an open mandatory item': { rows: all(packed(), OPEN_ITEM), statement: submit() },
        'an item that needs revision': {
          rows: all(packed(), itemRow({ status: `'NEEDS_REVISION'` })),
          statement: submit(),
        },
        'no pack': { rows: all(applicationRow(), CLOSED_ITEM), statement: submit() },
        'no pack, and one written beside it': {
          rows: all(applicationRow(), CLOSED_ITEM),
          statement: submit({ swap_locked_at: 'now()' }),
        },
        'the hand-over alone': {
          rows: all(applicationRow(), CLOSED_ITEM),
          statement: set({ swap_locked_at: 'now()' }),
        },
        'the hand-over taken back': {
          rows: all(packed(), CLOSED_ITEM),
          statement: set({ swap_locked_at: 'NULL' }),
        },
        'no time': { rows: all(packed(), CLOSED_ITEM), statement: submit({ submitted_at: 'NULL' }) },
        'a time an hour ago': {
          rows: all(packed(), CLOSED_ITEM),
          statement: submit({ submitted_at: `now() - interval '1 hour'` }),
        },
        'a receipt': {
          rows: all(packed(), CLOSED_ITEM),
          statement: submit({ receipt_document_id: `'${DOC}'` }),
        },
        'a verdict beside it': {
          rows: all(packed(), CLOSED_ITEM),
          statement: submit({ eligibility_verdict: `'INELIGIBLE'` }),
        },
      },
    );
  });

  it('test 2: no other transition, and the readiness follows the checklist', async () => {
    const at = (status: string, item: string, over: Readonly<Record<string, string>> = {}): string =>
      all(applicationRow({ status: `'${status}'`, ...over }), item);
    const INELIGIBLE = { status: `'CANCELLED_INELIGIBLE'`, eligibility_verdict: `'INELIGIBLE'` };
    await judged(
      REFUSED,
      CONTROL,
      {
        'promotion with none open': {
          rows: at('COLLECTING_DOCS', CLOSED_ITEM),
          statement: set({ status: `'READY_TO_SUBMIT'` }),
        },
        'demotion with one open': {
          rows: at('READY_TO_SUBMIT', OPEN_ITEM),
          statement: set({ status: `'COLLECTING_DOCS'` }),
        },
        'closed as ineligible from OPS_REVIEW_REQ': {
          rows: at('OPS_REVIEW_REQ', OPEN_ITEM),
          statement: set(INELIGIBLE),
        },
        'a touch': { rows: at('COLLECTING_DOCS', OPEN_ITEM), statement: set({}) },
        'the check-in of a submitted application': {
          rows: at('SUBMITTED', CLOSED_ITEM, { submitted_at: AGO }),
          statement: update('apps.application', APP, {
            next_portal_reminder_at: `now() + interval '7 days'`,
          }),
        },
      },
      {
        'un-submit': {
          rows: at('SUBMITTED', OPEN_ITEM, { submitted_at: AGO }),
          statement: set({ status: `'COLLECTING_DOCS'` }),
        },
        'un-submit, the time left alone': {
          rows: at('SUBMITTED', OPEN_ITEM, { submitted_at: AGO }),
          statement: update('apps.application', APP, { status: `'COLLECTING_DOCS'` }),
        },
        'a paid application closed as ineligible': {
          rows: at('COLLECTING_DOCS', OPEN_ITEM),
          statement: set(INELIGIBLE),
        },
        'closed for review without the verdict': {
          rows: at('OPS_REVIEW_REQ', OPEN_ITEM),
          statement: set({ status: `'CANCELLED_INELIGIBLE'` }),
        },
        'a verdict alone': {
          rows: at('COLLECTING_DOCS', OPEN_ITEM),
          statement: set({ eligibility_verdict: `'ELIGIBLE'` }),
        },
        'a decided application submitted again': {
          rows: at('DECISION_RECEIVED', CLOSED_ITEM, { swap_locked_at: AGO }),
          statement: set(SUBMIT),
        },
        'promotion with one open': {
          rows: at('COLLECTING_DOCS', OPEN_ITEM),
          statement: set({ status: `'READY_TO_SUBMIT'` }),
        },
        'demotion with none open': {
          rows: at('READY_TO_SUBMIT', CLOSED_ITEM),
          statement: set({ status: `'COLLECTING_DOCS'` }),
        },
        'demotion of a handed-over application': {
          rows: at('READY_TO_SUBMIT', OPEN_ITEM, { swap_locked_at: AGO }),
          statement: set({ status: `'COLLECTING_DOCS'` }),
        },
        'another reference on a submitted application': {
          rows: at('SUBMITTED', CLOSED_ITEM, { submitted_at: AGO }),
          statement: update('apps.application', APP, { external_application_ref: `'REF-2'` }),
        },
        'the check-in switched off': {
          rows: at('SUBMITTED', CLOSED_ITEM, { submitted_at: AGO, next_portal_reminder_at: 'now()' }),
          statement: update('apps.application', APP, { next_portal_reminder_at: 'NULL' }),
        },
      },
    );
  });

  it('test 3: a re-resolve is the next attempt, now, and of a dead run only: the 40 minutes of the SQL are RE_RESOLVE_STUCK_AFTER_MS', async () => {
    const minutes = RE_RESOLVE_STUCK_AFTER_MS / 60_000;
    const at = (status: string, minutesAgo: number, requested = true): string =>
      applicationRow({
        status: `'${status}'`,
        blueprint_attempt: '3',
        [requested ? 'resolve_requested_at' : 'created_at']: `now() - interval '${minutesAgo} minutes'`,
      });
    const again = (attempt = '4', requested = 'now()'): string =>
      set({ status: `'PAID_RESOLVING_REQ'`, blueprint_attempt: attempt, resolve_requested_at: requested });
    await judged(
      REFUSED,
      CONTROL,
      {
        'a stuck run': { rows: at('PAID_RESOLVING_REQ', minutes + 1), statement: again() },
        'a stuck run that nobody asked for': {
          rows: at('PAID_RESOLVING_REQ', minutes + 1, false),
          statement: again(),
        },
        'a parked application': { rows: at('OPS_REVIEW_REQ', 1), statement: again() },
      },
      {
        'a run that may still work': { rows: at('PAID_RESOLVING_REQ', minutes - 1), statement: again() },
        'two attempts on': { rows: at('PAID_RESOLVING_REQ', minutes + 1), statement: again('5') },
        'the same attempt': { rows: at('OPS_REVIEW_REQ', 1), statement: again('3') },
        'requested earlier': { rows: at('PAID_RESOLVING_REQ', minutes + 1), statement: again('4', AGO) },
        'a resolved application': { rows: at('COLLECTING_DOCS', minutes + 1), statement: again() },
      },
    );
  });
});

/** A document as `vault.api_override_document` leaves it when it approves one, in this transaction unless `over` says otherwise. */
const documentRow = (over: Readonly<Record<string, string>> = {}): string =>
  rowOf('vault.document', {
    id: `'${DOC}'`,
    applicant_id: `'${STUDENT}'`,
    slot_group_id: `'${GROUP}'`,
    document_type: `'TRANSCRIPT'`,
    size_bytes: '100',
    mime: `'application/pdf'`,
    validation_status: `'VALIDATED'`,
    report_json: `'{"ops_override":"APPROVED"}'`,
    updated_at: 'now()',
    ...over,
  });
/** The same document without the evidence, one fact at a time. */
const notApproved: Readonly<Record<string, string>> = {
  'the pipeline validated it': documentRow({ report_json: `'{}'` }),
  'an earlier transaction approved it': documentRow({ updated_at: AGO }),
  'the override rejected it': documentRow({
    validation_status: `'REJECTED'`,
    report_json: `'{"ops_override":"REJECTED"}'`,
  }),
  'it is of another applicant': documentRow({ applicant_id: `'${randomUUID()}'` }),
};

describe('[ENG-T8][0044-2] trg_checklist_item_ops_guard: who closes an item', () => {
  const REFUSED = 'CHECKLIST_ITEM_FORBIDDEN';
  const CONTROL = 'DROP TRIGGER trg_checklist_item_ops_guard ON apps.checklist_item';
  const set = (values: Readonly<Record<string, string>>): string =>
    update('apps.checklist_item', ITEM, { updated_at: 'now()', ...values });

  it('test 4: a person who may waive waives an open item of an open application, now', async () => {
    const waive = (over: Readonly<Record<string, string>> = {}): string =>
      set({
        status: `'WAIVED'`,
        waiver_reason: `'SCHOOL_WAIVED'`,
        waived_by_admin_id: `'${ADMIN}'`,
        waived_at: 'now()',
        ...over,
      });
    const by = (admin: string, item = OPEN_ITEM, status = 'COLLECTING_DOCS'): string =>
      all(admin, applicationRow({ status: `'${status}'`, swap_locked_at: AGO }), item);
    const manager = adminRow(ADMIN, { role: 'OPS_MANAGER' });
    const WAIVED = {
      status: `'WAIVED'`,
      waiver_reason: `'SCHOOL_WAIVED'`,
      waived_by_admin_id: `'${ADMIN}'`,
      waived_at: AGO,
    };
    await judged(
      REFUSED,
      CONTROL,
      {
        'an active OPS_MANAGER': { rows: by(manager), statement: waive() },
        'an item that needs revision': {
          rows: by(manager, itemRow({ status: `'NEEDS_REVISION'` }), 'READY_TO_SUBMIT'),
          statement: waive(),
        },
        'a write that changes none of it': {
          rows: by(manager, itemRow(WAIVED)),
          statement: set({ status: `'WAIVED'` }),
        },
      },
      {
        'a suspended admin': {
          rows: by(adminRow(ADMIN, { role: 'OPS_MANAGER', status: 'SUSPENDED' })),
          statement: waive(),
        },
        'a role without the capability': {
          rows: by(adminRow(ADMIN, { role: 'FINANCE_ANALYST' })),
          statement: waive(),
        },
        'nobody who exists': { rows: by('SELECT 1'), statement: waive() },
        'nobody at all': { rows: by(manager), statement: waive({ waived_by_admin_id: 'NULL' }) },
        'at another time': { rows: by(manager), statement: waive({ waived_at: AGO }) },
        'with a document slipped in': {
          rows: by(manager),
          statement: waive({ linked_document_id: `'${DOC}'` }),
        },
        'a validated item': { rows: by(manager, CLOSED_ITEM), statement: waive() },
        'a submitted application': { rows: by(manager, OPEN_ITEM, 'SUBMITTED'), statement: waive() },
        'the waiver of a person taken back': {
          rows: by(manager, itemRow(WAIVED)),
          statement: set({
            status: `'MISSING'`,
            waiver_reason: 'NULL',
            waived_by_admin_id: 'NULL',
            waived_at: 'NULL',
          }),
        },
        'the waiver of a person signed by another': {
          rows: by(all(manager, adminRow(STUDENT)), itemRow(WAIVED)),
          statement: set({ waived_by_admin_id: `'${STUDENT}'` }),
        },
      },
    );
  });

  it('test 4: an item is linked to the document that a passkey approved in this transaction, of this student and this slot', async () => {
    const link = (status = 'VALIDATED', over: Readonly<Record<string, string>> = {}): string =>
      set({ status: `'${status}'`, linked_document_id: `'${DOC}'`, ...over });
    const at = (document: string, item = OPEN_ITEM, over: Readonly<Record<string, string>> = {}): string =>
      all(applicationRow(over), item, document);
    const other = `'${randomUUID()}'`;
    await judged(
      REFUSED,
      CONTROL,
      {
        ...Object.fromEntries(
          LINKABLE_STATUSES.map((status) => [
            `an application in ${status}`,
            { rows: at(documentRow(), OPEN_ITEM, { status: `'${status}'` }), statement: link() },
          ]),
        ),
        'one that does not fit': { rows: at(documentRow()), statement: link('NEEDS_REVISION') },
        'in place of an older one': {
          rows: at(documentRow(), itemRow({ status: `'VALIDATED'`, linked_document_id: other })),
          statement: link(),
        },
      },
      {
        'no document': { rows: at('SELECT 1'), statement: set({ status: `'VALIDATED'` }) },
        'a document that does not exist': { rows: at('SELECT 1'), statement: link() },
        ...Object.fromEntries(
          Object.entries(notApproved).map(([what, document]) => [
            what,
            { rows: at(document), statement: link() },
          ]),
        ),
        'the document of another slot': {
          rows: at(documentRow({ slot_group_id: other })),
          statement: link(),
        },
        'another document than the approved one': {
          rows: at(documentRow()),
          statement: link('VALIDATED', { linked_document_id: other }),
        },
        'a handed-over application': {
          rows: at(documentRow(), OPEN_ITEM, { swap_locked_at: AGO }),
          statement: link(),
        },
        'a submitted application': {
          rows: at(documentRow(), OPEN_ITEM, { status: `'SUBMITTED'` }),
          statement: link(),
        },
        'a validated item opened again': {
          rows: at(documentRow(), CLOSED_ITEM),
          statement: set({ status: `'MISSING'` }),
        },
        'a validated item opened again, the link dropped': {
          rows: at(documentRow(), CLOSED_ITEM),
          statement: set({ status: `'MISSING'`, linked_document_id: 'NULL' }),
        },
      },
    );
  });

  it('test 4: the system waives the translation of the prior degree, or takes that waiver back, only beside an override of this student', async () => {
    const SYSTEM = {
      status: `'WAIVED'`,
      waiver_reason: `'${TRANSLATION_WAIVER_REASON}'`,
      waived_at: 'now()',
    };
    const NONE = { waiver_reason: 'NULL', waived_by_admin_id: 'NULL', waived_at: 'NULL' };
    const waived = { ...SYSTEM, waived_at: AGO };
    // the diploma that was approved is in a slot of its own
    const diploma = documentRow({ slot_group_id: `'${randomUUID()}'` });
    const [code = ''] = TRANSLATION_OF_PRIOR_DEGREE_CODES;
    const at = (
      document: string,
      item: Readonly<Record<string, string>> = {},
      over: Readonly<Record<string, string>> = {},
    ): string => all(applicationRow(over), itemRow({ requirement_code: `'${code}'`, ...item }), document);
    await judged(
      REFUSED,
      CONTROL,
      {
        ...Object.fromEntries(
          TRANSLATION_OF_PRIOR_DEGREE_CODES.flatMap((c) =>
            PRE_SUBMISSION_STATUSES.map((status) => [
              `${c} waived in ${status}`,
              {
                rows: at(diploma, { requirement_code: `'${c}'` }, { status: `'${status}'` }),
                statement: set(SYSTEM),
              },
            ]),
          ),
        ),
        'taken back, nothing linked': {
          rows: at(diploma, waived),
          statement: set({ status: `'MISSING'`, ...NONE }),
        },
        'taken back, a document linked': {
          rows: at(diploma, { ...waived, linked_document_id: `'${DOC}'` }),
          statement: set({ status: `'NEEDS_REVISION'`, ...NONE }),
        },
      },
      {
        'no override': { rows: at('SELECT 1'), statement: set(SYSTEM) },
        ...Object.fromEntries(
          Object.entries(notApproved).map(([what, document]) => [
            what,
            { rows: at(document), statement: set(SYSTEM) },
          ]),
        ),
        'another requirement': {
          rows: at(diploma, { requirement_code: `'TRANSCRIPT_OF_RECORDS'` }),
          statement: set(SYSTEM),
        },
        'another reason': {
          rows: at(diploma),
          statement: set({ ...SYSTEM, waiver_reason: `'SCHOOL_WAIVED'` }),
        },
        'a handed-over application': {
          rows: at(diploma, {}, { swap_locked_at: AGO }),
          statement: set(SYSTEM),
        },
        'taken back with no override': {
          rows: at('SELECT 1', waived),
          statement: set({ status: `'MISSING'`, ...NONE }),
        },
        'taken back to the wrong state': {
          rows: at(diploma, waived),
          statement: set({ status: `'NEEDS_REVISION'`, ...NONE }),
        },
        'the waiver of a person taken back': {
          rows: at(diploma, { ...waived, waived_by_admin_id: `'${ADMIN}'` }),
          statement: set({ status: `'MISSING'`, ...NONE }),
        },
      },
    );
  });
});

describe('[ENG-T8][0044-3] trg_dcr_ops_guard: a correction the university asked for', () => {
  const REQUEST = randomUUID();
  const requestRow = (over: Readonly<Record<string, string>> = {}): string =>
    rowOf('apps.document_correction_request', {
      id: `'${REQUEST}'`,
      checklist_item_id: `'${ITEM}'`,
      source: `'STUDENT'`,
      flag_code: `'ILLEGIBLE'`,
      created_at: `now() - interval '1 day'`,
      expires_at: `now() + interval '1 day'`,
      ...over,
    });
  const set = (status: string, over: Readonly<Record<string, string>> = {}): string =>
    update('apps.document_correction_request', REQUEST, {
      status: `'${status}'`,
      replacement_document_id: `'${DOC}'`,
      resolved_at: 'now()',
      ...over,
    });
  const at = (document: string, request = requestRow()): string =>
    all(applicationRow({ status: `'SUBMITTED'`, submitted_at: AGO }), CLOSED_ITEM, document, request);

  it('test 5: it is VERIFIED by the newer document that a passkey approved in this transaction, and nothing else happens to it', async () => {
    await judged(
      'CORRECTION_REQUEST_FORBIDDEN',
      'DROP TRIGGER trg_dcr_ops_guard ON apps.document_correction_request',
      { 'the approved replacement': { rows: at(documentRow()), statement: set('VERIFIED') } },
      {
        'VERIFIED with no document': {
          rows: at('SELECT 1'),
          statement: set('VERIFIED', { replacement_document_id: 'NULL' }),
        },
        ...Object.fromEntries(
          Object.entries(notApproved).map(([what, document]) => [
            what,
            { rows: at(document), statement: set('VERIFIED') },
          ]),
        ),
        'a document of another slot': {
          rows: at(documentRow({ slot_group_id: `'${randomUUID()}'` })),
          statement: set('VERIFIED'),
        },
        'a document older than the request': {
          rows: at(documentRow({ created_at: `now() - interval '2 days'` })),
          statement: set('VERIFIED'),
        },
        'an expired request': {
          rows: at(documentRow(), requestRow({ expires_at: AGO })),
          statement: set('VERIFIED'),
        },
        'at another time': { rows: at(documentRow()), statement: set('VERIFIED', { resolved_at: AGO }) },
        DECLINED: { rows: at(documentRow()), statement: set('DECLINED') },
        CLOSED: { rows: at(documentRow()), statement: set('CLOSED') },
        'a verified one opened again': {
          rows: at(documentRow(), requestRow({ status: `'VERIFIED'`, resolved_at: AGO })),
          statement: set('OPEN', { resolved_at: 'NULL' }),
        },
      },
    );
  });
});

describe('[ENG-T8][0044-4] trg_attestation_ops_guard: the evidence of a submission', () => {
  const at = (over: Readonly<Record<string, string>> = {}): string =>
    applicationRow({ status: `'SUBMITTED'`, submitted_at: 'now()', updated_at: 'now()', ...over });
  /** What the writer of Stage 6 records (kysely-stage6-store.ts). */
  const EVIDENCE = JSON.stringify({
    application_id: APP,
    confirmation_copy_key: 'it',
    confirmation_text_sha256: 'it',
    external_application_ref_digest: 'it',
    snapshot_digest: 'it',
  });
  const attest = (over: Readonly<Record<string, string>> = {}): string =>
    `${rowOf('compliance.checkout_attestation_log', {
      id: 'gen_random_uuid()',
      order_id: `'${ORDER}'`,
      kind: `'STAGE6_SUBMITTED'`,
      items_json: `'[${EVIDENCE}]'`,
      locale: `'en'`,
      signed_at_utc: 'now()',
      field_digests_json: `'{}'`,
      ...over,
    })} RETURNING '${WRITTEN}' AS v`;
  it('test 6: only beside the submission this transaction recorded; FAILING CONTROL: the guard before 0044 takes every one of these for any order', async () => {
    const before = functionBefore('2026122400044', 'compliance.guard_attestation_ops_insert');
    const forged: Readonly<Record<string, readonly [string, string]>> = {
      'submitted by an earlier transaction': [
        at({ submitted_at: AGO, updated_at: AGO }),
        attest({ signed_at_utc: AGO }),
      ],
      'an application that is not submitted': [at({ status: `'COLLECTING_DOCS'` }), attest()],
      'another order': [at({ order_id: `'${randomUUID()}'` }), attest()],
      'no application': ['SELECT 1', attest()],
      'another time': [at(), attest({ signed_at_utc: AGO })],
      'no item': [at(), attest({ items_json: `'[]'` })],
      'two items': [at(), attest({ items_json: `'[${EVIDENCE},${EVIDENCE}]'` })],
      'items that are no list': [at(), attest({ items_json: `'${EVIDENCE}'` })],
      'an id that is no id': [at(), attest({ items_json: `'[${EVIDENCE.replace(APP, 'x')}]'` })],
      ...Object.fromEntries(
        ['cardholder_email', 'guardian_name', 'guardian_email'].map((c) => [
          `a ${c}`,
          [at(), attest({ [c]: `'x@it.example.eu'` })] as const,
        ]),
      ),
      'a mail delivered': [at(), attest({ vos_55_email_delivered_at: 'now()' })],
    };
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      expect(await as(s, 'ops_api_server', attest(), { rows: at() })).toMatch(PAST);
      expect(await as(s, 'ops_api_server', attest({ kind: `'ATTESTATION'` }), { rows: at() })).toBe(
        '42501 ATTESTATION_KIND_FORBIDDEN',
      );
      for (const [what, [rows, statement]] of Object.entries(forged)) {
        expect(await as(s, 'ops_api_server', statement, { rows }), what).toBe(
          '42501 ATTESTATION_ROW_FORBIDDEN',
        );
        expect(await as(s, 'ops_api_server', statement, { rows, setup: before }), what).toMatch(PAST);
        expect(await as(s, 'app_core', statement, { rows }), what).toMatch(PAST);
      }
    });
  });

  it('test 6: a SUBMITTED application cannot be touched to look submitted now, not even beside its next check-in', async () => {
    const earlier = at({ submitted_at: AGO, updated_at: AGO });
    await judged(
      'APPLICATION_TRANSITION_FORBIDDEN',
      'DROP TRIGGER trg_application_ops_guard ON apps.application',
      {},
      {
        'the stamp alone': {
          rows: earlier,
          statement: update('apps.application', APP, { updated_at: 'now()' }),
        },
        'the stamp with the check-in': {
          rows: earlier,
          statement: update('apps.application', APP, {
            updated_at: 'now()',
            next_portal_reminder_at: `now() + interval '7 days'`,
          }),
        },
      },
    );
  });
});

describe('[ENG-T8][0044-5] trg_so_ops_insert_guard: the capability behind a refund mail', () => {
  it('test 7: the step-up counts while the role of the admin holds OPS_MAIL_RESEND; FAILING CONTROL: the guard of 0043 does not ask', async () => {
    const source = randomUUID();
    const rows = (role: string): string =>
      all(
        adminRow(ADMIN, { role }),
        `INSERT INTO commerce."order" (id, order_ref, applicant_id, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents,
           gross_eur_cents, net_eur_cents, payment_window_expires_at, price_set_id, provider_payment_intent_id)
         VALUES ('${ORDER}', 'PRM-2031-' || upper(substr(md5('${ORDER}'), 1, 10)), gen_random_uuid(), 'S2031', 'OPTION_C_VAT_INCLUSIVE', '{}', repeat('a', 64), 'PAID', 'AZ', 'POST_STS_INCLUSIVE',
           100, 100, 100, now(), gen_random_uuid(), 'pi_it')`,
        `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, reason_code, status, amount_eur_cents, refund_approval_request_id, released_at)
         VALUES ('${source}', 'it:${source}', 'PARTIAL_REFUND', '${ORDER}', 'pi_it', 'IT', 'MANUAL_PAYOUT_REQUIRED', 100, gen_random_uuid(), now())`,
        consumedStepUp(ADMIN, 'OPS_MAIL_RESEND', { source_obligation_id: source, template: 'manual' }),
      );
    const mail = insertInto('commerce.settlement_obligation', {
      dedupe_key: `mail:manual:${source}`,
      kind: 'SEND_RECEIPT',
      order_id: ORDER,
      payment_intent_id: 'pi_it',
      reason_code: 'MANUAL_PAYOUT',
      status: 'PENDING',
    });
    const before = functionBefore('2026122400044', 'commerce.guard_so_ops_insert');
    const past = /^(ACCEPTED$|23503 )/;
    const holders = adminSql(
      `SELECT array_to_string(roles, ',') FROM ops.role_permission WHERE capability = 'OPS_MAIL_RESEND'`,
    ).split(',');
    const holder = holders.find((role) => role !== 'SUPER_ADMIN') ?? '';
    expect(holder).not.toBe('');
    expect(holders).not.toContain('WIKI_EDITOR');
    // the capability taken away from a role after the challenge was spent
    const revoked = `SET LOCAL session_replication_role = replica; UPDATE ops.role_permission SET roles = '{SUPER_ADMIN}' WHERE capability = 'OPS_MAIL_RESEND'; SET LOCAL session_replication_role = origin`;
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const ops = (role: string, setup?: string) =>
        as(s, 'ops_api_server', mail, { rows: rows(role), ...(setup === undefined ? {} : { setup }) });
      expect(await ops(holder)).toMatch(past);
      expect(await ops('WIKI_EDITOR')).toBe('42501 OBLIGATION_ROW_FORBIDDEN');
      expect(await ops('WIKI_EDITOR', before)).toMatch(past);
      expect(await ops(holder, revoked)).toBe('42501 OBLIGATION_ROW_FORBIDDEN');
      expect(await ops(holder, all(revoked, before))).toMatch(past);
    });
  });
});

describe('[ENG-T8][0044-6] ops.admin_audit_log: the row of the login', () => {
  const SHA = sha256Hex(randomUUID());
  const row = {
    event_uuid: randomUUID(),
    admin_user_id: ADMIN as string | null,
    admin_role: 'SUPER_ADMIN',
    action: 'IT_ACTION',
    target_type: 'IT_TARGET',
    target_id: 'x',
    reason: 'it row',
    ip_hmac: 'a'.repeat(64),
  };
  const insert = (over: Readonly<Record<string, Cell>> = {}): string => {
    const cells = { ...row, ...over };
    return `INSERT INTO ops.admin_audit_log (${Object.keys(cells).join(', ')}) VALUES (${Object.values(cells).map(lit).join(', ')}) RETURNING '${WRITTEN}' AS v`;
  };
  const stepUp = (over: { consumedAt?: string } = {}): string =>
    all(adminRow(ADMIN), consumedStepUp(ADMIN, 'DOC_OVERRIDE', {}, { sha: SHA, ...over }));

  it('test 8: the server gives the id and the time; FAILING CONTROL: under the grant on the whole table the login chooses both', async () => {
    const DENIED = '42501 permission denied for table admin_audit_log';
    const before = 'GRANT INSERT ON ops.admin_audit_log TO ops_api';
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      expect(await as(s, 'ops_api_server', insert())).toMatch(PAST);
      for (const over of [{ id: '9000000000' }, { created_at: '2020-01-01T00:00:00Z' }]) {
        expect(await as(s, 'ops_api_server', insert(over))).toBe(DENIED);
        expect(await as(s, 'ops_api_server', insert(over), { setup: before })).toMatch(PAST);
      }
    });
  });

  it('test 8: a row names a step-up only when this transaction consumed it, for this admin; FAILING CONTROL: without the fence any hash is written', async () => {
    const control = 'DROP TRIGGER trg_admin_audit_ops_guard ON ops.admin_audit_log';
    const named = insert({ step_up_challenge_sha256: SHA });
    const forged: Readonly<Record<string, readonly [string, string]>> = {
      'a challenge that does not exist': [adminRow(ADMIN), named],
      'one spent by an earlier transaction': [stepUp({ consumedAt: AGO }), named],
      'one nobody has spent': [stepUp({ consumedAt: 'NULL' }), named],
      'the challenge of another admin': [
        stepUp(),
        insert({ step_up_challenge_sha256: SHA, admin_user_id: randomUUID() }),
      ],
      'no admin': [stepUp(), insert({ step_up_challenge_sha256: SHA, admin_user_id: null })],
    };
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      expect(await as(s, 'ops_api_server', named, { rows: stepUp() })).toMatch(PAST);
      for (const [what, [rows, statement]] of Object.entries(forged)) {
        expect(await as(s, 'ops_api_server', statement, { rows }), what).toBe('42501 AUDIT_ROW_FORBIDDEN');
        expect(await as(s, 'ops_api_server', statement, { rows, setup: control }), what).toMatch(PAST);
      }
    });
  });
});

describe('[ENG-T8][0044-7] trg_wcr_ops_guard: a request to the curator', () => {
  const SHA = sha256Hex(randomUUID());
  const payload = {
    kind: 'QUARANTINE_URGENT',
    layer: 'CITY',
    node_key: 'it-city',
  };
  const request = (over: Readonly<Record<string, Cell>> = {}): string =>
    `${insertInto('apps.wiki_curator_request', {
      kind: payload.kind,
      source: 'BACKOFFICE',
      layer: payload.layer,
      node_key: payload.node_key,
      payload_json: JSON.stringify(payload),
      payload_sha256: 'a'.repeat(64),
      reason: 'it request',
      requested_by_admin_id: ADMIN,
      step_up_challenge_sha256: SHA,
      step_up_assertion_json: '{}',
      credential_id: '\\x01',
      asserted_sign_count: '1',
      dedupe_key: `it:${randomUUID()}`,
      ...over,
    })} RETURNING '${WRITTEN}' AS v`;
  const stepUp = (consumedAt = 'now()'): string =>
    all(adminRow(ADMIN), consumedStepUp(ADMIN, 'WIKI_QUARANTINE_URGENT', {}, { sha: SHA, consumedAt }));

  it('test 9: it comes from the back office with the step-up of this transaction; the breaker of the core files its own', async () => {
    await judged(
      'CURATOR_REQUEST_FORBIDDEN',
      'DROP TRIGGER trg_wcr_ops_guard ON apps.wiki_curator_request',
      { 'the step-up of this transaction': { rows: stepUp(), statement: request() } },
      {
        'as the breaker': {
          rows: stepUp(),
          statement: request({
            source: 'CB04_BREAKER',
            requested_by_admin_id: null,
            step_up_challenge_sha256: null,
            step_up_assertion_json: null,
            credential_id: null,
            asserted_sign_count: null,
          }),
        },
        'a step-up of an earlier transaction': { rows: stepUp(AGO), statement: request() },
        'a step-up nobody has spent': { rows: stepUp('NULL'), statement: request() },
        'a step-up that does not exist': { rows: adminRow(ADMIN), statement: request() },
        'the step-up of another admin': {
          rows: all(stepUp(), adminRow(STUDENT)),
          statement: request({ requested_by_admin_id: STUDENT }),
        },
      },
    );
  });
});

describe('[ENG-T8][0044-8] trg_ticket_ops_guard: a ticket of the inbox', () => {
  const TICKET = randomUUID();
  const ticketRow = (over: Readonly<Record<string, string>> = {}): string =>
    rowOf('ops.discrepancy_ticket', {
      id: `'${TICKET}'`,
      priority: `'P0'`,
      category: `'IT_CATEGORY'`,
      dedupe_key: `'it:${TICKET}'`,
      summary_struct: `'{}'`,
      ...over,
    });
  const set = (values: Readonly<Record<string, string>>): string =>
    update('ops.discrepancy_ticket', TICKET, { updated_at: 'now()', ...values });
  const close = (status = 'RESOLVED', over: Readonly<Record<string, string>> = {}): string =>
    set({
      status: `'${status}'`,
      resolution_note: `'FIXED_BY_OPS'`,
      resolved_by_admin_id: `'${ADMIN}'`,
      resolved_at: 'now()',
      ...over,
    });
  const claim = set({ status: `'IN_PROGRESS'`, assignee_admin_id: `'${ADMIN}'` });
  const at = (ticket = ticketRow(), admin = adminRow(ADMIN)): string => all(admin, ticket);
  const CLOSED = {
    status: `'RESOLVED'`,
    resolution_note: `'FIXED_BY_OPS'`,
    resolved_by_admin_id: `'${ADMIN}'`,
    resolved_at: AGO,
  };
  const suspended = adminRow(ADMIN, { status: 'SUSPENDED' });

  it('test 10: an active admin claims or closes an open ticket; a closed one is final', async () => {
    const claimed = ticketRow({ status: `'IN_PROGRESS'`, assignee_admin_id: `'${ADMIN}'` });
    const byNobody = { resolved_by_admin_id: 'NULL' };
    await judged(
      'TICKET_TRANSITION_FORBIDDEN',
      'DROP TRIGGER trg_ticket_ops_guard ON ops.discrepancy_ticket',
      {
        claim: { rows: at(), statement: claim },
        'close an open one': { rows: at(), statement: close() },
        'dismiss a claimed one': { rows: at(claimed), statement: close('DISMISSED') },
        'another raise of it': { rows: at(), statement: set({}) },
        'the system resolves what resolves itself': {
          rows: at(ticketRow({ auto_resolvable: 'true' })),
          statement: close('RESOLVED', byNobody),
        },
      },
      {
        reopen: {
          rows: at(ticketRow(CLOSED)),
          statement: set({ status: `'OPEN'`, resolved_at: 'NULL' }),
        },
        'the note of a closed one': {
          rows: at(ticketRow(CLOSED)),
          statement: set({ resolution_note: `'NOTHING_FOUND'` }),
        },
        'a closed one closed again': { rows: at(ticketRow(CLOSED)), statement: close('DISMISSED') },
        'a resolver who does not exist': {
          rows: at(),
          statement: close('RESOLVED', { resolved_by_admin_id: `'${randomUUID()}'` }),
        },
        'a suspended resolver': { rows: at(ticketRow(), suspended), statement: close() },
        'nobody, and it does not resolve itself': { rows: at(), statement: close('RESOLVED', byNobody) },
        'nobody dismisses it': {
          rows: at(ticketRow({ auto_resolvable: 'true' })),
          statement: close('DISMISSED', byNobody),
        },
        'no note': { rows: at(), statement: close('RESOLVED', { resolution_note: 'NULL' }) },
        'closed at another time': { rows: at(), statement: close('RESOLVED', { resolved_at: AGO }) },
        'a suspended assignee': { rows: at(ticketRow(), suspended), statement: claim },
        'claimed for nobody': { rows: at(), statement: set({ status: `'IN_PROGRESS'` }) },
        'taken over from its assignee': {
          rows: at(claimed),
          statement: set({ assignee_admin_id: 'NULL' }),
        },
      },
      'migrator', // app_core moves a ticket through its definers only
    );
  });
});

describe('[ENG-T8][0044-9] db/ops-api-write-surface.json: every write and every function of the login has a decision', () => {
  const inventory = readInventory();
  const failures = (over: Partial<typeof inventory> = {}): readonly string[] =>
    opsWriteSurface(adminSql, { ...inventory, ...over }).failures;
  const grants = inventory.grants;

  it('test 11: the database grants exactly what the inventory lists', () => {
    expect(failures()).toEqual([]);
  });

  it('test 11: FAILING CONTROLS: a missing, a stale, a doubled and an undecided entry are each named', () => {
    const status = grants.map((g) =>
      g.table === 'apps.application' ? { ...g, columns: g.columns.filter((c) => c !== 'status') } : g,
    );
    expect(failures({ grants: status })).toEqual(['UPDATE apps.application.status has no entry']);
    expect(failures({ functions: inventory.functions.slice(1) })).toEqual([
      `${inventory.functions[0]?.function} has no entry`,
    ]);
    const outbox = {
      table: 'msg.outbox',
      privilege: 'DELETE',
      columns: ['*'],
      guard: 'trg_outbox_ops_guard',
    };
    expect(failures({ grants: [...grants, outbox] })).toEqual(['DELETE msg.outbox is not granted any more']);
    const spend = grants.filter((g) => g.table === 'econ.channel_spend_daily' && g.privilege === 'INSERT');
    expect(failures({ grants: [...grants, ...spend] })).toEqual([
      'INSERT econ.channel_spend_daily has two entries',
    ]);
    const bare = grants.map(({ ruling: _ruling, ...g }) => g);
    expect(failures({ grants: bare })).toContain(
      'INSERT econ.channel_spend_daily is accepted without a ruling',
    );
  });

  it('test 11: FAILING CONTROLS: a guard that does not exist, does not fire for the column or does not fire for the event is no guard', () => {
    const guardedBy = (table: string, guard: string): readonly string[] =>
      failures({ grants: grants.map((g) => (g.table === table ? { ...g, guard } : g)) });
    expect(guardedBy('msg.outbox', 'trg_gone')[0]).toContain('INSERT msg.outbox is not judged by trg_gone');
    // BEFORE UPDATE, but only OF status: what the checklist trigger was before 0044, of is_mandatory
    const byStatusOnly = guardedBy('apps.application', 'trg_application_closed_at');
    expect(byStatusOnly).toHaveLength(9);
    expect(byStatusOnly.join()).not.toContain('apps.application.status ');
    expect(guardedBy('apps.due_timer', 'trg_due_timer_ops_guard')).toHaveLength(3);
    const [first, ...rest] = inventory.functions;
    if (first === undefined) throw new Error('the inventory names no function');
    expect(failures({ functions: [{ ...first, guard: 'ops.no_such_check(' }, ...rest] })).toEqual([
      `${first.function} does not contain its guard ops.no_such_check(`,
    ]);
  });
});
