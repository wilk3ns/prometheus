import { uuidOf } from './support/ids.js';
import { describe, expect, it } from 'vitest';
import { SandboxBusyError, SandboxJobFailedError } from '@prometheus/infra-ports';
import { SandboxJobRequest } from '@prometheus/contracts';
import {
  WorkflowInterrupted,
  type SandboxJobPort,
  type ValidationStore,
} from '../src/modules/vault/app/ports.js';
import type { DurableIo } from '../src/modules/apps/index.js';
import { DocumentValidator, MAX_SANDBOX_JOB_FAILURES } from '../src/modules/vault/app/validate-document.js';
import { ExpiryNotParked, toSettle } from '../src/modules/vault/app/durable-verdict.js';
import { mrzHmac } from '../src/modules/vault/domain/mrz.js';
import { GOOD, td3Lines } from './support/passport-fixtures.js';
import {
  APPLICANT_ID,
  CANARY,
  DOB,
  INPUT_SHA,
  NAME,
  PREVIEW,
  build,
  reasonsOf,
  recordingIo,
  sandboxOk,
  sha,
  transcriptResult,
} from './support/wf04-fakes.js';

/**
 * [T5-M-C][gate 6] WF-04 end to end over in-memory ports (`support/wf04-fakes.ts`): the order of steps, what each path persists, what
 * the vision model is (not) given, the quarantine cleanup AFTER the verdict, the terminal path, the fraud step, the notices, and
 * (TC-14 HIGH-1) what every durable step OUTPUT may hold. Real database, real sandbox and the durable engine are exercised by the
 * integration tests; this file proves the orchestration logic and every branch.
 */
describe('[T5-M-C][gate 6] WF-04 DocumentValidate', () => {
  it('a clean transcript: sandbox -> cdr -> dedupe -> meter -> vision -> finish -> link, quarantine deleted AFTER finish, READY_TO_SUBMIT notified', async () => {
    const t = build();
    expect(await t.run()).toBe('VALIDATED');
    expect(t.calls).toEqual([
      'sandbox',
      'cdr',
      'dedupe',
      'meter',
      'vlm',
      'finish',
      'cleanup',
      'link',
      'effects-done',
    ]);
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
    await t.run();
    const job = t.jobs[0] as SandboxJobRequest;
    expect(job.input_url).toBe(`https://store.test/SANDBOX/GET/quarantine/${t.work.quarantineKey}`);
    expect(job.clean_put_url).toContain('/SANDBOX/PUT/clean-vault/');
    expect(job.preview_put_url).toContain('/SANDBOX/PUT/clean-vault/');
    // ADR-S-T8-17: exactly what the store said, beside the URL it said it about; the clean link signs no type
    expect(job.clean_put_headers).toEqual({ 'x-ms-blob-type': 'BlockBlob' });
    expect(job.preview_put_headers).toEqual({
      'content-type': 'image/jpeg',
      'x-ms-blob-type': 'BlockBlob',
    });
    expect(SandboxJobRequest.safeParse(job).success).toBe(true);
    expect(JSON.stringify(job)).not.toMatch(/Mammadov|1999-05-04|22222222-2222/);
    expect(job).toMatchObject({
      declared_sha256: INPUT_SHA,
      declared_type: 'TRANSCRIPT_OF_RECORDS',
      want_text: false,
    });
  });

  it('BLIND: the vision call carries the declared class, the slot and ONE raster; no name, no date of birth, no applicant id', async () => {
    const t = build();
    await t.run();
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
    expect(await t.run()).toBe('REJECTED');
    expect(t.calls).toEqual(['sandbox', 'finish', 'cleanup']);
    expect(t.finished[0]?.verdict).toEqual({ status: 'REJECTED', reasons: ['SIGNED_PDF_ACTIVE_CONTENT'] });
    expect(t.notices.map((n) => n.kind)).toEqual(['DOC_ISSUE']);
  });

  it('[MEDIUM-6] an input hash that differs from the declared one is REJECTED INPUT_SHA256_MISMATCH and names the sandbox objects so the row erases them', async () => {
    const t = build({ sandbox: () => sandboxOk({ input_sha256: 'c'.repeat(64) }) });
    expect(await t.run()).toBe('REJECTED');
    expect(reasonsOf(t.finished[0])).toEqual(['INPUT_SHA256_MISMATCH']);
    expect(t.finished[0]?.facts).toMatchObject({
      cleanKey: `doc/${t.work.documentId}/c`,
      previewKey: `doc/${t.work.documentId}/p`,
    });
  });

  it('a cdr_output / cdr_preview COLLISION parks the document NEEDS_HUMAN_GLANCE with a P1 SANDBOX_OUTPUT_COLLISION; nothing is paid', async () => {
    const t = build({ cdr: 'COLLISION' });
    expect(await t.run()).toBe('NEEDS_HUMAN_GLANCE');
    expect(t.calls).not.toContain('vlm');
    expect(t.calls).not.toContain('meter');
    expect(reasonsOf(t.finished[0])).toEqual(['SANDBOX_OUTPUT_COLLISION']);
    expect(t.events).toContainEqual({
      event: 'SANDBOX_OUTPUT_COLLISION',
      severity: 'P1',
      documentId: t.work.documentId,
    });
  });

  it('[TC-16 HIGH-1] a prior verdict that is NOT a statement about the bytes is not reused: the document is metered and read again', async () => {
    for (const reason of ['VLM_UNAVAILABLE', 'INPUT_SHA256_MISMATCH'] as const) {
      const t = build({
        prior: {
          status: 'NEEDS_HUMAN_GLANCE',
          reasons: [reason],
          expiresOn: null,
          instructionLanguage: null,
          docClass: null,
        },
      });
      expect(await t.run()).toBe('VALIDATED');
      expect(t.calls).toContain('meter');
      expect(t.calls).toContain('vlm');
    }
  });

  it('[TC-16 MEDIUM-1] the verdict is persisted before its effects; an effects failure is logged P1 and ends the run in ERROR with the verdict intact', async () => {
    const t = build();
    t.failLink();
    await expect(t.run()).rejects.toThrow();
    expect(t.finished).toHaveLength(1);
    expect(
      t.events.some((e) => e['event'] === 'DOCUMENT_POST_VERDICT_FAILED' && e['severity'] === 'P1'),
    ).toBe(true);
    expect(t.calls).not.toContain('effects-done');
  });

  it('[TC-16 MEDIUM-1] a re-drive of a VALIDATED document with pending effects runs the effects only', async () => {
    const t = build({ done: 'DONE', effectsPending: true });
    expect(await t.run()).toBe('VALIDATED');
    expect(t.calls).toEqual(['link', 'effects-done']);
    const again = build({ done: 'DONE', effectsPending: false });
    expect(await again.run()).toBe('ALREADY_DONE');
    expect(again.calls).toEqual([]);
  });

  it('[TC-17 reviewer L-3] the effects re-drive tells every READY application of the slot group (dedupe-keyed), also one a lost run already moved; control: none standing -> only the one this link moved', async () => {
    const MOVED = '44444444-4444-4444-8444-444444444444';
    const STANDING = '55555555-5555-4555-8555-555555555555';
    const t = build({ done: 'DONE', effectsPending: true, standingReady: [STANDING, MOVED] });
    expect(await t.run()).toBe('VALIDATED');
    expect(t.notices.map((n) => [n.kind, n.dedupeKey]).sort()).toEqual([
      ['READY_TO_SUBMIT', `notice:ready:${MOVED}`],
      ['READY_TO_SUBMIT', `notice:ready:${STANDING}`],
    ]); // MOVED is listed by `link` and by the standing read: told once
    const control = build({ done: 'DONE', effectsPending: true });
    expect(await control.run()).toBe('VALIDATED');
    expect(control.notices.map((n) => n.dedupeKey)).toEqual([`notice:ready:${MOVED}`]);
    const finished = build({ done: 'DONE', effectsPending: false, standingReady: [STANDING] });
    expect(await finished.run()).toBe('ALREADY_DONE'); // effects done: nothing is re-sent from a settled document
    expect(finished.notices).toEqual([]);
  });

  it('$0 dedupe: the same bytes judged before reuse that verdict with NO metering and NO vision call', async () => {
    const t = build({
      prior: {
        status: 'VALIDATED',
        reasons: [],
        expiresOn: '2030-01-01',
        instructionLanguage: null,
        docClass: null,
      },
    });
    expect(await t.run()).toBe('VALIDATED');
    expect(t.calls).toEqual(['sandbox', 'cdr', 'dedupe', 'finish', 'cleanup', 'link', 'effects-done']);
    expect(t.finished[0]).toMatchObject({
      verdict: { status: 'VALIDATED', expiry: 'PARKED' },
      facts: { reused: true },
    });
    const rejected = build({
      prior: {
        status: 'REJECTED',
        reasons: ['WRONG_DOCUMENT_TYPE'],
        expiresOn: null,
        instructionLanguage: null,
        docClass: null,
      },
    });
    expect(await rejected.run()).toBe('REJECTED');
    expect(rejected.calls).not.toContain('vlm');
  });

  it.each([
    ['SLOT_CAP', 'VLM_SLOT_CAP_REACHED'],
    ['APPLICANT_CAP', 'VLM_APPLICANT_CAP_REACHED'],
  ] as const)('metering %s: NEEDS_HUMAN_GLANCE %s, the model is never called', async (meter, code) => {
    const t = build({ meter });
    expect(await t.run()).toBe('NEEDS_HUMAN_GLANCE');
    expect(t.calls).not.toContain('vlm');
    expect(reasonsOf(t.finished[0])).toEqual([code]);
  });

  it('a model that cannot answer parks the document, it does not reject it', async () => {
    const t = build({ vlm: { kind: 'UNAVAILABLE', reason: 'VLM_UNAVAILABLE' } });
    expect(await t.run()).toBe('NEEDS_HUMAN_GLANCE');
    expect(reasonsOf(t.finished[0])).toEqual(['VLM_UNAVAILABLE']);
  });

  it('an essay type is read as TEXT (want_text), skips the vision model and metering, validates, and its text is persisted by the sandbox step (never returned)', async () => {
    const t = build({
      type: 'MOTIVATION_LETTER',
      sandbox: () => sandboxOk({ preview_sha256: null, extracted_text: `Dear committee, ${CANARY}.` }),
    });
    expect(await t.run()).toBe('VALIDATED');
    expect(t.jobs[0]?.want_text).toBe(true);
    expect(t.jobs[0]?.preview_put_url).toBeUndefined();
    expect(t.calls).not.toContain('vlm');
    expect(t.calls).not.toContain('meter');
    expect(t.texts).toEqual([`Dear committee, ${CANARY}.`]);
    expect(JSON.stringify(t.finished[0])).not.toContain(CANARY);
  });

  it('PASSPORT_BIO: an ID-1 page is REJECTED domestic ID before any model; a TD3 band goes through the vision model, then the fraud HMAC', async () => {
    const id1 = build({
      type: 'PASSPORT_BIO',
      sandbox: () => sandboxOk({ preview_framing: 'ID1', preview_sha256: null }),
    });
    expect(await id1.run()).toBe('REJECTED');
    expect(reasonsOf(id1.finished[0])).toEqual(['UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID']);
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
    expect(await ok.run()).toBe('VALIDATED');
    expect(ok.calls).toEqual([
      'sandbox',
      'cdr',
      'dedupe',
      'meter',
      'vlm',
      'finish',
      'cleanup',
      'mrz-referral',
      'link',
      'effects-done',
    ]);
    expect(ok.reconciled).toEqual([
      {
        applicantId: APPLICANT_ID,
        icaoMrzHmac: mrzHmac('p'.repeat(32), 'AZE', 'C12345678', DOB),
        pepperVersion: 1,
      },
    ]);
  });
});

describe('[T6-G3][TC-18 3.1 / 3.3] requirement handling in WF-04', () => {
  const noPreview = () => sandboxOk({ preview_sha256: null, preview_framing: 'NOT_APPLICABLE' });

  it('an UNCLASSIFIED code: ONE P1 incident (dedupe REQ_UNCLASSIFIED:<code>), no preview asked, no metering, no model; NEEDS_HUMAN_GLANCE PREVIEW_WITHHELD_SENSITIVE; the incident step output is empty', async () => {
    const t = build({ type: 'ZZ_UNREGISTERED_SAMPLE', sandbox: noPreview });
    expect(await t.run()).toBe('NEEDS_HUMAN_GLANCE');
    expect(t.incidents).toEqual([
      {
        priority: 'P1',
        category: 'REQUIREMENT_CODE_UNCLASSIFIED',
        dedupeKey: 'REQ_UNCLASSIFIED:ZZ_UNREGISTERED_SAMPLE',
        summary: { requirementCode: 'ZZ_UNREGISTERED_SAMPLE', registryVersion: 1 },
      },
    ]);
    expect(reasonsOf(t.finished[0])).toEqual(['PREVIEW_WITHHELD_SENSITIVE']);
    expect(t.jobs[0]?.preview_put_url).toBeUndefined();
    expect(t.jobs[0]?.declared_type).toBe('ZZ_UNREGISTERED_SAMPLE');
    expect(t.calls).not.toContain('vlm');
    expect(t.calls).not.toContain('meter');
    expect(t.rec.outputs.find((o) => o.name === 'incident-unclassified')?.json).toBe('null');
  });

  it('CONTROL: registered codes raise no incident (general, text, photo, consent, health); consents and health are withheld from the model without one', async () => {
    for (const type of [
      'TRANSCRIPT_OF_RECORDS',
      'MOTIVATION_LETTER',
      'PASSPORT_PHOTO',
      'MINOR_PARENTAL_CONSENT_WUT',
      'OCCUPATIONAL_MEDICAL_EXAM',
    ]) {
      const t = build({ type, sandbox: type === 'TRANSCRIPT_OF_RECORDS' ? sandboxOk : noPreview });
      await t.run();
      expect(t.incidents, type).toEqual([]);
      if (type === 'MINOR_PARENTAL_CONSENT_WUT' || type === 'OCCUPATIONAL_MEDICAL_EXAM') {
        expect(reasonsOf(t.finished[0]), type).toEqual(['PREVIEW_WITHHELD_SENSITIVE']);
        expect(t.calls, type).not.toContain('vlm');
        expect(t.jobs[0]?.preview_put_url, type).toBeUndefined();
      }
    }
  });

  it.each(['ID1_GEOMETRY', 'MRZ_TEXT_LAYER'] as const)(
    '[TC-18 2] a general page the sandbox withheld the preview of (%s): NEEDS_HUMAN_GLANCE PREVIEW_WITHHELD_SENSITIVE before the dedupe, no metering, no model',
    async (screen) => {
      const t = build({ sandbox: () => sandboxOk({ preview_sha256: null, preview_screen: screen }) });
      expect(await t.run()).toBe('NEEDS_HUMAN_GLANCE');
      expect(reasonsOf(t.finished[0])).toEqual(['PREVIEW_WITHHELD_SENSITIVE']);
      expect(t.calls).not.toContain('vlm');
      expect(t.calls).not.toContain('meter');
      expect(t.calls).not.toContain('dedupe');
    },
  );

  it('[KNOWN_RESIDUAL H-1, TC-22 TQ1] a raster passport on an A4 page in a diploma slot (screen CLEAR, 1 preview) costs exactly ONE metered vision call and ends REJECTED WRONG_DOCUMENT_TYPE', async () => {
    const t = build({
      type: 'HIGH_SCHOOL_CERT_FINAL',
      sandbox: () => sandboxOk({ preview_screen: 'CLEAR', preview_pages: 1 }),
      vlm: { kind: 'RESULT', result: transcriptResult({ doc_class: 'PASSPORT_BIO', confidence: 0.95 }) },
    });
    expect(await t.run()).toBe('REJECTED');
    expect(t.calls.filter((c) => c === 'meter')).toHaveLength(1);
    expect(t.calls.filter((c) => c === 'vlm')).toHaveLength(1);
    expect(reasonsOf(t.finished[0])).toEqual(['WRONG_DOCUMENT_TYPE']);
    // control: the same slot with a class it accepts is validated by that same single call (the rejection is the judge, not the harness)
    const ok = build({
      type: 'HIGH_SCHOOL_CERT_FINAL',
      vlm: { kind: 'RESULT', result: transcriptResult({ doc_class: 'DIPLOMA' }) },
    });
    expect(await ok.run()).toBe('VALIDATED');
  });

  it('[H-3] a confident wrong class in a general slot ends REJECTED CLASS_MISMATCH and the applicant is told; the prior CLASS_MISMATCH is not reused for the next upload', async () => {
    const t = build({
      vlm: { kind: 'RESULT', result: transcriptResult({ doc_class: 'PHOTO', confidence: 0.95 }) },
    });
    expect(await t.run()).toBe('REJECTED');
    expect(reasonsOf(t.finished[0])).toEqual(['CLASS_MISMATCH']);
    expect(t.notices.map((n) => n.kind)).toEqual(['DOC_ISSUE']);
    const again = build({
      prior: {
        status: 'REJECTED',
        reasons: ['CLASS_MISMATCH'],
        expiresOn: null,
        instructionLanguage: null,
        docClass: null,
      },
      vlm: { kind: 'RESULT', result: transcriptResult() },
    });
    expect(await again.run()).toBe('VALIDATED');
    expect(again.calls).toContain('vlm'); // decided again, not reused
  });
});

describe('[T5-M-C][TC-14 HIGH-1] durable step outputs carry no personal data', () => {
  const personal = [CANARY, DOB, NAME, 'Elchin', 'C12345678', APPLICANT_ID, 'P<AZE'];
  const EXPIRY_CANARIES = ['2031-04-17', '310417', String(Date.parse('2031-04-17T00:00:00Z'))];

  it('passport and essay runs: no step output holds the canary text, the zone, the name, the date of birth or the applicant id', async () => {
    const passport = build({
      type: 'PASSPORT_BIO',
      sandbox: () => sandboxOk({ preview_framing: 'TD3_MRZ_BAND', pages: 1 }),
      vlm: {
        kind: 'RESULT',
        result: transcriptResult({
          doc_class: 'PASSPORT_BIO',
          mrz_lines: td3Lines(GOOD),
          printed_name_latin: NAME,
          expiry_date: '2031-01-01',
        }),
      },
    });
    expect(await passport.run()).toBe('VALIDATED');
    const essay = build({
      type: 'MOTIVATION_LETTER',
      sandbox: () => sandboxOk({ preview_sha256: null, extracted_text: `Dear committee, ${CANARY}` }),
    });
    expect(await essay.run()).toBe('VALIDATED');
    for (const t of [passport, essay]) {
      const all = t.rec.outputs.map((o) => o.json).join('\n');
      for (const needle of personal) expect(all, needle).not.toContain(needle);
    }
    // the steps that used to leak are the ones named in the finding
    expect(passport.rec.steps).toContain('vlm-judge');
    expect(passport.rec.steps).not.toContain('applicant');
    expect(passport.rec.steps).not.toContain('vlm');
    expect(passport.parked).toHaveLength(1);
  });

  it('[TC-22 TQ4] the passport validity date (identity-document data the model read) never enters a durable step output: it is parked in the application database', async () => {
    const canary = { ...GOOD, expiry: '310417' } as const;
    const t = build({
      type: 'PASSPORT_BIO',
      sandbox: () => sandboxOk({ preview_framing: 'TD3_MRZ_BAND', pages: 1 }),
      vlm: {
        kind: 'RESULT',
        result: transcriptResult({ doc_class: 'PASSPORT_BIO', mrz_lines: td3Lines(canary) }),
      },
    });
    expect(await t.run()).toBe('VALIDATED');
    const all = t.rec.outputs.map((o) => o.json).join('\n');
    for (const needle of EXPIRY_CANARIES) expect(all, needle).not.toContain(needle);
    expect(t.parkedExpiry).toEqual([{ documentId: t.work.documentId, expiresOn: '2031-04-17' }]);
    expect(t.finished[0]?.verdict).toEqual({ status: 'VALIDATED', expiry: 'PARKED' });
  });

  it('[TC-22 TQ4] a non-model VALIDATED verdict that carries a date is refused (ExpiryNotParked, constant message); one without a date settles with expiry NONE', () => {
    expect(toSettle({ status: 'VALIDATED', reasons: [], expiresOn: null })).toEqual({
      status: 'VALIDATED',
      expiry: 'NONE',
    });
    expect(() => toSettle({ status: 'VALIDATED', reasons: [], expiresOn: '2031-04-17' })).toThrow(
      ExpiryNotParked,
    );
    try {
      toSettle({ status: 'VALIDATED', reasons: [], expiresOn: '2031-04-17' });
    } catch (e) {
      expect((e as Error).message).not.toContain('2031');
    }
    expect(toSettle({ status: 'REJECTED', reasons: ['WRONG_DOCUMENT_TYPE'] })).toEqual({
      status: 'REJECTED',
      reasons: ['WRONG_DOCUMENT_TYPE'],
    });
  });

  it('[TC-22 TQ4] a $0 dedupe reuse parks the prior expiry the same way; a refused or glance verdict parks null', async () => {
    const reused = build({
      prior: {
        status: 'VALIDATED',
        reasons: [],
        expiresOn: '2031-04-17',
        instructionLanguage: null,
        docClass: null,
      },
    });
    expect(await reused.run()).toBe('VALIDATED');
    expect(reused.parkedExpiry).toEqual([{ documentId: reused.work.documentId, expiresOn: '2031-04-17' }]);
    expect(reused.rec.outputs.map((o) => o.json).join('\n')).not.toContain('2031');
    const glance = build({ vlm: { kind: 'UNAVAILABLE', reason: 'VLM_UNAVAILABLE' } });
    expect(await glance.run()).toBe('NEEDS_HUMAN_GLANCE');
    expect(glance.parkedExpiry).toEqual([{ documentId: glance.work.documentId, expiresOn: null }]);
  });

  it('[T6-M-A4][HUMAN-4][reviewer M-1] a $0 dedupe reuse carries the prior diploma language of instruction (so a re-uploaded identical diploma can still waive); a refused reuse parks none', async () => {
    const reused = build({
      prior: {
        status: 'VALIDATED',
        reasons: [],
        expiresOn: null,
        instructionLanguage: 'en',
        docClass: 'DIPLOMA',
      },
    });
    expect(await reused.run()).toBe('VALIDATED');
    expect(reused.parkedLanguage).toEqual([{ documentId: reused.work.documentId, language: 'en' }]);
    expect(reused.finished[0]?.facts).toMatchObject({ reused: true, docClass: 'DIPLOMA' }); // arch M-5: the waiver reads the class
    // CONTROL: a refused prior verdict is reused as refused and parks no language (the park nulls it for any non-VALIDATED verdict)
    const refused = build({
      prior: {
        status: 'REJECTED',
        reasons: ['WRONG_DOCUMENT_TYPE'],
        expiresOn: null,
        instructionLanguage: 'en',
        docClass: 'DIPLOMA',
      },
    });
    expect(await refused.run()).toBe('REJECTED');
    expect(refused.parkedLanguage).toEqual([{ documentId: refused.work.documentId, language: null }]);
  });

  it('CONTROL: the previous shape (a step returning the raw read) WOULD be caught by this sweep', async () => {
    const leaky = recordingIo();
    // @ts-expect-error not Durable: the compile-time gate (TC-18a) rejects the raw read before this runtime sweep ever has to
    await leaky.io.step('vlm', () =>
      Promise.resolve({ mrz_lines: td3Lines(GOOD), printed_name_latin: NAME }),
    );
    // @ts-expect-error not Durable (see above)
    await leaky.io.step('applicant', () => Promise.resolve({ dob: DOB, fullNameLatin: NAME }));
    // @ts-expect-error not Durable (see above)
    await leaky.io.step('sandbox', () => Promise.resolve({ extracted_text: CANARY }));
    const all = leaky.outputs.map((o) => o.json).join('\n');
    const hits = personal.filter((needle) => all.includes(needle));
    expect(hits).toEqual(expect.arrayContaining([CANARY, DOB, NAME]));
  });
});

describe('[T5-M-C][TC-14 HIGH-3] terminal path, sandbox failures, erasure race', () => {
  it('a pipeline failure ends in REJECTED PROCESSING_FAILED + P1 + DOC_ISSUE, with the clean/preview keys named; the quarantine object is deleted only AFTER the verdict', async () => {
    const t = build({ sandbox: () => new SandboxBusyError(1) });
    expect(await t.run()).toBe('REJECTED');
    expect(t.finished[0]?.verdict).toEqual({ status: 'REJECTED', reasons: ['PROCESSING_FAILED'] });
    expect(t.finished[0]?.facts).toMatchObject({
      cleanKey: `doc/${t.work.documentId}/c`,
      previewKey: `doc/${t.work.documentId}/p`,
    });
    expect(t.events).toContainEqual(
      expect.objectContaining({
        event: 'DOCUMENT_VALIDATION_FAILED',
        severity: 'P1',
        documentId: t.work.documentId,
      }),
    );
    expect(t.notices.map((n) => n.kind)).toEqual(['DOC_ISSUE']);
    // ordering: nothing was deleted before the verdict was persisted
    expect(t.calls.indexOf('finish')).toBeGreaterThanOrEqual(0);
    expect(t.calls.indexOf('cleanup')).toBeGreaterThan(t.calls.indexOf('finish'));
  });

  it('CONTROL: if even the terminal verdict cannot be persisted, the quarantine object is NOT deleted (the sweep re-drives it)', async () => {
    const t = build({ sandbox: () => new SandboxBusyError(1) });
    const broken = new DocumentValidator({
      ...(t.validator as unknown as { d: ConstructorParameters<typeof DocumentValidator>[0] }).d,
      store: {
        ...(t.validator as unknown as { d: { store: ValidationStore } }).d.store,
        finish: () => Promise.reject(new Error('database down')),
      },
    });
    const rec = recordingIo();
    await expect(
      broken.run(rec.io, t.work.documentId, {
        run: (id, handling) => broken.sandboxJob(rec.io, id, handling),
      }),
    ).rejects.toThrow('database down');
    expect(t.deleted).toEqual([]);
  });

  it('a document that fails the sandbox twice is a hard reject: the first failure retries, the second returns FAILED -> PROCESSING_FAILED', async () => {
    const first = build({ sandbox: () => new SandboxJobFailedError('died') });
    // the first failure propagates to the durable step (it retries); the validator itself then ends terminal, having counted it
    expect(await first.run()).toBe('REJECTED');
    expect(first.failures()).toBe(1);
    expect(reasonsOf(first.finished[0])).toEqual(['PROCESSING_FAILED']);
    const second = build({
      sandbox: () => new SandboxJobFailedError('died again'),
      failuresSoFar: MAX_SANDBOX_JOB_FAILURES - 1,
    });
    expect(await second.run()).toBe('REJECTED');
    expect(second.failures()).toBe(MAX_SANDBOX_JOB_FAILURES);
    expect(reasonsOf(second.finished[0])).toEqual(['PROCESSING_FAILED']);
    // the second failure is returned as a RESULT (no throw): the sandbox step output is a plain FAILED marker
    const out = second.rec.outputs.find((o) => o.name === 'sandbox-job');
    expect(out?.json).toBe(JSON.stringify({ kind: 'FAILED' }));
  });

  it('the sandbox reaching its job deadline (PROCESSING_LIMIT) is counted and refused, not retried', async () => {
    const t = build({
      sandbox: () => ({
        job_id: '00000000-0000-4000-8000-000000000001',
        outcome: 'REJECTED',
        reject_code: 'PROCESSING_LIMIT',
        input_sha256: null,
        recycled: true,
      }),
    });
    expect(await t.run()).toBe('REJECTED');
    expect(reasonsOf(t.finished[0])).toEqual(['PROCESSING_FAILED']);
    expect(t.failures()).toBe(1);
  });

  it('[MEDIUM-6] erasure race: the document row vanished mid-run (finish: missing) -> the sandbox objects clean/preview are deleted, and nobody is notified', async () => {
    const t = build({ finish: { applied: false, missing: true } });
    expect(await t.run()).toBe('VALIDATED');
    expect(t.deletedClean.sort()).toEqual([`doc/${t.work.documentId}/c`, `doc/${t.work.documentId}/p`]);
    expect(t.notices).toEqual([]);
    expect(t.calls).not.toContain('link');
  });

  it('[late CDR] recordCdr answers GONE (the row is no longer VALIDATING): no vision call, no metering, the verdict settle loses and the cleanup deletes the sandbox objects', async () => {
    const t = build({ cdr: 'GONE', finish: { applied: false, missing: true } });
    expect(await t.run()).toBe('REJECTED');
    expect(t.calls).toContain('cdr');
    expect(t.calls).not.toContain('vlm');
    expect(t.calls).not.toContain('meter');
    expect(t.calls).not.toContain('link');
    expect(t.deletedClean.sort()).toEqual([`doc/${t.work.documentId}/c`, `doc/${t.work.documentId}/p`]);
    expect(t.notices).toEqual([]);
  });

  it('CONTROL: an ordinary finished run deletes no clean-vault object and a row decided by another run (applied false, not missing) keeps them', async () => {
    const t = build();
    await t.run();
    expect(t.deletedClean).toEqual([]);
    const other = build({ finish: { applied: false, missing: false } });
    await other.run();
    expect(other.deletedClean).toEqual([]);
    expect(other.notices).toEqual([]);
  });
});

describe('[T5-M-C][TC-14 HIGH-3] an interruption of the engine is not a verdict', () => {
  it('a WorkflowInterrupted (shutdown, cancel, a checkpoint that could not be written) propagates: no verdict, no cleanup, no notice; a plain failure of a step IS terminal (control)', async () => {
    const t = build();
    const interrupting: DurableIo = {
      step: async (name, fn, ..._durable) => {
        if (name === 'vlm-judge') throw new WorkflowInterrupted();
        return fn();
      },
      sleep: () => Promise.resolve(),
    };
    await expect(
      t.validator.run(interrupting, t.work.documentId, {
        run: (id, handling) => t.validator.sandboxJob(interrupting, id, handling),
      }),
    ).rejects.toBeInstanceOf(WorkflowInterrupted);
    expect(t.finished).toEqual([]);
    expect(t.deleted).toEqual([]);
    expect(t.notices).toEqual([]);
    const failing = build();
    const plain: DurableIo = {
      step: async (name, fn, ..._durable) => {
        if (name === 'vlm-judge') throw new Error('the model step exhausted its retries');
        return fn();
      },
      sleep: () => Promise.resolve(),
    };
    expect(
      await failing.validator.run(plain, failing.work.documentId, {
        run: (id, handling) => failing.validator.sandboxJob(plain, id, handling),
      }),
    ).toBe('REJECTED');
    expect(reasonsOf(failing.finished[0])).toEqual(['PROCESSING_FAILED']);
  });
});

describe('[T5-M-C] claim', () => {
  it('missing / finished documents are not re-run', async () => {
    const t = build();
    const deps = (t.validator as unknown as { d: ConstructorParameters<typeof DocumentValidator>[0] }).d;
    const never: SandboxJobPort = { run: () => Promise.reject(new Error('not reached')) };
    const done = new DocumentValidator({
      ...deps,
      store: { ...deps.store, begin: () => Promise.resolve('DONE' as const) },
    });
    expect(await done.run(recordingIo().io, uuidOf('x'), never)).toBe('ALREADY_DONE');
    const gone = new DocumentValidator({
      ...deps,
      store: { ...deps.store, begin: () => Promise.resolve('MISSING' as const) },
    });
    expect(await gone.run(recordingIo().io, uuidOf('x'), never)).toBe('NOT_FOUND');
  });
});
