// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
/* eslint-disable @typescript-eslint/require-await -- the stubs mirror the async API functions they replace */
import { ApiProblemError } from '@prometheus/api-client';
import { ENTRIES, copyString } from '@prometheus/copy/strings';
import { QueryClient, QueryClientProvider } from '@tanstack/preact-query';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import type { ComponentChildren } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentReasonCode } from '@prometheus/contracts';

// ENG-T8 P14: COPY-U1 v1.7 in the student app. The approved refusal texts, the essay review's AI disclosure in every state, the Art. 9
// withdrawal (GDPR Art. 7(3)) and the owed minor notice (M-10), against a mocked session. Failing controls inline.

type Responder = (method: string, path: string, body: unknown) => unknown;
const calls: { method: string; path: string; body: unknown }[] = [];
let respond: Responder = () => ({});
const record = (method: string) =>
  vi.fn(async (path: string, body?: unknown) => {
    calls.push({ method, path, body: method === 'GET' ? undefined : body });
    return respond(method, path, body);
  });

vi.mock('../src/session/app-session', () => ({
  session: {
    account: { value: { applicantId: 'a-1' }, subscribe: () => () => undefined },
    status: { value: 'signed_in', peek: () => 'signed_in', subscribe: () => () => undefined },
    token: { get: () => null },
    api: { get: record('GET'), post: record('POST'), put: record('PUT'), patch: record('PATCH') },
  },
}));
vi.mock('@tanstack/react-router', () => ({
  Link: (props: { readonly children?: ComponentChildren }) => <a>{props.children}</a>,
  useNavigate: () => vi.fn(),
}));

beforeEach(async () => {
  calls.length = 0;
  respond = () => ({});
  (await import('../src/locale')).setLocale('en');
});
afterEach(() => cleanup());

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const show = (children: ComponentChildren, c = client()) =>
  render(<QueryClientProvider client={c}>{children}</QueryClientProvider>);
const posts = () => calls.filter((c) => c.method === 'POST');
const refuse = (status: number, code: string) =>
  new ApiProblemError({ status, code, type: 'x', title: 'x' } as never);

describe('doc.refusal.* (COPY-U1 v1.7)', () => {
  it('a refused document reads the approved refusal; an unmapped code keeps its notice text or is unnamed, never a borrowed text', async () => {
    const { issueKeyOf, issueKeys, refusalKeyOf } = await import('../src/applications/checklist');
    expect(
      DocumentReasonCode.options.filter((r) => refusalKeyOf(r)?.startsWith('doc.refusal.')).sort(),
    ).toEqual([
      'CLASS_MISMATCH',
      'MRZ_DOB_MISMATCH',
      'MRZ_UNREADABLE',
      'NAME_MISMATCH',
      'PASSPORT_VALIDITY_TOO_SHORT',
      'TAMPER_FLAGGED',
      'WRONG_DOCUMENT_TYPE',
    ]);
    expect(refusalKeyOf('INFECTED')).toBeNull();
    // the parked document (NEEDS_HUMAN_GLANCE) never reads a refusal
    expect(issueKeys(['NAME_MISMATCH']).keys).toEqual(['doc.issue.name_or_dob_mismatch']);
    expect(issueKeyOf('PREVIEW_WITHHELD_SENSITIVE')).not.toBeNull();
    expect(refusalKeyOf('PREVIEW_WITHHELD_SENSITIVE')).toBeNull();
  });
});

describe('essay review', () => {
  it('the AI disclosure is on the sheet while the review runs, when it fails and with its result', async () => {
    const { EssayReview } = await import('../src/applications/EssayReview');
    const said = copyString('en', 'essay.ai_disclosure');
    const sheet = (documentId: string) =>
      show(
        <EssayReview
          documentId={documentId}
          applicationId="app-1"
          title="Essay"
          returnFocus={null}
          onClose={() => undefined}
        />,
      );
    let fail: (error: Error) => void = () => undefined;
    respond = () => new Promise((_resolve, reject) => (fail = reject));
    sheet('doc-1');
    expect(document.body.textContent).toContain(said);
    await waitFor(() => expect(posts()).toHaveLength(1));
    await act(async () => fail(refuse(503, 'SERVICE_DEGRADED')));
    expect(document.body.textContent).toContain(said);
    cleanup();
    respond = () => ({
      id: 'r',
      comments: [],
      overall: ['Clear structure.'],
      created_at: '2026-12-14T00:00:00.000Z',
    });
    sheet('doc-2');
    await waitFor(() => expect(document.body.textContent).toContain('Clear structure.'));
    expect(document.body.textContent).toContain(said);
  });
});

const healthLine = (extra: Record<string, unknown> = {}) => ({
  id: 'line-1',
  slot_group_id: '00000000-0000-4000-8000-000000000001',
  requirement_code: 'MEDICAL_CERTIFICATE',
  is_mandatory: true,
  status: 'NEEDS_REVISION',
  constraints: {},
  due_at: null,
  document: null,
  latest_document: null,
  phase: 'SUBMISSION',
  handling: 'HEALTH',
  ...extra,
});
const latest = (status: string, reasons: readonly string[]) => ({
  id: '00000000-0000-4000-8000-0000000000d1',
  validation_status: status,
  reason_codes: reasons,
  mime: 'application/pdf',
  size_bytes: 10,
  created_at: '2026-12-14T00:00:00.000Z',
});
const application = (line: unknown) => ({
  id: 'app-1',
  status: 'COLLECTING_DOCS',
  program_id: 'wut:bsc-cs',
  program_name: 'BSc Computer Science',
  university_name: 'Warsaw University of Technology',
  admission_season: '2027-FALL',
  eligibility_verdict: 'ELIGIBLE',
  eligibility_reasons: [],
  blueprint: {
    documents: [{ requirement_code: 'MEDICAL_CERTIFICATE', phase: 'SUBMISSION' }],
    minor_consents: [],
  },
  citations: [],
  checklist: [line],
  portal_url: null,
  sends_email_notifications: false,
  swap_locked_at: null,
  portal_reminders_enabled: true,
  submitted_at: null,
  official_deadline_at: '2027-07-15T21:59:00.000Z',
  decision_outcome: null,
});

describe('Art. 9 withdrawal (GDPR Art. 7(3))', () => {
  const PATH = '/api/v1/me/consents/art9-health/withdraw';
  const LABEL = copyString('en', 'consent.art9_health.withdraw_label');
  const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
  const button = (root: ParentNode | null, text: string) =>
    [...(root?.querySelectorAll('button') ?? [])].find((b) => b.textContent === text);

  it('Settings: the approved words, nothing sent before the confirmation; {} withdraws all; none stored is not announced as deleted', async () => {
    const { Art9SettingsRow } = await import('../src/portal/Art9Withdrawal');
    const { toast } = await import('../src/toast');
    respond = () => ({ withdrawn_at: null, withdrawn_count: 0 });
    const view = show(<Art9SettingsRow />);
    const open = () => fireEvent.click(button(view.container, LABEL) as HTMLElement);
    open();
    expect(dialog()?.textContent).toContain(copyString('en', 'consent.art9_health.withdraw_confirm'));
    // the way out has the focus, and takes it back to the row
    fireEvent.click(document.activeElement as HTMLElement);
    expect(dialog()).toBeNull();
    expect(posts()).toHaveLength(0);
    open();
    fireEvent.click(button(dialog(), LABEL) as HTMLElement);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(posts()).toEqual([{ method: 'POST', path: PATH, body: {} }]);
    expect(toast.value).not.toBe(copyString('en', 'consent.art9_health.withdrawn_notice'));
    respond = () => ({ withdrawn_at: '2026-12-24T00:00:00.000Z', withdrawn_count: 2 });
    open();
    fireEvent.click(button(dialog(), LABEL) as HTMLElement);
    await waitFor(() => expect(toast.value).toBe(copyString('en', 'consent.art9_health.withdrawn_notice')));
  });

  it('checklist: offered only on a health line that holds a file; afterwards the line is open again, with the notice and no refusal', async () => {
    const { ApplicationsView } = await import('../src/applications/ApplicationsView');
    let line = healthLine({ latest_document: latest('REJECTED', ['CLASS_MISMATCH']) });
    respond = (method, path) => {
      if (method === 'POST') {
        line = healthLine({ status: 'MISSING', latest_document: latest('REJECTED', ['CONSENT_WITHDRAWN']) });
        return { withdrawn_at: '2026-12-24T00:00:00.000Z', withdrawn_count: 1 };
      }
      return path === '/api/v1/applications' ? { applications: [application(line)] } : { matches: [] };
    };
    const view = show(<ApplicationsView />);
    await waitFor(() => expect(button(view.container, LABEL)).toBeDefined());
    expect(view.container.querySelector('.app-issue.is-crimson')).not.toBeNull(); // control: refused before
    fireEvent.click(button(view.container, LABEL) as HTMLElement);
    fireEvent.click(button(dialog(), LABEL) as HTMLElement);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(posts()).toEqual([{ method: 'POST', path: PATH, body: {} }]);
    await waitFor(() => expect(button(view.container, LABEL)).toBeUndefined());
    expect(view.container.querySelector('.app-issue.is-crimson')).toBeNull();
    expect(view.container.textContent).toContain(copyString('en', 'consent.art9_health.withdrawn_notice'));
  });
});

describe('the owed minor notice (M-10)', () => {
  const NOTICE = 'auth.signup.minor_notice';
  const form = (locale: 'az' | 'ru' | 'en', sha256 = ENTRIES[NOTICE]?.sha256[locale]) => ({
    locale,
    minor_notice_copy_key: NOTICE,
    minor_notice_copy_sha256: sha256,
  });
  const mount = async () => {
    const { MinorReack } = await import('../src/portal/MinorReack');
    const { meQuery } = await import('../src/data');
    const c = client();
    c.setQueryData(meQuery().queryKey, { minor_reack_required: true } as never);
    const view = show(<MinorReack />, c);
    const cta = view.container.querySelector('button') as HTMLButtonElement;
    await waitFor(() => expect(cta.disabled).toBe(false));
    return { view, cta, owed: () => c.getQueryData(meQuery().queryKey)?.minor_reack_required };
  };

  it('acknowledges the text on screen, bound by its proved hash and language', async () => {
    (await import('../src/locale')).setLocale('ru');
    respond = (method) => (method === 'POST' ? { minor_reack_required: false } : form('ru'));
    const { view, cta, owed } = await mount();
    expect(view.container.textContent).toContain(copyString('ru', NOTICE));
    fireEvent.click(cta);
    await waitFor(() => expect(owed()).toBe(false));
    expect(posts()).toEqual([
      {
        method: 'POST',
        path: '/api/v1/me/minor-notice/ack',
        body: { locale: 'ru', copy_sha256: ENTRIES[NOTICE]?.sha256.ru },
      },
    ]);
  });

  it('a hash of another text sends nothing; a server refusal keeps the notice owed', async () => {
    respond = () => form('en', 'f'.repeat(64));
    const drifted = await mount();
    fireEvent.click(drifted.cta);
    await waitFor(() => expect(drifted.view.container.querySelector('[role="alert"]')).not.toBeNull());
    expect(posts()).toHaveLength(0);
    cleanup();
    respond = (method) => {
      if (method === 'POST') throw refuse(422, 'CONSENT_INVALID');
      return form('en');
    };
    const refused = await mount();
    fireEvent.click(refused.cta);
    await waitFor(() => expect(refused.view.container.querySelector('[role="alert"]')).not.toBeNull());
    expect(posts()).toHaveLength(1);
    expect(refused.owed()).toBe(true);
  });

  it('PROFILE_COMPLETION_REQUIRED re-reads the account (control: another refusal does not)', async () => {
    const { meQuery, recheckAccount } = await import('../src/data');
    const c = client();
    c.setQueryData(meQuery().queryKey, { minor_reack_required: false } as never);
    const stale = () => c.getQueryState(meQuery().queryKey)?.isInvalidated;
    recheckAccount(c, refuse(409, 'PRICE_CHANGED'));
    expect(stale()).toBe(false);
    recheckAccount(c, refuse(409, 'PROFILE_COMPLETION_REQUIRED'));
    expect(stale()).toBe(true);
  });
});
