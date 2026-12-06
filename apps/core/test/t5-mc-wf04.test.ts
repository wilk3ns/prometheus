import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { DocVlmResult, SandboxJobRequest, SandboxJobResponse } from '@prometheus/contracts';
import { SandboxBusyError, type VaultBlobs } from '@prometheus/infra-ports';
import type { DurableIo, NoticeRequest } from '../src/modules/apps/index.js';
import type {
  DocVlmPort,
  DocumentWork,
  FinishInput,
  MrzReferralPort,
  ValidationStore,
} from '../src/modules/vault/app/ports.js';
import { DocumentValidator } from '../src/modules/vault/app/validate-document.js';
import type { ApplicantFacts, VlmOutcome } from '../src/modules/vault/domain/document-judge.js';
import { mrzHmac } from '../src/modules/vault/domain/mrz.js';
import { GOOD, td3Lines } from './support/passport-fixtures.js';

/**
 * [T5-M-C][gate 6] WF-04 end to end over in-memory ports: the order of steps, what each path persists, what the vision model
 * is (not) given, the quarantine cleanup on EVERY exit, the fraud step and the notices. Real database, real sandbox and the
 * durable engine are exercised by the integration tests; this file proves the orchestration logic and every branch.
 */
const PREVIEW = Buffer.from('preview-jpeg-bytes');
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const INPUT_SHA = 'a'.repeat(64);

const inlineIo: DurableIo = { step: (_n, fn) => fn(), sleep: () => Promise.resolve() };

function sandboxOk(over: Partial<Extract<SandboxJobResponse, { outcome: 'OK' }>> = {}): SandboxJobResponse {
  return {
    job_id: '00000000-0000-4000-8000-000000000001',
    outcome: 'OK',
    input_sha256: INPUT_SHA,
    out_sha256: 'b'.repeat(64),
    out_size_bytes: 500,
    out_mime: 'application/pdf',
    preview_sha256: sha(PREVIEW),
    preview_framing: 'NOT_APPLICABLE',
    pades_present: false,
    pages: 2,
    preview_pages: 1,
    extracted_text: null,
    recycled: false,
    ...over,
  };
}

function build(
  options: {
    type?: string;
    sandbox?: () => SandboxJobResponse | Error;
    vlm?: VlmOutcome;
    prior?: Awaited<ReturnType<ValidationStore['findPrior']>>;
    cdr?: 'RECORDED' | 'COLLISION';
    meter?: Awaited<ReturnType<ValidationStore['meter']>>;
    applicant?: ApplicantFacts;
    constraints?: DocumentWork['constraints'];
  } = {},
) {
  const calls: string[] = [];
  const finished: FinishInput[] = [];
  const notices: NoticeRequest[] = [];
  const vlmArgs: Parameters<DocVlmPort['read']>[0][] = [];
  const reconciled: Array<Parameters<MrzReferralPort['reconcile']>[0]> = [];
  const events: Array<Record<string, unknown>> = [];
  const deleted: string[] = [];
  const jobs: SandboxJobRequest[] = [];
  const work: DocumentWork = {
    documentId: '11111111-1111-4111-8111-111111111111',
    applicantId: '22222222-2222-4222-8222-222222222222',
    slotGroupId: '33333333-3333-4333-8333-333333333333',
    documentType: options.type ?? 'TRANSCRIPT',
    mime: 'application/pdf',
    sizeBytes: 600,
    declaredSha256: INPUT_SHA,
    quarantineKey: 'doc/11111111-1111-4111-8111-111111111111/q',
    constraints: options.constraints ?? {},
    seasonCode: '2027-FALL',
  };
  const store: ValidationStore = {
    begin: () => Promise.resolve(work),
    recordCdr: () => (calls.push('cdr'), Promise.resolve(options.cdr ?? 'RECORDED')),
    findPrior: () => (calls.push('dedupe'), Promise.resolve(options.prior)),
    applicantFacts: () =>
      Promise.resolve(options.applicant ?? { dob: '1999-05-04', fullNameLatin: 'Mammadov Elchin' }),
    meter: () => (calls.push('meter'), Promise.resolve(options.meter ?? 'OK')),
    finish: (i) => (calls.push('finish'), finished.push(i), Promise.resolve({ applied: true })),
    link: () => (
      calls.push('link'),
      Promise.resolve({ readyApplicationIds: ['44444444-4444-4444-8444-444444444444'] })
    ),
  };
  const validator = new DocumentValidator({
    store,
    sandbox: {
      runJob: (job) => {
        calls.push('sandbox');
        jobs.push(job);
        const r = options.sandbox?.() ?? sandboxOk();
        return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
      },
    },
    blobs: {
      presign: (r) => Promise.resolve(`https://store.test/${r.audience}/${r.op}/${r.bucket}/${r.key}`),
      head: () => Promise.resolve({ sizeBytes: 1 }),
    },
    erasers: {
      quarantine: {
        bucket: 'quarantine',
        deleteObject: (k) => (calls.push('cleanup'), deleted.push(k), Promise.resolve('DELETED')),
        listKeys: () => Promise.resolve([]),
      },
      cleanVault: {
        bucket: 'clean-vault',
        deleteObject: () => Promise.resolve('DELETED'),
        listKeys: () => Promise.resolve([]),
      },
    } satisfies VaultBlobs,
    vlm: {
      read: (a) => (
        calls.push('vlm'),
        vlmArgs.push(a),
        Promise.resolve(options.vlm ?? { kind: 'RESULT', result: transcriptResult() })
      ),
    },
    referrals: {
      reconcile: (i) => (
        calls.push('mrz-referral'),
        reconciled.push(i),
        Promise.resolve({ recorded: true, duplicate: false, available: 1, held: 0, clawedBack: 0 })
      ),
    },
    notices: { send: (n) => (notices.push(n), Promise.resolve()) },
    mrzPepper: 'p'.repeat(32),
    now: () => new Date('2026-12-06T00:00:00Z'),
    log: (e) => events.push(e),
    fetchBytes: () => Promise.resolve(PREVIEW),
  });
  return { validator, calls, finished, notices, vlmArgs, reconciled, events, deleted, jobs, work };
}

function transcriptResult(over: Partial<DocVlmResult> = {}): DocVlmResult {
  return {
    doc_class: 'TRANSCRIPT',
    confidence: 0.96,
    tamper_flags: [],
    mrz_lines: null,
    printed_name_latin: null,
    expiry_date: null,
    ...over,
  };
}

describe('[T5-M-C][gate 6] WF-04 DocumentValidate', () => {
  it('a clean transcript: sandbox -> cdr -> dedupe -> meter -> vision -> finish -> link, quarantine deleted, READY_TO_SUBMIT notified', async () => {
    const t = build();
    expect(await t.validator.run(inlineIo, t.work.documentId)).toBe('VALIDATED');
    expect(t.calls).toEqual(['sandbox', 'cdr', 'dedupe', 'meter', 'vlm', 'finish', 'link', 'cleanup']);
    expect(t.deleted).toEqual([t.work.quarantineKey]);
    expect(t.finished[0]?.facts).toMatchObject({
      cleanKey: `doc/${t.work.documentId}/c`,
      previewKey: `doc/${t.work.documentId}/p`,
      docClass: 'TRANSCRIPT',
    });
    expect(t.notices).toEqual([
      {
        kind: 'READY_TO_SUBMIT',
        dedupeKey: 'notice:ready:44444444-4444-4444-8444-444444444444',
        applicationId: '44444444-4444-4444-8444-444444444444',
      },
    ]);
  });

  it('the sandbox job is built with presigned URLs for the SANDBOX audience (GET quarantine, PUT clean-vault) and carries no applicant identity', async () => {
    const t = build();
    await t.validator.run(inlineIo, t.work.documentId);
    const job = t.jobs[0] as SandboxJobRequest;
    expect(job.input_url).toBe(`https://store.test/SANDBOX/GET/quarantine/${t.work.quarantineKey}`);
    expect(job.clean_put_url).toContain('/SANDBOX/PUT/clean-vault/');
    expect(job.preview_put_url).toContain('/SANDBOX/PUT/clean-vault/');
    expect(JSON.stringify(job)).not.toMatch(/Mammadov|1999-05-04|22222222-2222/);
    expect(job).toMatchObject({ declared_sha256: INPUT_SHA, declared_type: 'TRANSCRIPT', want_text: false });
  });

  it('BLIND: the vision call carries the declared class, the slot and ONE raster; no name, no date of birth, no applicant id', async () => {
    const t = build({ applicant: { dob: '1999-05-04', fullNameLatin: 'Mammadov Elchin' } });
    await t.validator.run(inlineIo, t.work.documentId);
    const args = t.vlmArgs[0];
    expect(args?.images).toHaveLength(1);
    expect(args?.images[0]?.sha256).toBe(sha(PREVIEW));
    expect(args?.idempotencyKey).toBe(`wf04:${t.work.documentId}:vlm`);
    const seen = JSON.stringify({ ...args, images: args?.images.map((i) => i.sha256) });
    expect(seen).not.toMatch(/Mammadov|Elchin|1999|0504|22222222/);
    expect(Object.keys(args ?? {}).sort()).toEqual(['declaredClass', 'idempotencyKey', 'images', 'slot']);
  });

  it('sandbox REJECTED (infected / polyglot / signed active content): persisted as REJECTED with that code, no vision, no metering; the quarantine blob still goes', async () => {
    const t = build({
      sandbox: () => ({
        job_id: '00000000-0000-4000-8000-000000000001',
        outcome: 'REJECTED',
        reject_code: 'SIGNED_PDF_ACTIVE_CONTENT',
        input_sha256: INPUT_SHA,
        recycled: false,
      }),
    });
    expect(await t.validator.run(inlineIo, t.work.documentId)).toBe('REJECTED');
    expect(t.calls).toEqual(['sandbox', 'finish', 'cleanup']);
    expect(t.finished[0]?.verdict).toEqual({ status: 'REJECTED', reasons: ['SIGNED_PDF_ACTIVE_CONTENT'] });
    expect(t.notices.map((n) => n.kind)).toEqual(['DOC_ISSUE']);
  });

  it('an input hash that differs from the declared one is REJECTED INPUT_SHA256_MISMATCH', async () => {
    const t = build({ sandbox: () => sandboxOk({ input_sha256: 'c'.repeat(64) }) });
    expect(await t.validator.run(inlineIo, t.work.documentId)).toBe('REJECTED');
    expect(t.finished[0]?.verdict.reasons).toEqual(['INPUT_SHA256_MISMATCH']);
  });

  it('a cdr_output / cdr_preview COLLISION parks the document NEEDS_HUMAN_GLANCE with a P1 SANDBOX_OUTPUT_COLLISION; nothing is paid', async () => {
    const t = build({ cdr: 'COLLISION' });
    expect(await t.validator.run(inlineIo, t.work.documentId)).toBe('NEEDS_HUMAN_GLANCE');
    expect(t.calls).not.toContain('vlm');
    expect(t.calls).not.toContain('meter');
    expect(t.finished[0]?.verdict.reasons).toEqual(['SANDBOX_OUTPUT_COLLISION']);
    expect(t.events).toContainEqual({
      event: 'SANDBOX_OUTPUT_COLLISION',
      severity: 'P1',
      documentId: t.work.documentId,
    });
  });

  it('$0 dedupe: the same bytes judged before reuse that verdict with NO metering and NO vision call', async () => {
    const t = build({ prior: { status: 'VALIDATED', reasons: [], expiresOn: '2030-01-01' } });
    expect(await t.validator.run(inlineIo, t.work.documentId)).toBe('VALIDATED');
    expect(t.calls).toEqual(['sandbox', 'cdr', 'dedupe', 'finish', 'link', 'cleanup']);
    expect(t.finished[0]).toMatchObject({
      verdict: { status: 'VALIDATED', expiresOn: '2030-01-01' },
      facts: { reused: true },
    });
    const rejected = build({
      prior: { status: 'REJECTED', reasons: ['WRONG_DOCUMENT_TYPE'], expiresOn: null },
    });
    expect(await rejected.validator.run(inlineIo, rejected.work.documentId)).toBe('REJECTED');
    expect(rejected.calls).not.toContain('vlm');
  });

  it.each([
    ['SLOT_CAP', 'VLM_SLOT_CAP_REACHED'],
    ['APPLICANT_CAP', 'VLM_APPLICANT_CAP_REACHED'],
  ] as const)('metering %s: NEEDS_HUMAN_GLANCE %s, the model is never called', async (meter, code) => {
    const t = build({ meter });
    expect(await t.validator.run(inlineIo, t.work.documentId)).toBe('NEEDS_HUMAN_GLANCE');
    expect(t.calls).not.toContain('vlm');
    expect(t.finished[0]?.verdict.reasons).toEqual([code]);
  });

  it('a model that cannot answer parks the document, it does not reject it', async () => {
    const t = build({ vlm: { kind: 'UNAVAILABLE', reason: 'VLM_UNAVAILABLE' } });
    expect(await t.validator.run(inlineIo, t.work.documentId)).toBe('NEEDS_HUMAN_GLANCE');
    expect(t.finished[0]?.verdict.reasons).toEqual(['VLM_UNAVAILABLE']);
  });

  it('an essay type is read as TEXT (want_text), skips the vision model and metering, and validates', async () => {
    const t = build({
      type: 'MOTIVATION_LETTER',
      sandbox: () =>
        sandboxOk({ preview_sha256: null, extracted_text: 'Dear committee, I would like to apply.' }),
    });
    expect(await t.validator.run(inlineIo, t.work.documentId)).toBe('VALIDATED');
    expect(t.jobs[0]?.want_text).toBe(true);
    expect(t.jobs[0]?.preview_put_url).toBeUndefined();
    expect(t.calls).not.toContain('vlm');
    expect(t.calls).not.toContain('meter');
    expect(t.finished[0]?.facts.extractedText).toBe('Dear committee, I would like to apply.');
  });

  it('PASSPORT_BIO: an ID-1 page is REJECTED domestic ID before any model; a TD3 band goes through the vision model, then the fraud HMAC', async () => {
    const id1 = build({
      type: 'PASSPORT_BIO',
      sandbox: () => sandboxOk({ preview_framing: 'ID1', preview_sha256: null }),
    });
    expect(await id1.validator.run(inlineIo, id1.work.documentId)).toBe('REJECTED');
    expect(id1.finished[0]?.verdict.reasons).toEqual(['UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID']);
    expect(id1.calls).not.toContain('vlm');
    expect(id1.calls).not.toContain('mrz-referral');

    const ok = build({
      type: 'PASSPORT_BIO',
      sandbox: () => sandboxOk({ preview_framing: 'TD3_MRZ_BAND', pages: 1 }),
      vlm: {
        kind: 'RESULT',
        result: transcriptResult({ doc_class: 'PASSPORT_BIO', mrz_lines: td3Lines(GOOD) }),
      },
    });
    expect(await ok.validator.run(inlineIo, ok.work.documentId)).toBe('VALIDATED');
    expect(ok.calls).toEqual([
      'sandbox',
      'cdr',
      'dedupe',
      'meter',
      'vlm',
      'finish',
      'link',
      'mrz-referral',
      'cleanup',
    ]);
    expect(ok.reconciled).toEqual([
      {
        applicantId: ok.work.applicantId,
        icaoMrzHmac: mrzHmac('p'.repeat(32), 'AZE', 'C12345678', '1999-05-04'),
        pepperVersion: 1,
      },
    ]);
  });

  it('a transient sandbox failure (busy) propagates so the durable step retries; the quarantine blob is NOT deleted (the retry needs it)... but the workflow-level cleanup runs on a final exit', async () => {
    const t = build({ sandbox: () => new SandboxBusyError(1) });
    await expect(t.validator.run(inlineIo, t.work.documentId)).rejects.toBeInstanceOf(SandboxBusyError);
    // the cleanup step runs in `finally`: in the real engine the failing step is retried BEFORE the body gets here, so this
    // only happens once the retry budget is spent, when keeping the untrusted upload around no longer helps anyone
    expect(t.calls).toEqual(['sandbox', 'cleanup']);
  });

  it('missing / finished documents are not re-run', async () => {
    const t = build();
    const done = new DocumentValidator({
      ...(t.validator as unknown as { d: ConstructorParameters<typeof DocumentValidator>[0] }).d,
      store: {
        ...(t.validator as unknown as { d: { store: ValidationStore } }).d.store,
        begin: () => Promise.resolve('DONE' as const),
      },
    });
    expect(await done.run(inlineIo, 'x')).toBe('ALREADY_DONE');
    const gone = new DocumentValidator({
      ...(t.validator as unknown as { d: ConstructorParameters<typeof DocumentValidator>[0] }).d,
      store: {
        ...(t.validator as unknown as { d: { store: ValidationStore } }).d.store,
        begin: () => Promise.resolve('MISSING' as const),
      },
    });
    expect(await gone.run(inlineIo, 'x')).toBe('NOT_FOUND');
  });
});
