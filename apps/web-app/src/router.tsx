import { QueryClient, useQueryClient } from '@tanstack/preact-query';
import {
  Navigate,
  Outlet,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  redirect,
  useRouter,
} from '@tanstack/react-router';
import { useEffect } from 'preact/hooks';
import { Suspense, lazy } from 'preact/compat';
import { dropCaptured } from './boot/scrub';
import { forgetAll } from './forget';
import { session } from './session/app-session';

export interface RouterContext {
  readonly queryClient: QueryClient;
}

/**
 * ADR-S-T7-07 boot: the first navigation waits for the session check (`GET /auth/session`, then ONE cookie refresh if a session exists,
 * single-flight with every 401 replay), so the guards below know whether a session exists. A reload keeps the person signed in through
 * the HttpOnly `__Host-prom_rt` cookie alone; nothing is stored.
 */
async function knownSession(): Promise<void> {
  if (session.status.value === 'unknown' || session.status.value === 'unreachable') await session.boot();
}

/** The boot check could not reach the server: the guards wait (no redirect to sign-in, which would start a second session family). */
const unreachable = (): boolean => session.status.value === 'unreachable';

const signedIn = (): boolean => session.status.value === 'signed_in';
const gatePassed = (): boolean => session.account.value?.profileCompleted === true;

/** A guard's way out: TanStack Router's redirect is a control-flow object thrown from `beforeLoad` by design (not an Error). */
function go(to: '/' | '/welcome' | '/sign-in' | '/intake', search?: EntrySearch): never | void {
  if (unreachable()) return;
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- the router's redirect protocol
  throw redirect({ to, replace: true, ...(search === undefined ? {} : { search }) });
}

/** Session changes from elsewhere (another tab signed out or in, an erased account) re-run the guards of the current page. */
function Root() {
  const router = useRouter();
  const queryClient = useQueryClient();
  useEffect(() => {
    let previous = session.status.peek();
    return session.status.subscribe((status) => {
      const from = previous;
      previous = status;
      // the boot refresh (unknown -> known) is what the guards already waited for: only a later change re-runs them
      if (status === from || status === 'unknown' || from === 'unknown') return;
      if (status === 'unreachable') return;
      if (status === 'signed_out') {
        queryClient.clear();
        // R4c N-T: in-memory capabilities (payment secrets, parent links, held tokens, keys) go with the session
        forgetAll();
        dropCaptured();
      }
      void router.invalidate();
    });
  }, [router, queryClient]);
  if (session.status.value === 'unreachable')
    return (
      <Suspense fallback={null}>
        <Unreachable onRetry={() => void session.boot().then(() => router.invalidate())} />
      </Suspense>
    );
  return <Outlet />;
}

/** R4a N-C: the retry card (auth/Offline.tsx) is its own chunk, fetched only when a boot could not reach the server. */
const Unreachable = lazy(() => import('./auth/Offline').then((m) => ({ default: m.Offline })));

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: Root,
  beforeLoad: knownSession,
  // an unknown address (an old bookmark, a mistyped link) is the portal's front door: its guards send it on to sign-in or the gate
  notFoundComponent: () => <Navigate to="/" replace />,
});

/** Entry search: the landing's links carry `lang` (az/ru/en) and, for the silent-chat entry, `intake=chat` (boot/scrub keeps only these). */
interface EntrySearch {
  readonly intake?: 'chat';
}
const entrySearch = (search: Record<string, unknown>): EntrySearch =>
  search['intake'] === 'chat' ? { intake: 'chat' } : {};

const leaveIfSignedIn = (): void => {
  if (signedIn()) go(gatePassed() ? '/' : '/welcome');
};

/** The landing's intake entry: a signed-in person goes straight to the intake they chose (or the gate first). */
const enterIntake = ({ search }: { readonly search: EntrySearch }): void => {
  if (signedIn()) go(gatePassed() ? '/intake' : '/welcome', search);
};

// Route components are code-split through the router's `.lazy()` API (P-1), never `lazyRouteComponent`: its chunk-error recovery
// writes a sessionStorage flag, and this origin stores nothing (the web-surfaces fitness refuses it in the bundle).
const entry = () => import('./routes/entry.lazy');
const screens = () => import('./routes/screens.lazy');
const portal = () => import('./routes/portal.lazy');

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sign-in',
  beforeLoad: leaveIfSignedIn,
}).lazy(() => entry().then((m) => m.SignInRoute));

const startRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/start',
  validateSearch: entrySearch,
  beforeLoad: enterIntake,
}).lazy(() => entry().then((m) => m.StartRoute));

/** `/intake` (T7 M-B2): the Stage 1 call or silent chat; full screen, outside the portal shell (the founder's call.html). */
const intakeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/intake',
  validateSearch: entrySearch,
  beforeLoad: () => {
    if (!signedIn()) go('/sign-in');
    if (!gatePassed()) go('/welcome');
  },
}).lazy(() => import('./routes/intake.lazy').then((m) => m.IntakeRoute));

const magicRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/auth/magic',
}).lazy(() => entry().then((m) => m.MagicRoute));

const welcomeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/welcome',
  beforeLoad: () => {
    if (!signedIn()) go('/sign-in');
    if (gatePassed()) go('/');
  },
}).lazy(() => screens().then((m) => m.WelcomeRoute));

const portalRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'portal',
  beforeLoad: () => {
    if (!signedIn()) go('/sign-in');
    if (!gatePassed()) go('/welcome');
  },
}).lazy(() => portal().then((m) => m.PortalRoute));

const matchesRoute = createRoute({ getParentRoute: () => portalRoute, path: '/' }).lazy(() =>
  portal().then((m) => m.MatchesRoute),
);
const checkoutRoute = createRoute({ getParentRoute: () => portalRoute, path: '/checkout' }).lazy(() =>
  portal().then((m) => m.CheckoutRoute),
);
const applicationsRoute = createRoute({ getParentRoute: () => portalRoute, path: '/applications' }).lazy(() =>
  portal().then((m) => m.ApplicationsRoute),
);
/** The Telegram upload deep link (`/vault/upload#t=`, T7 M-B4): redeems the held token once, then shows the Applications view. */
const vaultUploadRoute = createRoute({ getParentRoute: () => portalRoute, path: '/vault/upload' }).lazy(() =>
  portal().then((m) => m.VaultUploadRoute),
);
const referRoute = createRoute({ getParentRoute: () => portalRoute, path: '/refer' }).lazy(() =>
  portal().then((m) => m.ReferRoute),
);
const profileRoute = createRoute({ getParentRoute: () => portalRoute, path: '/profile' }).lazy(() =>
  portal().then((m) => m.ProfileRoute),
);
const settingsRoute = createRoute({ getParentRoute: () => portalRoute, path: '/settings' }).lazy(() =>
  portal().then((m) => m.SettingsRoute),
);

export const routeTree = rootRoute.addChildren([
  signInRoute,
  startRoute,
  magicRoute,
  welcomeRoute,
  intakeRoute,
  portalRoute.addChildren([
    matchesRoute,
    checkoutRoute,
    applicationsRoute,
    vaultUploadRoute,
    referRoute,
    profileRoute,
    settingsRoute,
  ]),
]);

/**
 * ADR-S-T7-04/10: api-client already retries an idempotent GET (network, timeout, 502/503/504) and never a mutation, so TanStack Query
 * adds no retry layer of its own (its default `retry: 3` would multiply the client's attempts up to twelve).
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: 'intent',
    // ENG-T7 1.1 item 4 / ADR-S-T7-07: no client storage on this origin at all. TanStack's scroll restoration persists its positions to
    // sessionStorage on `pagehide`, so it stays off (browser-native restoration still applies to full reloads).
    scrollRestoration: false,
  });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
