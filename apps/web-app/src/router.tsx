import type { QueryClient } from '@tanstack/preact-query';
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

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: 'intent',
    scrollRestoration: true,
  });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
