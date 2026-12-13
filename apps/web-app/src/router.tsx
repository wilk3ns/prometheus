import { QueryClient } from '@tanstack/preact-query';
import { createRootRouteWithContext, createRoute, createRouter } from '@tanstack/react-router';
import { documentLocale } from './locale';
import { Shell } from './shell';

export interface RouterContext {
  readonly queryClient: QueryClient;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({ component: Shell });

// Every route component is code-split (`.lazy`); loaders stay in the main chunk so they start before the component chunk arrives.
const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  loader: () => ({ locale: documentLocale() }),
}).lazy(() => import('./routes/home.lazy').then((m) => m.Route));

export const routeTree = rootRoute.addChildren([homeRoute]);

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
