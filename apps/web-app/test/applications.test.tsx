// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
/* eslint-disable @typescript-eslint/require-await -- the stubs mirror the async API functions they replace */
import { ApiProblemError } from '@prometheus/api-client';
import { ENTRIES, copyString } from '@prometheus/copy/strings';
import { QueryClient, QueryClientProvider } from '@tanstack/preact-query';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPS_COPY } from '../src/applications/copy';

// T7 M-B4: the application workspace. Pure rules (phase, Art. 9 gate, issue texts, the courtesy file check), the upload protocol over
// injected ports (upload-url -> hash -> PUT -> confirm -> reads; cancel; each failing step), the `#t=` redeem (once, outcomes), and the
// rendered Art. 9 gate / in-person line / essay sheet against a mocked session. Failing controls inline. The integrated view runs in
// tests/e2e-web/specs/journey/applications.spec.ts.

type Responder = (method: string, path: string, body: unknown) => unknown;
const calls: { method: string; path: string; body: unknown; options: unknown }[] = [];
let respond: Responder = () => ({});

vi.mock('../src/session/app-session', () => ({
  session: {
    account: { value: { applicantId: 'a-1' }, subscribe: () => () => undefined },
    token: { get: () => null },
    api: {
      get: vi.fn(async (path: string) => {
        calls.push({ method: 'GET', path, body: undefined, options: undefined });
        return respond('GET', path, undefined);
      }),
      post: vi.fn(async (path: string, body: unknown, options: unknown) => {
        calls.push({ method: 'POST', path, body, options });
        return respond('POST', path, body);
      }),
    },
  },
}));

beforeEach(() => {
  calls.length = 0;
  respond = () => ({});
});
afterEach(() => cleanup());

const line = (code: string, extra: Record<string, unknown> = {}) => ({
  id: `line-${code}`,
  slot_group_id: `00000000-0000-4000-8000-${String(code.length).padStart(12, '0')}`,
  requirement_code: code,
  is_mandatory: true,
  status: 'MISSING',
  constraints: {},
  due_at: null,
  document: null,
  latest_document: null,
  ...extra,
});

/** What the server answers per line since ENG-T7 M-Q B: its phase, and its handling (the fixture's health codes stand in for the registry). */
const FIXTURE_HEALTH = new Set(['OCCUPATIONAL_MEDICAL_EXAM', 'MEDICAL_CERTIFICATE', 'VACCINATION_RECORD']);
const served = (l: Record<string, unknown>, phases: Record<string, string>) => {
  const code = String(l['requirement_code']);
  const phase = (l['phase'] as string | undefined) ?? phases[code] ?? 'SUBMISSION';
  const handling =
    (l['handling'] as string | undefined) ??
    (FIXTURE_HEALTH.has(code) ? (phase === 'ON_ARRIVAL' ? 'IN_PERSON' : 'HEALTH') : 'NORMAL');
  return { ...l, phase, handling };
};

const application = (lines: readonly Record<string, unknown>[], phases: Record<string, string>) => ({
  id: 'app-1',
  status: 'COLLECTING_DOCS',
  program_id: 'wut:bsc-cs',
  program_name: 'BSc Computer Science',
  university_name: 'Warsaw University of Technology',
  admission_season: '2027-FALL',
  eligibility_verdict: 'ELIGIBLE',
  eligibility_reasons: [],
  blueprint: {
    documents: Object.entries(phases).map(([requirement_code, phase]) => ({ requirement_code, phase })),
    minor_consents: [],
  },
  citations: [],
  checklist: lines.map((l) => served(l, phases)),
  portal_url: null,
  sends_email_notifications: false,
  swap_locked_at: null,
  portal_reminders_enabled: true,
  submitted_at: null,
  official_deadline_at: '2027-07-15T21:59:00.000Z',
  decision_outcome: null,
});

describe('workspace rules', () => {
  it("the gate is the server's handling: IN_PERSON never uploads, HEALTH asks for the Art. 9 consent, NORMAL is open", async () => {
    const { uploadGateOf } = await import('../src/applications/checklist');
    expect(uploadGateOf({ handling: 'IN_PERSON' })).toBe('IN_PERSON');
    expect(uploadGateOf({ handling: 'HEALTH' })).toBe('ART9_CONSENT');
    // failing control: whatever the code looks like, a NORMAL line is open (the client no longer classifies)
    expect(uploadGateOf({ handling: 'NORMAL' })).toBe('OPEN');
  });

  it('the Art. 9 consent binds the COPY-U1 text of the language shown', async () => {
    const { art9ConsentFor } = await import('../src/applications/checklist');
    const { ENTRIES } = await import('@prometheus/copy/strings');
    const az = art9ConsentFor('az');
    expect(az).toEqual({
      copy_key: 'vault.consent.art9_health_upload',
      copy_sha256: ENTRIES['vault.consent.art9_health_upload']?.sha256.az,
      locale: 'az',
    });
    expect(art9ConsentFor('ru').copy_sha256).not.toBe(az.copy_sha256);
  });

  it('courtesy file check: PDF/JPEG/PNG, not empty, at most 15 MiB; content never read', async () => {
    const { checkFile, MAX_UPLOAD_BYTES } = await import('../src/applications/checklist');
    expect(checkFile({ type: 'application/pdf', size: 10 })).toEqual({ ok: true, mime: 'application/pdf' });
    expect(checkFile({ type: 'image/png', size: MAX_UPLOAD_BYTES })).toEqual({ ok: true, mime: 'image/png' });
    expect(checkFile({ type: 'image/png', size: MAX_UPLOAD_BYTES + 1 })).toEqual({ ok: false, why: 'SIZE' });
    expect(checkFile({ type: 'image/heic', size: 10 })).toEqual({ ok: false, why: 'TYPE' });
    expect(checkFile({ type: 'application/pdf', size: 0 })).toEqual({ ok: false, why: 'EMPTY' });
  });

  it('issue texts are COPY-U1 keys, deduplicated; an unbound code is flagged, never mapped to a borrowed key', async () => {
    const { issueKeys } = await import('../src/applications/checklist');
    expect(issueKeys(['MRZ_DOB_MISMATCH', 'NAME_MISMATCH', 'INFECTED'])).toEqual({
      keys: ['doc.issue.name_or_dob_mismatch'],
      unnamed: true,
    });
  });

  it('the hash is lower-case hex SHA-256 of the bytes', async () => {
    const { sha256Hex } = await import('../src/applications/checklist');
    expect(await sha256Hex(new Blob(['abc']))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('upload protocol (runUpload over injected ports)', () => {
  const target = {
    document_id: 'doc-1',
    upload_url: 'https://blob.example/quarantine/k?sig=1',
    method: 'PUT' as const,
    headers: { 'content-type': 'application/pdf' },
    expires_at: '2027-01-01T00:00:00.000Z',
  };
  const view = (status: string, reasons: string[] = []) =>
    ({ id: 'doc-1', validation_status: status, reason_codes: reasons }) as never;

  function deps(overrides: Record<string, unknown> = {}) {
    const order: string[] = [];
    let reads = 0;
    const d = {
      requestUploadUrl: vi.fn(async (body: unknown) => {
        order.push(`url ${JSON.stringify(body)}`);
        return target;
      }),
      hash: vi.fn(async () => {
        order.push('hash');
        return 'f'.repeat(64);
      }),
      put: vi.fn(async (_t: unknown, _f: Blob, progress: (p: number) => void) => {
        order.push('put');
        progress(50);
        progress(100);
      }),
      confirm: vi.fn(async (id: string, sha: string, key: string) => {
        order.push(`confirm ${id} ${sha.slice(0, 4)} ${key}`);
      }),
      read: vi.fn(async () => {
        reads += 1;
        order.push(`read ${String(reads)}`);
        return reads < 2 ? view('VALIDATING') : view('REJECTED', ['MAGIC_BYTES_MISMATCH']);
      }),
      sleep: vi.fn(async () => undefined),
      newKey: () => 'idem-1',
      ...overrides,
    };
    return { d, order };
  }

  it('upload-url (slot, size, mime) -> hash -> PUT with progress -> confirm (hash, one key) -> reads until the verdict', async () => {
    const { runUpload } = await import('../src/applications/upload');
    const { d, order } = deps();
    const states: string[] = [];
    const file = new Blob(['%PDF-1.4 synthetic'], { type: 'application/pdf' });
    const final = await runUpload(
      { file, mime: 'application/pdf', slotGroupId: 'slot-1' },
      d,
      (s) => states.push(s.kind === 'uploading' ? `uploading ${String(s.percent)}` : s.kind),
      new AbortController().signal,
    );
    expect(order).toEqual([
      `url {"slot_group_id":"slot-1","size_bytes":${String(file.size)},"mime":"application/pdf"}`,
      'hash',
      'put',
      'confirm doc-1 ffff idem-1',
      'read 1',
      'read 2',
    ]);
    expect(states).toEqual([
      'preparing',
      'uploading 0',
      'uploading 50',
      'uploading 100',
      'confirming',
      'validating',
      'validating',
      'verdict',
    ]);
    expect(final).toMatchObject({ kind: 'verdict', document: { validation_status: 'REJECTED' } });
  });

  it('cancel during the PUT: no confirm, back to idle; a failing step is named (put / confirm / url)', async () => {
    const { runUpload, UploadPutError } = await import('../src/applications/upload');
    const controller = new AbortController();
    const cancelled = deps({
      put: vi.fn(async () => {
        controller.abort();
        throw new UploadPutError(0);
      }),
    });
    const input = { file: new Blob(['x']), mime: 'image/png' as const, slotGroupId: 's' };
    expect(await runUpload(input, cancelled.d, () => undefined, controller.signal)).toEqual({ kind: 'idle' });
    expect(cancelled.d.confirm).not.toHaveBeenCalled();

    const putFails = deps({ put: vi.fn(async () => Promise.reject(new UploadPutError(403))) });
    expect(await runUpload(input, putFails.d, () => undefined, new AbortController().signal)).toMatchObject({
      kind: 'failed',
      step: 'put',
      failure: { kind: 'network' },
    });
    const confirmFails = deps({
      confirm: vi.fn(async () =>
        Promise.reject(
          new ApiProblemError({ status: 409, code: 'STATE_CONFLICT', type: 'x', title: 'x' } as never),
        ),
      ),
    });
    expect(
      await runUpload(input, confirmFails.d, () => undefined, new AbortController().signal),
    ).toMatchObject({
      kind: 'failed',
      step: 'confirm',
      failure: { code: 'STATE_CONFLICT' },
    });
    const limited = deps({
      requestUploadUrl: vi.fn(async () =>
        Promise.reject(
          new ApiProblemError({ status: 429, code: 'RATE_LIMITED', type: 'x', title: 'x' } as never),
        ),
      ),
    });
    expect(await runUpload(input, limited.d, () => undefined, new AbortController().signal)).toMatchObject({
      kind: 'failed',
      step: 'url',
      failure: { code: 'RATE_LIMITED' },
    });
    expect(limited.d.hash).not.toHaveBeenCalled();
  });

  it('the browser PUT refuses a non-http(s) upload URL before any request', async () => {
    const { xhrPut, UploadPutError } = await import('../src/applications/upload');
    await expect(
      xhrPut(
        { ...target, upload_url: 'javascript:alert(1)' },
        new Blob(['x']),
        () => undefined,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(UploadPutError);
  });
  it('R4c M-24: the PUT goes only to the configured upload origin, only as PUT, https unless the build is local', async () => {
    const { uploadTargetOk } = await import('../src/applications/upload');
    const { uploadOriginOf } = await import('../src/upload-origin');
    const origin = 'https://blob.example';
    expect(uploadTargetOk(target, origin)?.href).toBe(target.upload_url);
    // failing controls: a foreign host, a look-alike host, plain http against an https origin, another method, credentials, no origin
    expect(uploadTargetOk({ ...target, upload_url: 'https://evil.example/q?sig=1' }, origin)).toBeNull();
    expect(uploadTargetOk({ ...target, upload_url: 'https://blob.example.evil/q' }, origin)).toBeNull();
    expect(uploadTargetOk({ ...target, upload_url: 'http://blob.example/q' }, origin)).toBeNull();
    expect(uploadTargetOk({ ...target, method: 'POST' as never }, origin)).toBeNull();
    expect(uploadTargetOk({ ...target, upload_url: 'https://u:p@blob.example/q' }, origin)).toBeNull();
    expect(uploadTargetOk(target, null)).toBeNull();
    // the configured origin: https in a deployable (prod) build, the local MinIO only in the local-adapter build
    expect(uploadOriginOf('https://vault.example.eu', 'prod')).toBe('https://vault.example.eu');
    expect(uploadOriginOf('http://vault.example.eu', 'prod')).toBeNull();
    expect(uploadOriginOf(undefined, 'prod')).toBeNull();
    expect(uploadOriginOf('https://vault.example.eu/path', 'prod')).toBeNull();
    expect(uploadOriginOf(undefined, 'local')).toBe('http://localhost:9000');
    expect(uploadOriginOf('http://localhost:9000', 'local')).toBe('http://localhost:9000');
  });

  it('R4c M-25: a failure after the PUT resumes that document (same confirm key; status keeps reading), never a new upload', async () => {
    const { runUpload, resumeUpload } = await import('../src/applications/upload');
    const input = { file: new Blob(['x']), mime: 'image/png' as const, slotGroupId: 's' };
    let confirmFails = true;
    const keys: string[] = [];
    const lost = deps({
      newKey: vi.fn(() => `idem-${String(keys.length + 1)}`),
      confirm: vi.fn(async (_id: string, _sha: string, key: string) => {
        keys.push(key);
        if (confirmFails) throw new Error('network');
      }),
    });
    const failed = await runUpload(input, lost.d, () => undefined, new AbortController().signal);
    expect(failed).toMatchObject({
      kind: 'failed',
      step: 'confirm',
      resume: { documentId: 'doc-1', confirmed: false },
    });
    if (failed.kind !== 'failed' || failed.resume === undefined) throw new Error('no resume point');
    confirmFails = false;
    const resumed = await resumeUpload(failed.resume, lost.d, () => undefined, new AbortController().signal);
    expect(resumed.kind).toBe('verdict');
    expect(lost.d.requestUploadUrl).toHaveBeenCalledOnce();
    expect(lost.d.put).toHaveBeenCalledOnce();
    expect(keys).toEqual(['idem-1', 'idem-1']); // the SAME Idempotency-Key on the re-sent confirm

    // a status read that fails resumes reading only: no confirm, no upload
    let readFails = true;
    const reading = deps({
      read: vi.fn(async () => {
        if (readFails) throw new Error('network');
        return view('VALIDATED');
      }),
    });
    const atStatus = await runUpload(input, reading.d, () => undefined, new AbortController().signal);
    expect(atStatus).toMatchObject({ kind: 'failed', step: 'status', resume: { confirmed: true } });
    if (atStatus.kind !== 'failed' || atStatus.resume === undefined) throw new Error('no resume point');
    readFails = false;
    await resumeUpload(atStatus.resume, reading.d, () => undefined, new AbortController().signal);
    expect(reading.d.confirm).toHaveBeenCalledOnce();
    expect(reading.d.requestUploadUrl).toHaveBeenCalledOnce();
    // control: a failure before the PUT carries no resume point (a Retry sends the file again)
    const early = deps({ requestUploadUrl: vi.fn(async () => Promise.reject(new Error('network'))) });
    const none = await runUpload(input, early.d, () => undefined, new AbortController().signal);
    expect(none).toMatchObject({ kind: 'failed', step: 'url' });
    expect((none as { resume?: unknown }).resume).toBeUndefined();
  });
});

describe('#t= redeem', () => {
  it('a held token is redeemed once; gone / unknown / failed are told apart; nothing held = no request', async () => {
    vi.resetModules();
    vi.stubGlobal('location', new URL('https://app.example/vault/upload#t=' + 'T'.repeat(43)));
    const scrub = await import('../src/boot/scrub');
    const { startRedeem, redeemNotice, outcomeOf } = await import('../src/applications/redeem');
    expect(scrub.holdsCaptured('vaultToken')).toBe(true);
    const redeem = vi.fn(async () => ({ route: 'VAULT_UPLOAD' }));
    expect(await startRedeem(redeem)).toBe(true);
    expect(redeem).toHaveBeenCalledWith('T'.repeat(43));
    expect(redeemNotice.value).toBe('done');
    // the second entry has nothing left to redeem (single hand-over)
    expect(await startRedeem(redeem)).toBe(false);
    expect(redeem).toHaveBeenCalledOnce();
    expect(scrub.holdsCaptured('vaultToken')).toBe(false);
    // the module graph was reset: the error class the redeem module knows is the fresh one
    const fresh = await import('@prometheus/api-client');
    const problem = (code: string) =>
      new fresh.ApiProblemError({ status: 410, code, type: 'x', title: 'x' } as never);
    expect(outcomeOf(problem('LINK_GONE'))).toBe('gone');
    expect(outcomeOf(problem('NOT_FOUND'))).toBe('unknown');
    expect(outcomeOf(new Error('network'))).toBe('failed');
    vi.unstubAllGlobals();
  });
});

describe('rendered workspace', () => {
  function client() {
    return new QueryClient({ defaultOptions: { queries: { retry: false } } });
  }

  async function renderView(app: ReturnType<typeof application>) {
    const { ApplicationsView } = await import('../src/applications/ApplicationsView');
    const previous = respond;
    respond = (method, path, body) =>
      method === 'GET' && path === '/api/v1/applications'
        ? { applications: [app] }
        : method === 'GET' && path === '/api/v1/matches'
          ? { matches: [] }
          : previous(method, path, body);
    const view = render(
      <QueryClientProvider client={client()}>
        <ApplicationsView />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(view.container.querySelector('.app-unlocked-card')).not.toBeNull());
    return view;
  }

  it('H-5 Art. 9 language round trip: ticked in en -> az -> en, the box is unticked and the picker disabled again (control: a fresh tick enables it)', async () => {
    const { setLocale } = await import('../src/locale');
    const view = await renderView(
      application([line('MEDICAL_CERTIFICATE')], { MEDICAL_CERTIFICATE: 'SUBMISSION' }),
    );
    const boxNow = () => view.container.querySelector<HTMLInputElement>('input[data-consent]');
    const pick = () => view.container.querySelector<HTMLButtonElement>('button[id$="-pick"]');
    fireEvent.click(boxNow() as HTMLInputElement);
    await waitFor(() => expect(pick()?.disabled).toBe(false));
    await act(async () => setLocale('az'));
    await act(async () => setLocale('en'));
    expect(boxNow()?.checked).toBe(false);
    expect(pick()?.disabled).toBe(true);
    fireEvent.click(boxNow() as HTMLInputElement);
    await waitFor(() => expect(pick()?.disabled).toBe(false));
  });

  it('N-AB: Retry after a pre-PUT failure on a HEALTH line sends nothing and takes the person to the consent box (control: a fresh tick retries)', async () => {
    respond = (method, path) => {
      if (method === 'POST' && path === '/api/v1/documents/upload-url')
        throw new ApiProblemError({ status: 429, code: 'RATE_LIMITED', type: 'x', title: 'x' } as never);
      return {};
    };
    const view = await renderView(
      application([line('MEDICAL_CERTIFICATE')], { MEDICAL_CERTIFICATE: 'SUBMISSION' }),
    );
    const box = () => view.container.querySelector<HTMLInputElement>('input[data-consent]');
    const fileInput = () =>
      view.container.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement;
    const file = new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' });
    fireEvent.click(box() as HTMLInputElement);
    Object.defineProperty(fileInput(), 'files', { value: [file], configurable: true });
    fireEvent.change(fileInput());
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1));
    const retry = await waitFor(() => {
      const button = [...view.container.querySelectorAll('button')].find(
        (b) => b.textContent === APPS_COPY.en.retry,
      );
      expect(button).toBeDefined();
      return button as HTMLButtonElement;
    });
    fireEvent.click(retry);
    await act(async () => Promise.resolve());
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1); // the spent consent is not reused
    expect(document.activeElement).toBe(box());
    expect(box()?.checked).toBe(false);
    fireEvent.click(box() as HTMLInputElement);
    fireEvent.click(retry);
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2));
  });

  it('Art. 9: the COPY-U1 consent is unticked on first paint, the picker is disabled until it is ticked, nothing is sent before', async () => {
    respond = (method, path) => {
      if (method === 'POST' && path === '/api/v1/documents/upload-url')
        throw new ApiProblemError({ status: 429, code: 'RATE_LIMITED', type: 'x', title: 'x' } as never);
      return {};
    };
    const view = await renderView(
      application([line('MEDICAL_CERTIFICATE')], { MEDICAL_CERTIFICATE: 'SUBMISSION' }),
    );
    const box = view.container.querySelector<HTMLInputElement>('input[data-consent]');
    expect(box?.checked).toBe(false);
    expect(view.container.textContent).toContain(copyString('en', 'vault.consent.art9_health_upload'));
    const pick = view.container.querySelector<HTMLButtonElement>('button[id$="-pick"]');
    expect(pick?.disabled).toBe(true);
    // a drop before consent does nothing
    const file = new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' });
    const fileInput = view.container.querySelector<HTMLInputElement>(
      'input[type="file"]',
    ) as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    fireEvent.change(fileInput);
    await act(async () => Promise.resolve());
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    fireEvent.click(box as HTMLInputElement);
    await waitFor(() => expect(pick?.disabled).toBe(false));
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    fireEvent.change(fileInput);
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1));
    // R4c H-3: the HEALTH line's upload-url carries the consent of the text shown (key, its SHA-256 in that language, the language)
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      slot_group_id: line('MEDICAL_CERTIFICATE').slot_group_id,
      size_bytes: file.size,
      mime: 'application/pdf',
      art9_consent: {
        copy_key: 'vault.consent.art9_health_upload',
        copy_sha256: ENTRIES['vault.consent.art9_health_upload']?.sha256.en,
        locale: 'en',
      },
    });
    await waitFor(() => expect(view.container.querySelector('.app-issue.is-crimson')).not.toBeNull());
    // R4c M-23: the consent was spent by that run: the box is unticked again AND the picker is disabled again (one source)
    const again = view.container.querySelector<HTMLInputElement>('input[data-consent]');
    expect(again?.checked).toBe(false);
    expect(view.container.querySelector<HTMLButtonElement>('button[id$="-pick"]')?.disabled).toBe(true);
  });

  it('R4c H-3: a NORMAL line sends no consent (control), and a 422 ART9_CONSENT_REQUIRED reads as the missing step', async () => {
    let refuse = false;
    // an earlier test resets the module graph: the error class the view's modules know is the one imported now
    const { ApiProblemError: Problem } = await import('@prometheus/api-client');
    respond = (method, path) => {
      if (method === 'POST' && path === '/api/v1/documents/upload-url')
        throw new Problem({
          status: refuse ? 422 : 429,
          code: refuse ? 'ART9_CONSENT_REQUIRED' : 'RATE_LIMITED',
          type: 'x',
          title: 'x',
        } as never);
      return {};
    };
    const view = await renderView(application([line('PASSPORT')], { PASSPORT: 'SUBMISSION' }));
    const fileInput = view.container.querySelector<HTMLInputElement>(
      'input[type="file"]',
    ) as HTMLInputElement;
    const file = new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    fireEvent.change(fileInput);
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1));
    expect(calls.find((c) => c.method === 'POST')?.body).not.toHaveProperty('art9_consent');
    cleanup();
    calls.length = 0;
    refuse = true;
    const health = await renderView(
      application([line('MEDICAL_CERTIFICATE')], { MEDICAL_CERTIFICATE: 'SUBMISSION' }),
    );
    fireEvent.click(
      health.container.querySelector<HTMLInputElement>('input[data-consent]') as HTMLInputElement,
    );
    await waitFor(() =>
      expect(health.container.querySelector<HTMLButtonElement>('button[id$="-pick"]')?.disabled).toBe(false),
    );
    const input = health.container.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    fireEvent.change(input);
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1));
    // the refusal reads as the missing required step, and the consent is asked again (unticked) for the next try
    await waitFor(() =>
      expect(health.container.textContent).toContain('Complete the required step on this page'),
    );
    expect(health.container.querySelector<HTMLInputElement>('input[data-consent]')?.checked).toBe(false);
  });

  it("a rejected document survives a reload: the server's latest_document shows its verdict and COPY-U1 issue text", async () => {
    const view = await renderView(
      application(
        [
          line('PASSPORT', {
            status: 'NEEDS_REVISION',
            latest_document: {
              id: '00000000-0000-4000-8000-0000000000d1',
              validation_status: 'REJECTED',
              reason_codes: ['MRZ_UNREADABLE'],
              mime: 'application/pdf',
              size_bytes: 10,
              created_at: '2026-12-14T00:00:00.000Z',
            },
          }),
        ],
        { PASSPORT: 'SUBMISSION' },
      ),
    );
    expect(view.container.querySelector('.app-issue.is-crimson')?.textContent).toContain(
      copyString('en', 'doc.issue.unreadable_or_low_resolution'),
    );
  });

  it('R4c M-23: a validated health document is replaced through the same consent (Replace reachable, disabled until ticked)', async () => {
    const validated = line('MEDICAL_CERTIFICATE', {
      status: 'VALIDATED',
      document: {
        id: 'd-9',
        mime: 'application/pdf',
        size_bytes: 10,
        sha256: null,
        pades_present: false,
        download_url: null,
        download_expires_at: null,
      },
    });
    const view = await renderView(application([validated], { MEDICAL_CERTIFICATE: 'SUBMISSION' }));
    const box = view.container.querySelector<HTMLInputElement>('input[data-consent]');
    const pick = view.container.querySelector<HTMLButtonElement>('button[id$="-pick"]');
    expect(box).not.toBeNull();
    expect(pick?.disabled).toBe(true);
    fireEvent.click(box as HTMLInputElement);
    await waitFor(() => expect(pick?.disabled).toBe(false));
  });

  it('health data on arrival: the COPY-U1 line and no upload control at all', async () => {
    const view = await renderView(
      application([line('OCCUPATIONAL_MEDICAL_EXAM')], { OCCUPATIONAL_MEDICAL_EXAM: 'ON_ARRIVAL' }),
    );
    expect(view.container.textContent).toContain(copyString('en', 'vault.health.on_arrival_no_upload'));
    expect(view.container.querySelector('input[type="file"]')).toBeNull();
    expect(view.container.querySelector('input[data-consent]')).toBeNull();
  });

  it('a wrong file type is refused before any request, with the COPY-U1 format text', async () => {
    const view = await renderView(application([line('PASSPORT')], { PASSPORT: 'SUBMISSION' }));
    const fileInput = view.container.querySelector<HTMLInputElement>(
      'input[type="file"]',
    ) as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', {
      value: [new File(['x'], 'a.heic', { type: 'image/heic' })],
      configurable: true,
    });
    fireEvent.change(fileInput);
    await waitFor(() =>
      expect(view.container.textContent).toContain(copyString('en', 'doc.issue.invalid_format_or_corrupt')),
    );
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('essay review: one idempotent POST with the application id; model text rendered as text only', async () => {
    respond = (method, path) =>
      method === 'POST' && path.endsWith('/essay-review')
        ? {
            id: 'r-1',
            document_id: 'doc-9',
            application_id: 'app-1',
            comments: [
              {
                start: 0,
                end: 5,
                quote: '<img src=x onerror=alert(1)>',
                category: 'CLARITY',
                comment: 'Why?',
              },
            ],
            overall: ['Clear structure.'],
            created_at: '2026-12-14T00:00:00.000Z',
          }
        : {};
    const document = {
      id: 'doc-9',
      mime: 'application/pdf',
      size_bytes: 10,
      sha256: null,
      pades_present: false,
      download_url: null,
      download_expires_at: null,
    };
    const view = await renderView(
      application([line('MOTIVATION_LETTER', { status: 'VALIDATED', document })], {
        MOTIVATION_LETTER: 'SUBMISSION',
      }),
    );
    fireEvent.click(view.container.querySelector('button[id$="-essay"]') as HTMLElement);
    await waitFor(() => expect(document_body().querySelector('.essay-quote')).not.toBeNull());
    const post = calls.find((c) => c.path === '/api/v1/documents/doc-9/essay-review');
    expect(post?.body).toEqual({ application_id: 'app-1' });
    expect((post?.options as { idempotencyKey?: string }).idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(document_body().querySelector('.essay-quote')?.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(document_body().querySelector('#essayReviewModal img')).toBeNull();
  });
});

const document_body = (): HTMLElement => document.body;

describe('dates', () => {
  it('az spells the month out (no ICU "M07" fallback); en/ru through Intl', async () => {
    const { longDate } = await import('../src/matches/format');
    expect(longDate('az', '2027-07-15T21:59:00.000Z')).toBe('15 iyul 2027');
    expect(longDate('en', '2027-07-15T21:59:00.000Z')).toBe('July 15, 2027');
    expect(longDate('az', '2027-07-15T21:59:00.000Z')).not.toMatch(/M\d{2}/);
  });
});
