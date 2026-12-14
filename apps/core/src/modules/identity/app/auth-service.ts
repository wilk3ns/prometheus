import { ApiError, type Locale, type OidcProvider, type SessionTokens } from '@prometheus/contracts';
import { renderCopy } from '@prometheus/copy';
import {
  IdTokenInvalidError,
  type BotProtectionPort,
  type IdentityProviderPort,
  type RateLimitPort,
} from '@prometheus/infra-ports';
import type { CounterPort, ServerEventPort } from '@prometheus/infra-ports';
import { MailDeliveryError, type MailTransportPort } from '@prometheus/infra-ports/mail';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import { canonicalEmail } from '../domain/email.js';
import { sha256Hex, type IdentityCrypto } from './crypto.js';
import type { AccessTokenPort, ApplicantRow, IdentityStore, SessionSummary } from './ports.js';

/**
 * Sign-in & sessions (ENG-T3 §3.1-§3.2):
 *  - OIDC (Google / Apple): Turnstile -> ID token (signature / iss / aud / exp via IdentityProviderPort) -> the
 *    token's nonce must be a server-minted, unexpired, UNCONSUMED `identity.oidc_nonce` of the same provider
 *    (consumed atomically: replay = 401). Linking to an existing verified-email account never touches the anchor.
 *  - Email: Turnstile + Valkey rate limits (5/h per email HMAC, 10/min per IP); one live challenge per email;
 *    6-digit OTP (scrypt) + 256-bit magic link (SHA-256), 10 min; max 5 attempts then the challenge is dead.
 *  - Sessions: ES256 access JWT (15 min) + opaque refresh token (30 d, SHA-256 at rest) rotated on every use;
 *    presenting a rotated / revoked refresh token revokes the whole family.
 * Every error is a typed ApiError; responses never reveal whether an email has an account.
 */

export const OTP_TTL_MINUTES = 10;
export const OTP_MAX_ATTEMPTS = 5;
export const NONCE_TTL_MS = 10 * 60_000;
export const REFRESH_TTL_MS = 30 * 24 * 3_600_000;

export interface RequestContext {
  readonly ip: string | undefined;
  readonly userAgent: string | undefined;
}

export interface AuthServiceDeps {
  readonly store: IdentityStore;
  readonly crypto: IdentityCrypto;
  readonly tokens: AccessTokenPort;
  readonly providers: Readonly<Record<OidcProvider, IdentityProviderPort>>;
  readonly bot: BotProtectionPort;
  readonly mail: MailTransportPort;
  readonly rateLimit: RateLimitPort;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly appPublicOrigin: string;
  /** Structured sink of the session events (`auth.refresh.grace_used`, `auth.refresh.reuse_detected`): ids and numbers only, never a token or a hash. */
  readonly log?: (event: Readonly<Record<string, unknown>>) => void;
  /** Daily counters of the same two events (`auth:refresh:<event>:<yyyymmdd>`), for the alert on a rising reuse rate. */
  readonly counter?: CounterPort;
  /** Funnel step 2 (`account_registered`): told AFTER the applicant row is committed. Absent in compositions that run no analytics. */
  readonly events?: ServerEventPort;
}

export interface IssuedSession {
  /** The JSON answer for a pure-API client: always carries `refresh_token` (the HTTP adapter omits it for a browser). */
  readonly tokens: SessionTokens;
  /** The refresh token itself: the HTTP adapter puts it in the `__Host-prom_rt` cookie. */
  readonly refreshToken: string;
  readonly refreshExpiresAt: Date;
}

function uaSummary(ua: string | undefined): string | null {
  if (ua === undefined || ua === '') return null;
  // a coarse, length-capped summary is enough to recognise a device in the session list
  return ua.replace(/[^\x20-\x7e]/g, '').slice(0, 256);
}

export class AuthService {
  constructor(private readonly deps: AuthServiceDeps) {}

  private async requireHuman(token: string, ctx: RequestContext, action: string): Promise<void> {
    if (!(await this.deps.bot.verify({ token, remoteIp: ctx.ip, action })))
      throw new ApiError('TURNSTILE_FAILED');
  }

  /**
   * Single-use consumption of the token's `nonce` claim. The store keys a minted nonce by `sha256(raw nonce)`.
   * ENG-T4 §0.2 folded T3 fix (2): Apple's native SDKs send `sha256(raw nonce)` to Apple, so an Apple token may carry
   * the HASHED nonce, which is then the stored key itself; the raw form is accepted as before (Google: raw only).
   */
  private async consumeTokenNonce(provider: OidcProvider, claim: string): Promise<boolean> {
    if (await this.deps.store.consumeNonce(sha256Hex(claim), provider)) return true;
    return (
      provider === 'APPLE' && /^[0-9a-f]{64}$/.test(claim) && this.deps.store.consumeNonce(claim, provider)
    );
  }

  private async limit(key: string, limit: number, windowSeconds: number): Promise<void> {
    const decision = await this.deps.rateLimit.hit(key, limit, windowSeconds);
    if (!decision.allowed) {
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: decision.retryAfterSeconds });
    }
  }

  // ---- OIDC -----------------------------------------------------------------------------------------------

  async mintNonce(
    provider: OidcProvider,
    ctx: RequestContext,
  ): Promise<{ nonce: string; expires_at: string }> {
    // MEDIUM-4: unauthenticated endpoint -> per-IP rate limit (rows are purged by `purgeExpired`)
    await this.limit(`oidc-nonce:ip:${this.deps.crypto.ipHash(ctx.ip ?? 'unknown')}`, 30, 60);
    const nonce = this.deps.crypto.newToken();
    const expiresAt = new Date(this.deps.clock.now().getTime() + NONCE_TTL_MS);
    await this.deps.store.insertNonce(sha256Hex(nonce), provider, expiresAt);
    return { nonce, expires_at: expiresAt.toISOString() };
  }

  async signInWithOidc(
    provider: OidcProvider,
    idToken: string,
    turnstileToken: string,
    ctx: RequestContext,
  ): Promise<IssuedSession> {
    await this.requireHuman(turnstileToken, ctx, 'signin');
    let verified;
    try {
      verified = await this.deps.providers[provider].verifyIdToken(idToken);
    } catch (error) {
      if (error instanceof IdTokenInvalidError) throw new ApiError('OIDC_TOKEN_INVALID');
      throw error;
    }
    if (verified.nonce === undefined || !(await this.consumeTokenNonce(provider, verified.nonce))) {
      throw new ApiError('OIDC_TOKEN_INVALID', 'nonce missing, unknown, expired or already used');
    }

    let applicant = await this.deps.store.findApplicantBySub(provider, verified.subject);
    if (applicant === undefined) {
      if (verified.email === undefined) throw new ApiError('OIDC_TOKEN_INVALID', 'id_token carries no email');
      // HIGH-2: an identity provider that has not verified the address may neither create nor link an account
      if (!verified.emailVerified) throw new ApiError('OIDC_TOKEN_INVALID', 'id_token email is not verified');
      const email = canonicalEmail(verified.email);
      const byEmail = await this.deps.store.findApplicantByEmailHmac(this.deps.crypto.emailHmac(email));
      if (byEmail !== undefined) {
        // link ONLY to a verified-email account, and only through a provider-verified email; anchor untouched
        if (byEmail.emailVerifiedAt === null) {
          throw new ApiError(
            'STATE_CONFLICT',
            'this email belongs to an account that must sign in by email first',
          );
        }
        if (!(await this.deps.store.linkSubject(byEmail.id, provider, verified.subject))) {
          throw new ApiError(
            'STATE_CONFLICT',
            'the account is already linked to another identity of this provider',
          );
        }
        applicant = byEmail;
      } else {
        applicant = await this.createApplicant({
          email,
          anchor: this.deps.crypto.anchorHmac(provider === 'GOOGLE' ? 'g' : 'a', verified.subject),
          emailVerified: true,
          googleSub: provider === 'GOOGLE' ? verified.subject : null,
          appleSub: provider === 'APPLE' ? verified.subject : null,
          language: 'az',
        });
      }
    }
    return this.issueSession(applicant, ctx);
  }

  private async createApplicant(args: {
    email: string;
    anchor: string;
    emailVerified: boolean;
    googleSub: string | null;
    appleSub: string | null;
    language: Locale;
  }): Promise<ApplicantRow> {
    const id = this.deps.ids.next();
    const inserted = await this.deps.store.insertApplicant({
      id,
      personalEmail: args.email,
      emailCanonicalHmac: this.deps.crypto.emailHmac(args.email),
      identityAnchorHmac: args.anchor,
      emailVerifiedAt: args.emailVerified ? this.deps.clock.now() : null,
      googleSub: args.googleSub,
      appleSub: args.appleSub,
      preferredLanguage: args.language,
      fullNameLatin: null,
    });
    if (!inserted) throw new ApiError('STATE_CONFLICT', 'account already exists; sign in again');
    const created = await this.deps.store.findApplicant(id);
    if (created === undefined) throw new Error('applicant vanished after insert');
    this.deps.events?.emit(id, 'account_registered', {
      method: args.googleSub !== null ? 'google' : args.appleSub !== null ? 'apple' : 'email',
    });
    return created;
  }

  // ---- email OTP / magic link ------------------------------------------------------------------------------

  async startEmail(
    emailInput: string,
    language: Locale,
    turnstileToken: string,
    ctx: RequestContext,
  ): Promise<{ challenge_expires_at: string }> {
    await this.requireHuman(turnstileToken, ctx, 'signin');
    const email = canonicalEmail(emailInput);
    const emailHmac = this.deps.crypto.emailHmac(email);
    const ipHash = this.deps.crypto.ipHash(ctx.ip ?? 'unknown');
    await this.limit(`email-start:ip:${ipHash}`, 10, 60);
    await this.limit(`email-start:email:${emailHmac}`, 5, 3_600);

    const otp = this.deps.crypto.newOtp();
    const magicToken = this.deps.crypto.newToken();
    const id = this.deps.ids.next();
    const expiresAt = new Date(this.deps.clock.now().getTime() + OTP_TTL_MINUTES * 60_000);
    const vars = {
      otp,
      magic_link_url: `${this.deps.appPublicOrigin}/auth/magic#token=${magicToken}`,
      expires_minutes: OTP_TTL_MINUTES,
    };
    await this.deps.store.replaceChallenge({
      id,
      emailCanonicalHmac: emailHmac,
      emailRaw: email,
      preferredLanguage: language,
      codeHash: await this.deps.crypto.hashOtp(otp),
      attempts: 0,
      expiresAt,
      magicTokenSha256: sha256Hex(magicToken),
      ipHash,
    });
    try {
      await this.deps.mail.send({
        to: email,
        language,
        idempotencyKey: id,
        subject: renderCopy(language, 'email.signin_otp.subject', { otp }, { escape: 'none' }),
        html: renderCopy(language, 'email.signin_otp.body', vars, { escape: 'html' }),
      });
    } catch (error) {
      if (error instanceof MailDeliveryError)
        throw new ApiError('DEPENDENCY_DEGRADED', 'mail delivery failed');
      throw error;
    }
    return { challenge_expires_at: expiresAt.toISOString() };
  }

  async verifyEmailOtp(emailInput: string, otp: string, ctx: RequestContext): Promise<IssuedSession> {
    const email = canonicalEmail(emailInput);
    const challenge = await this.deps.store.findActiveChallenge(this.deps.crypto.emailHmac(email));
    if (challenge === undefined || challenge.expiresAt <= this.deps.clock.now()) {
      throw new ApiError('UNAUTHENTICATED', 'no valid sign-in code');
    }
    const attempts = await this.deps.store.registerAttempt(challenge.id, OTP_MAX_ATTEMPTS);
    if (attempts === undefined) {
      await this.deps.store.consumeChallenge(challenge.id); // attempt cap reached: the challenge is dead
      throw new ApiError('UNAUTHENTICATED', 'no valid sign-in code');
    }
    const ok = await this.deps.crypto.verifyOtp(otp, challenge.codeHash);
    if (!ok) {
      if (attempts >= OTP_MAX_ATTEMPTS) await this.deps.store.consumeChallenge(challenge.id);
      throw new ApiError('UNAUTHENTICATED', 'no valid sign-in code');
    }
    if (!(await this.deps.store.consumeChallenge(challenge.id))) {
      throw new ApiError('UNAUTHENTICATED', 'no valid sign-in code');
    }
    return this.signInVerifiedEmail(challenge.emailRaw, challenge.preferredLanguage, ctx);
  }

  async verifyMagicToken(magicToken: string, ctx: RequestContext): Promise<IssuedSession> {
    const challenge = await this.deps.store.consumeMagicToken(sha256Hex(magicToken));
    if (challenge === undefined) throw new ApiError('UNAUTHENTICATED', 'invalid or expired sign-in link');
    return this.signInVerifiedEmail(challenge.emailRaw, challenge.preferredLanguage, ctx);
  }

  private async signInVerifiedEmail(
    email: string,
    language: Locale,
    ctx: RequestContext,
  ): Promise<IssuedSession> {
    const existing = await this.deps.store.findApplicantByEmailHmac(this.deps.crypto.emailHmac(email));
    if (existing !== undefined) {
      if (existing.emailVerifiedAt === null) {
        // HIGH-2 defence in depth: an unverified account that carries an OIDC link may have been squatted; the
        // email owner proves control now, so the foreign links are dropped and every earlier session is revoked
        if (existing.googleSub !== null || existing.appleSub !== null) {
          await this.deps.store.unlinkSubjectsAndRevokeSessions(existing.id);
        }
        await this.deps.store.markEmailVerified(existing.id);
      }
      return this.issueSession(existing, ctx);
    }
    const created = await this.createApplicant({
      email,
      anchor: this.deps.crypto.anchorHmac('e', email),
      emailVerified: true,
      googleSub: null,
      appleSub: null,
      language,
    });
    return this.issueSession(created, ctx);
  }

  // ---- sessions ---------------------------------------------------------------------------------------------

  private async tokensFor(
    applicantId: string,
    sessionId: string,
    refreshToken: string,
    profileCompleted: boolean,
  ): Promise<SessionTokens> {
    const access = await this.deps.tokens.issue(applicantId, sessionId);
    return {
      access_token: access.token,
      token_type: 'Bearer',
      expires_in: access.expiresIn,
      refresh_token: refreshToken,
      applicant_id: applicantId,
      profile_completed: profileCompleted,
    };
  }

  private async issueSession(applicant: ApplicantRow, ctx: RequestContext): Promise<IssuedSession> {
    const refreshToken = this.deps.crypto.newToken();
    const sessionId = this.deps.ids.next();
    const refreshExpiresAt = new Date(this.deps.clock.now().getTime() + REFRESH_TTL_MS);
    await this.deps.store.insertSession({
      id: sessionId,
      applicantId: applicant.id,
      familyId: this.deps.ids.next(),
      refreshTokenSha256: sha256Hex(refreshToken),
      ipHash: ctx.ip === undefined ? null : this.deps.crypto.ipHash(ctx.ip),
      userAgentSummary: uaSummary(ctx.userAgent),
      expiresAt: refreshExpiresAt,
    });
    await this.deps.store.touchLogin(applicant.id);
    return {
      tokens: await this.tokensFor(
        applicant.id,
        sessionId,
        refreshToken,
        applicant.profileCompletedAt !== null,
      ),
      refreshToken,
      refreshExpiresAt,
    };
  }

  async refresh(refreshToken: string | undefined, ctx: RequestContext): Promise<IssuedSession> {
    if (refreshToken === undefined || refreshToken === '') throw new ApiError('UNAUTHENTICATED');
    const nextToken = this.deps.crypto.newToken();
    const sessionId = this.deps.ids.next();
    const refreshExpiresAt = new Date(this.deps.clock.now().getTime() + REFRESH_TTL_MS);
    const outcome = await this.deps.store.rotateSession(sha256Hex(refreshToken), {
      id: sessionId,
      refreshTokenSha256: sha256Hex(nextToken),
      ipHash: ctx.ip === undefined ? null : this.deps.crypto.ipHash(ctx.ip),
      userAgentSummary: uaSummary(ctx.userAgent),
      expiresAt: refreshExpiresAt,
    });
    if (outcome.kind === 'REUSE_DETECTED') {
      await this.note('auth.refresh.reuse_detected', { family_id: outcome.familyId, cause: outcome.cause });
    }
    if (outcome.kind !== 'ROTATED') throw new ApiError('UNAUTHENTICATED');
    if (outcome.grace !== undefined) {
      await this.note('auth.refresh.grace_used', {
        family_id: outcome.familyId,
        predecessor_session_id: outcome.grace.predecessorId,
        superseded_session_id: outcome.grace.supersededHeadId,
        new_session_id: sessionId,
        delta_ms: outcome.grace.deltaMs,
      });
    }
    const applicant = await this.deps.store.findApplicant(outcome.applicantId);
    if (applicant === undefined) throw new ApiError('UNAUTHENTICATED');
    return {
      tokens: await this.tokensFor(applicant.id, sessionId, nextToken, applicant.profileCompletedAt !== null),
      refreshToken: nextToken,
      refreshExpiresAt,
    };
  }

  /** The boot probe: a pure read of the same liveness a refresh would require. No rotation, no revocation (a reused token is `false`, and the family is left for a real refresh to revoke). */
  async isSignedIn(refreshToken: string | undefined, ctx: RequestContext): Promise<boolean> {
    if (refreshToken === undefined || refreshToken === '') return false;
    return this.deps.store.hasLiveSession(sha256Hex(refreshToken), {
      ipHash: ctx.ip === undefined ? null : this.deps.crypto.ipHash(ctx.ip),
      userAgentSummary: uaSummary(ctx.userAgent),
    });
  }

  /** The session events are best effort observability: a failed sink never fails the sign-in path. */
  private async note(event: string, fields: Readonly<Record<string, string | number>>): Promise<void> {
    this.deps.log?.({ event, ...fields });
    const day = this.deps.clock.now().toISOString().slice(0, 10).replaceAll('-', '');
    try {
      await this.deps.counter?.incrBy(
        `auth:refresh:${event.slice('auth.refresh.'.length)}:${day}`,
        1,
        8 * 24 * 3600,
      );
    } catch {
      // the counter is a signal, not a gate
    }
  }

  async logout(refreshToken: string | undefined): Promise<void> {
    if (refreshToken !== undefined && refreshToken !== '') {
      await this.deps.store.revokeFamilyByRefreshToken(sha256Hex(refreshToken), 'LOGOUT');
    }
  }

  /** HIGH-4 / MEDIUM-4 TTL purge: spent or expired OTP challenges, OIDC nonces and idempotency records. */
  purgeExpired(): Promise<{ challenges: number; nonces: number; idempotency: number }> {
    return this.deps.store.purgeExpiredCredentials();
  }

  listSessions(applicantId: string): Promise<SessionSummary[]> {
    return this.deps.store.listActiveSessions(applicantId);
  }

  async revokeSession(applicantId: string, sessionId: string): Promise<void> {
    // ADR-026: a foreign or unknown session id is NOT_FOUND (never 403)
    if (!(await this.deps.store.revokeFamily(applicantId, sessionId, 'USER_REVOKED')))
      throw new ApiError('NOT_FOUND');
  }
}
