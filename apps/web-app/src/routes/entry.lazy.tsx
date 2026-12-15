import { createLazyRoute, getRouteApi } from '@tanstack/react-router';
import { useEffect } from 'preact/hooks';
import { MagicLinkScreen } from '../auth/MagicLinkScreen';
import { entryIntake } from '../intake/entry';
import { SignInScreen } from '../auth/SignInScreen';

const start = getRouteApi('/start');

/** `/auth/magic#token=…`: the sign-in e-mail's link (same chunk as the sign-in card it falls back to). */
export const MagicRoute = createLazyRoute('/auth/magic')({ component: MagicLinkScreen });

/** `/sign-in`: the landing header's "Sign in" (mockup `authTitleLogin`). */
export const SignInRoute = createLazyRoute('/sign-in')({ component: SignInPage });

function SignInPage() {
  // the header's "Sign in" is not an intake entry: after sign-in the portal opens (a new account still passes the gate, then the intake)
  // (R4b N-L: an effect, never a signal written during render)
  useEffect(() => {
    entryIntake.value = null;
  }, []);
  return <SignInScreen variant="login" />;
}

/** `/start`: the landing's call CTA (`voice`, default) or its silent-chat CTA (`?intake=chat`). */
export const StartRoute = createLazyRoute('/start')({ component: StartPage });

function StartPage() {
  const { intake } = start.useSearch();
  useEffect(() => {
    entryIntake.value = intake === 'chat' ? 'chat' : 'voice';
  }, [intake]);
  return <SignInScreen variant={intake === 'chat' ? 'chat' : 'voice'} />;
}
