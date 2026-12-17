import { Wordmark } from './mockup/icons';
import styles from './auth/auth.module.css';
import { ProblemNote } from './ui/states';

/**
 * ADR-S-T8-04: the back-office without a valid `/runtime-config.js`. The shell's own header lockup and its transport-failure note (the
 * shared problem presenter's network message); Retry reloads the page, which fetches the file again. No request is made.
 */
export function Unconfigured(props: { readonly failure: unknown }) {
  return (
    <>
      <a class="skip-link" href="#app-main">
        Skip to main workspace
      </a>
      <header class="studio-header" role="banner">
        <div class="studio-header-left">
          <span class="brand-lockup" role="img" aria-label="Prometheus back-office cockpit">
            <Wordmark />
          </span>
          <span class="header-divider" aria-hidden="true" />
          <span class="studio-tag mono">BACKOFFICE COCKPIT &middot; ops.</span>
        </div>
      </header>
      <main id="app-main" class={styles.center}>
        <ProblemNote error={props.failure} onRetry={() => location.reload()} />
      </main>
    </>
  );
}
