import type { TelegramPort } from '@prometheus/infra-ports/telegram';
import { MAX_QUESTION_CHARS, type CounselorService } from '../modules/counselor/index.js';
import type { CounselorTurnPort } from '../modules/msg/index.js';

/**
 * The linked Telegram text ingress of the counselor (TC-19 F-26 / F-12): the msg module hands over the already-scrubbed text of a linked,
 * eligible chat behind `CounselorTurnPort`; the reply goes back through the student bot. The reply is stored BEFORE it is sent, so a retry of
 * the same update (a failed send, a crashed process) re-sends the stored reply and never makes a second model call. A turn that is
 * throttled or owned by a human is answered with nothing: no static copy exists for it (UPSTREAM_FLAGS).
 */
export class TelegramCounselor implements CounselorTurnPort {
  constructor(
    private readonly service: CounselorService,
    private readonly telegram: TelegramPort,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async handleTurn(turn: Parameters<CounselorTurnPort['handleTurn']>[0]): Promise<void> {
    const result = await this.service.answerTurn({
      applicantId: turn.applicantId,
      channel: 'TELEGRAM',
      inboundKey: turn.inboundKey,
      locale: turn.locale,
      // a Telegram message may be up to 4,096 characters; the counselor takes the first 1,000 (nothing is quoted back)
      scrubbedText: [...turn.scrubbedText].slice(0, MAX_QUESTION_CHARS).join(''),
    });
    if (result.kind === 'REPLY') {
      await this.telegram.sendMessage(turn.chatId, result.text);
      return;
    }
    this.log({
      event: result.kind === 'TAKEOVER' ? 'COUNSELOR_TELEGRAM_TAKEOVER' : 'COUNSELOR_TELEGRAM_THROTTLED',
      ...(result.kind === 'THROTTLED' ? { reason: result.reason } : {}),
    });
  }
}
