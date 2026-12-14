import { randomUUID } from 'node:crypto';
import {
  ApiError,
  CounselorHistoryQuery,
  CounselorHistoryResponse,
  CounselorMessageRequest,
} from '@prometheus/contracts';
import { readBody } from '../../../http/body.js';
import { principal, type RouteSpec } from '../../../http/context.js';
import type { CounselorService } from '../app/counselor-service.js';
import type {
  CounselorFactsPort,
  CounselorFeedbackPort,
  CounselorHistoryReader,
  HistoryRow,
} from '../app/ports.js';
import { MAX_QUESTION_CHARS } from '../domain/turn-input.js';

const THROTTLE_DETAIL = {
  BURST: 'COUNSELOR_BURST',
  DAILY_TURN_CAP: 'COUNSELOR_DAILY_CAP',
  PREPAY_LIFETIME_CAP: 'COUNSELOR_PREPAY_CAP',
} as const;

/** The student's own `Idempotency-Key` makes a retry return the stored reply; without one every request is its own turn. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `POST /api/v1/counselor/messages` (`aud=app`, profile-gated). The applicant is the authenticated principal; the body names nothing else. The
 * question is PII-scrubbed here, before the database and before anything that could reach a model.
 */
export function counselorRoutes(deps: {
  readonly service: CounselorService;
  readonly history: CounselorHistoryReader;
  readonly facts: Pick<CounselorFactsPort, 'language'>;
  /** The PII scrubber (the msg module's), applied before the database and before anything that could reach a model. */
  readonly scrub: (text: string) => string;
  /** The feedback engine's offer for the answer just given (`_feedback_prompt`); absent = never. */
  readonly feedback?: CounselorFeedbackPort;
}): RouteSpec[] {
  return [
    {
      // docs/05: the unified web / Telegram conversation, the applicant's own, newest first; the role of a message is derived from its direction, a static-copy message is SYSTEM
      method: 'GET',
      path: '/api/v1/counselor/messages',
      audience: 'app',
      handler: async (c) => {
        c.header('cache-control', 'no-store');
        const parsed = CounselorHistoryQuery.safeParse(c.req.query());
        if (!parsed.success)
          throw new ApiError('VALIDATION_FAILED', 'bad query', {
            status: 422,
            fieldErrors: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
          });
        const { limit, before } = parsed.data;
        const applicantId = principal(c).applicantId;
        const [rows, takeover] = await Promise.all([
          deps.history.readHistory(applicantId, limit + 1, before),
          deps.history.takeoverActive(applicantId),
        ]);
        const page = rows.slice(0, limit);
        return c.json(
          CounselorHistoryResponse.parse({
            messages: page.map(historyMessage),
            next_before: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
            takeover: { active: takeover },
          }),
        );
      },
    },
    {
      method: 'POST',
      path: '/api/v1/counselor/messages',
      audience: 'app',
      bodyLimitBytes: 8 * 1024,
      handler: async (c) => {
        const { applicantId, sessionId } = principal(c);
        const body = await readBody(c, CounselorMessageRequest);
        if ([...body.message].length > MAX_QUESTION_CHARS)
          throw new ApiError('VALIDATION_FAILED', 'the question is longer than 1,000 characters', {
            status: 422,
            fieldErrors: [{ path: 'message', message: 'too_long' }],
          });
        const header = c.req.header('idempotency-key');
        const key = header !== undefined && UUID.test(header) ? header.toLowerCase() : randomUUID();
        const result = await deps.service.answerTurn({
          applicantId,
          channel: 'WEB',
          inboundKey: `web:in:${applicantId}:${key}`,
          locale: await deps.facts.language(applicantId),
          scrubbedText: deps.scrub(body.message),
          globalPrivacyControl: c.req.header('sec-gpc') === '1',
        });
        switch (result.kind) {
          case 'REPLY': {
            // the offer is a courtesy: the answer is already stored and paid for, so a failing feedback engine never fails it
            const prompt = await Promise.resolve(
              deps.feedback?.promptFor({
                applicantId,
                sessionId,
                messageId: result.messageId,
                result: result.result,
              }) ?? null,
            ).catch(() => null);
            return c.json({
              reply: result.text,
              is_ai_generated: result.isAiGenerated,
              claim_validator_result: result.result,
              ai_disclosure: result.disclosure,
              human_takeover: false,
              ...(prompt === null ? {} : { _feedback_prompt: prompt }),
            });
          }
          case 'TAKEOVER':
            return c.json({
              reply: null,
              is_ai_generated: false,
              claim_validator_result: 'NOT_APPLICABLE',
              ai_disclosure: null,
              human_takeover: true,
            });
          case 'IN_FLIGHT':
            throw new ApiError(
              'IDEMPOTENCY_IN_PROGRESS',
              'this Idempotency-Key is still being answered; retry in a moment',
              {
                retryAfterSeconds: result.retryAfterSeconds,
              },
            );
          case 'THROTTLED':
            throw new ApiError('RATE_LIMITED', THROTTLE_DETAIL[result.reason], {
              retryAfterSeconds: result.retryAfterSeconds,
            });
        }
      },
    },
  ];
}

const ROLE_OF_DIRECTION: Readonly<Record<string, 'STUDENT' | 'AI' | 'STAFF' | 'SYSTEM'>> = {
  INBOUND: 'STUDENT',
  OUTBOUND_AI: 'AI',
  OUTBOUND_HUMAN: 'STAFF',
};

function historyMessage(r: HistoryRow) {
  const grounded = Array.isArray(r.grounded) ? (r.grounded as unknown[]) : [];
  return {
    id: r.id,
    role: ROLE_OF_DIRECTION[r.direction] ?? 'SYSTEM',
    channel: r.channel,
    text: r.text,
    is_ai_generated: r.isAiGenerated,
    claim_validator_result: r.claimValidatorResult,
    sources: grounded.flatMap((g) => {
      const s = g as { kind?: unknown; nodeId?: unknown; version?: unknown };
      return typeof s.kind === 'string' && typeof s.nodeId === 'string' && typeof s.version === 'number'
        ? [{ kind: s.kind, node_id: s.nodeId, version: s.version }]
        : [];
    }),
    created_at: r.createdAt.toISOString(),
  };
}
