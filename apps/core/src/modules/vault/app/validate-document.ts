import { createHash, randomUUID } from 'node:crypto';
import type { SandboxJobResponse } from '@prometheus/contracts';
import type { SandboxClientPort, VaultBlobStorePort, VaultBlobs } from '@prometheus/infra-ports';
import type { DurableIo, NoticePort } from '../../apps/index.js';
import {
  judgeBeforeModel,
  judgeWithModel,
  needsVision,
  type DocumentFacts,
  type Verdict,
} from '../domain/document-judge.js';
import { mrzHmac } from '../domain/mrz.js';
import type {
  DocVlmPort,
  DocumentWork,
  FinishInput,
  MrzReferralPort,
  PageImage,
  ValidationStore,
} from './ports.js';

/**
 * WF-04 `DocumentValidate` (ENG-T5 5.2). Every external effect is a durable step keyed by the document, so a crash replays the
 * step, never the effect twice:
 *   claim -> sandbox (ES256 job, ClamAV, dual-track CDR) -> CDR hash check -> $0 dedupe -> deterministic pre-checks ->
 *   preview fetch + metering + blind vision read -> deterministic judge -> finish (persist + checklist link) ->
 *   passport fraud reconcile -> quarantine cleanup (always) -> notices (from the workflow body).
 * The vision model is untrusted: its output is parsed against `DocVlmResult` by the router and then judged by code.
 */
export const PREVIEW_SPECIMEN_PEPPER_VERSION = 1;

export interface ValidateDeps {
  readonly store: ValidationStore;
  readonly sandbox: SandboxClientPort;
  readonly blobs: VaultBlobStorePort;
  readonly erasers: VaultBlobs;
  readonly vlm: DocVlmPort;
  readonly referrals: MrzReferralPort;
  readonly notices: NoticePort;
  /** `commerce_mrz_pepper` (a secret): the fraud HMAC key. */
  readonly mrzPepper: string;
  readonly now: () => Date;
  readonly log: (event: Record<string, unknown>) => void;
  /** Where a fetch of the preview raster goes (the host-side endpoint; injectable for tests). */
  readonly fetchBytes?: (url: string) => Promise<Uint8Array>;
}

export type ValidateOutcome = 'VALIDATED' | 'REJECTED' | 'NEEDS_HUMAN_GLANCE' | 'ALREADY_DONE' | 'NOT_FOUND';

const URL_TTL_SECONDS = 300;
const hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

async function defaultFetch(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`preview fetch answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

interface SandboxStepResult {
  readonly response: SandboxJobResponse;
}

export class DocumentValidator {
  constructor(private readonly d: ValidateDeps) {}

  async run(io: DurableIo, documentId: string): Promise<ValidateOutcome> {
    const begun = await io.step('claim', () => this.d.store.begin(documentId));
    if (begun === 'MISSING') return 'NOT_FOUND';
    if (begun === 'DONE') return 'ALREADY_DONE';
    const work = begun;
    let outcome: { verdict: Verdict; ready: readonly string[] };
    try {
      outcome = await this.validate(io, work);
    } finally {
      // the quarantine object is deleted on EVERY exit; the document trigger's outbox row (10 min) is the backstop
      await io.step('cleanup', async () => {
        await this.d.erasers.quarantine.deleteObject(work.quarantineKey);
      });
    }
    await this.notify(work, outcome);
    return outcome.verdict.status;
  }

  private async validate(
    io: DurableIo,
    work: DocumentWork,
  ): Promise<{ verdict: Verdict; ready: readonly string[] }> {
    const finish = async (
      verdict: Verdict,
      facts: Partial<FinishInput['facts']> = {},
      passport?: { issuer: string; documentNumber: string },
    ) => {
      await io.step('finish', () =>
        this.d.store.finish({
          work,
          verdict,
          facts: {
            inputSha256: null,
            outSha256: null,
            previewSha256: null,
            cleanKey: null,
            previewKey: null,
            outMime: null,
            outSizeBytes: null,
            padesPresent: false,
            pages: null,
            framing: null,
            extractedText: null,
            docClass: null,
            classConfidence: null,
            reused: false,
            ...facts,
          },
        }),
      );
      if (verdict.status !== 'VALIDATED') return { verdict, ready: [] as readonly string[] };
      const linked = await io.step('link', () => this.d.store.link(work.documentId));
      if (passport !== undefined) await this.reconcilePassport(io, work, passport);
      return { verdict, ready: linked.readyApplicationIds };
    };

    const sandbox = await io.step('sandbox', () => this.runSandbox(work));
    const r = sandbox.response;
    if (r.outcome === 'REJECTED')
      return finish({ status: 'REJECTED', reasons: [r.reject_code] }, { inputSha256: r.input_sha256 });
    if (r.input_sha256 !== work.declaredSha256)
      return finish(
        { status: 'REJECTED', reasons: ['INPUT_SHA256_MISMATCH'] },
        { inputSha256: r.input_sha256 },
      );
    const cleanKey = `doc/${work.documentId}/c`;
    const previewKey = r.preview_sha256 === null ? null : `doc/${work.documentId}/p`;
    const baseFacts: Partial<FinishInput['facts']> = {
      inputSha256: r.input_sha256,
      outSha256: r.out_sha256,
      previewSha256: r.preview_sha256,
      cleanKey,
      previewKey,
      outMime: r.out_mime,
      outSizeBytes: r.out_size_bytes,
      padesPresent: r.pades_present,
      pages: r.pages,
      framing: r.preview_framing,
      extractedText: r.extracted_text,
    };
    const cdr = await io.step('cdr', () =>
      this.d.store.recordCdr({
        inputSha256: r.input_sha256,
        outSha256: r.out_sha256,
        previewSha256: r.preview_sha256,
      }),
    );
    if (cdr === 'COLLISION') {
      this.d.log({ event: 'SANDBOX_OUTPUT_COLLISION', severity: 'P1', documentId: work.documentId });
      return finish({ status: 'NEEDS_HUMAN_GLANCE', reasons: ['SANDBOX_OUTPUT_COLLISION'] }, baseFacts);
    }

    const facts: DocumentFacts = {
      documentType: work.documentType,
      mime: r.out_mime,
      sizeBytes: r.out_size_bytes,
      pages: r.pages,
      framing: r.preview_framing,
      extractedText: r.extracted_text,
    };
    const before = judgeBeforeModel(facts, work.constraints);
    if (before !== undefined) return finish(before, baseFacts);
    if (!needsVision(work.documentType)) {
      return finish({ status: 'VALIDATED', reasons: [], expiresOn: null }, baseFacts);
    }

    // the very same bytes judged before for this applicant and slot type: the verdict is reused at $0
    const prior = await io.step('dedupe', () =>
      this.d.store.findPrior(work.applicantId, work.documentType, r.input_sha256, work.documentId),
    );
    if (prior !== undefined) {
      const verdict: Verdict =
        prior.status === 'VALIDATED'
          ? { status: 'VALIDATED', reasons: [], expiresOn: prior.expiresOn }
          : { status: prior.status, reasons: prior.reasons };
      return finish(verdict, { ...baseFacts, reused: true });
    }
    if (previewKey === null || r.preview_sha256 === null)
      return finish({ status: 'NEEDS_HUMAN_GLANCE', reasons: ['PREVIEW_WITHHELD_FRAMING'] }, baseFacts);

    const meter = await io.step('meter', () =>
      this.d.store.meter({
        subsystem: 'DOC_VLM',
        applicantId: work.applicantId,
        slotGroupId: work.slotGroupId,
        applicationId: null,
        seasonCode: work.seasonCode,
        idempotencyKey: `doc_vlm:${work.documentId}`,
      }),
    );
    const capped =
      meter === 'SLOT_CAP'
        ? 'VLM_SLOT_CAP_REACHED'
        : meter === 'APPLICANT_CAP'
          ? 'VLM_APPLICANT_CAP_REACHED'
          : undefined;
    const applicant = await io.step('applicant', () => this.d.store.applicantFacts(work.applicantId));
    const vlm =
      capped !== undefined
        ? ({ kind: 'UNAVAILABLE', reason: capped } as const)
        : await io.step('vlm', async () => {
            const image = await this.fetchPreview(previewKey, r.preview_sha256 ?? '');
            return this.d.vlm.read({
              idempotencyKey: `wf04:${work.documentId}:vlm`,
              declaredClass: work.documentType,
              slot: work.documentType,
              images: [image],
            });
          });
    const judged = judgeWithModel(facts, work.constraints, applicant, vlm, this.d.now());
    const docClass = vlm.kind === 'RESULT' ? vlm.result.doc_class : null;
    const confidence = vlm.kind === 'RESULT' ? vlm.result.confidence : null;
    return finish(
      judged.verdict,
      { ...baseFacts, docClass, classConfidence: confidence },
      judged.passport ?? undefined,
    );
  }

  /** Builds the job (presigned URLs for the sandbox endpoint), runs it; a busy sandbox throws and the step retries. */
  private async runSandbox(work: DocumentWork): Promise<SandboxStepResult> {
    const sign = (
      op: 'GET' | 'PUT',
      bucket: 'quarantine' | 'clean-vault',
      key: string,
      extra: { contentType?: string } = {},
    ) =>
      this.d.blobs.presign({ op, bucket, key, ttlSeconds: URL_TTL_SECONDS, audience: 'SANDBOX', ...extra });
    const wantsPreview = needsVision(work.documentType);
    const response = await this.d.sandbox.runJob({
      job_id: randomUUID(),
      input_url: await sign('GET', 'quarantine', work.quarantineKey),
      declared_sha256: work.declaredSha256,
      declared_mime: work.mime,
      declared_type: work.documentType,
      clean_put_url: await sign('PUT', 'clean-vault', `doc/${work.documentId}/c`),
      ...(wantsPreview
        ? {
            preview_put_url: await sign('PUT', 'clean-vault', `doc/${work.documentId}/p`, {
              contentType: 'image/jpeg',
            }),
          }
        : {}),
      want_text: !wantsPreview,
      max_pages: 50,
    });
    return { response };
  }

  private async fetchPreview(key: string, expectedSha256: string): Promise<PageImage> {
    const url = await this.d.blobs.presign({
      op: 'GET',
      bucket: 'clean-vault',
      key,
      ttlSeconds: URL_TTL_SECONDS,
      audience: 'CLIENT',
    });
    const bytes = await (this.d.fetchBytes ?? defaultFetch)(url);
    if (hex(bytes) !== expectedSha256) throw new Error('the preview raster does not match the sandbox hash');
    return { mime: 'image/jpeg', base64: Buffer.from(bytes).toString('base64'), sha256: expectedSha256 };
  }

  /** Records the passport and settles the referral rewards: its own commerce transaction, after the document one committed. */
  private async reconcilePassport(
    io: DurableIo,
    work: DocumentWork,
    passport: { issuer: string; documentNumber: string },
  ): Promise<void> {
    await io.step('mrz-referral', async () => {
      const applicant = await this.d.store.applicantFacts(work.applicantId);
      if (applicant.dob === null) return;
      await this.d.referrals.reconcile({
        applicantId: work.applicantId,
        icaoMrzHmac: mrzHmac(this.d.mrzPepper, passport.issuer, passport.documentNumber, applicant.dob),
        pepperVersion: PREVIEW_SPECIMEN_PEPPER_VERSION,
      });
    });
  }

  private async notify(
    work: DocumentWork,
    outcome: { verdict: Verdict; ready: readonly string[] },
  ): Promise<void> {
    if (outcome.verdict.status !== 'VALIDATED')
      await this.d.notices.send({
        kind: 'DOC_ISSUE',
        dedupeKey: `notice:doc-issue:${work.documentId}`,
        documentId: work.documentId,
      });
    for (const applicationId of outcome.ready)
      await this.d.notices.send({
        kind: 'READY_TO_SUBMIT',
        dedupeKey: `notice:ready:${applicationId}`,
        applicationId,
      });
  }
}
