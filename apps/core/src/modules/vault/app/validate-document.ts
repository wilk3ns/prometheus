import { createHash, randomUUID } from 'node:crypto';
import { type DocClass, type SandboxJobResponse, SandboxPutHeaders } from '@prometheus/contracts';
import {
  SandboxJobFailedError,
  type SandboxClientPort,
  type VaultBlobStorePort,
  type VaultBlobs,
} from '@prometheus/infra-ports';
import { toSha256Hex, type DurableIo, type Sha256Hex, type Uuid } from '../../../durable/durable-types.js';
import { documentObjectKey, durableKey } from '../../../durable/keys.js';
import type { NoticePort } from '../../apps/index.js';
import {
  judgeBeforeModel,
  judgeWithModel,
  type DocumentFacts,
  type Verdict,
  type VlmOutcome,
} from '../domain/document-judge.js';
import { mrzHmac } from '../domain/mrz.js';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import { reusableVerdict } from '../domain/verdict-reuse.js';
import { readsPreview, sandboxDeclaredType } from '../domain/requirement-handling.js';
import type { RegistryHandling } from '../../requirements/index.js';
import type {
  DocVlmPort,
  DocumentWork,
  FinishInput,
  MrzReferralPort,
  PageImage,
  SandboxJobPort,
  SandboxFacts,
  SandboxStepResult,
  ValidationStore,
} from './ports.js';
import { WorkflowInterrupted } from './ports.js';
import { parkedVerdict, toSettle, type DurableVerdict } from './durable-verdict.js';

/**
 * WF-04 `DocumentValidate` (ENG-T5 5.2). Every external effect is a durable step keyed by the document, so a crash replays the
 * step, never the effect twice:
 *   claim -> sandbox job (child workflow on the admission queue: ES256 job, ClamAV, dual-track CDR) -> CDR hash check -> $0 dedupe ->
 *   deterministic pre-checks -> metering -> `vlm-judge` (preview fetch, blind vision read, deterministic judge, fraud HMAC) ->
 *   finish (persist the verdict) -> cleanup -> effects (passport fraud reconcile, checklist link) -> notices (from the workflow body).
 *
 * Two rules shape every step (TECH_CONSULT-14):
 *  - HIGH-1: a durable step output carries ids, codes, hashes, counts and booleans ONLY. The extracted text, the zone, the printed
 *    name, the date of birth and the applicant id live inside the step that needs them and in the application database, never in
 *    `dbos_core` (which survives the U-2 erasure).
 *  - HIGH-3: the quarantine object is deleted only AFTER a verdict is persisted. A pipeline failure (exhausted retries, a document that
 *    crashed the sandbox twice) ends in a REJECTED `PROCESSING_FAILED` verdict, never in a document stuck in VALIDATING.
 * The vision model is untrusted: its output is parsed against `DocVlmResult` by the router and then judged by code.
 */
export const PREVIEW_SPECIMEN_PEPPER_VERSION = 1;

/** A document that fails the sandbox this many times (died / timed out while holding it) is a hard reject. */
export const MAX_SANDBOX_JOB_FAILURES = 2;

export interface ValidateDeps {
  readonly store: ValidationStore;
  readonly sandbox: SandboxClientPort;
  readonly blobs: VaultBlobStorePort;
  readonly erasers: VaultBlobs;
  readonly vlm: DocVlmPort;
  readonly referrals: MrzReferralPort;
  readonly incidents: IncidentSinkPort;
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

/** What the `vlm-judge` step hands back: codes and booleans, nothing the model read. */
interface JudgeStepResult {
  readonly verdict: DurableVerdict;
  readonly docClass: DocClass | null;
  readonly classConfidence: number | null;
}

interface Settled {
  readonly verdict: DurableVerdict;
  /** The document row vanished during the run: the sandbox's objects are orphans the cleanup deletes. */
  readonly missing: boolean;
  /** THIS run persisted the verdict (false: another run did, or the row is gone): only then does the applicant hear of it. */
  readonly applied: boolean;
}

export class DocumentValidator {
  constructor(private readonly d: ValidateDeps) {}

  async run(io: DurableIo, documentId: Uuid, sandbox: SandboxJobPort): Promise<ValidateOutcome> {
    const begun = await io.step('claim', () => this.d.store.begin(documentId));
    if (begun === 'MISSING') return 'NOT_FOUND';
    if (begun === 'DONE') {
      // a VALIDATED verdict whose effects never completed (the earlier run died between the two): finish them, nothing else
      if (!(await io.step('effects-pending', () => this.d.store.effectsPending(documentId))))
        return 'ALREADY_DONE';
      // the lost run may already have moved an application to READY_TO_SUBMIT before it died (`link` then reports nothing for it
      // now): every READY application of the slot group is told, once (the notice's dedupe key is the application)
      const moved = await this.effects(io, documentId);
      const standing = await io.step('ready-standing', () => this.d.store.readyApplications(documentId));
      await this.notifyReady([...new Set([...moved, ...standing])]);
      return 'VALIDATED';
    }
    const work = begun;
    let settled: Settled;
    try {
      settled = await this.validate(io, work, sandbox);
    } catch (error) {
      // an interruption of the engine (shutdown, cancel) is not a statement about the document
      if (error instanceof WorkflowInterrupted) throw error;
      // exhausted retries or a non-retryable failure: the document gets a TERMINAL verdict (and the quarantine object survives
      // until it is persisted); if even this fails the run ends in ERROR and the WF-21 sweep re-drives the document
      this.d.log({
        event: 'DOCUMENT_VALIDATION_FAILED',
        severity: 'P1',
        documentId,
        error: error instanceof Error ? error.name : 'unknown',
      });
      settled = await this.finish(
        io,
        work,
        { status: 'REJECTED', reasons: ['PROCESSING_FAILED'] },
        {
          cleanKey: cleanKeyOf(work),
          previewKey: previewKeyOf(work),
        },
      );
    }
    // the verdict is persisted: now the untrusted upload may go (the row's trigger enqueues it too, as the 10 min backstop)
    await io.step('cleanup', async () => {
      await this.d.erasers.quarantine.deleteObject(work.quarantineKey);
      if (settled.missing) {
        await this.d.erasers.cleanVault.deleteObject(cleanKeyOf(work));
        await this.d.erasers.cleanVault.deleteObject(previewKeyOf(work));
      }
    });
    // the verdict is durable; its effects are a separate phase so that their failure can never be mistaken for a verdict failure
    const ready =
      settled.verdict.status === 'VALIDATED' && settled.applied ? await this.effects(io, documentId) : [];
    await this.notify(work, settled, ready);
    return settled.verdict.status;
  }

  /** The body of the child workflow `WF-04a`: ONE durable step with the long retry budget. Never returns the extracted text. */
  async sandboxJob(io: DurableIo, documentId: Uuid, handling: RegistryHandling): Promise<SandboxStepResult> {
    return io.step('sandbox-job', () => this.runSandboxJob(documentId, handling));
  }

  private async validate(io: DurableIo, work: DocumentWork, sandbox: SandboxJobPort): Promise<Settled> {
    // a code the registry does not know is a gap only engineering can close: one open P1 per code (TC-18 3.3); the document itself is
    // withheld from every model below (UNCLASSIFIED never reads a preview) and parked for a human glance
    if (work.handling.kind === 'UNCLASSIFIED')
      await io.step('incident-unclassified', () =>
        this.d.incidents.raise({
          priority: 'P1',
          category: 'REQUIREMENT_CODE_UNCLASSIFIED',
          dedupeKey: incidentKey('REQ_UNCLASSIFIED', work.documentType),
          summary: { requirementCode: work.documentType, registryVersion: work.registryVersion },
        }),
      );
    const sbx = await sandbox.run(work.documentId, work.handling);
    if (sbx.kind === 'GONE')
      return this.finish(io, work, { status: 'REJECTED', reasons: ['PROCESSING_FAILED'] });
    if (sbx.kind === 'FAILED')
      return this.finish(
        io,
        work,
        { status: 'REJECTED', reasons: ['PROCESSING_FAILED'] },
        { cleanKey: cleanKeyOf(work), previewKey: previewKeyOf(work) },
      );
    if (sbx.kind === 'REJECTED')
      return this.finish(
        io,
        work,
        { status: 'REJECTED', reasons: [sbx.rejectCode] },
        {
          inputSha256: sbx.inputSha256,
        },
      );
    const r = sbx.facts;
    const cleanKey = cleanKeyOf(work);
    const previewKey = r.previewSha256 === null ? null : previewKeyOf(work);
    const baseFacts: Partial<FinishInput['facts']> = {
      inputSha256: r.inputSha256,
      outSha256: r.outSha256,
      previewSha256: r.previewSha256,
      cleanKey,
      previewKey,
      outMime: r.outMime,
      outSizeBytes: r.outSizeBytes,
      padesPresent: r.padesPresent,
      pages: r.pages,
      framing: r.framing,
    };
    if (r.inputSha256 !== work.declaredSha256)
      // the sandbox wrote its objects before it reported this hash: they are named so the refused row owns (and erases) them
      return this.finish(io, work, { status: 'REJECTED', reasons: ['INPUT_SHA256_MISMATCH'] }, baseFacts);
    const cdr = await io.step('cdr', () =>
      this.d.store.recordCdr({
        documentId: work.documentId,
        inputSha256: r.inputSha256,
        outSha256: r.outSha256,
        previewSha256: r.previewSha256,
      }),
    );
    // the row is no longer VALIDATING (an Art. 9 withdrawal): the settle loses its compare-and-set, reports `missing`, and the
    // cleanup step erases the objects; no model is called
    if (cdr === 'GONE')
      return this.finish(io, work, { status: 'REJECTED', reasons: ['PROCESSING_FAILED'] }, baseFacts);
    if (cdr === 'COLLISION') {
      this.d.log({ event: 'SANDBOX_OUTPUT_COLLISION', severity: 'P1', documentId: work.documentId });
      return this.finish(
        io,
        work,
        { status: 'NEEDS_HUMAN_GLANCE', reasons: ['SANDBOX_OUTPUT_COLLISION'] },
        baseFacts,
      );
    }

    const facts: DocumentFacts = {
      handling: work.handling,
      mime: r.outMime,
      sizeBytes: r.outSizeBytes,
      pages: r.pages,
      framing: r.framing,
      previewScreen: r.previewScreen,
      textPresent: sbx.textPresent,
    };
    const before = judgeBeforeModel(facts, work.constraints);
    if (before !== undefined) return this.finish(io, work, toSettle(before), baseFacts);
    if (!readsPreview(facts.handling))
      return this.finish(io, work, { status: 'VALIDATED', expiry: 'NONE' }, baseFacts);

    // the very same verified bytes judged before for this applicant and slot type: the verdict is reused at $0
    const reused = await io.step('dedupe', async () => {
      const prior = await this.d.store.findPrior(work.documentId, work.documentType, r.inputSha256);
      if (prior === undefined) return null;
      const verdict = reusableVerdict(prior, facts.handling, work.constraints, this.d.now());
      if (verdict === undefined) return null;
      return {
        verdict: await this.park(work.documentId, verdict, prior.instructionLanguage),
        docClass: prior.docClass,
      };
    });
    if (reused !== null)
      return this.finish(io, work, reused.verdict, { ...baseFacts, reused: true, docClass: reused.docClass });
    if (previewKey === null || r.previewSha256 === null)
      return this.finish(
        io,
        work,
        { status: 'NEEDS_HUMAN_GLANCE', reasons: ['PREVIEW_WITHHELD_FRAMING'] },
        baseFacts,
      );

    const meter = await io.step('meter', () =>
      this.d.store.meterDocument(work.documentId, `doc_vlm:${work.documentId}`),
    );
    const capped =
      meter === 'SLOT_CAP'
        ? 'VLM_SLOT_CAP_REACHED'
        : meter === 'APPLICANT_CAP'
          ? 'VLM_APPLICANT_CAP_REACHED'
          : undefined;
    const previewSha256 = r.previewSha256;
    const judged = await io.step('vlm-judge', () =>
      this.vlmJudge(work, facts, previewKey, previewSha256, capped),
    );
    return this.finish(io, work, judged.verdict, {
      ...baseFacts,
      docClass: judged.docClass,
      classConfidence: judged.classConfidence,
    });
  }

  /** Persists the verdict, then (VALIDATED only) links the checklist; one step each. */
  private async finish(
    io: DurableIo,
    work: DocumentWork,
    verdict: DurableVerdict,
    facts: Partial<FinishInput['facts']> = {},
  ): Promise<Settled> {
    const done = await io.step('finish', () =>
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
          docClass: null,
          classConfidence: null,
          reused: false,
          ...facts,
        },
      }),
    );
    return { verdict, missing: done.missing, applied: done.applied };
  }

  /**
   * The effects of a VALIDATED verdict: the passport fraud reconcile (when the judge parked a fraud HMAC) and the checklist link
   * (which can make applications READY_TO_SUBMIT). Both are idempotent. A failure here leaves the document VALIDATED and its
   * effects pending: it is logged P1 and the run ends in ERROR, and WF-21 re-drives the document (`effectsPending`).
   */
  private async effects(io: DurableIo, documentId: Uuid): Promise<readonly Uuid[]> {
    try {
      await io.step('mrz-referral', async () => {
        const input = await this.d.store.referralInput(documentId);
        if (input === undefined) return;
        await this.d.referrals.reconcile({
          applicantId: input.applicantId,
          icaoMrzHmac: input.icaoMrzHmac,
          pepperVersion: PREVIEW_SPECIMEN_PEPPER_VERSION,
        });
      });
      const linked = await io.step('link', () => this.d.store.link(documentId));
      await io.step('effects-done', () => this.d.store.markEffectsDone(documentId));
      return linked.readyApplicationIds;
    } catch (error) {
      if (!(error instanceof WorkflowInterrupted))
        this.d.log({
          event: 'DOCUMENT_POST_VERDICT_FAILED',
          severity: 'P1',
          documentId,
          error: error instanceof Error ? error.name : 'unknown',
        });
      throw error;
    }
  }

  private async notifyReady(ready: readonly Uuid[]): Promise<void> {
    for (const applicationId of ready)
      await this.d.notices.send({
        kind: 'READY_TO_SUBMIT',
        dedupeKey: durableKey('notice:ready', applicationId),
        applicationId,
      });
  }

  /**
   * One sandbox call. A busy sandbox (503) and an unreachable one throw, so the step retries on its long schedule. A sandbox that
   * DIED or timed out while holding this document is counted: the second time the document is refused (`FAILED`) instead of being
   * fed to the sandbox for the rest of the retry budget. The extracted text is persisted HERE and never returned.
   */
  private async runSandboxJob(documentId: Uuid, handling: RegistryHandling): Promise<SandboxStepResult> {
    const begun = await this.d.store.begin(documentId);
    if (typeof begun === 'string') return { kind: 'GONE' };
    let response: SandboxJobResponse;
    try {
      response = await this.sendJob(begun, handling);
    } catch (error) {
      if (error instanceof SandboxJobFailedError) {
        const failures = await this.d.store.noteSandboxFailure(documentId);
        this.d.log({ event: 'SANDBOX_JOB_FAILED', severity: 'P2', documentId, failures });
        if (failures >= MAX_SANDBOX_JOB_FAILURES) return { kind: 'FAILED' };
      }
      throw error;
    }
    if (response.outcome === 'REJECTED') {
      if (response.reject_code === 'PROCESSING_LIMIT') {
        await this.d.store.noteSandboxFailure(documentId);
        return { kind: 'FAILED' };
      }
      return {
        kind: 'REJECTED',
        rejectCode: response.reject_code,
        inputSha256: response.input_sha256 === null ? null : toSha256Hex(response.input_sha256),
      };
    }
    const text = response.extracted_text;
    const persisted = await this.d.store.recordSandboxText(documentId, text);
    if (!persisted) return { kind: 'GONE' };
    const facts: SandboxFacts = {
      inputSha256: toSha256Hex(response.input_sha256),
      outSha256: toSha256Hex(response.out_sha256),
      previewSha256: response.preview_sha256 === null ? null : toSha256Hex(response.preview_sha256),
      outMime: response.out_mime,
      outSizeBytes: response.out_size_bytes,
      padesPresent: response.pades_present,
      pages: response.pages,
      framing: response.preview_framing,
      previewScreen: response.preview_screen,
    };
    return { kind: 'OK', facts, textPresent: text !== null && text.trim() !== '' };
  }

  /** Builds the job (presigned URLs for the sandbox endpoint, each upload with the headers its store requires) and sends it. */
  private async sendJob(work: DocumentWork, handling: RegistryHandling): Promise<SandboxJobResponse> {
    const forSandbox = { ttlSeconds: URL_TTL_SECONDS, audience: 'SANDBOX' } as const;
    const input = await this.d.blobs.presignGet({
      ...forSandbox,
      bucket: 'quarantine',
      key: work.quarantineKey,
    });
    const clean = await this.d.blobs.presignPut({
      ...forSandbox,
      bucket: 'clean-vault',
      key: cleanKeyOf(work),
    });
    const preview = readsPreview(handling)
      ? await this.d.blobs.presignPut({
          ...forSandbox,
          bucket: 'clean-vault',
          key: previewKeyOf(work),
          contentType: 'image/jpeg',
        })
      : undefined;
    return this.d.sandbox.runJob({
      job_id: randomUUID(),
      input_url: input,
      declared_sha256: work.declaredSha256,
      declared_mime: work.mime,
      declared_type: sandboxDeclaredType(work.documentType, handling),
      clean_put_url: clean.url,
      clean_put_headers: SandboxPutHeaders.parse(clean.headers),
      ...(preview === undefined
        ? {}
        : {
            preview_put_url: preview.url,
            preview_put_headers: SandboxPutHeaders.parse(preview.headers),
          }),
      want_text: handling.kind === 'TEXT',
      max_pages: 50,
    });
  }

  /**
   * Preview fetch, the blind vision read, the deterministic judge and the fraud HMAC: ONE step, so the zone, the printed name and
   * the applicant's date of birth exist only inside it. Returns codes and booleans (TC-14 HIGH-1).
   */
  private async vlmJudge(
    work: DocumentWork,
    facts: DocumentFacts,
    previewKey: string,
    previewSha256: Sha256Hex,
    capped: 'VLM_SLOT_CAP_REACHED' | 'VLM_APPLICANT_CAP_REACHED' | undefined,
  ): Promise<JudgeStepResult> {
    const vlm: VlmOutcome =
      capped !== undefined
        ? { kind: 'UNAVAILABLE', reason: capped }
        : await this.d.vlm.read({
            idempotencyKey: `wf04:${work.documentId}:vlm`,
            declaredClass: sandboxDeclaredType(work.documentType, facts.handling),
            slot: work.documentType,
            images: [await this.fetchPreview(previewKey, previewSha256)],
          });
    const applicant = await this.d.store.judgeFacts(work.documentId);
    const judged = judgeWithModel(facts, work.constraints, applicant, vlm, this.d.now());
    if (judged.passport !== null && applicant.dob !== null) {
      await this.d.store.recordMrzHmac(
        work.documentId,
        mrzHmac(this.d.mrzPepper, judged.passport.issuer, judged.passport.documentNumber, applicant.dob),
      );
    }
    return {
      verdict: await this.park(
        work.documentId,
        judged.verdict,
        vlm.kind === 'RESULT' ? (vlm.result.instruction_language ?? null) : null,
      ),
      docClass: vlm.kind === 'RESULT' ? vlm.result.doc_class : null,
      classConfidence: vlm.kind === 'RESULT' ? vlm.result.confidence : null,
    };
  }

  /**
   * Parks the validity date the judge (or an earlier verdict) produced in the application database and returns the verdict a durable
   * step may carry. A verdict that is not VALIDATED parks null, so a replayed step never leaves a stale date behind.
   */
  private async park(documentId: Uuid, verdict: Verdict, language: string | null): Promise<DurableVerdict> {
    await this.d.store.parkExpiry(documentId, verdict.status === 'VALIDATED' ? verdict.expiresOn : null);
    await this.d.store.parkInstructionLanguage(documentId, verdict.status === 'VALIDATED' ? language : null);
    return parkedVerdict(verdict);
  }

  private async fetchPreview(key: string, expectedSha256: string): Promise<PageImage> {
    const url = await this.d.blobs.presignGet({
      bucket: 'clean-vault',
      key,
      ttlSeconds: URL_TTL_SECONDS,
      audience: 'CLIENT',
    });
    const bytes = await (this.d.fetchBytes ?? defaultFetch)(url);
    if (hex(bytes) !== expectedSha256) throw new Error('the preview raster does not match the sandbox hash');
    return { mime: 'image/jpeg', base64: Buffer.from(bytes).toString('base64'), sha256: expectedSha256 };
  }

  private async notify(work: DocumentWork, settled: Settled, ready: readonly Uuid[]): Promise<void> {
    if (!settled.applied) return;
    if (settled.verdict.status !== 'VALIDATED')
      await this.d.notices.send({
        kind: 'DOC_ISSUE',
        dedupeKey: durableKey('notice:doc-issue', work.documentId),
        documentId: work.documentId,
      });
    await this.notifyReady(ready);
  }
}

const cleanKeyOf = (work: DocumentWork): string => documentObjectKey('c', work.documentId);
const previewKeyOf = (work: DocumentWork): string => documentObjectKey('p', work.documentId);
