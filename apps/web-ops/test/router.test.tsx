import { QueryClient, QueryClientProvider } from '@tanstack/preact-query';
import { Link, RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router';
import { render, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { routeTree } from '../src/router';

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
});
