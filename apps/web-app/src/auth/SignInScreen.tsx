import { failureView } from '@prometheus/api-client';
import type { SessionTokens } from '@prometheus/contracts';
import { useQueryClient } from '@tanstack/preact-query';
import { useNavigate } from '@tanstack/react-router';
import { useRef, useState } from 'preact/hooks';
import { VendorStepError, type OidcProviderName } from '../adapters/types';
import { runtimeConfig } from '../config';
import { holdsCaptured } from '../boot/scrub';
import { entryIntake, intakeSearch } from '../intake/entry';
import { ms, t } from '../i18n';
import { locale } from '../locale';
import { AppleIcon, Beacon, GoogleIcon, LockSmallIcon } from '../shell/icons';
import { flash } from '../toast';
import { LandingHref, PmCard, PmError, signInFailureText } from './card';
import { EMAIL_SHAPE, OTP_SHAPE, signInWithProvider, startEmail, verifyEmailCode } from './sign-in';

export type SignInVariant = 'login' | 'voice' | 'chat';

type Busy = 'email' | 'code' | null;
type Text = { readonly title: string; readonly body: string } | null;

/**
 * Where a fresh session goes: the Profile Gate until it is passed; then the intake the landing's entry asked for (`/start`), the upload
 * page of a held Telegram upload link (`/vault/upload#t=`), or the portal (`/sign-in`).
 */
export function useAfterSignIn(): (tokens: SessionTokens) => void {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  return (tokens) => {
    queryClient.clear();
    if (!tokens.profile_completed) void navigate({ to: '/welcome', replace: true });
    else if (entryIntake.value !== null)
      void navigate({ to: '/intake', search: intakeSearch(), replace: true });
    // a Telegram upload link opened while signed out: its token is still held (boot/scrub.ts); its page redeems it
    else if (holdsCaptured('vaultToken')) void navigate({ to: '/vault/upload', replace: true });
    else void navigate({ to: '/', replace: true });
  };
}

/**
 * The student sign-in (routes /sign-in and /start): PORT of the founder's sign-in step (vault mockup/index.html `#modalAuth`: login
 * emblem, title + meta per entry, `.pm-oauth-stack` Google then Apple with the connecting spinner, `.pm-privacy` note, `.pm-auth-foot`
 * link), with the studio's e-mail code form between the providers and the note (ENG-T7 M-B item 1: e-mail magic link / 6-digit code,
 * designed in the card's own language: `.pm-or`, `.pm-field-label`, `.pm-input`). `/start` carries the landing's entry: `voice` (default)
 * or `chat` (`?intake=chat`), which pick the mockup's matching title and meta.
 */
export function SignInScreen(props: { readonly variant: SignInVariant; readonly initialError?: Text }) {
  const s = ms.value;
  const copy = t.value.signIn;
  const afterSignIn = useAfterSignIn();
  const host = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState<Busy>(null);
  // R4a c2 M-9: a provider step only marks its own button busy; the e-mail form stays usable and Cancel settles the step
  const [vendor, setVendor] = useState<OidcProviderName | null>(null);
  const config = runtimeConfig();
  const providers = { google: config.googleClientId !== null, apple: config.appleClientId !== null };
  const cancelVendor = useRef<(() => void) | null>(null);
  const [stage, setStage] = useState<'email' | 'code'>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<Text>(props.initialError ?? null);
  const [notice] = useState(() => {
    const once = flash.value;
    flash.value = null;
    return once;
  });

  const title =
    props.variant === 'voice'
      ? s.authTitleVoice
      : props.variant === 'chat'
        ? s.authTitleChat
        : s.authTitleLogin;
  const meta =
    props.variant === 'voice' ? s.authMetaVoice : props.variant === 'chat' ? s.authMetaChat : s.authMetaLogin;

  async function attempt(kind: Exclude<Busy, null>, run: () => Promise<void>): Promise<void> {
    if (busy !== null) return;
    setBusy(kind);
    setError(null);
    try {
      await run();
    } catch (failure) {
      // the person's own cancel of a provider window shows nothing
      if (!(failure instanceof VendorStepError && failure.reason === 'cancelled'))
        setError(
          await signInFailureText(
            failure instanceof VendorStepError ? { kind: 'network' } : failureView(failure),
          ),
        );
    } finally {
      setBusy(null);
    }
  }

  const provider = (name: OidcProviderName) => (): void => {
    if (vendor !== null || host.current === null) return;
    const vendorHost = host.current;
    // R4a c3 M-11: Cancel ABORTS the step (its timer, its own widget node, and any sign-in it could still complete), never races it
    const step = new AbortController();
    setVendor(name);
    setError(null);
    cancelVendor.current = () => {
      step.abort();
      // the card is free at once: a new attempt gets a fresh step (and a fresh Google button)
      cancelVendor.current = null;
      setVendor(null);
    };
    void (async () => {
      try {
        afterSignIn(await signInWithProvider(name, vendorHost, locale.value, step.signal));
      } catch (failure) {
        // the person's own cancel (here or in the provider's window) shows nothing
        if (step.signal.aborted || (failure instanceof VendorStepError && failure.reason === 'cancelled'))
          return;
        setError(
          await signInFailureText(
            failure instanceof VendorStepError ? { kind: 'network' } : failureView(failure),
          ),
        );
      } finally {
        // a cancelled step already freed the card; it must not reset a newer step's state
        if (!step.signal.aborted) {
          cancelVendor.current = null;
          setVendor(null);
        }
      }
    })();
  };

  const sendCode = (event: Event) => {
    event.preventDefault();
    const address = email.trim();
    if (!EMAIL_SHAPE.test(address)) {
      setFieldError(copy.emailInvalid);
      return;
    }
    setFieldError(null);
    void attempt('email', async () => {
      if (host.current === null) return;
      await startEmail(address, host.current, locale.value);
      setCode('');
      setStage('code');
    });
  };

  const verify = (event: Event) => {
    event.preventDefault();
    const otp = code.trim();
    if (!OTP_SHAPE.test(otp)) {
      setFieldError(copy.codeInvalid);
      return;
    }
    setFieldError(null);
    void attempt('code', async () => afterSignIn(await verifyEmailCode(email.trim(), otp)));
  };

  return (
    <PmCard labelledBy="signInTitle" close>
      <div class="pm-login-emblem" aria-hidden="true">
        <Beacon size={24} inner="login" />
      </div>
      <div class="pm-heading-block">
        <h1 class="modal-title pm-title" id="signInTitle">
          {title}
        </h1>
        <p class="pm-subtitle">{meta}</p>
      </div>

      <div class="pm-auth">
        {notice !== null && (
          <p class="pm-live-banner" role="status">
            {notice}
          </p>
        )}
        {/* ADR-S-T8-04: a provider without a client id in this deployment is off; with none, the e-mail form is the only way in */}
        {(providers.google || providers.apple) && (
          <>
            <div class="pm-oauth-stack">
              {providers.google && (
                <button
                  type="button"
                  class={`pm-oauth-btn pm-oauth-google${vendor === 'GOOGLE' ? ' is-loading' : ''}`}
                  disabled={vendor !== null || busy !== null}
                  onClick={provider('GOOGLE')}
                >
                  <span class="pm-oauth-icon" aria-hidden="true">
                    <GoogleIcon />
                  </span>
                  <span class="pm-oauth-spinner" aria-hidden="true" />
                  <span class="pm-oauth-label">
                    {vendor === 'GOOGLE' ? s.authConnectingGoogle : s.authGoogle}
                  </span>
                </button>
              )}
              {providers.apple && (
                <button
                  type="button"
                  class={`pm-oauth-btn pm-oauth-apple${vendor === 'APPLE' ? ' is-loading' : ''}`}
                  disabled={vendor !== null || busy !== null}
                  onClick={provider('APPLE')}
                >
                  <span class="pm-oauth-icon pm-oauth-icon-apple" aria-hidden="true">
                    <AppleIcon />
                  </span>
                  <span class="pm-oauth-spinner" aria-hidden="true" />
                  <span class="pm-oauth-label">
                    {vendor === 'APPLE' ? s.authConnectingApple : s.authApple}
                  </span>
                </button>
              )}
              {vendor !== null && (
                <button type="button" class="pm-text-btn" onClick={() => cancelVendor.current?.()}>
                  {copy.cancelProvider}
                </button>
              )}
            </div>

            <p class="pm-or">
              <span>{copy.or}</span>
            </p>
          </>
        )}

        {stage === 'email' ? (
          <form class="pm-email-form" noValidate onSubmit={sendCode}>
            <label class="pm-field-label" for="signInEmail">
              {copy.emailLabel}
            </label>
            <input
              id="signInEmail"
              class="pm-input"
              type="email"
              inputMode="email"
              autoComplete="email"
              spellcheck={false}
              value={email}
              aria-invalid={fieldError !== null ? true : undefined}
              aria-describedby={fieldError !== null ? 'signInFieldError' : undefined}
              onInput={(event) => setEmail(event.currentTarget.value)}
            />
            {fieldError !== null && (
              <p class="pm-field-error" id="signInFieldError">
                {fieldError}
              </p>
            )}
            <button type="submit" class="btn btn-dark btn-full pm-step3-cta" disabled={busy !== null}>
              <span>{busy === 'email' ? copy.emailSending : copy.emailSend}</span>
              <span class="pm-btn-arrow" aria-hidden="true">
                →
              </span>
            </button>
          </form>
        ) : (
          <form class="pm-email-form" noValidate onSubmit={verify}>
            <p class="pm-subtitle" role="status">
              {copy.codeSentTo(email.trim())}
            </p>
            <label class="pm-field-label" for="signInCode">
              {copy.codeLabel}
            </label>
            <input
              id="signInCode"
              class="pm-input pm-input-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              aria-invalid={fieldError !== null ? true : undefined}
              aria-describedby={fieldError !== null ? 'signInFieldError' : undefined}
              onInput={(event) => setCode(event.currentTarget.value.replace(/\D/g, ''))}
            />
            {fieldError !== null && (
              <p class="pm-field-error" id="signInFieldError">
                {fieldError}
              </p>
            )}
            <button type="submit" class="btn btn-dark btn-full pm-step3-cta" disabled={busy !== null}>
              <span>{busy === 'code' ? copy.codeVerifying : copy.codeVerify}</span>
              <span class="pm-btn-arrow" aria-hidden="true">
                →
              </span>
            </button>
            <div class="pm-utility-split">
              <button
                type="button"
                class="pm-text-btn"
                disabled={busy !== null}
                onClick={() => {
                  setStage('email');
                  setFieldError(null);
                }}
              >
                {copy.codeOtherEmail}
              </button>
              <button
                type="button"
                class="pm-text-btn"
                disabled={busy !== null}
                onClick={(event) => sendCode(event)}
              >
                {copy.codeResend}
              </button>
            </div>
          </form>
        )}

        <PmError text={error} />
        {/* where a vendor step draws (Turnstile's visible challenge; the local stack's mock-oidc form) */}
        <div class="pm-vendor-host" ref={host} />

        <p class="pm-privacy">
          <LockSmallIcon />
          <span>{s.authNote}</span>
        </p>
        <div class="pm-auth-foot">
          <a class="pm-text-btn" href={LandingHref()}>
            {s.authBackToStart}
          </a>
        </div>
      </div>
    </PmCard>
  );
}
