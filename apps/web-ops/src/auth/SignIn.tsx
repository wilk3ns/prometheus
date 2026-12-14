import { useQueryClient } from '@tanstack/preact-query';
import { useState } from 'preact/hooks';
import { meQuery } from '../data';
import { signInNotice, startSession } from '../session';
import { ProblemNote } from '../ui/states';
import styles from './auth.module.css';
import { isCeremonyAbort, passkeyLogin } from './webauthn';

const NOTICE: Readonly<Record<'expired' | 'signed-out', string>> = {
  expired:
    'Your session ended (30 minutes without activity, or it was closed elsewhere). Sign in again to continue.',
  'signed-out': 'You are signed out.',
};

/**
 * Sign-in (designed new in the mockup's audit-modal language): one passkey ceremony, no password, no e-mail field. The ops-api offers a
 * discoverable-credential challenge with user verification required; its verify answer sets the `__Host-ops_session` cookie (script never
 * sees it) and the shell then reads `GET /me` to learn the role and its capabilities.
 */
export function SignIn() {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [aborted, setAborted] = useState(false);
  const notice = signInNotice.value;

  const signIn = async () => {
    setBusy(true);
    setError(null);
    setAborted(false);
    try {
      await passkeyLogin();
      // the role and its capabilities come from the session the cookie now carries, never from the login answer
      queryClient.removeQueries({ queryKey: meQuery.queryKey });
      await queryClient.fetchQuery(meQuery);
      startSession();
    } catch (e) {
      if (isCeremonyAbort(e)) setAborted(true);
      else setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main id="app-main" class={styles.page} data-route="sign-in">
      <section class={`audit-modal ${styles.card}`} aria-labelledby="signInTitle">
        <div class="modal-head">
          <div>
            <div class="drawer-kicker mono">BACKOFFICE &middot; WEBAUTHN ONLY &middot; ops.</div>
            <h1 class="drawer-title" id="signInTitle">
              Sign in to the cockpit
            </h1>
          </div>
        </div>
        <div class="modal-body">
          {notice === null ? null : (
            <div class="cohort-banner" role="status">
              <div class="cohort-banner-left">
                <span class="cohort-banner-tag mono">SESSION</span>
                <span class="cohort-banner-text">{NOTICE[notice]}</span>
              </div>
            </div>
          )}
          <p class={styles.lead}>
            Use the passkey enrolled for your back-office account. Every sensitive action asks for it again,
            bound to exactly what you are about to do.
          </p>
          {aborted ? (
            <div class="form-error mono" role="alert">
              The passkey check was cancelled or timed out. Try again when your key is ready.
            </div>
          ) : error === null ? null : (
            <ProblemNote error={error} />
          )}
        </div>
        <div class="modal-footer">
          <a class="link-btn" href="/enrol">
            Enrol a new passkey
          </a>
          <button
            type="button"
            class="btn-ember"
            data-cta="primary"
            disabled={busy}
            onClick={() => void signIn()}
          >
            {busy ? 'Waiting for passkey…' : 'Sign in with passkey →'}
          </button>
        </div>
      </section>
    </main>
  );
}
