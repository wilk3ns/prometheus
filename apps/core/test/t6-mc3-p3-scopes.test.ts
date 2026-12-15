import { describe, expect, it } from 'vitest';
import { ADMIN_ROLES } from '@prometheus/contracts';
import {
  INBOX_FAMILY_BY_CATEGORY,
  INBOX_FAMILY_BY_ROLE,
  cleanAudit,
  AuditPiiError,
  auditState,
  hidesApplicantFromInbox,
  inboxScopeOf,
} from '../src/modules/admin/index.js';

/**
 * [T6-M-C3][P3 item 1][architect RBAC-MATRIX INBOX_FAMILY_BY_ROLE (docs/08 L47)] the inbox scope of each role is a pure function of two tables: the family of every incident
 * category and the families of every role. A ticket outside the scope is not part of the answer, whatever the route.
 */
describe('[T6-M-C3][P3] the inbox scope of each role', () => {
  const categories = Object.keys(INBOX_FAMILY_BY_CATEGORY);
  const categoriesOf = (role: (typeof ADMIN_ROLES)[number]): readonly string[] | 'ALL' => {
    const s = inboxScopeOf(role);
    return s.kind === 'ALL' ? 'ALL' : s.categories;
  };

  it('SUPER_ADMIN and OPS_MANAGER see everything (no filter at all: a category this code has never heard of is theirs too)', () => {
    expect(categoriesOf('SUPER_ADMIN')).toBe('ALL');
    expect(categoriesOf('OPS_MANAGER')).toBe('ALL');
  });

  it('STUDENT_SUPPORT sees the STUDENT and DOCUMENT families exactly, WIKI_EDITOR the WIKI family exactly, FINANCE_ANALYST nothing', () => {
    const familyOf = (c: string) => INBOX_FAMILY_BY_CATEGORY[c as keyof typeof INBOX_FAMILY_BY_CATEGORY];
    expect([...(categoriesOf('STUDENT_SUPPORT') as string[])].sort()).toEqual(
      categories.filter((c) => ['STUDENT', 'DOCUMENT'].includes(familyOf(c))).sort(),
    );
    expect([...(categoriesOf('WIKI_EDITOR') as string[])].sort()).toEqual(
      categories.filter((c) => familyOf(c) === 'WIKI').sort(),
    );
    expect(categoriesOf('FINANCE_ANALYST')).toEqual([]);
  });

  it('the families partition the categories: every category has exactly one family, and a role never sees money or system tickets unless it is S or O', () => {
    for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const) {
      const seen = categoriesOf(role) as string[];
      for (const c of seen)
        expect(['MONEY', 'SYSTEM']).not.toContain(
          INBOX_FAMILY_BY_CATEGORY[c as keyof typeof INBOX_FAMILY_BY_CATEGORY],
        );
    }
    for (const role of ADMIN_ROLES) expect(INBOX_FAMILY_BY_ROLE).toHaveProperty(role);
  });

  it('only the Wiki editor loses the applicant and the application of a ticket', () => {
    expect(ADMIN_ROLES.filter(hidesApplicantFromInbox)).toEqual(['WIKI_EDITOR']);
  });
});

describe('[T6-M-C3][P3] the audit log still refuses what is not a zero-PII row', () => {
  const draft = (over: Record<string, unknown> = {}) => ({
    action: 'PROMO_MINT',
    targetType: 'PROMO_CODE',
    targetId: 'PROMO:IELTS-BAKU-2027',
    reason: 'new partner agreed by the founder',
    ...over,
  });

  it('accepts a PROMO: target (an upper-case code), refuses a PROMO: target that carries a person or a space', () => {
    expect(cleanAudit(draft()).targetId).toBe('PROMO:IELTS-BAKU-2027');
    for (const bad of ['PROMO:Jane Doe', 'PROMO:jane@example.test', 'PROMO:', 'PERSON:IELTS'])
      expect(() => cleanAudit(draft({ targetId: bad })), bad).toThrow(AuditPiiError);
  });

  it('a manual-refund row of the closed set passes, a free-text reason code and an e-mail-shaped value do not', () => {
    expect(() =>
      cleanAudit(
        draft({
          action: 'MANUAL_REFUND_REQUEST',
          targetType: 'REFUND_REQUEST',
          targetId: '0c7f2c9e-7e0e-4a38-9a3b-1b6b2a3c4d5e',
          after: auditState({
            request_status: 'APPROVED',
            amount_cents: 5000,
            reason_code: 'GOODWILL_DELAY',
            leg_count: 1,
            self_approved: true,
          }),
        }),
      ),
    ).not.toThrow();
    expect(() =>
      cleanAudit(
        draft({
          targetId: '0c7f2c9e-7e0e-4a38-9a3b-1b6b2a3c4d5e',
          after: { reason_code: 'jane@example.test' },
        }),
      ),
    ).toThrow(AuditPiiError);
  });
});
