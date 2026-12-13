import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/preact-query';
import {
  Link,
  RouterProvider,
  createMemoryHistory,
  createRouter,
  type RegisteredRouter,
  type RouteById,
} from '@tanstack/react-router';
import { render, screen } from '@testing-library/preact';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { Locale } from '../src/locale';
import { createAppRouter, createQueryClient, routeTree } from '../src/router';

describe('web-app router (P-1: TanStack Router react adapter on preact/compat)', () => {
  it('types the route tree: unknown paths and wrong loader shapes are compile errors', () => {
    // @ts-expect-error -- P-1 typed route tree: a path that is not in the tree does not type-check
    const unknown = <Link to="/no-such-route" />;
    const known = <Link to="/" />;
    expectTypeOf<RouteById<RegisteredRouter['routeTree'], '/'>['types']['loaderData']>().toEqualTypeOf<{
      locale: Locale;
    }>();
    expect([unknown, known]).toHaveLength(2);
  });

  it('runs the loader and renders the code-split route component with its data', async () => {
    document.documentElement.lang = 'az';
    const queryClient = new QueryClient();
    const router = createRouter({
      routeTree,
      context: { queryClient },
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole('main');
    expect(container.querySelector('main')?.dataset['locale']).toBe('az');
    expect(screen.getByRole('img', { name: 'Prometheus' })).toBeTruthy();
  });

  it('runs @tanstack/preact-query hooks inside the same Preact tree', async () => {
    function Probe() {
      const query = useQuery({ queryKey: ['probe'], queryFn: () => Promise.resolve('ready') });
      return <output>{query.data ?? 'pending'}</output>;
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Probe />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('ready')).toBeTruthy();
  });
  it('keeps the origin storage-free and the retry layer single (R2 cycle 1 HIGH-1, NIT-3)', () => {
    const queryClient = createQueryClient();
    // TanStack scroll restoration writes sessionStorage on pagehide: it must stay off (the Playwright guard proves the runtime side)
    expect(createAppRouter(queryClient).options.scrollRestoration).toBe(false);
    expect(queryClient.getDefaultOptions().queries?.retry).toBe(false);
    expect(queryClient.getDefaultOptions().mutations?.retry).toBe(false);
  });
});
