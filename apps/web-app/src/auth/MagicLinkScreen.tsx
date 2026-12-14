import { useQueryClient } from '@tanstack/preact-query';
import { useState } from 'preact/hooks';
import { takeCaptured } from '../boot/scrub';
import { t } from '../i18n';
import { session } from '../session/app-session';
import { Beacon } from '../shell/icons';
import { PmCard } from './card';
import { verifyMagicToken } from './sign-in';
import { SignInScreen, useAfterSignIn } from './SignInScreen';

/**
 * The link's token, taken from the address-bar scrub once per page load (boot/scrub.ts removed the fragment before any other module ran).
 * It lives in this module only until the person confirms; it goes once to `POST /auth/email/verify` and nowhere else.
 */
let captured: string | null | undefined;
let redemption: ReturnType<typeof verifyMagicToken> | null = null;

function linkToken(): string | null {
  if (captured === undefined) captured = takeCaptured('magicToken');
  return captured;
}

function redeemOnce(): ReturnType<typeof verifyMagicToken> | null {
  if (redemption !== null) return redemption;
  const token = linkToken();
  if (token === null) return null;
  captured = null;
  redemption = verifyMagicToken(token);
  return redemption;
}

type Phase = 'confirm' | 'checking' | 'failed';

/**
 * `/auth/magic#token=…` (the sign-in e-mail's link). R4a M-2: the link is never redeemed on open. A link someone else requested would
 * otherwise sign this browser into their account silently (login CSRF), so the card first asks the person to continue (studio state in
 * the founder card's style; no mockup draws it). While a session exists on this device the link is not redeemed at all: the person may
 * sign out first and then continue. A missing, used or expired link falls back to the sign-in card with a calm explanation.
 */
export function MagicLinkScreen() {
  const afterSignIn = useAfterSignIn();
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<Phase>(() => (linkToken() === null ? 'failed' : 'confirm'));
  const copy = t.value.signIn;
  const signedIn = session.status.value === 'signed_in';

  const redeem = async (): Promise<void> => {
    setPhase('checking');
    if (session.status.value === 'signed_in') {
      await session.logout().catch(() => undefined);
      queryClient.clear();
      // a logout that did not complete leaves the old session: never redeem on top of it
      if (session.status.value === 'signed_in') {
        setPhase('confirm');
        return;
      }
    }
    const pending = redeemOnce();
    if (pending === null) {
      setPhase('failed');
      return;
    }
    pending.then(afterSignIn, () => setPhase('failed'));
  };

  if (phase === 'failed')
    return <SignInScreen variant="login" initialError={{ title: copy.magicTitle, body: copy.magicFailed }} />;
  return (
    <PmCard labelledBy="magicTitle" close={false}>
      <div class="pm-login-emblem" aria-hidden="true">
        <Beacon size={24} inner="login" />
      </div>
      <div class="pm-heading-block" role="status">
        <h1 class="modal-title pm-title" id="magicTitle">
          {copy.magicTitle}
        </h1>
        <p class="pm-subtitle">
          {phase === 'checking' ? copy.magicMeta : signedIn ? copy.magicSignedInMeta : copy.magicConfirmMeta}
        </p>
      </div>
      {phase === 'confirm' && (
        <button
          type="button"
          class="btn btn-dark btn-full pm-step3-cta"
          data-magic-confirm=""
          onClick={() => void redeem()}
        >
          <span>{signedIn ? copy.magicSwitch : copy.magicContinue}</span>
          <span class="pm-btn-arrow" aria-hidden="true">
            →
          </span>
        </button>
      )}
    </PmCard>
  );
}
