import { QueryClient, QueryClientProvider } from '@tanstack/preact-query';
import { Link, RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { render, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { createAppRouter, createQueryClient, routeTree } from '../src/router';

describe('web-ops router', () => {
  it('types the route tree: unknown paths are compile errors', () => {
    // @ts-expect-error -- typed route tree: a path that is not in the tree does not type-check
    const unknown = <Link to="/no-such-route" />;
    expect(unknown).toBeTruthy();
  });

  it('renders the code-split home route inside the shell', async () => {
    const queryClient = new QueryClient();
    const router = createRouter({
      routeTree,
      context: { queryClient },
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    expect((await screen.findByRole('main')).dataset['route']).toBe('home');
  });
  it('keeps the origin storage-free and the retry layer single (R2 cycle 1 HIGH-1, NIT-3)', () => {
    const queryClient = createQueryClient();
    // TanStack scroll restoration writes sessionStorage on pagehide: it must stay off (the Playwright guard proves the runtime side)
    expect(createAppRouter(queryClient).options.scrollRestoration).toBe(false);
    expect(queryClient.getDefaultOptions().queries?.retry).toBe(false);
    expect(queryClient.getDefaultOptions().mutations?.retry).toBe(false);
  });
});
