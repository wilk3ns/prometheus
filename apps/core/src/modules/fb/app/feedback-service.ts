import {
  ApiError,
  FeedbackSubjectType,
  type FeedbackEligibilityRequest,
  type FeedbackEligibilityResponse,
  type FeedbackPromptView,
  type EnrichFeedbackRequest,
  type FeedbackSuppressionReason,
  type ImplicitSignalRequest,
  type ParentFeedbackRequest,
  type SubmitFeedbackRequest,
} from '@prometheus/contracts';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import type { RateLimitPort } from '@prometheus/infra-ports';
import { scrubFeedbackComment, scrubFeedbackRoute } from '../domain/comment.js';
import { decideFatigue, recordDismiss, recordPrompt, type FatigueSuppression } from '../domain/fatigue.js';
import {
  PARENT_TOKEN_TTL_SECONDS,
  PARENT_TOKEN_WINDOW_SECONDS,
  isParentTokenShape,
  newParentToken,
  parentTokenSha256,
} from '../domain/parent-token.js';
import { PROMPT_TTL_SECONDS, signPrompt, verifyPrompt } from '../domain/prompt-token.js';
import { counselorReplyRatable, sacredSuppression } from '../domain/sacred-path.js';
import type {
  FeedbackStore,
  ParentOrderPort,
  SacredFactsPort,
  SessionPromptGate,
  StoredFeedback,
  SubjectOwnershipPort,
} from './ports.js';

export interface FeedbackServiceDeps {
  readonly store: FeedbackStore;
  readonly sacred: SacredFactsPort;
  readonly subjects: SubjectOwnershipPort;
  readonly parents: ParentOrderPort;
  readonly sessionGate: SessionPromptGate;
  readonly rateLimit: RateLimitPort;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  /** HMAC key of the signed prompts (a secret). */
  readonly promptKey: string;
  /** The active admission season (a season-long dismissal ends with it). */
  readonly seasonCode: string;
}

/** The surface the counselor's replies are rated on. */
export const COUNSELOR_REPLY_SURFACE = 'counselor.reply';

const SUBMIT_LIMIT_PER_MINUTE = 20;
/** Tokens one paid pay link may mint per rolling `PARENT_TOKEN_WINDOW_SECONDS` (by creation time: the purge of old rows cannot reopen the cap). */
export const PARENT_TOKENS_PER_ORDER = 5;
const PARENT_LIMIT_PER_MINUTE = 10;

/**
 * The feedback engine (ENG-T6 5.2 `fb`, FIN-FB-01: it spends nothing, there is no model call anywhere in it). A prompt is OFFERED only when
 * the sacred paths and the anti-fatigue rules allow it, and the offer is a token the server signs for that applicant and that subject; every
 * other call needs such a token or proves ownership, and every failure to prove it is the same 404.
 */
export class FeedbackService {
  constructor(private readonly d: FeedbackServiceDeps) {}

  /** `POST /feedback/eligibility`: may this surface ask now? A prompt is signed (and counted against the fatigue rules) only when it may. */
  async eligibility(
    applicantId: string,
    sessionId: string,
    req: FeedbackEligibilityRequest,
  ): Promise<FeedbackEligibilityResponse> {
    if (!(await this.d.subjects.owns(applicantId, req.subject_type, req.target_id)))
      throw new ApiError('NOT_FOUND');
    const outcome = await this.offer(applicantId, sessionId, {
      subjectType: req.subject_type,
      targetId: req.target_id,
      surfaceCode: req.surface_code,
      afterServerError: req.after_error === true,
    });
    return outcome.prompt === null
      ? { eligible: false, prompt: null, suppressed_reason: outcome.reason }
      : { eligible: true, prompt: outcome.prompt, suppressed_reason: null };
  }

  /**
   * The prompt that rides a counselor answer (`_feedback_prompt`): `null` for a handover, a static fallback or a block (sacred path), and for
   * every fatigue or sacred-path suppression. The answer was just stored for this applicant, so ownership is already proven.
   */
  async counselorReplyPrompt(args: {
    readonly applicantId: string;
    readonly sessionId: string;
    readonly messageId: string | null;
    readonly result: string;
  }): Promise<FeedbackPromptView | null> {
    if (args.messageId === null || !counselorReplyRatable(args.result)) return null;
    const outcome = await this.offer(args.applicantId, args.sessionId, {
      subjectType: 'COUNSELOR_REPLY',
      targetId: args.messageId,
      surfaceCode: COUNSELOR_REPLY_SURFACE,
      afterServerError: false,
    });
    return outcome.prompt;
  }

  private async offer(
    applicantId: string,
    sessionId: string,
    s: {
      readonly subjectType: FeedbackSubjectType;
      readonly targetId: string;
      readonly surfaceCode: string;
      readonly afterServerError: boolean;
    },
  ): Promise<
    | { readonly prompt: FeedbackPromptView; readonly reason: null }
    | { readonly prompt: null; readonly reason: FeedbackSuppressionReason }
  > {
    const now = this.d.clock.now();
    const facts = await this.d.sacred.read(applicantId, now);
    // no subject is exempt: before the first paid order nobody is asked anything (the parent's receipt page has its own flow, which demands the PAID link)
    const sacred = sacredSuppression({ ...facts, afterServerError: s.afterServerError });
    if (sacred !== null) return { prompt: null, reason: sacred };
    // the cheap, shared check first: a session that was already asked is not asked again, and nothing is written for it
    if (!(await this.d.sessionGate.claim(sessionId))) return { prompt: null, reason: 'SESSION_LIMIT' };
    let reason: FatigueSuppression | null;
    try {
      reason = await this.d.store.withFatigue(applicantId, (state) => {
        const suppressed = decideFatigue(state, s.surfaceCode, this.d.seasonCode, now);
        return suppressed === null
          ? { next: recordPrompt(state, s.surfaceCode, this.d.seasonCode, now), result: null }
          : { next: undefined, result: suppressed };
      });
    } catch (error) {
      await this.d.sessionGate.release(sessionId);
      throw error;
    }
    if (reason !== null) {
      // nothing was offered: the session keeps its one slot for a later surface that may ask
      await this.d.sessionGate.release(sessionId);
      return { prompt: null, reason };
    }
    const expiresAt = Math.floor(now.getTime() / 1000) + PROMPT_TTL_SECONDS;
    return {
      reason: null,
      prompt: {
        token: signPrompt(
          {
            applicantId,
            subjectType: s.subjectType,
            targetId: s.targetId,
            surfaceCode: s.surfaceCode,
            expiresAt,
          },
          this.d.promptKey,
        ),
        subject_type: s.subjectType,
        target_id: s.targetId,
        surface_code: s.surfaceCode,
        expires_at: new Date(expiresAt * 1000).toISOString(),
      },
    };
  }

  /** The claims of a prompt of THIS applicant; a forged, expired or foreign token is the uniform 404. */
  private claims(
    applicantId: string,
    token: string,
  ): { readonly subjectType: FeedbackSubjectType; readonly targetId: string; readonly surfaceCode: string } {
    const claims = verifyPrompt(token, this.d.promptKey, Math.floor(this.d.clock.now().getTime() / 1000));
    const subject = FeedbackSubjectType.safeParse(claims?.subjectType);
    if (claims === undefined || claims.applicantId !== applicantId || !subject.success)
      throw new ApiError('NOT_FOUND');
    return { subjectType: subject.data, targetId: claims.targetId, surfaceCode: claims.surfaceCode };
  }

  private async throttle(key: string, limit: number): Promise<void> {
    const rate = await this.d.rateLimit.hit(key, limit, 60);
    if (!rate.allowed)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: rate.retryAfterSeconds });
  }

  /** `POST /feedback`: the answer to an offered prompt. The comment is scrubbed and cut BEFORE the database sees it. The first answer to a subject stands. */
  async submit(applicantId: string, req: SubmitFeedbackRequest): Promise<{ readonly id: string }> {
    await this.throttle(`fb:submit:${applicantId}`, SUBMIT_LIMIT_PER_MINUTE);
    const claims = this.claims(applicantId, req.prompt);
    const stored = await this.d.store.insertEvent({
      id: this.d.ids.next(),
      applicantId,
      orderId: null,
      respondentRole: 'APPLICANT',
      subjectType: claims.subjectType,
      targetId: claims.targetId,
      surfaceCode: claims.surfaceCode,
      sentiment: req.sentiment,
      reasonCodes: req.reason_codes ?? [],
      commentRedacted: scrubFeedbackComment(req.comment),
      route: scrubFeedbackRoute(req.route),
    });
    return { id: stored.id };
  }

  /** `GET /feedback/:id`: the applicant's own record; someone else's and a missing one are the same 404. */
  async get(applicantId: string, id: string): Promise<StoredFeedback> {
    const found = await this.d.store.findEvent(applicantId, id);
    if (found === undefined) throw new ApiError('NOT_FOUND');
    return found;
  }

  /**
   * `PATCH /feedback/:id`: the second layer of the applicant's own answer (reason chips, a note), 15 minutes after it was given. The note is scrubbed and cut BEFORE the database sees it, exactly like
   * the first layer's. Someone else's answer and a missing one are the same 404; a closed window and a comment a moderator removed are a 409 STATE_CONFLICT.
   */
  async enrich(applicantId: string, id: string, req: EnrichFeedbackRequest): Promise<StoredFeedback> {
    await this.throttle(`fb:submit:${applicantId}`, SUBMIT_LIMIT_PER_MINUTE);
    const outcome = await this.d.store.enrichEvent(applicantId, id, {
      ...(req.reason_codes === undefined ? {} : { reasonCodes: req.reason_codes }),
      ...(req.comment === undefined ? {} : { comment: scrubFeedbackComment(req.comment) }),
    });
    if (outcome === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    if (outcome === 'WINDOW_CLOSED') throw new ApiError('STATE_CONFLICT', 'FEEDBACK_ENRICH_WINDOW_CLOSED');
    if (outcome === 'COMMENT_LOCKED') throw new ApiError('STATE_CONFLICT', 'FEEDBACK_COMMENT_REMOVED');
    return this.get(applicantId, id);
  }

  /** `POST /feedback/dismiss`: 7 days, then 30 days, then the season. */
  async dismiss(applicantId: string, token: string): Promise<void> {
    this.claims(applicantId, token);
    const now = this.d.clock.now();
    await this.d.store.withFatigue(applicantId, (state) => ({
      next: recordDismiss(state, this.d.seasonCode, now),
      result: undefined,
    }));
  }

  /** `POST /feedback/implicit`: a behavioural signal (regenerate, copy, abandon, re-ask, escalate, dwell) about a subject the applicant owns. */
  async implicit(applicantId: string, req: ImplicitSignalRequest): Promise<void> {
    await this.throttle(`fb:implicit:${applicantId}`, SUBMIT_LIMIT_PER_MINUTE * 3);
    if (!(await this.d.subjects.owns(applicantId, req.subject_type, req.target_id)))
      throw new ApiError('NOT_FOUND');
    await this.d.store.insertImplicit({
      id: this.d.ids.next(),
      applicantId,
      kind: req.signal_kind,
      subjectType: req.subject_type,
      targetId: req.target_id,
      valueNum: req.value_num ?? null,
    });
  }

  /**
   * `POST /feedback/parent/start`: a parent whose pay link belongs to a PAID order gets a 15-minute, single-use cookie token. A link that is
   * unknown, not paid yet, or revoked is the same 410 as a replay.
   */
  async startParent(ip: string, token: string): Promise<string> {
    await this.throttle(`fb:parent-start:${ip}`, PARENT_LIMIT_PER_MINUTE);
    const order = await this.d.parents.resolve(token);
    if (order === undefined || !order.paid) throw new ApiError('LINK_GONE');
    const fresh = newParentToken();
    // a paid link buys a handful of tokens (one answer is all a parent has): the rest is the same 429 as a flood
    const stored = await this.d.store.insertParentToken({
      sha256: fresh.sha256,
      applicantId: order.applicantId,
      orderId: order.orderId,
      ttlSeconds: PARENT_TOKEN_TTL_SECONDS,
      maxPerOrder: PARENT_TOKENS_PER_ORDER,
      windowSeconds: PARENT_TOKEN_WINDOW_SECONDS,
    });
    if (!stored.stored)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: stored.retryAfterSeconds });
    return fresh.token;
  }

  /** `POST /feedback/parent`: spends the cookie token. A second use, an expired or an unknown token is 410 GONE. The parent's words carry no student data. */
  async submitParent(
    ip: string,
    cookie: string | undefined,
    req: ParentFeedbackRequest,
  ): Promise<{ readonly id: string }> {
    await this.throttle(`fb:parent:${ip}`, PARENT_LIMIT_PER_MINUTE);
    if (cookie === undefined || !isParentTokenShape(cookie)) throw new ApiError('LINK_GONE');
    const spent = await this.d.store.consumeParentToken(parentTokenSha256(cookie));
    if (spent === undefined) throw new ApiError('LINK_GONE');
    const stored = await this.d.store.insertEvent({
      id: this.d.ids.next(),
      applicantId: spent.applicantId,
      orderId: spent.orderId,
      respondentRole: 'PARENT',
      subjectType: 'PARENT_PAY',
      targetId: spent.orderId,
      surfaceCode: 'parent_pay.receipt',
      sentiment: req.sentiment,
      reasonCodes: req.reason_codes ?? [],
      commentRedacted: scrubFeedbackComment(req.comment),
      route: null,
    });
    return { id: stored.id };
  }
}
