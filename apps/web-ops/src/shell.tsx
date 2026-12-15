import { isApiFailure, failureView, apiPath } from '@prometheus/api-client';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { Link, Outlet, useRouterState } from '@tanstack/react-router';
import { useEffect, useState } from 'preact/hooks';
import { api } from './api';
import { logout } from './auth/webauthn';
import { SignIn } from './auth/SignIn';
import styles from './auth/auth.module.css';
import { useMe } from './caps';
import { experimentsQuery, meQuery } from './data';
import { Wordmark } from './mockup/icons';
import { MODULE_PATH, isBuilt, visibleModules, type ModuleEntry } from './nav';
import { endSession, idleWarning, sessionState, startSession } from './session';
import { showToast, toasts } from './toast';
import { Loading, ProblemNote } from './ui/states';

/** Paths that need no session (the enrolment page works before an account has a passkey). */
const PUBLIC_PATHS = new Set(['/enrol']);

/**
 * The cockpit shell, PORT of mockup `.studio-header` + `.cockpit-shell` (240px Stone-100 rail + main canvas) with the real session: the
 * rail shows only the modules the caller's role may open (`GET /me` capabilities; the ops-api still refuses anything else with 403), the
 * header names the role and signs out, and a 401 anywhere or 30 idle minutes return to the sign-in card.
 */
export function Shell() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const state = sessionState.value;
  const me = useQuery({
    ...meQuery,
    enabled: !PUBLIC_PATHS.has(pathname) && state !== 'signed-out' && state !== 'expired',
  });

  useEffect(() => {
    if (me.isSuccess && sessionState.value !== 'active') startSession();
    if (
      me.isError &&
      isApiFailure(me.error) &&
      failureView(me.error).status === 401 &&
      sessionState.value !== 'active'
    )
      endSession('signed-out');
  }, [me.isSuccess, me.isError, me.error, me.dataUpdatedAt]);

  const header = <Header signedIn={state === 'active'} />;
  if (PUBLIC_PATHS.has(pathname))
    return (
      <>
        <a class="skip-link" href="#app-main">
          Skip to main workspace
        </a>
        {header}
        <Outlet />
        <Toasts />
      </>
    );

  let body;
  if (state === 'signed-out' || state === 'expired') body = <SignIn />;
  else if (state === 'active') body = <Cockpit />;
  else
    body = (
      <main id="app-main" class={styles.center}>
        {me.isError ? (
          <ProblemNote error={me.error} onRetry={() => void me.refetch()} />
        ) : (
          <Loading what="your session" />
        )}
      </main>
    );

  return (
    <>
      <a class="skip-link" href="#app-main">
        Skip to main workspace
      </a>
      {header}
      {body}
      <Toasts />
    </>
  );
}

/**
 * R5a M-1: the session is ended on this side only when the server ended it (2xx) or already had (401). Any other answer leaves the cookie
 * possibly valid, so the header says sign-out failed and offers it again instead of claiming the operator is signed out.
 */
export async function signOutOutcome(): Promise<'signed-out' | 'failed'> {
  try {
    await logout();
    return 'signed-out';
  } catch (e) {
    return isApiFailure(e) && failureView(e).status === 401 ? 'signed-out' : 'failed';
  }
}

function Header({ signedIn }: { readonly signedIn: boolean }) {
  const { me } = useMe();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const signOut = async () => {
    setBusy(true);
    setFailed(false);
    const outcome = await signOutOutcome();
    setBusy(false);
    if (outcome === 'failed') {
      setFailed(true);
      return;
    }
    endSession('signed-out');
    queryClient.clear();
  };
  return (
    <header class="studio-header" role="banner">
      <div class="studio-header-left">
        <Link to="/" className="brand-lockup" aria-label="Prometheus back-office cockpit">
          <Wordmark />
        </Link>
        <span class="header-divider" aria-hidden="true" />
        <span class="studio-tag mono">BACKOFFICE COCKPIT &middot; ops.</span>
      </div>
      {signedIn && me !== undefined ? (
        <div class="studio-header-right">
          {failed ? (
            <span class="form-error mono" role="alert" data-testid="sign-out-failed">
              Sign-out did not reach the server. Retry, or close the browser.
            </span>
          ) : null}
          <span class="font-indicator mono" title="Your role (GET /me)">
            {me.role} &middot; WEBAUTHN
          </span>
          <div class="lang-switch" role="group" aria-label="Session">
            <button type="button" class="lang-btn" disabled={busy} onClick={() => void signOut()}>
              {failed ? 'Retry sign out' : 'Sign out'}
            </button>
          </div>
        </div>
      ) : null}
    </header>
  );
}

function Cockpit() {
  const { me, caps } = useMe();
  const modules = visibleModules(caps);
  const ops = modules.filter((m) => m.group === 'operations');
  const intel = modules.filter((m) => m.group === 'intelligence');
  const exps = useQuery({ ...experimentsQuery, enabled: caps.has('OBS_CORE_READ') });
  const running = exps.data?.experiments.filter((e) => e.status === 'RUNNING').length;
  return (
    <div id="app-main-wrap">
      <div class="mode-panel is-active" id="modeBackoffice">
        <div class="cockpit-shell">
          <aside class="cockpit-rail" aria-label="Backoffice Modules">
            {ops.length === 0 ? null : (
              <>
                <div class="rail-section">
                  <div class="rail-group-label mono">OPERATIONS</div>
                  <nav class="rail-nav" aria-label="Core backoffice modules">
                    {ops.map((m) => (
                      <RailItem key={m.id} entry={m} />
                    ))}
                  </nav>
                </div>
                <div class="rail-divider" aria-hidden="true" />
              </>
            )}
            {intel.length === 0 ? null : (
              <div class="rail-section rail-section--intel">
                <div class="rail-group-label rail-group-label--accent mono">
                  <span>INTELLIGENCE</span>
                  <span class="rail-live-dot" aria-hidden="true" />
                </div>
                <nav class="rail-nav" aria-label="Intelligence modules">
                  {intel.map((m) => (
                    <RailItem
                      key={m.id}
                      entry={m}
                      badge={
                        m.id === 'm8'
                          ? running === undefined
                            ? undefined
                            : { text: `${String(running)} EXP`, tone: 'ink' }
                          : // the mockup's open-P1 badge: no route counts P1 friction pins yet, so the slot says so (R5a H-3)
                            {
                              text: '— P1',
                              // R5a: a figure that is not measured carries no alarm colour
                              tone: 'ink',
                              title: 'Open P1 friction pins: not measured yet',
                            }
                      }
                    />
                  ))}
                </nav>
              </div>
            )}
            <div class="rail-footer">
              <div class="rail-meta-row">
                <span class="mono">RBAC</span>
                <span class="mono rail-meta-val">{me?.role ?? '—'}</span>
              </div>
              <div class="rail-meta-row">
                <span class="mono">RAW EXPORT</span>
                <span class="mono rail-meta-val rail-meta-val--lock">HTTP 403 BANNED</span>
              </div>
              <div class="rail-meta-row">
                <span class="mono">CADENCE</span>
                <span class="mono rail-meta-val">MON 10:00 BAKU</span>
              </div>
            </div>
          </aside>
          <main class="cockpit-main" id="app-main" tabIndex={-1}>
            <IdleWarning />
            <Outlet />
          </main>
        </div>
      </div>
    </div>
  );
}

interface RailBadge {
  readonly text: string;
  readonly tone: 'ink' | 'crimson';
  readonly title?: string;
}

function RailItem({ entry, badge }: { readonly entry: ModuleEntry; readonly badge?: RailBadge | undefined }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  if (!isBuilt(entry.id))
    // the mockup's context item (`rail-item--stub`): it says where the module stands instead of opening an empty page
    return (
      <button
        type="button"
        class="rail-item rail-item--stub"
        onClick={() =>
          showToast(
            'BACKOFFICE CONTEXT',
            `${entry.num}. ${entry.label} ships in a later part of this back-office.`,
          )
        }
      >
        <span class="rail-num mono">{entry.num}</span>
        <span class="rail-text">{entry.label}</span>
      </button>
    );
  const path = MODULE_PATH[entry.id];
  const active = pathname === path || pathname.startsWith(`${path}/`);
  return (
    <Link
      to={path}
      className={`rail-item rail-item--intel${active ? ' is-active' : ''}`}
      aria-current={active ? 'page' : undefined}
    >
      <span class="rail-num mono">{entry.num}</span>
      <span class="rail-text">{entry.label}</span>
      {badge === undefined ? null : (
        <span class={`rail-badge rail-badge--${badge.tone} mono`} title={badge.title}>
          {badge.text}
        </span>
      )}
    </Link>
  );
}

/** 28 minutes without a request: the server will end the session at 30. One click keeps it (a `GET /me` restarts the server's idle clock). */
function IdleWarning() {
  const [busy, setBusy] = useState(false);
  if (!idleWarning.value) return null;
  return (
    <div class="workspace-pad">
      <div class="cohort-banner" role="alert">
        <div class="cohort-banner-left">
          <span class="cohort-banner-tag mono">SESSION</span>
          <span class="cohort-banner-text">Your session ends in 2 minutes without activity.</span>
        </div>
        <button
          type="button"
          class="btn-neutral btn-xs"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void api.get(apiPath`/api/v1/admin/me`).finally(() => setBusy(false));
          }}
        >
          Stay signed in
        </button>
      </div>
    </div>
  );
}

function Toasts() {
  return (
    <div class="toast-stack" id="toastStack" role="status" aria-live="polite" aria-atomic="false">
      {toasts.value.map((t) => (
        <div class="toast-item" key={t.id}>
          <span class="toast-kicker mono">{t.kicker}</span>
          <span class="toast-msg">{t.message}</span>
        </div>
      ))}
    </div>
  );
}
