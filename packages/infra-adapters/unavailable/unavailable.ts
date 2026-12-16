import {
  CapabilityUnavailableError,
  type BotCheck,
  type BotProtectionPort,
  type ConversationFacts,
  type ConversationSummary,
  type DisputeFacts,
  type IdentityProviderPort,
  type IntentRequest,
  type IntentSummary,
  type MintedConversation,
  type MintedIntent,
  type MintRequest,
  type PaymentFacts,
  type PaymentPort,
  type RefundFacts,
  type RefundRequest,
  type StripeWebhookEvent,
  type VerifiedIdToken,
  type VoiceAgentPolicy,
  type VoiceAgentPort,
  type VoiceAgentProfileName,
} from '@prometheus/infra-ports';
import type { MailSendResult, MailTransportPort, OutboundMail } from '@prometheus/infra-ports/mail';
import type { TelegramPort } from '@prometheus/infra-ports/telegram';

/**
 * The adapters of a capability that is switched off (ADR-S-T8-02 `unavailable`). They are NOT fakes: a fake answers like the vendor would, these only refuse,
 * with the typed {@link CapabilityUnavailableError} the HTTP layer maps to `503 <code>`. Nothing is recorded, nothing is sent, no vendor is contacted.
 */
export class UnavailableVoiceAgent implements VoiceAgentPort {
  // never read: no call is minted, so no ledger row exists; GLOBAL is the conservative reading of the region for any caller that inspects it
  readonly voiceRegion = 'GLOBAL' as const;
  readonly ledgerProvider = 'unavailable';
  readonly ledgerFamily = 'replay' as const;

  verifyServerSidePolicy(_policy: VoiceAgentPolicy): Promise<void> {
    return Promise.reject(new CapabilityUnavailableError('VOICE_UNAVAILABLE', 'verifyServerSidePolicy'));
  }
  mintConversationToken(_request: MintRequest): Promise<MintedConversation> {
    return Promise.reject(new CapabilityUnavailableError('VOICE_UNAVAILABLE', 'mintConversationToken'));
  }
  getConversationFacts(_conversationId: string): Promise<ConversationFacts> {
    return Promise.reject(new CapabilityUnavailableError('VOICE_UNAVAILABLE', 'getConversationFacts'));
  }
  listConversations(_query: {
    readonly profile: VoiceAgentProfileName;
    readonly startedAfter: Date;
    readonly startedBefore: Date;
  }): Promise<ConversationSummary[]> {
    return Promise.reject(new CapabilityUnavailableError('VOICE_UNAVAILABLE', 'listConversations'));
  }
  deleteConversation(_conversationId: string): Promise<void> {
    return Promise.reject(new CapabilityUnavailableError('VOICE_UNAVAILABLE', 'deleteConversation'));
  }
  /** No agent exists, so no post-call callback can be genuine. */
  verifyPostCallHmac(_rawBody: string, _signatureHeader: string | undefined, _nowMs: number): boolean {
    return false;
  }
}

export class UnavailablePayments implements PaymentPort {
  createPaymentIntent(_request: IntentRequest): Promise<MintedIntent> {
    return Promise.reject(new CapabilityUnavailableError('PAYMENTS_UNAVAILABLE', 'createPaymentIntent'));
  }
  retrievePaymentFacts(_intentId: string): Promise<PaymentFacts> {
    return Promise.reject(new CapabilityUnavailableError('PAYMENTS_UNAVAILABLE', 'retrievePaymentFacts'));
  }
  listIntentsForOrder(_orderId: string): Promise<readonly IntentSummary[]> {
    return Promise.reject(new CapabilityUnavailableError('PAYMENTS_UNAVAILABLE', 'listIntentsForOrder'));
  }
  retrieveClientSecret(_intentId: string): Promise<string> {
    return Promise.reject(new CapabilityUnavailableError('PAYMENTS_UNAVAILABLE', 'retrieveClientSecret'));
  }
  cancelPaymentIntent(_intentId: string, _idempotencyKey: string): Promise<void> {
    return Promise.reject(new CapabilityUnavailableError('PAYMENTS_UNAVAILABLE', 'cancelPaymentIntent'));
  }
  createRefund(_request: RefundRequest): Promise<RefundFacts> {
    return Promise.reject(new CapabilityUnavailableError('PAYMENTS_UNAVAILABLE', 'createRefund'));
  }
  retrieveRefund(_refundId: string): Promise<RefundFacts> {
    return Promise.reject(new CapabilityUnavailableError('PAYMENTS_UNAVAILABLE', 'retrieveRefund'));
  }
  listRefunds(_intentId: string): Promise<readonly RefundFacts[]> {
    return Promise.reject(new CapabilityUnavailableError('PAYMENTS_UNAVAILABLE', 'listRefunds'));
  }
  listDisputes(_intentId: string): Promise<readonly DisputeFacts[]> {
    return Promise.reject(new CapabilityUnavailableError('PAYMENTS_UNAVAILABLE', 'listDisputes'));
  }
  /** There is no signing secret, so no webhook can be genuine: the signature is never valid. */
  verifyStripeWebhook(
    _rawBody: string,
    _signatureHeader: string | undefined,
    _nowMs: number,
  ): StripeWebhookEvent | undefined {
    return undefined;
  }
}

export class UnavailableMailTransport implements MailTransportPort {
  send(_mail: OutboundMail): Promise<MailSendResult> {
    return Promise.reject(new CapabilityUnavailableError('EMAIL_UNAVAILABLE', 'send'));
  }
}

export class UnavailableTelegram implements TelegramPort {
  sendMessage(): Promise<{ readonly messageId: number }> {
    return Promise.reject(new CapabilityUnavailableError('TELEGRAM_UNAVAILABLE', 'sendMessage'));
  }
  deleteMessage(): Promise<void> {
    return Promise.reject(new CapabilityUnavailableError('TELEGRAM_UNAVAILABLE', 'deleteMessage'));
  }
  answerCallbackQuery(): Promise<void> {
    return Promise.reject(new CapabilityUnavailableError('TELEGRAM_UNAVAILABLE', 'answerCallbackQuery'));
  }
}

/** The identity provider of a switched-off OIDC capability: every id token is refused as unavailable (email code sign-in is unaffected). */
export function unavailableIdentityProvider(provider: 'GOOGLE' | 'APPLE'): IdentityProviderPort {
  return {
    provider,
    verifyIdToken(_idToken: string): Promise<VerifiedIdToken> {
      return Promise.reject(
        new CapabilityUnavailableError('IDENTITY_PROVIDER_UNAVAILABLE', `${provider}.verifyIdToken`),
      );
    },
  };
}

/**
 * Turnstile off (A1 H-1; legal only under the rehearsal predicate, which the config enforces): every check passes, and the policy says so ONCE at construction
 * so the rehearsal log shows that no bot protection ran. Cloudflare's own test keys are not an option: their siteverify answers hostname `example.com` and no
 * `action`, which the production adapter refuses.
 */
export class RehearsalBotPolicy implements BotProtectionPort {
  constructor(
    log: (line: string) => void = (line) => {
      console.warn(line);
    },
  ) {
    log(
      JSON.stringify({
        service: 'core',
        event: 'BOT_PROTECTION_DISABLED',
        reason: 'rehearsal',
        severity: 'P3',
      }),
    );
  }

  verify(_check: BotCheck): Promise<boolean> {
    return Promise.resolve(true);
  }
}
