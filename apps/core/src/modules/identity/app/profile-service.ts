import {
  ApiError,
  TelegramLinkState,
  type AccountConsentsRequest,
  type Locale,
  type MeView,
  type MinorNoticeAckRequest,
  type MinorNoticeAckResponse,
  type ProfileCompletionRequest,
  type ProfileUpdateRequest,
} from '@prometheus/contracts';
import { copySha256 } from '@prometheus/copy';
import type { RateLimitPort } from '@prometheus/infra-ports';
import type { ClockPort } from '@prometheus/kernel';
import { CONSENT_COPY_KEY, decideProfileCompletion } from '../domain/profile-completion.js';
import { sha256Hex, type IdentityCrypto } from './crypto.js';
import { announceOnce, forgetAnnouncement } from './announce-once.js';
import type {
  AccountCleanupHook,
  AccountEraser,
  ErasureParticipant,
  AfterErasureListener,
  ApplicantRow,
  IdentityStore,
  PendingDeletion,
} from './ports.js';

/**
 * 15s Profile Gate completion, profile edits, consents, Telegram link and U-2 deletion (ENG-T3 §3.3-§3.4).
 */
export interface ProfileServiceDeps {
  readonly store: IdentityStore;
  readonly crypto: IdentityCrypto;
  readonly rateLimit: RateLimitPort;
  readonly clock: ClockPort;
  /** `https://t.me/<bot username>`: the deep link's prefix, built from config. */
  readonly telegramBotUrl: string;
  readonly cleanupHooks: readonly AccountCleanupHook[];
  /** The payment side of U-2 (see {@link AccountEraser}). */
  readonly eraser: AccountEraser;
  /** Run inside the erasure transaction, in order, before identity's own cascade. */
  readonly erasureParticipants: readonly ErasureParticipant[];
  /** Run after a successful erasure (the vault drains its blob-erasure outbox here: ENG-T5 H5). */
  readonly afterErasure: readonly AfterErasureListener[];
  readonly log: (event: Record<string, unknown>) => void;
}

/** Outcome of one WF-21 pass over the paused erasure requests (U-T4-1). */
export interface AutoEraseReport {
  readonly erased: number;
  readonly stillBlocked: number;
  /** Requests the user withdrew between the listing and the erasure: left alone. */
  readonly withdrawn: number;
  readonly failed: number;
}

/** Rows scanned per WF-21 pass, and per page: permanently blocked requests must not starve the cleared ones behind them. */
const AUTO_ERASE_SCAN_CAP = 500;

export const TELEGRAM_LINK_TTL_MS = 10 * 60_000;

const MINOR_NOTICE_COPY_KEY = 'auth.signup.minor_notice';

export function profileView(a: ApplicantRow) {
  return {
    id: a.id,
    full_name_latin: a.fullNameLatin,
    personal_email: a.personalEmail,
    phone_e164: a.phoneE164,
    dob: a.dob,
    citizenship_country: a.citizenshipCountry,
    residence_country: a.residenceCountry,
    preferred_language: a.preferredLanguage,
    preferred_channel: a.preferredChannel,
    status: a.status,
    profile_version: a.profileVersion,
    profile_completed_at: a.profileCompletedAt?.toISOString() ?? null,
  };
}

const consentDescriptor = (
  kind: 'TERMS_PRIVACY' | 'NON_EU_CONFIRM' | 'MARKETING_TELEGRAM' | 'MARKETING_WHATSAPP' | 'MARKETING_EMAIL',
  locale: Locale,
) => {
  const key = CONSENT_COPY_KEY[kind];
  if (key === undefined) throw new RangeError(kind);
  return { kind, copy_key: key, copy_sha256: copySha256(locale, key) };
};

export class ProfileService {
  constructor(private readonly deps: ProfileServiceDeps) {}

  private async applicant(applicantId: string): Promise<ApplicantRow> {
    const a = await this.deps.store.findApplicant(applicantId);
    if (a === undefined) throw new ApiError('UNAUTHENTICATED');
    return a;
  }

  async completionForm(applicantId: string, locale: Locale | undefined) {
    const a = await this.applicant(applicantId);
    const l = locale ?? a.preferredLanguage;
    return {
      locale: l,
      profile_completed: a.profileCompletedAt !== null,
      prefill: {
        full_name_latin: a.fullNameLatin,
        personal_email: a.personalEmail,
        preferred_language: a.preferredLanguage,
      },
      required_consents: [consentDescriptor('TERMS_PRIVACY', l), consentDescriptor('NON_EU_CONFIRM', l)],
      optional_consents: [
        consentDescriptor('MARKETING_TELEGRAM', l),
        consentDescriptor('MARKETING_WHATSAPP', l),
        consentDescriptor('MARKETING_EMAIL', l),
      ],
      minor_notice_copy_key: MINOR_NOTICE_COPY_KEY,
      minor_notice_copy_sha256: copySha256(l, MINOR_NOTICE_COPY_KEY),
    };
  }

  async completeProfile(applicantId: string, request: ProfileCompletionRequest) {
    const limit = await this.deps.rateLimit.hit(`profile-completion:${applicantId}`, 10, 3_600);
    if (!limit.allowed)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: limit.retryAfterSeconds });
    const a = await this.applicant(applicantId);
    if (a.profileCompletedAt !== null) throw new ApiError('STATE_CONFLICT', 'profile already completed');

    const decision = decideProfileCompletion(request, this.deps.clock.now(), (locale, key) =>
      copySha256(locale, key),
    );
    if (!decision.ok) {
      switch (decision.reason) {
        case 'EU_RESIDENCY':
          throw new ApiError('EU_RESIDENCY_NOT_SUPPORTED');
        case 'MINOR_ACK_REQUIRED':
          throw new ApiError('MINOR_NOTICE_ACK_REQUIRED', undefined, {
            noticeCopyKey: MINOR_NOTICE_COPY_KEY,
          });
        case 'CONSENT_INVALID':
          throw new ApiError('CONSENT_INVALID', decision.detail);
      }
    }
    const done = await this.deps.store.completeProfile({
      applicantId,
      fullNameLatin: request.full_name_latin,
      dob: request.dob,
      citizenshipCountry: request.citizenship_country,
      residenceCountry: request.residence_country,
      preferredLanguage: request.preferred_language,
      minorNoticeCopySha256: decision.minor
        ? copySha256(request.preferred_language, MINOR_NOTICE_COPY_KEY)
        : null,
      consents: decision.consents,
    });
    if (!done) throw new ApiError('STATE_CONFLICT', 'profile already completed');
    return profileView(await this.applicant(applicantId));
  }

  /** `GET /me`: the shell's account state (profile done?, analytics switch, pending erasure). */
  async me(applicantId: string): Promise<MeView> {
    const [a, state] = await Promise.all([
      this.applicant(applicantId),
      this.deps.store.accountState(applicantId),
    ]);
    if (state === undefined) throw new ApiError('UNAUTHENTICATED');
    return {
      applicant_id: a.id,
      profile_completed: a.profileCompletedAt !== null,
      analytics_opt_out: state.analyticsOptOut,
      deletion: {
        pending: state.deletionRequestedAt !== null,
        requested_at: state.deletionRequestedAt?.toISOString() ?? null,
      },
      minor_reack_required: state.minorReackRequired,
    };
  }

  async getProfile(applicantId: string) {
    return profileView(await this.applicant(applicantId));
  }

  async updateProfile(applicantId: string, patch: ProfileUpdateRequest) {
    const updated = await this.deps.store.updateProfile(applicantId, {
      ...(patch.full_name_latin === undefined ? {} : { fullNameLatin: patch.full_name_latin }),
      ...(patch.phone_e164 === undefined ? {} : { phoneE164: patch.phone_e164 }),
      ...(patch.preferred_language === undefined ? {} : { preferredLanguage: patch.preferred_language }),
      ...(patch.preferred_channel === undefined ? {} : { preferredChannel: patch.preferred_channel }),
    });
    if (updated === undefined) throw new ApiError('UNAUTHENTICATED');
    return profileView(updated);
  }

  /** `PATCH /me/privacy`: the analytics switch. It restricts or restores only the caller's own analytics; it needs no completed profile. */
  async setAnalyticsOptOut(
    applicantId: string,
    optOut: boolean,
  ): Promise<{ readonly analytics_opt_out: boolean }> {
    if (!(await this.deps.store.setAnalyticsOptOut(applicantId, optOut)))
      throw new ApiError('UNAUTHENTICATED');
    return { analytics_opt_out: optOut };
  }

  /** `POST /me/minor-notice/ack` (ENG-T8 M-10): the only way back from an ops correction that made the student a minor. Nobody can answer for them, and a repeat changes nothing. */
  async acknowledgeMinorNotice(
    applicantId: string,
    request: MinorNoticeAckRequest,
  ): Promise<MinorNoticeAckResponse> {
    if (request.copy_sha256 !== copySha256(request.locale, MINOR_NOTICE_COPY_KEY))
      throw new ApiError(
        'CONSENT_INVALID',
        `MINOR_NOTICE must bind ${MINOR_NOTICE_COPY_KEY} (${request.locale})`,
      );
    await this.deps.store.acknowledgeMinorNotice(applicantId, {
      kind: 'MINOR_NOTICE',
      granted: true,
      copyKey: MINOR_NOTICE_COPY_KEY,
      copySha256: request.copy_sha256,
      locale: request.locale,
    });
    return { minor_reack_required: false };
  }

  /** Marketing grants / withdrawals; each must bind the exact COPY-U1 string shown (append-only history). */
  async updateConsents(applicantId: string, request: AccountConsentsRequest) {
    await this.applicant(applicantId);
    const records = request.consents.map((c) => {
      const key = CONSENT_COPY_KEY[c.kind];
      if (key === undefined || c.copy_key !== key || c.copy_sha256 !== copySha256(request.locale, key)) {
        throw new ApiError('CONSENT_INVALID', `${c.kind} must bind ${key ?? '?'} (${request.locale})`);
      }
      return {
        kind: c.kind,
        granted: c.granted,
        copyKey: key,
        copySha256: c.copy_sha256,
        locale: request.locale,
      };
    });
    if (!(await this.deps.store.appendConsents(applicantId, records)))
      throw new ApiError('MINOR_NOTICE_ACK_REQUIRED', undefined, { noticeCopyKey: MINOR_NOTICE_COPY_KEY });
    const state = await Promise.all(
      (['MARKETING_TELEGRAM', 'MARKETING_WHATSAPP', 'MARKETING_EMAIL'] as const).map(async (kind) => [
        kind,
        (await this.deps.store.latestConsent(applicantId, kind))?.granted ?? false,
      ]),
    );
    return { consents: Object.fromEntries(state) as Record<string, boolean> };
  }

  async telegramLink(applicantId: string) {
    const token = this.deps.crypto.newToken();
    const expiresAt = new Date(this.deps.clock.now().getTime() + TELEGRAM_LINK_TTL_MS);
    await this.deps.store.setTelegramLink(applicantId, sha256Hex(token), expiresAt);
    return { deep_link: `${this.deps.telegramBotUrl}?start=${token}`, expires_at: expiresAt.toISOString() };
  }

  /** Whether the account has a Telegram chat linked (the read behind the Settings row); the chat id itself never leaves. */
  async telegramLinkState(applicantId: string) {
    const linkedAt = await this.deps.store.telegramLinkedAt(applicantId);
    if (linkedAt === undefined) throw new ApiError('UNAUTHENTICATED');
    return TelegramLinkState.parse({ linked: linkedAt !== null, linked_at: linkedAt?.toISOString() ?? null });
  }

  /** Unlink the chat: idempotent (an account with no chat answers the same), the staff reply path then falls back to the web at send time. */
  async telegramUnlink(applicantId: string) {
    await this.deps.store.clearTelegramLink(applicantId);
    return TelegramLinkState.parse({ linked: false, linked_at: null });
  }

  /**
   * U-2 (5 / 15 min per applicant): the eraser's `prepare` first (D1, quotes, D2, D3a: refusals before anything is
   * destroyed), then the cleanup hooks (vendor data), then the atomic erasure (D3b) with identity's SECURITY DEFINER
   * cascade (S1: no GUC, no direct DELETE) executed inside the eraser's transaction, then the after-erasure listeners.
   */
  async deleteAccount(applicantId: string): Promise<void> {
    const limit = await this.deps.rateLimit.hit(`account-delete:${applicantId}`, 5, 900);
    if (!limit.allowed)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: limit.retryAfterSeconds });
    await this.erase(applicantId);
  }

  private async erase(applicantId: string, requirePending = false): Promise<void> {
    await this.deps.eraser.prepare(applicantId, { requirePending });
    for (const hook of this.deps.cleanupHooks) await hook.run(applicantId);
    const deleted = await this.deps.eraser.finalize(applicantId, async (trx) => {
      for (const participant of this.deps.erasureParticipants) await participant.runIn(trx, applicantId);
      return this.deps.store.eraseIn(trx, applicantId);
    });
    if (!deleted) throw new ApiError('UNAUTHENTICATED');
    await this.afterErasure(applicantId);
  }

  /** The listeners run only after the commit; a failing one is reported and left to its own sweep (the data is gone). */
  private async afterErasure(applicantId: string): Promise<void> {
    for (const listener of this.deps.afterErasure) {
      try {
        await listener.run(applicantId);
      } catch {
        this.deps.log({ event: 'AFTER_ERASURE_LISTENER_FAILED', severity: 'P1', listener: listener.name });
      }
    }
  }

  /**
   * U-T4-1 (GDPR Art. 17(1), Art. 12(2)-(3)): an erasure request that was PAUSED by a D3a block (a manual refund still
   * owed) is executed by the system once every block has cleared, so the data subject never has to ask a second time.
   * Run by the 60 s sweep. The P1 `ACCOUNT_DELETE_BLOCK_RESOLVED` is announced once per applicant (M-C-3) for Ops' 24 h
   * confirmation runbook; a request that cannot complete this tick is simply tried again on the next one.
   */
  async autoErasePending(limit = 20): Promise<AutoEraseReport> {
    let erased = 0;
    let stillBlocked = 0;
    let withdrawn = 0;
    let failed = 0;
    let attempted = 0;
    let scanned = 0;
    let cursor: PendingDeletion | undefined;
    // keyset pages: a permanent block at the head of the list never hides the cleared requests behind it
    while (attempted < limit && scanned < AUTO_ERASE_SCAN_CAP) {
      const page = await this.deps.store.listPendingDeletion(limit, cursor);
      if (page.length === 0) break;
      for (const pending of page) {
        cursor = pending;
        scanned += 1;
        if (attempted >= limit) break;
        const { applicantId, firstRequestedAt } = pending;
        if (await this.deps.eraser.isBlocked(applicantId)) {
          stillBlocked += 1;
          forgetAnnouncement('ACCOUNT_DELETE_BLOCK_RESOLVED', applicantId); // a block that comes back re-pages on clearing
          continue;
        }
        attempted += 1;
        announceOnce('ACCOUNT_DELETE_BLOCK_RESOLVED', applicantId, () =>
          this.deps.log({
            event: 'ACCOUNT_DELETE_BLOCK_RESOLVED',
            severity: 'P1',
            applicantId,
            firstRequestedAt: firstRequestedAt.toISOString(),
            daysOpen: Math.floor((this.deps.clock.now().getTime() - firstRequestedAt.getTime()) / 86_400_000),
          }),
        );
        try {
          await this.erase(applicantId, true);
          erased += 1;
          forgetAnnouncement('ACCOUNT_AUTO_ERASE_FAILED', applicantId);
        } catch (error) {
          if (error instanceof ApiError && error.code === 'ACCOUNT_DELETE_PAYMENT_IN_FLIGHT') {
            stillBlocked += 1;
            forgetAnnouncement('ACCOUNT_DELETE_BLOCK_RESOLVED', applicantId);
          } else if (error instanceof ApiError && error.code === 'STATE_CONFLICT') {
            withdrawn += 1;
          } else {
            failed += 1;
            announceOnce('ACCOUNT_AUTO_ERASE_FAILED', applicantId, () =>
              this.deps.log({
                event: 'ACCOUNT_AUTO_ERASE_FAILED',
                severity: 'P1',
                applicantId,
                error: error instanceof Error ? error.name : 'unknown',
              }),
            );
          }
        }
      }
      if (page.length < limit) break;
    }
    return { erased, stillBlocked, withdrawn, failed };
  }

  /** `POST /account/delete-cancel` (U-T4-1): one tap withdraws a paused or pending deletion request. */
  async cancelDeletion(applicantId: string): Promise<{ readonly cancelled: boolean }> {
    return { cancelled: await this.deps.store.cancelDeletion(applicantId) };
  }
}
