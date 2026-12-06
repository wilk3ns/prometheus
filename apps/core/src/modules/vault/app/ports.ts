import type {
  DocumentMime,
  DocumentReasonCode,
  EssayReviewResult,
  PreviewFraming,
} from '@prometheus/contracts';
import type { ApplicantFacts, JudgeConstraints, Verdict, VlmOutcome } from '../domain/document-judge.js';
import type { MeterVerdict } from '../domain/metering.js';

/** One raster the vision model reads. Only the hash keys a cassette; the bytes are sent. */
export interface PageImage {
  readonly mime: 'image/jpeg' | 'image/png';
  readonly base64: string;
  readonly sha256: string;
}

/** What WF-04 knows of one upload when it starts (JSON-safe: a durable step output). */
export interface DocumentWork {
  readonly documentId: string;
  readonly applicantId: string;
  readonly slotGroupId: string;
  readonly documentType: string;
  readonly mime: DocumentMime;
  readonly sizeBytes: number;
  readonly declaredSha256: string;
  readonly quarantineKey: string;
  readonly constraints: JudgeConstraints & { readonly preserve_pades?: boolean | undefined };
  readonly seasonCode: string;
}

/** A previous verdict on the very same bytes of the same applicant and slot type: reused at $0 (no vision call, no metering). */
export interface PriorVerdict {
  readonly status: 'VALIDATED' | 'REJECTED' | 'NEEDS_HUMAN_GLANCE';
  readonly reasons: readonly DocumentReasonCode[];
  readonly expiresOn: string | null;
}

export interface FinishInput {
  readonly work: DocumentWork;
  readonly verdict: Verdict;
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
    readonly extractedText: string | null;
    readonly docClass: string | null;
    readonly classConfidence: number | null;
    readonly reused: boolean;
  };
}

export interface FinishOutcome {
  /** The document reached its verdict now (false: another run of WF-04 got there first). */
  readonly applied: boolean;
}

/** Persistence of WF-04. Every method is one transaction over `app_core`; outputs are JSON-safe. */
export interface ValidationStore {
  /** CAS PENDING -> VALIDATING; a replay of a running validation returns the work again, a finished one `DONE`. */
  begin(documentId: string): Promise<DocumentWork | 'DONE' | 'MISSING'>;
  /** Records the hash pair; `COLLISION` when the same output (or preview) hash was seen on a different input. */
  recordCdr(args: {
    readonly inputSha256: string;
    readonly outSha256: string;
    readonly previewSha256: string | null;
  }): Promise<'RECORDED' | 'COLLISION'>;
  findPrior(
    applicantId: string,
    documentType: string,
    inputSha256: string,
    excludeDocumentId: string,
  ): Promise<PriorVerdict | undefined>;
  applicantFacts(applicantId: string): Promise<ApplicantFacts>;
  /** Counts markers under the applicant's advisory lock and inserts this call's marker when it fits (`OK`). */
  meter(args: {
    readonly subsystem: 'DOC_VLM' | 'ESSAY_REVIEW';
    readonly applicantId: string;
    readonly slotGroupId: string | null;
    readonly applicationId: string | null;
    readonly seasonCode: string;
    readonly idempotencyKey: string;
  }): Promise<MeterVerdict>;
  /** Persists the verdict (ONE row lock on the document, no application lock: see `link`). */
  finish(input: FinishInput): Promise<FinishOutcome>;
  /**
   * Links a VALIDATED document to the checklist items of its slot group and moves every application whose mandatory items are
   * now all validated to READY_TO_SUBMIT (L4 ascending -> slot group -> items). A separate transaction from `finish` ON PURPOSE:
   * Stage 6 `decision` locks applications first and documents second, so a writer that held a document and then asked for
   * applications would close a cycle. Idempotent: replaying it changes nothing.
   */
  link(documentId: string): Promise<{ readonly readyApplicationIds: readonly string[] }>;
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
