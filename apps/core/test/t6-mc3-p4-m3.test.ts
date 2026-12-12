import { describe, expect, it } from 'vitest';
import {
  ApplicantMessageInput,
  ChecklistWaiveInput,
  DocOverridePayload,
  MarkSubmittedInput,
  ResolveOpsReviewInput,
  STEP_UP_ACTIONS,
} from '@prometheus/contracts';
import {
  ADMIN_ROUTES,
  ART9_ROLES,
  CAPABILITIES_WITHOUT_ROUTE_YET,
  PENDING_STEP_UP_CAPABILITIES,
  namedCapabilities,
  tableViolations,
  type AdminRouteDef,
} from '../src/modules/admin/index.js';
import {
  maskDate,
  maskEmail,
  maskName,
  maskPhone,
  presentIdentity,
} from '../src/modules/admin/domain/masking.js';

const UUID = '0c7f2c9e-7e0e-4a38-9a3b-1b6b2a3c4d5e';

/**
 * [T6-M-C3][P4 item 1][ENG-T6 section 6 M3, docs/08 section 4 "Default PII Masking"][guardrails: masked default, lock L3] the pure side of M3: what the mask keeps and hides, the
 * payloads the operators sign, and the table rows of the M3 routes with the rules that bind them.
 */
describe('[T6-M-C3][M3] masking: enough shape to confirm WHO, never enough to contact', () => {
  it('a name keeps the first letter of each word; a missing one stays missing', () => {
    expect(maskName('Elvin Mammadov')).toBe('E**** M*******');
    expect(maskName('  Ana   Li ')).toBe('A** L*');
    expect(maskName(null)).toBeNull();
    expect(maskName('Z')).toBe('Z');
  });

  it('an e-mail keeps the first letter of the local part and of the host, and the top-level domain; nothing else, whatever its length', () => {
    expect(maskEmail('elvin@example.com')).toBe('e***@e******.com');
    expect(maskEmail('a@b.co')).toBe('a***@b.co');
    expect(maskEmail('very.long.local.part@sub.example.org')).toMatch(/^v\*\*\*@s\*{1,6}\.org$/);
    for (const garbage of ['', 'no-at-sign', '@x.y']) expect(maskEmail(garbage)).toBe('***');
  });

  it('a phone keeps its last two digits and its length class; a date keeps its year', () => {
    expect(maskPhone('+994501234567')).toBe('+**********67');
    expect(maskPhone('12')).toBe('****');
    expect(maskPhone(null)).toBeNull();
    expect(maskDate('2006-05-17')).toBe('2006-**-**');
    expect(maskDate(null)).toBeNull();
  });

  it('the identity is masked unless it is asked unmasked (the default is the mask), and a masked field never contains the value it hides', () => {
    const identity = {
      fullNameLatin: 'Elvin Mammadov',
      personalEmail: 'elvin@example.com',
      phoneE164: '+994501234567',
      dob: '2006-05-17',
    };
    const masked = JSON.stringify(presentIdentity(identity, false));
    for (const secret of ['Elvin', 'Mammadov', 'elvin@', 'example', '99450', '1234567', '05-17'])
      expect(masked).not.toContain(secret);
    expect(presentIdentity(identity, true)).toEqual({
      full_name: 'Elvin Mammadov',
      email: 'elvin@example.com',
      phone: '+994501234567',
      date_of_birth: '2006-05-17',
    });
  });
});

describe('[T6-M-C3][M3] payloads and the table rows of the M3 routes', () => {
  it('the document override is signed over a closed decision and a reason; DOC_OVERRIDE is a defined step-up action and nothing is pending any more', () => {
    const p = { document_id: UUID, decision: 'APPROVE', reason: 'the glance shows a clean transcript' };
    expect(DocOverridePayload.safeParse(p).success).toBe(true);
    expect(STEP_UP_ACTIONS.DOC_OVERRIDE.payload.safeParse(p).success).toBe(true);
    for (const bad of [{ decision: 'MAYBE' }, { reason: 'x' }, { document_id: 'nope' }, { extra: 1 }])
      expect(DocOverridePayload.safeParse({ ...p, ...bad }).success, JSON.stringify(bad)).toBe(false);
    expect(STEP_UP_ACTIONS.DOC_OVERRIDE.defaultRoles).toEqual([
      'OPS_MANAGER',
      'STUDENT_SUPPORT',
      'SUPER_ADMIN',
    ]);
    expect(PENDING_STEP_UP_CAPABILITIES).toEqual([]);
  });

  it('a staff message is one to 2000 characters with a client id; the application bodies take codes from closed sets and nothing else', () => {
    const m = { client_message_id: UUID, content: 'hello' };
    expect(ApplicantMessageInput.safeParse(m).success).toBe(true);
    expect(ApplicantMessageInput.safeParse({ ...m, content: 'x'.repeat(2000) }).success).toBe(true);
    for (const bad of [
      { content: '' },
      { content: '   ' },
      { content: 'x'.repeat(2001) },
      { client_message_id: 'n' },
      { extra: 1 },
    ])
      expect(ApplicantMessageInput.safeParse({ ...m, ...bad }).success, JSON.stringify(bad)).toBe(false);
    expect(
      ResolveOpsReviewInput.safeParse({ decision: 'CLOSE_INELIGIBLE', note_code: 'STUDENT_REQUEST' }).success,
    ).toBe(true);
    // a RETRY of the resolution is not a value of the enum: it has no path in the ops-api (UPSTREAM), so it cannot be asked for
    expect(
      ResolveOpsReviewInput.safeParse({ decision: 'RETRY_RESOLUTION', note_code: 'STUDENT_REQUEST' }).success,
    ).toBe(false);
    expect(
      MarkSubmittedInput.safeParse({
        note_code: 'STUDENT_CONFIRMED_ON_PORTAL',
        external_application_ref: 'PORTAL-1',
      }).success,
    ).toBe(true);
    expect(MarkSubmittedInput.safeParse({ note_code: 'because I said so' }).success).toBe(false);
    expect(ChecklistWaiveInput.safeParse({ waiver_code: 'SCHOOL_WAIVED' }).success).toBe(true);
    expect(ChecklistWaiveInput.safeParse({ waiver_code: 'free text' }).success).toBe(false);
  });

  it('PINNED PROGRESS: exactly the capabilities of M7 and M8 still wait for a route (every M3 capability has one, and namedCapabilities agrees)', () => {
    expect(Object.keys(CAPABILITIES_WITHOUT_ROUTE_YET).sort()).toEqual(
      [
        'FEEDBACK_COMMENT_REDACT',
        'LG_AGGREGATE_READ',
        'LG_FULL_READ',
        'LG_LOOP_WORK',
        'OBS_CORE_READ',
        'OBS_FINANCE_READ',
      ].sort(),
    );
    const named = namedCapabilities(ADMIN_ROUTES);
    for (const key of [
      'APPLICANT_360_READ',
      'DOCUMENT_BREAK_GLASS_READ',
      'BREAK_GLASS_APPLICANT_PII',
      'BREAK_GLASS_DOCUMENT',
      'DOC_OVERRIDE',
      'PROFILE_CORRECTION',
      'APPLICANT_MESSAGE_SEND',
      'APPLICATION_OPS_WORK',
    ])
      expect(named.has(key), key).toBe(true);
  });

  it('the grant and the Art. 9 policy are declared where they bite: the 360 UNMASKS, the document read REQUIRES a grant, and every document route carries the Art. 9 policy', () => {
    const row = (id: string): AdminRouteDef => ADMIN_ROUTES.find((r) => r.id === id) as AdminRouteDef;
    expect(row('APPLICANT_360').grant).toEqual({ kind: 'APPLICANT_PII', mode: 'UNMASKS' });
    expect(row('APPLICANT_360').readAudit).toBe('ALWAYS');
    expect(row('DOCUMENT_BREAK_GLASS_GET').grant).toEqual({ kind: 'DOCUMENT', mode: 'REQUIRED' });
    for (const id of ['DOCUMENT_BREAK_GLASS_OPEN', 'DOCUMENT_BREAK_GLASS_GET', 'DOCUMENT_OVERRIDE'])
      expect(row(id).rowPolicy, id).toBe('ART9_MEDICAL_SUPER_OPS');
    expect([...ART9_ROLES].sort()).toEqual(['OPS_MANAGER', 'SUPER_ADMIN']);
    expect(tableViolations(ADMIN_ROUTES)).toEqual([]);
  });

  it('CONTROL: a grant on a path without its target parameter, and a row policy on a path without a docId, are refused by the table check', () => {
    const base: AdminRouteDef = {
      id: 'X',
      method: 'GET',
      path: '/api/v1/admin/things/:thingId',
      access: 'SESSION',
      capability: 'APPLICANT_360_READ',
      kind: 'READ',
      readAudit: 'ALWAYS',
    };
    expect(
      tableViolations([{ ...base, grant: { kind: 'APPLICANT_PII', mode: 'UNMASKS' } }]).join(),
    ).toContain('applicantId');
    expect(tableViolations([{ ...base, rowPolicy: 'ART9_MEDICAL_SUPER_OPS' }]).join()).toContain('docId');
    expect(
      tableViolations([
        {
          ...base,
          path: '/api/v1/admin/applicants/:applicantId/x',
          grant: { kind: 'APPLICANT_PII', mode: 'UNMASKS' },
        },
      ]),
    ).toEqual([]);
  });
});
