import { z } from 'zod';
import type { Locale } from './ports.js';
import type { CallbackAction, AccountDirectory } from './telegram-ports.js';
import { signCallbackData } from '../domain/callback-data.js';
import { MUTE_TOKEN_TTL_MS, signMuteToken, verifyMuteToken } from '../domain/mute-token.js';
import { copyText, renderCopy } from '@prometheus/copy';
import type { TelegramPort } from '@prometheus/infra-ports/telegram';

/** The three answers of the "why mute" prompt; only a decision (ACCEPTED / REJECTED) changes anything beyond the mute itself. */
export const MuteOutcomeSchema = z.enum(['ACCEPTED', 'REJECTED', 'STILL_WAITING']);
export type MuteOutcome = z.infer<typeof MuteOutcomeSchema>;

/**
 * What msg asks of the application module (composition adapts it; msg never imports a module). The first call mutes at once and for good,
 * whatever the outcome says (F-32: the first tap mutes even when the optional answer is skipped). `NOT_FOUND`: the application is gone.
 */
export interface ReminderMutePort {
  mute(applicationId: string, outcome: 'ACCEPTED' | 'REJECTED' | undefined): Promise<'MUTED' | 'NOT_FOUND'>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** An application id as a 22-character URL-safe payload (callback payloads hold at most 23). */
const toPayload = (applicationId: string): string =>
  Buffer.from(applicationId.replaceAll('-', ''), 'hex').toString('base64url');
function fromPayload(payload: string): string | undefined {
  const raw = Buffer.from(payload, 'base64url');
  if (raw.length !== 16 || raw.toString('base64url') !== payload) return undefined;
  const h = raw.toString('hex');
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  return UUID.test(id) ? id : undefined;
}

export const MUTE_ACTION = 'mute';

/**
 * The reminder mute (TC-19 F-32): ONE use case behind two doors. The public route takes the signed e-mail token; the Telegram door is a signed
 * inline button (`mute:<application>:<expiry>:<mac>`, bound to the applicant it was sent to). Both end in {@link ReminderMutePort.mute}.
 */
export class ReminderMute {
  private port: ReminderMutePort | undefined;

  constructor(
    private readonly d: {
      readonly muteKey: Buffer;
      readonly callbackKey: Buffer;
      readonly now: () => Date;
      readonly telegram: TelegramPort;
      readonly accounts: Pick<AccountDirectory, 'findChatByApplicant'>;
      readonly log: (event: Record<string, unknown>) => void;
    },
  ) {}

  /** Late binding: the application module is composed after msg (it enqueues into msg's outbox). */
  bind(port: ReminderMutePort): void {
    if (this.port !== undefined) throw new Error('reminder mute is already bound');
    this.port = port;
  }

  private get target(): ReminderMutePort {
    if (this.port === undefined) throw new Error('reminder mute is not bound');
    return this.port;
  }

  /** The e-mail link's token (the link itself needs copy that does not exist yet: UPSTREAM). */
  mintToken(applicationId: string): string {
    return signMuteToken(this.d.muteKey, {
      applicationId,
      expiresAt: new Date(this.d.now().getTime() + MUTE_TOKEN_TTL_MS),
    });
  }

  async muteByToken(token: string, outcome: MuteOutcome | undefined): Promise<'MUTED' | 'INVALID'> {
    const claims = verifyMuteToken(this.d.muteKey, token, this.d.now());
    if (claims === undefined) return 'INVALID';
    // STILL_WAITING only mutes; a decision is applied by the application module under its own CAS
    const result = await this.target.mute(
      claims.applicationId,
      outcome === 'ACCEPTED' || outcome === 'REJECTED' ? outcome : undefined,
    );
    return result === 'MUTED' ? 'MUTED' : 'INVALID';
  }

  /** The action a verified `mute:` button runs. The applicant is the one the button was signed for; the payload names the application. */
  callbackAction(): CallbackAction {
    return async ({ payload }) => {
      const applicationId = fromPayload(payload);
      if (applicationId === undefined) {
        this.d.log({ event: 'TELEGRAM_MUTE_PAYLOAD_REFUSED', severity: 'P3' });
        return;
      }
      await this.target.mute(applicationId, undefined);
    };
  }

  /**
   * Pushes the portal-check reminder to the applicant's Telegram chat with the 1-tap mute button (`msg.portal_check_mute_btn`).
   * `false` when no chat is linked (the e-mail reminder is the channel then).
   */
  async pushPortalCheck(input: {
    readonly applicantId: string;
    readonly applicationId: string;
    readonly locale: Locale;
    readonly universityName: string;
    readonly portalUrl: string;
  }): Promise<boolean> {
    const chat = await this.d.accounts.findChatByApplicant(input.applicantId);
    if (chat === null) return false;
    const expires = new Date(this.d.now().getTime() + MUTE_TOKEN_TTL_MS);
    await this.d.telegram.sendMessage(
      chat.chatId,
      renderCopy(
        input.locale,
        'msg.portal_check_reminder',
        { university_name: input.universityName, uni_portal_url: input.portalUrl },
        { escape: 'none' },
      ),
      {
        inlineKeyboard: [
          [
            {
              text: copyText(input.locale, 'msg.portal_check_mute_btn'),
              callbackData: signCallbackData(
                this.d.callbackKey,
                input.applicantId,
                MUTE_ACTION,
                toPayload(input.applicationId),
                expires,
              ),
            },
          ],
        ],
      },
    );
    return true;
  }
}
