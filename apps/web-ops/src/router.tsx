import { QueryClient } from '@tanstack/preact-query';
import { createRootRouteWithContext, createRoute, createRouter } from '@tanstack/react-router';
import { Shell } from './shell';

export interface RouterContext {
  readonly queryClient: QueryClient;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({ component: Shell });

// Every module screen is a code-split (`.lazy`) route; the shell, the session and the sign-in stay in the main chunk.
const homeRoute = createRoute({ getParentRoute: () => rootRoute, path: '/' }).lazy(() =>
  import('./routes/home.lazy').then((m) => m.Route),
);
const m1Route = createRoute({ getParentRoute: () => rootRoute, path: '/m1' }).lazy(() =>
  import('./routes/m1.lazy').then((m) => m.Route),
);
const m2Route = createRoute({ getParentRoute: () => rootRoute, path: '/m2' }).lazy(() =>
  import('./routes/m2.lazy').then((m) => m.Route),
);
const m3Route = createRoute({ getParentRoute: () => rootRoute, path: '/m3' }).lazy(() =>
  import('./routes/m3.lazy').then((m) => m.IndexRoute),
);
const m3StudentRoute = createRoute({ getParentRoute: () => rootRoute, path: '/m3/$applicantId' }).lazy(() =>
  import('./routes/m3.lazy').then((m) => m.StudentRoute),
);
const m4Route = createRoute({ getParentRoute: () => rootRoute, path: '/m4' }).lazy(() =>
  import('./routes/m4.lazy').then((m) => m.IndexRoute),
);
const m4AreaRoute = createRoute({ getParentRoute: () => rootRoute, path: '/m4/$area' }).lazy(() =>
  import('./routes/m4.lazy').then((m) => m.AreaRoute),
);
const m5Route = createRoute({ getParentRoute: () => rootRoute, path: '/m5' }).lazy(() =>
  import('./routes/m5.lazy').then((m) => m.Route),
);
const m6Route = createRoute({ getParentRoute: () => rootRoute, path: '/m6' }).lazy(() =>
  import('./routes/m6.lazy').then((m) => m.IndexRoute),
);
const m6AreaRoute = createRoute({ getParentRoute: () => rootRoute, path: '/m6/$area' }).lazy(() =>
  import('./routes/m6.lazy').then((m) => m.AreaRoute),
);
const m7Route = createRoute({ getParentRoute: () => rootRoute, path: '/m7' }).lazy(() =>
  import('./routes/m7.lazy').then((m) => m.Route),
);
const m8Route = createRoute({ getParentRoute: () => rootRoute, path: '/m8' }).lazy(() =>
  import('./routes/m8.lazy').then((m) => m.Route),
);
const enrolRoute = createRoute({ getParentRoute: () => rootRoute, path: '/enrol' }).lazy(() =>
  import('./routes/enrol.lazy').then((m) => m.Route),
);

export const routeTree = rootRoute.addChildren([
  homeRoute,
  m1Route,
  m2Route,
  m3Route,
  m3StudentRoute,
  m4Route,
  m4AreaRoute,
  m5Route,
  m6Route,
  m6AreaRoute,
  m7Route,
  m8Route,
  enrolRoute,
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
