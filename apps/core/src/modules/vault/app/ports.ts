import type {
  DocumentMime,
  EssayReviewResult,
  PreviewFraming,
  PreviewScreen,
  SandboxRejectCode,
} from '@prometheus/contracts';
import type { DurableKey, RequirementCode, Sha256Hex, Uuid } from '../../../durable/durable-types.js';
import type { ApplicantFacts, JudgeConstraints, VlmOutcome } from '../domain/document-judge.js';
import type { MeterVerdict } from '../domain/metering.js';
import type { RegistryHandling } from '../../requirements/index.js';
import type { DurableVerdict } from './durable-verdict.js';

/**
 * The durable engine interrupted the run (the workflow was cancelled, the process is shutting down, a checkpoint could not be written).
 * It says NOTHING about the document, so WF-04 never turns it into a verdict: the run ends, and the engine's recovery or the WF-21
 * sweep continues it. Only a failure of the pipeline itself (retries exhausted) ends in a terminal verdict.
 */
export { WorkflowInterrupted } from '../../../durable/errors.js';

/** One raster the vision model reads. Only the hash keys a cassette; the bytes are sent. */
export interface PageImage {
  readonly mime: 'image/jpeg' | 'image/png';
  readonly base64: string;
  readonly sha256: string;
}

/**
 * What WF-04 knows of one upload when it starts (JSON-safe: a durable step output). Durable step outputs survive the U-2 erasure
 * (`dbos_core` is not an application schema), so they carry ids, codes, hashes, counts and booleans ONLY (TC-14 HIGH-1): no applicant
 * id, no name, no date of birth, no zone, no extracted text. Every store method below that needs the applicant resolves it from
 * the document id inside its own transaction.
 */
export interface DocumentWork {
  readonly documentId: Uuid;
  readonly slotGroupId: Uuid;
  readonly documentType: RequirementCode;
  readonly mime: DocumentMime;
  readonly sizeBytes: number;
  readonly declaredSha256: Sha256Hex;
  readonly quarantineKey: DurableKey;
  readonly constraints: JudgeConstraints & { readonly preserve_pades?: boolean | undefined };
  /**
   * The requirement registry as it was when the run CLAIMED the document (architect A-2): a deploy that changes a row between two
   * steps must not change the body's decisions on replay, so every later read of the registry goes through this snapshot.
   */
  readonly handling: RegistryHandling;
  readonly registryVersion: number;
}

import type { PriorDocument, PriorVerdict } from '../domain/verdict-reuse.js';
export type { PriorDocument, PriorVerdict };

export interface FinishInput {
  readonly work: DocumentWork;
  readonly verdict: DurableVerdict;
  readonly facts: {
    readonly inputSha256: string | null;
    readonly outSha256: string | null;
    readonly previewSha256: string | null;
    readonly cleanKey: string | null;
    readonly previewKey: string | null;
    readonly outMime: DocumentMime | null;
    readonly outSizeBytes: number | null;
    readonly padesPresent: boolean;
    readonly pages: number | null;
    readonly framing: PreviewFraming | null;
    readonly docClass: string | null;
    readonly classConfidence: number | null;
    readonly reused: boolean;
  };
}

export interface FinishOutcome {
  /** The document reached its verdict now (false: another run of WF-04 got there first, or the row is gone). */
  readonly applied: boolean;
  /**
   * The sandbox's objects have no owner and the caller deletes them: the row no longer exists (U-2 erased the applicant mid-run), OR the compare-and-set was lost on a row that holds neither a clean nor a
   * preview object (the Art. 9 withdrawal rejected it mid-run and dropped every reference, A1 H-4). A sandbox PUT that lands after the erasure queue drained is removed by this clean-up.
   */
  readonly missing: boolean;
}

/** The sandbox's measured facts of one job (hashes validated, WITHOUT the extracted text: it is persisted inside the step that received it). */
export interface SandboxFacts {
  readonly inputSha256: Sha256Hex;
  readonly outSha256: Sha256Hex;
  readonly previewSha256: Sha256Hex | null;
  readonly outMime: DocumentMime;
  readonly outSizeBytes: number;
  readonly padesPresent: boolean;
  readonly pages: number;
  readonly framing: PreviewFraming;
  readonly previewScreen: PreviewScreen;
}

/** Output of the durable sandbox job (child workflow `WF-04a`): a Durable shape. */
export type SandboxStepResult =
  | { readonly kind: 'OK'; readonly facts: SandboxFacts; readonly textPresent: boolean }
  | {
      readonly kind: 'REJECTED';
      readonly rejectCode: SandboxRejectCode;
      readonly inputSha256: Sha256Hex | null;
    }
  /** The sandbox died or timed out on THIS document twice: a hard reject, not an endless retry. */
  | { readonly kind: 'FAILED' }
  /** The document row is gone (erased) or already has a verdict. */
  | { readonly kind: 'GONE' };

/** Runs the sandbox job of one document on the admission-controlled queue (T8: the pool size is the queue's concurrency). */
export interface SandboxJobPort {
  /** `handling` is the claim-time snapshot: the child workflow receives it as its argument and never reads the registry. */
  run(documentId: Uuid, handling: RegistryHandling): Promise<SandboxStepResult>;
}

/** Persistence of WF-04. Every method is one transaction over `app_core`; outputs are JSON-safe. */
export interface ValidationStore {
  /** CAS PENDING -> VALIDATING; a replay of a running validation returns the work again, a finished one `DONE`. */
  begin(documentId: string): Promise<DocumentWork | 'DONE' | 'MISSING'>;
  /**
   * Records the hash pair; `COLLISION` when the same output (or preview) hash was seen on a different input. The hashes are first
   * written on the document row while it is still VALIDATING (one transaction), so an Art. 9 withdrawal that wins the row finds
   * them and erases the CDR rows; `GONE` when the row is no longer VALIDATING (nothing is recorded).
   */
  recordCdr(args: {
    readonly documentId: string;
    readonly inputSha256: string;
    readonly outSha256: string;
    readonly previewSha256: string | null;
  }): Promise<'RECORDED' | 'COLLISION' | 'GONE'>;
  /** Persists the extracted text of the sandbox job (CAS on VALIDATING); `false` when the document is gone or decided. */
  recordSandboxText(documentId: string, text: string | null): Promise<boolean>;
  /** Counts one sandbox failure attributable to this document and returns the new total. */
  noteSandboxFailure(documentId: string): Promise<number>;
  /** A previous verdict on the very same VERIFIED bytes (the sandbox's own hash, not the client's) of the same applicant and slot type. */
  findPrior(
    documentId: string,
    documentType: string,
    verifiedSha256: string,
  ): Promise<PriorDocument | undefined>;
  /** What the judge compares the zone and the printed name with (read inside the step that uses it, never returned from a step). */
  judgeFacts(documentId: string): Promise<ApplicantFacts>;
  /**
   * Parks the validity date of the verdict being judged on its document (CAS on VALIDATING; null clears). The date is data the model
   * read, so it stays here and never enters a durable step output: `finish` keeps it when the verdict says `expiry: 'PARKED'`.
   */
  parkExpiry(documentId: Uuid, expiresOn: string | null): Promise<void>;
  /**
   * Parks the language of instruction a degree page stated (ISO 639-1, as the model read it) the same way: it is data the model read, so it
   * never enters a durable step output. `finish` keeps it for a VALIDATED verdict only; null clears.
   */
  parkInstructionLanguage(documentId: Uuid, language: string | null): Promise<void>;
  /** Parks the fraud HMAC of a validated passport on its document (CAS on VALIDATING). */
  recordMrzHmac(documentId: string, hmac: string): Promise<void>;
  /** The applicant and the parked HMAC of a document, for the referral step; `undefined` when there is none. */
  referralInput(
    documentId: string,
  ): Promise<{ readonly applicantId: string; readonly icaoMrzHmac: string } | undefined>;
  /** Counts markers under the applicant's advisory lock and inserts this call's marker when it fits (`OK`). */
  meterDocument(documentId: string, idempotencyKey: string): Promise<MeterVerdict>;
  /** Persists the verdict (ONE row lock on the document, no application lock: see `link`). */
  finish(input: FinishInput): Promise<FinishOutcome>;
  /**
   * Links a VALIDATED document to the checklist items of its slot group and moves every application whose mandatory items are
   * now all validated to READY_TO_SUBMIT (L4 ascending -> slot group -> items). A separate transaction from `finish` ON PURPOSE:
   * Stage 6 `decision` locks applications first and documents second, so a writer that held a document and then asked for
   * applications would close a cycle. Idempotent: replaying it changes nothing.
   */
  link(documentId: string): Promise<{ readonly readyApplicationIds: readonly Uuid[] }>;
  /** A VALIDATED document whose effects (link, passport reconcile) have not completed: a run died between the verdict and them. */
  effectsPending(documentId: string): Promise<boolean>;
  /**
   * Applications in READY_TO_SUBMIT that own a checklist item of the document's slot group: on an effects re-drive `link` reports
   * only the applications IT moved, so one a lost run already moved is found here (reviewer L-3).
   */
  readyApplications(documentId: string): Promise<readonly Uuid[]>;
  /** Records that the effects of a VALIDATED document ran to the end. */
  markEffectsDone(documentId: string): Promise<void>;
}

/** The vision model, blind: it receives a raster and the DECLARED class only, never a name or a date of birth. */
export interface DocVlmPort {
  read(args: {
    readonly idempotencyKey: string;
    readonly declaredClass: string;
    readonly slot: string;
    readonly images: readonly PageImage[];
  }): Promise<VlmOutcome>;
}

export interface EssayModelPort {
  review(args: {
    readonly idempotencyKey: string;
    readonly programme: Readonly<Record<string, unknown>>;
    readonly draft: string;
  }): Promise<
    | { readonly kind: 'RESULT'; readonly result: EssayReviewResult }
    | { readonly kind: 'UNAVAILABLE'; readonly detail: string }
  >;
}

/** The decision of a validated passport on the referral rewards (commerce implements it; the vault never imports commerce). */
export interface MrzReferralPort {
  reconcile(input: {
    readonly applicantId: string;
    readonly icaoMrzHmac: string;
    readonly pepperVersion: number;
  }): Promise<{
    readonly recorded: boolean;
    readonly duplicate: boolean;
    readonly available: number;
    readonly held: number;
    readonly clawedBack: number;
  }>;
}
