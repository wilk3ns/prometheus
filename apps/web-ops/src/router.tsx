import type { QueryClient } from '@tanstack/preact-query';
import { createRootRouteWithContext, createRoute, createRouter } from '@tanstack/react-router';
import { Shell } from './shell';

export interface RouterContext {
  readonly queryClient: QueryClient;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({ component: Shell });

// Every module screen (M1-M8) is a code-split (`.lazy`) route; the shell and loaders stay in the main chunk.
const homeRoute = createRoute({ getParentRoute: () => rootRoute, path: '/' }).lazy(() =>
  import('./routes/home.lazy').then((m) => m.Route),
);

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
