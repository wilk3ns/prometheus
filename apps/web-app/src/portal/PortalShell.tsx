import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { Link, Outlet, useRouterState } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ageOn } from '../age';
import { SITE_ORIGIN } from '../config';
import { meQuery, profileQuery } from '../data';
import { m, t } from '../i18n';
import { regulated } from '../regulated';
import { locale, localeFromEntry, setLocale } from '../locale';
import { MOCKUP_DASHBOARD_KEYS } from '../mockup/dashboard-copy';
import { session } from '../session/app-session';
import {
  Beacon,
  CloseIcon,
  CollapseIcon,
  FeedbackIcon,
  MenuIcon,
  NAV_ICONS,
  NewChatIcon,
  SendIcon,
  WordmarkDark,
} from '../shell/icons';
import { applyPrivacy } from '../telemetry';
import { toast, toastUndo, undoToast } from '../toast';
import { cancelDeletion, changeLanguage } from './account';
import { NO_ACTIVE, PORTAL_LOCALES } from './link';

type NavKey = 'matches' | 'checkout' | 'applications' | 'refer' | 'profile' | 'settings';
type NavPath = '/' | '/checkout' | '/applications' | '/refer' | '/profile' | '/settings';

const NAV: readonly (readonly [NavKey, NavPath])[] = [
  ['matches', '/'],
  ['checkout', '/checkout'],
  ['applications', '/applications'],
  ['refer', '/refer'],
  ['profile', '/profile'],
  ['settings', '/settings'],
];

// the dictionary keys the rail reads exist (compile-time and at import: a renamed key fails here, not as an empty label)
const NAV_LABEL = (key: NavKey) => `nav.${key}` as const;
if (!NAV.every(([key]) => (MOCKUP_DASHBOARD_KEYS as readonly string[]).includes(NAV_LABEL(key))))
  throw new Error('portal: a rail label is missing from the mockup dictionary');

function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const list = matchMedia(query);
    const update = (): void => setMatches(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return matches;
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter((part) => part !== '')
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

/** An account's own language is applied once per signed-in applicant, unless the entry link named one (ADR-S-T7-22 entry wins). */
let languageAppliedFor: string | null = null;

/**
 * The student portal shell: PORT of vault mockup/dashboard.html (mobile top bar, Obsidian left rail, curved light workspace with the
 * tablet utility bar, the counselor rail, the toast) with its dashboard.js behaviour (rail collapse, mobile nav drawer, counselor drawer
 * <= 1180 px, Escape closes, the view switch closes drawers, language buttons). Allowed changes (M-B1 hand-back list):
 *  - the six views are routes (`<a>` links, `aria-current="page"`) instead of buttons swapping panes;
 *  - real data: the rail's name, initials, `<18` chip and residence come from `GET /profile`; numbers the shell cannot know yet
 *    (match count, shortlist count, Applications lock / count, the Refer credit badge) are not drawn until their parts wire them;
 *  - a11y: an off-screen drawer is `inert` (not focusable) until opened, focus moves into an opened drawer and back to its opener;
 *  - the counselor composer and the portal feedback button are disabled until their routes exist (M-B5; feedback is a CONTRACT_GAP);
 *  - the pending-deletion banner (U-T4-1, COPY-U1 text) sits at the top of the workspace on every view.
 */
export function PortalShell() {
  const queryClient = useQueryClient();
  const me = useQuery(meQuery());
  const profile = useQuery(profileQuery());
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const mobile = useMedia('(max-width: 820px)');
  const tablet = useMedia('(max-width: 1180px)');
  const [collapsed, setCollapsed] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [counselorOpen, setCounselorOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const navClose = useRef<HTMLButtonElement>(null);
  const counselorClose = useRef<HTMLButtonElement>(null);
  const canvas = useRef<HTMLElement>(null);
  const copy = t.value;
  const mock = m.value;

  // telemetry is off until the account's own switch is known (telemetry.ts); /me is the only thing that turns it on
  const meData = me.data;
  useEffect(() => {
    if (meData !== undefined) applyPrivacy(meData);
  }, [meData]);

  const preferred = profile.data?.preferred_language;
  const applicant = session.account.value?.applicantId ?? null;
  useEffect(() => {
    if (preferred === undefined || applicant === null || languageAppliedFor === applicant) return;
    languageAppliedFor = applicant;
    if (!localeFromEntry) setLocale(preferred);
  }, [preferred, applicant]);

  // the mockup drives its layout states with body classes (dashboard.css `body.rail-collapsed`, `.mobile-nav-open`, `.counselor-open`)
  const drawerCounselor = counselorOpen && tablet;
  const drawerNav = navOpen && mobile;
  useEffect(() => {
    const classes = document.body.classList;
    classes.toggle('rail-collapsed', collapsed);
    classes.toggle('mobile-nav-open', drawerNav);
    classes.toggle('counselor-open', drawerCounselor);
  }, [collapsed, drawerNav, drawerCounselor]);
  useEffect(
    () => () => document.body.classList.remove('rail-collapsed', 'mobile-nav-open', 'counselor-open'),
    [],
  );

  // focus returns to the opener once the drawer has closed and the page is no longer inert (an inert element cannot take focus)
  const returnFocus = useRef(false);
  const closeDrawers = (): void => {
    if (navOpen || counselorOpen) returnFocus.current = true;
    setNavOpen(false);
    setCounselorOpen(false);
  };
  // switchView closes the drawers (mockup dashboard.js)
  useEffect(() => {
    setNavOpen(false);
    setCounselorOpen(false);
  }, [pathname]);
  useEffect(() => {
    if (drawerNav) navClose.current?.focus();
  }, [drawerNav]);
  useEffect(() => {
    if (drawerCounselor) counselorClose.current?.focus();
  }, [drawerCounselor]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closeDrawers();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  const open = (which: 'nav' | 'counselor') => (event: Event) => {
    opener.current = event.currentTarget as HTMLElement;
    if (which === 'nav') setNavOpen(true);
    else setCounselorOpen(true);
  };

  const name = profile.data?.full_name_latin ?? '';
  const age = profile.data?.dob === null || profile.data?.dob === undefined ? null : ageOn(profile.data.dob);
  const residence = profile.data?.residence_country ?? null;
  const deletion = me.data?.deletion.pending === true;
  const railHidden = mobile && !drawerNav;
  const counselorHidden = tablet && !drawerCounselor;
  // R4a M-5: an open drawer is modal: everything outside it is inert (not focusable, not in the accessibility tree)
  const drawerOpen = drawerNav || drawerCounselor;
  useEffect(() => {
    if (drawerOpen || !returnFocus.current) return;
    returnFocus.current = false;
    opener.current?.focus();
  }, [drawerOpen]);

  return (
    <>
      <a
        class="skip-link"
        inert={drawerOpen}
        href="#centerCanvas"
        onClick={(event) => {
          event.preventDefault();
          canvas.current?.focus();
        }}
      >
        {mock.skip}
      </a>

      <header class="mobile-topbar" inert={drawerOpen}>
        <div class="mobile-topbar-left">
          <button
            type="button"
            class="icon-btn-dark"
            aria-label={copy.shell.aria.openNav}
            aria-expanded={drawerNav}
            aria-controls="leftNavRail"
            onClick={open('nav')}
          >
            <MenuIcon />
          </button>
          <a
            href={`${SITE_ORIGIN}/${locale.value}/`}
            class="brand-wordmark brand-wordmark-mobile"
            aria-label={copy.shell.aria.home}
          >
            <WordmarkDark />
          </a>
        </div>
        <div class="mobile-topbar-right">
          {/* a11y (WCAG 2.5.3): the visible word is the accessible name; the mockup's aria-labels ("Open shortlist checkout",
              "Open AI Counselor") did not contain it */}
          <Link to="/checkout" className="mobile-pill-btn" activeProps={NO_ACTIVE}>
            <span>{mock['nav.cart']}</span>
          </Link>
          <button
            type="button"
            class="mobile-pill-btn"
            aria-expanded={drawerCounselor}
            aria-controls="counselorRail"
            onClick={open('counselor')}
          >
            <span class="mobile-beacon-dot" aria-hidden="true" />
            <span>{mock['nav.counselor']}</span>
          </button>
        </div>
      </header>

      <div class="drawer-backdrop" hidden={!(drawerNav || drawerCounselor)} onClick={closeDrawers} />

      <div class="portal-shell">
        <aside
          class="left-rail"
          id="leftNavRail"
          aria-label={copy.shell.aria.railNav}
          inert={railHidden || drawerCounselor}
        >
          <div class="rail-top">
            <a
              href={`${SITE_ORIGIN}/${locale.value}/`}
              class="brand-wordmark rail-wordmark"
              aria-label={copy.shell.aria.home}
            >
              <WordmarkDark />
            </a>
            <span class="rail-monogram" aria-hidden="true">
              p<span>.</span>
            </span>
            <button
              type="button"
              class="icon-btn-dark rail-collapse-btn"
              aria-label={copy.shell.aria.collapse}
              aria-pressed={collapsed}
              title={copy.shell.aria.collapse}
              onClick={() => setCollapsed(!collapsed)}
            >
              <CollapseIcon />
            </button>
            <button
              type="button"
              class="icon-btn-dark rail-mobile-close"
              aria-label={copy.shell.aria.closeNav}
              ref={navClose}
              onClick={closeDrawers}
            >
              <CloseIcon size={18} />
            </button>
          </div>

          <nav class="rail-nav" aria-label={copy.shell.aria.primaryNav}>
            {NAV.map(([key, to]) => {
              const active = pathname === to;
              return (
                <Link
                  key={key}
                  to={to}
                  className={`nav-item${active ? ' is-active' : ''}`}
                  activeOptions={{ exact: true }}
                  activeProps={NO_ACTIVE}
                  aria-current={active ? 'page' : undefined}
                  data-nav={key}
                >
                  {NAV_ICONS[key]}
                  <span class="nav-label">{mock[NAV_LABEL(key)]}</span>
                </Link>
              );
            })}
          </nav>

          <div class="rail-footer">
            <div class="rail-lang-switch" role="group" aria-label={copy.shell.aria.languages}>
              {PORTAL_LOCALES.map((code) => (
                <button
                  key={code}
                  type="button"
                  class={`rail-lang-btn${code === locale.value ? ' is-active' : ''}`}
                  aria-pressed={code === locale.value}
                  lang={code}
                  onClick={() => {
                    if (code !== locale.value) void changeLanguage(queryClient, code);
                  }}
                >
                  {code.toUpperCase()}
                </button>
              ))}
            </div>

            <button type="button" class="rail-feedback-btn" disabled title={copy.shell.feedbackSoon}>
              <FeedbackIcon />
              <span class="nav-label">{mock['nav.feedback']}</span>
            </button>

            <div class="rail-student-row">
              <div class="student-avatar" aria-hidden="true">
                {initials(name)}
              </div>
              <div class="student-meta">
                <div class="student-name-line">
                  <span class="student-name">{name}</span>
                  {age !== null && age < 18 && <span class="minor-chip-dark">{copy.shell.minor}</span>}
                </div>
                <span class="student-sub">
                  {copy.shell.nonEu}
                  {residence !== null ? ` · ${residence}` : ''}
                </span>
              </div>
            </div>
          </div>
        </aside>

        <div class="light-workspace">
          <main class="center-canvas" id="centerCanvas" tabIndex={-1} ref={canvas} inert={drawerOpen}>
            <div class="tablet-utility-bar">
              <span class="tablet-season-tag">{copy.shell.portal}</span>
              <button
                type="button"
                class="btn-outline-sm"
                aria-expanded={drawerCounselor}
                aria-controls="counselorRail"
                onClick={open('counselor')}
              >
                <span class="tablet-beacon-dot" aria-hidden="true" />
                <span>{mock['counselor.askBtn']}</span>
              </button>
            </div>

            {deletion && (
              <div class="forgiving-helper deletion-banner" role="status">
                <p>{regulated('account.delete.pending_banner')}</p>
                <button type="button" class="btn-outline-sm" onClick={() => void cancelDeletion(queryClient)}>
                  {regulated('account.delete.cancel_button')}
                </button>
              </div>
            )}

            <Outlet />
          </main>

          <aside
            class="counselor-rail"
            id="counselorRail"
            aria-label={copy.shell.aria.counselorRail}
            inert={counselorHidden || drawerNav}
          >
            <header class="counselor-head">
              <div class="counselor-identity">
                <div class="counselor-avatar" aria-hidden="true">
                  <Beacon size={20} inner="rail" />
                </div>
                <div>
                  <div class="counselor-title-row">
                    <span class="counselor-name">{mock['counselor.title']}</span>
                    <span class="ai-art50-pill">{mock['counselor.aiBadge']}</span>
                  </div>
                  <span class="counselor-sub">{mock['counselor.sub']}</span>
                </div>
              </div>
              <div class="counselor-head-actions">
                <button
                  type="button"
                  class="icon-btn-light"
                  title={copy.shell.aria.newChat}
                  aria-label={copy.shell.aria.newChat}
                  disabled
                >
                  <NewChatIcon />
                </button>
                <button
                  type="button"
                  class="icon-btn-light counselor-close-btn"
                  aria-label={copy.shell.aria.closeCounselor}
                  ref={counselorClose}
                  onClick={closeDrawers}
                >
                  <CloseIcon size={16} />
                </button>
              </div>
            </header>

            <div class="counselor-body">
              <div class="counselor-empty">
                <h2 class="counselor-empty-title">{mock['counselor.emptyTitle']}</h2>
                <p class="counselor-empty-sub">{mock['counselor.emptySub']}</p>
                <div class="counselor-prompts">
                  <p class="counselor-empty-sub" id="counselorSoon">
                    {copy.shell.counselorSoon}
                  </p>
                </div>
              </div>
            </div>

            <form class="counselor-composer" onSubmit={(event) => event.preventDefault()}>
              <label class="sr-only" for="counselorInput">
                {mock['counselor.inputLabel']}
              </label>
              <input
                type="text"
                class="counselor-input"
                id="counselorInput"
                placeholder={mock['counselor.placeholder']}
                autoComplete="off"
                aria-describedby="counselorSoon"
                disabled
              />
              <button type="submit" class="counselor-send-btn" aria-label={copy.shell.aria.send} disabled>
                <SendIcon />
              </button>
            </form>
          </aside>
        </div>
      </div>

      {/* the visible pill appears with its text; the always-present live region is what a screen reader hears */}
      <div class="sr-only" role="status" aria-live="polite">
        {toast.value ?? ''}
      </div>
      <div class="portal-toast" hidden={toast.value === null}>
        <span aria-hidden="true">{toast.value}</span>
        {toastUndo.value !== null && (
          <button type="button" class="toast-undo-btn" onClick={undoToast}>
            {m.value['toast.undo']}
          </button>
        )}
      </div>
    </>
  );
}
