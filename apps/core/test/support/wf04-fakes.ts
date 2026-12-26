import { toRequirementCode, toSha256Hex, toUuid } from '../../src/durable/durable-types.js';
import { documentObjectKey } from '../../src/durable/keys.js';
import { createHash } from 'node:crypto';
import type { DocVlmResult, SandboxJobRequest, SandboxJobResponse } from '@prometheus/contracts';
import type { VaultBlobs } from '@prometheus/infra-ports';
import type { DurableIo, NoticeRequest } from '../../src/modules/apps/index.js';
import type { IncidentSinkPort } from '../../src/modules/ops/index.js';
import type {
  DocVlmPort,
  DocumentWork,
  FinishInput,
  MrzReferralPort,
  SandboxJobPort,
  ValidationStore,
} from '../../src/modules/vault/app/ports.js';
import { DocumentValidator, type ValidateOutcome } from '../../src/modules/vault/app/validate-document.js';
import type { ApplicantFacts, VlmOutcome } from '../../src/modules/vault/domain/document-judge.js';
import { handlingOf } from '../../src/modules/vault/domain/requirement-handling.js';
import { REQUIREMENT_REGISTRY_VERSION } from '../../src/modules/requirements/index.js';

/** In-memory ports of WF-04 shared by the orchestration tests (`t5-mc-wf04`, `t5-mc-admission`). */
export const PREVIEW = Buffer.from('preview-jpeg-bytes');
export const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
export const INPUT_SHA = 'a'.repeat(64);
export const CANARY = 'CANARY-ESSAY-TEXT-7f3a';
export const APPLICANT_ID = '22222222-2222-4222-8222-222222222222';
export const DOB = '1999-05-04';
export const NAME = 'Mammadov Elchin';

/** A durable io that records the JSON of every step output (what DBOS would persist into `dbos_core.operation_outputs`). */
export function recordingIo(): {
  io: DurableIo;
  outputs: Array<{ name: string; json: string }>;
  steps: string[];
} {
  const outputs: Array<{ name: string; json: string }> = [];
  const steps: string[] = [];
  return {
    outputs,
    steps,
    io: {
      step: async (name, fn, ..._durable) => {
        steps.push(name);
        const out = await fn();
        outputs.push({ name, json: JSON.stringify(out) ?? 'null' });
        return out;
      },
      sleep: () => Promise.resolve(),
    },
  };
}

/** The reason codes of a persisted verdict (VALIDATED carries none). */
export const reasonsOf = (i: FinishInput | undefined): readonly string[] | undefined =>
  i === undefined ? undefined : i.verdict.status === 'VALIDATED' ? [] : i.verdict.reasons;

export function sandboxOk(
  over: Partial<Extract<SandboxJobResponse, { outcome: 'OK' }>> = {},
): SandboxJobResponse {
  return {
    job_id: '00000000-0000-4000-8000-000000000001',
    outcome: 'OK',
    input_sha256: INPUT_SHA,
    out_sha256: 'b'.repeat(64),
    out_size_bytes: 500,
    out_mime: 'application/pdf',
    preview_sha256: sha(PREVIEW),
    preview_framing: 'NOT_APPLICABLE',
    preview_screen: 'CLEAR',
    pades_present: false,
    pages: 2,
    preview_pages: 1,
    extracted_text: null,
    recycled: false,
    ...over,
  };
}

export function build(
  options: {
    type?: string;
    sandbox?: () => SandboxJobResponse | Error;
    /** An asynchronous sandbox (concurrency / delay simulations); takes precedence over `sandbox`. */
    sandboxRun?: (job: SandboxJobRequest) => Promise<SandboxJobResponse>;
    vlm?: VlmOutcome;
    prior?: Awaited<ReturnType<ValidationStore['findPrior']>>;
    cdr?: 'RECORDED' | 'COLLISION' | 'GONE';
    meter?: Awaited<ReturnType<ValidationStore['meterDocument']>>;
    applicant?: ApplicantFacts;
    constraints?: DocumentWork['constraints'];
    /** The registry snapshot the claim returns (default: today's registry row of `type`). */
    handling?: DocumentWork['handling'];
    finish?: { applied: boolean; missing: boolean };
    failuresSoFar?: number;
    textRecorded?: boolean;
    /** `claim` answers DONE (a re-drive of a document that already has its verdict). */
    done?: 'DONE';
    effectsPending?: boolean;
    /** Applications already READY_TO_SUBMIT in the document's slot group (a lost run moved them). */
    standingReady?: readonly string[];
  } = {},
) {
  const calls: string[] = [];
  const finished: FinishInput[] = [];
  const notices: NoticeRequest[] = [];
  const vlmArgs: Parameters<DocVlmPort['read']>[0][] = [];
  const reconciled: Array<Parameters<MrzReferralPort['reconcile']>[0]> = [];
  const events: Array<Record<string, unknown>> = [];
  const deleted: string[] = [];
  const deletedClean: string[] = [];
  const jobs: SandboxJobRequest[] = [];
  const texts: Array<string | null> = [];
  const parked: string[] = [];
  const incidents: Array<Parameters<IncidentSinkPort['raise']>[0] & { inTx?: true }> = [];
  const parkedExpiry: Array<{ documentId: string; expiresOn: string | null }> = [];
  const parkedLanguage: Array<{ documentId: string; language: string | null }> = [];
  let failures = options.failuresSoFar ?? 0;
  let linkFails = false;
  const work: DocumentWork = {
    documentId: toUuid('11111111-1111-4111-8111-111111111111'),
    slotGroupId: toUuid('33333333-3333-4333-8333-333333333333'),
    documentType: toRequirementCode(options.type ?? 'TRANSCRIPT_OF_RECORDS'),
    mime: 'application/pdf',
    sizeBytes: 600,
    declaredSha256: toSha256Hex(INPUT_SHA),
    quarantineKey: documentObjectKey('q', toUuid('11111111-1111-4111-8111-111111111111')),
    constraints: options.constraints ?? {},
    handling: options.handling ?? handlingOf(options.type ?? 'TRANSCRIPT_OF_RECORDS'),
    registryVersion: REQUIREMENT_REGISTRY_VERSION,
  };
  const store: ValidationStore = {
    begin: () => Promise.resolve(options.done ?? work),
    recordCdr: () => (calls.push('cdr'), Promise.resolve(options.cdr ?? 'RECORDED')),
    recordSandboxText: (_id, text) => (texts.push(text), Promise.resolve(options.textRecorded ?? true)),
    noteSandboxFailure: () => ((failures += 1), Promise.resolve(failures)),
    findPrior: () => (calls.push('dedupe'), Promise.resolve(options.prior)),
    judgeFacts: () => Promise.resolve(options.applicant ?? { dob: DOB, fullNameLatin: NAME }),
    parkInstructionLanguage: (documentId, language) => (
      parkedLanguage.push({ documentId, language }),
      Promise.resolve()
    ),
    parkExpiry: (documentId, expiresOn) => (parkedExpiry.push({ documentId, expiresOn }), Promise.resolve()),
    recordMrzHmac: (_id, hmac) => (parked.push(hmac), Promise.resolve()),
    referralInput: () =>
      Promise.resolve(
        parked[0] === undefined ? undefined : { applicantId: APPLICANT_ID, icaoMrzHmac: parked[0] },
      ),
    meterDocument: () => (calls.push('meter'), Promise.resolve(options.meter ?? 'OK')),
    finish: (i) => (
      calls.push('finish'),
      finished.push(i),
      Promise.resolve(options.finish ?? { applied: true, missing: false })
    ),
    link: () => {
      calls.push('link');
      return linkFails
        ? Promise.reject(new Error('link failed'))
        : Promise.resolve({ readyApplicationIds: [toUuid('44444444-4444-4444-8444-444444444444')] });
    },
    effectsPending: () => Promise.resolve(options.effectsPending ?? false),
    readyApplications: () => Promise.resolve((options.standingReady ?? []).map(toUuid)),
    markEffectsDone: () => (calls.push('effects-done'), Promise.resolve()),
  };
  const validator = new DocumentValidator({
    store,
    sandbox: {
      runJob: (job) => {
        calls.push('sandbox');
        jobs.push(job);
        if (options.sandboxRun !== undefined) return options.sandboxRun(job);
        const r = options.sandbox?.() ?? sandboxOk();
        return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
      },
    },
    blobs: {
      presignGet: (r) => Promise.resolve(`https://store.test/${r.audience}/GET/${r.bucket}/${r.key}`),
      // a store that needs a header of its own, as Azure does
      presignPut: (r) =>
        Promise.resolve({
          url: `https://store.test/${r.audience}/PUT/${r.bucket}/${r.key}`,
          headers: {
            ...(r.contentType === undefined ? {} : { 'content-type': r.contentType }),
            'x-ms-blob-type': 'BlockBlob',
          },
        }),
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
        deleteObject: (k) => (deletedClean.push(k), Promise.resolve('DELETED')),
        listKeys: () => Promise.resolve([]),
      },
      exports: {
        bucket: 'exports',
        deleteObject: () => Promise.resolve('ABSENT'),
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
    incidents: {
      raise: (i) => (incidents.push(i), Promise.resolve()),
      raiseIn: (_tx, i) => (incidents.push({ ...i, inTx: true }), Promise.resolve()),
      resolveIn: () => Promise.resolve(0),
      resolve: () => Promise.resolve(0),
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
  const rec = recordingIo();
  const sandboxPort: SandboxJobPort = { run: (id, handling) => validator.sandboxJob(rec.io, id, handling) };
  const run = (): Promise<ValidateOutcome> => validator.run(rec.io, work.documentId, sandboxPort);
  return {
    validator,
    run,
    rec,
    calls,
    finished,
    notices,
    vlmArgs,
    reconciled,
    events,
    deleted,
    deletedClean,
    jobs,
    texts,
    parked,
    incidents,
    parkedExpiry,
    parkedLanguage,
    work,
    failures: () => failures,
    failLink: () => {
      linkFails = true;
    },
  };
}

export function transcriptResult(over: Partial<DocVlmResult> = {}): DocVlmResult {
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
