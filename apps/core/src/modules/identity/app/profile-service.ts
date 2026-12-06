import {
  ApiError,
  type AccountConsentsRequest,
  type Locale,
  type ProfileCompletionRequest,
  type ProfileUpdateRequest,
} from '@prometheus/contracts';
import { copySha256 } from '@prometheus/copy';
import type { RateLimitPort } from '@prometheus/infra-ports';
import type { ClockPort } from '@prometheus/kernel';
import { CONSENT_COPY_KEY, decideProfileCompletion } from '../domain/profile-completion.js';
import { sha256Hex, type IdentityCrypto } from './crypto.js';
import type { AccountCleanupHook, AccountEraser, ApplicantRow, IdentityStore } from './ports.js';

/**
 * 15s Profile Gate completion, profile edits, consents, Telegram link and U-2 deletion (ENG-T3 §3.3-§3.4).
 */
export interface ProfileServiceDeps {
  readonly store: IdentityStore;
  readonly crypto: IdentityCrypto;
  readonly rateLimit: RateLimitPort;
  readonly clock: ClockPort;
  readonly cleanupHooks: readonly AccountCleanupHook[];
  /** The payment side of U-2 (see {@link AccountEraser}). */
  readonly eraser: AccountEraser;
}

export const TELEGRAM_LINK_TTL_MS = 15 * 60_000;
export const TELEGRAM_BOT_URL = 'https://t.me/PrometheusEduBot';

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
      minor_notice_copy_key: 'auth.signup.minor_notice',
      minor_notice_copy_sha256: copySha256(l, 'auth.signup.minor_notice'),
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
            noticeCopyKey: 'auth.signup.minor_notice',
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
        ? copySha256(request.preferred_language, 'auth.signup.minor_notice')
        : null,
      consents: decision.consents,
    });
    if (!done) throw new ApiError('STATE_CONFLICT', 'profile already completed');
    return profileView(await this.applicant(applicantId));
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
    await this.deps.store.appendConsents(applicantId, records);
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
    return { deep_link: `${TELEGRAM_BOT_URL}?start=${token}`, expires_at: expiresAt.toISOString() };
  }

  /**
   * U-2 (5 / 15 min per applicant): the eraser's `prepare` first (D1, quotes, D2, D3a: refusals before anything is
   * destroyed), then the cleanup hooks (vendor data), then the atomic erasure (D3b) with identity's SECURITY DEFINER
   * cascade (S1: no GUC, no direct DELETE) executed inside the eraser's transaction.
   */
  async deleteAccount(applicantId: string): Promise<void> {
    const limit = await this.deps.rateLimit.hit(`account-delete:${applicantId}`, 5, 900);
    if (!limit.allowed)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: limit.retryAfterSeconds });
    await this.deps.eraser.prepare(applicantId);
    for (const hook of this.deps.cleanupHooks) await hook.run(applicantId);
    const deleted = await this.deps.eraser.finalize(applicantId, (trx) =>
      this.deps.store.eraseIn(trx, applicantId),
    );
    if (!deleted) throw new ApiError('UNAUTHENTICATED');
  }
}
