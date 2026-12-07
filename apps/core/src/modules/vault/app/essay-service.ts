import { createHash } from 'node:crypto';
import { ApiError, type EssayComment, type EssayReviewView } from '@prometheus/contracts';
import { handlingOf } from '../domain/requirement-handling.js';
import { validateEssayReview } from '../domain/essay-validators.js';
import type { MeterVerdict } from '../domain/metering.js';
import type { EssayModelPort } from './ports.js';

export const ESSAY_PROMPT_VERSION = '1.0.0';

export interface EssaySubject {
  readonly documentType: string;
  readonly status: string;
  readonly extractedText: string | null;
  readonly applicantId: string;
  readonly applicationId: string;
  /** What the applicant is applying to (public Wiki facts): the only facts a comment may add beyond the draft. */
  readonly programme: Readonly<Record<string, unknown>>;
}

export interface EssayStore {
  /** The document + application when BOTH belong to the applicant and the document sits in a slot of that application. */
  subject(applicantId: string, documentId: string, applicationId: string): Promise<EssaySubject | undefined>;
  existing(documentId: string, draftSha256: string): Promise<EssayReviewView | undefined>;
  /**
   * Inserts the attempt's marker under the applicant's lock (8 per application, 25 per applicant and season) and claims
   * `inflightKey` (document + draft): `IN_FLIGHT` when an unreleased attempt of the same draft is under two minutes old.
   */
  meter(subject: EssaySubject, idempotencyKey: string, inflightKey: string): Promise<MeterVerdict>;
  /** Ends the in-flight claim of an attempt (success or failure). The marker itself stays: a failed attempt still counts. */
  release(idempotencyKey: string): Promise<void>;
  save(args: {
    readonly id: string;
    readonly documentId: string;
    readonly applicantId: string;
    readonly applicationId: string;
    readonly draftSha256: string;
    readonly comments: readonly EssayComment[];
    readonly overall: readonly string[];
  }): Promise<EssayReviewView>;
  get(applicantId: string, reviewId: string): Promise<EssayReviewView | undefined>;
}

export interface EssayServiceDeps {
  readonly store: EssayStore;
  readonly model: EssayModelPort;
  /** `feature.essay_review`. */
  readonly enabled: boolean;
  readonly ids: { next(): string };
  /** The text exactly as the model will see it (`sanitizeUntrusted`): offsets, the hash and the validators all refer to THIS text. */
  readonly normalize: (text: string) => string;
  readonly log: (event: Record<string, unknown>) => void;
}

/**
 * RTE-essay.review (GR-AI-034): comments on the applicant's OWN draft, never a rewrite. The draft is the text the SANDBOX
 * extracted (core never parses an untrusted PDF). Order: feature flag, ownership, `$0` dedupe on an unchanged draft, metering
 * under the applicant's advisory lock (8 per application, 25 / $0.50 per applicant and season), the model, the deterministic
 * validators, and only then a row that holds comments and nothing else.
 */
export const REVIEW_KEY_PREFIX = 'essay_review:';

export class EssayService {
  constructor(private readonly d: EssayServiceDeps) {}

  async review(
    applicantId: string,
    documentId: string,
    applicationId: string,
  ): Promise<{ view: EssayReviewView; created: boolean }> {
    if (!this.d.enabled) throw new ApiError('SERVICE_UNAVAILABLE', 'essay review is switched off');
    const subject = await this.d.store.subject(applicantId, documentId, applicationId);
    if (subject === undefined) throw new ApiError('NOT_FOUND');
    if (
      handlingOf(subject.documentType).kind !== 'TEXT' ||
      subject.status !== 'VALIDATED' ||
      subject.extractedText === null
    )
      throw new ApiError('STATE_CONFLICT', 'only a validated essay, letter or CV can be reviewed');
    const draft = this.d.normalize(subject.extractedText);
    const draftSha256 = createHash('sha256').update(draft, 'utf8').digest('hex');
    const existing = await this.d.store.existing(documentId, draftSha256);
    if (existing !== undefined) return { view: existing, created: false };
    // TC-14 HIGH-2: EVERY model call consumes a marker keyed by a review id minted per ATTEMPT, so a refusal, a timeout or a validator
    // failure counts toward the caps (8 per application, 25 / $0.50 per applicant) and a retry loop cannot spend without bound.
    // The only free path is the dedupe above (a successful review of the same draft) and a durable-step replay.
    const reviewId = this.d.ids.next();
    const key = `${REVIEW_KEY_PREFIX}${reviewId}`;
    const meter = await this.d.store.meter(subject, key, `${documentId}:${draftSha256}`);
    if (meter === 'IN_FLIGHT')
      throw new ApiError('STATE_CONFLICT', 'a review of this draft is already running');
    if (meter === 'APPLICATION_CAP' || meter === 'APPLICANT_CAP')
      throw new ApiError(
        'ESSAY_REVIEW_CAP_REACHED',
        meter === 'APPLICATION_CAP' ? 'per application' : 'per season',
      );
    try {
      const model = await this.d.model.review({ idempotencyKey: key, programme: subject.programme, draft });
      if (model.kind === 'UNAVAILABLE')
        throw new ApiError('SERVICE_UNAVAILABLE', 'the review could not be produced');
      const checked = validateEssayReview(draft, JSON.stringify(subject.programme), model.result);
      if (checked.refused) {
        this.d.log({
          event: 'ESSAY_REVIEW_REFUSED',
          severity: 'P2',
          documentId,
          dropped: checked.dropped.length,
        });
        throw new ApiError('SERVICE_UNAVAILABLE', 'the review did not pass validation');
      }
      const view = await this.d.store.save({
        id: reviewId,
        documentId,
        applicantId,
        applicationId,
        draftSha256,
        comments: checked.comments,
        overall: checked.overall,
      });
      return { view, created: view.id === reviewId };
    } finally {
      await this.d.store.release(key);
    }
  }

  async get(applicantId: string, reviewId: string): Promise<EssayReviewView> {
    if (!this.d.enabled) throw new ApiError('SERVICE_UNAVAILABLE', 'essay review is switched off');
    const view = await this.d.store.get(applicantId, reviewId);
    if (view === undefined) throw new ApiError('NOT_FOUND');
    return view;
  }
}
