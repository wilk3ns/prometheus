import { useEffect, useState } from 'preact/hooks';
import { takeCaptured } from '../boot/scrub';
import { t } from '../i18n';
import { Beacon } from '../shell/icons';
import { PmCard } from './card';
import { verifyMagicToken } from './sign-in';
import { SignInScreen, useAfterSignIn } from './SignInScreen';

/** The magic-link redemption runs at most once per page load, whatever the renders: the token lives in this promise only. */
let redemption: ReturnType<typeof verifyMagicToken> | null = null;

function redeemOnce(): ReturnType<typeof verifyMagicToken> | null {
  if (redemption !== null) return redemption;
  const token = takeCaptured('magicToken');
  if (token === null) return null;
  redemption = verifyMagicToken(token);
  return redemption;
}

/**
 * `/auth/magic#token=…` (the sign-in e-mail's link). The address-bar scrub (boot/scrub.ts) already removed the fragment and holds the
 * token; it goes once to `POST /auth/email/verify` and nowhere else. While it is checked the card shows the studio's waiting state (no
 * mockup draws it); a missing, used or expired link falls back to the sign-in card with a calm explanation and the e-mail code form.
 */
export function MagicLinkScreen() {
  const afterSignIn = useAfterSignIn();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const pending = redeemOnce();
    if (pending === null) {
      setFailed(true);
      return;
    }
    pending.then(afterSignIn, () => setFailed(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one redemption per page load
  }, []);

  const copy = t.value.signIn;
  if (failed)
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
        <p class="pm-subtitle">{copy.magicMeta}</p>
      </div>
    </PmCard>
  );
}
